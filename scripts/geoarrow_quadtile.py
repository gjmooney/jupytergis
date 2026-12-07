#!/usr/bin/env python3
"""Offline GeoArrow XYZ quadtile packer for JupyterGIS.

Packs a point or polygon dataset into ONE Arrow IPC file laid out as a Web
Mercator XYZ quadtree:
  - every tile is one record batch, and all batches share one schema
  - points: Morton-sorted; leaves hold every point in their cell; parents subsample
  - polygons/multipolygons: bbox-intersects membership; parents are id-aware
    subsamples; output geometry is normalized to geoarrow.multipolygon
  - empty children are omitted; the root is the smallest XYZ tile covering the data
  - the spatial manifest is JSON stored in the schema metadata under
    "jupytergis:quadtiles"; byte offsets come from the Arrow file footer

The viewer reads the footer, then fetches one byte range per visible tile.

Requires: pyarrow, numpy

Example:
  python scripts/geoarrow_quadtile.py --input points.arrow --out points.tiles.arrow
  python scripts/geoarrow_quadtile.py --input polys.arrow --out polys.tiles.arrow
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.feather as feather
import pyarrow.ipc as ipc

# --- Constants ---------------------------------------------------------------
#
# Hard limits and schema tags used everywhere below.
#
# MERCATOR_MAX_LAT  — Web Mercator is undefined past ~±85.05°; we clamp so
#                     tile math never hits NaN/Inf from the projection.
# GEOARROW_*        — Arrow extension type names written on geometry fields.
#                     The viewer branches scatterplot vs polygon layer on these.
# POINT_TYPE        — interleaved FixedSizeList[2]<float64> (lon, lat).
# MANIFEST_KEY      — schema metadata key holding the JSON tile index.
# MAX_ZOOM_POINTS   — Morton keys are quantized at this zoom; also the deepest
#                     leaf zoom for the point tree (searchsorted uses 2 bits
#                     per level relative to this depth).
# MAX_ZOOM_POLYGONS — default deepest zoom for polygons. Without a stop,
#                     large polys that intersect every child never shrink and
#                     the tree explodes. At max zoom we write all intersecting
#                     features even if over the cap (and warn).
# QUANTIZE_CHUNK    — process lon/lat → Morton in chunks to bound peak RAM.

MERCATOR_MAX_LAT = 85.05112878
GEOARROW_POINT = b"geoarrow.point"
GEOARROW_MULTIPOINT = b"geoarrow.multipoint"
GEOARROW_POLYGON = b"geoarrow.polygon"
GEOARROW_MULTIPOLYGON = b"geoarrow.multipolygon"
POINT_TYPE = pa.list_(pa.field("xy", pa.float64()), 2)
MANIFEST_KEY = b"jupytergis:quadtiles"
MAX_ZOOM_POINTS = 24
MAX_ZOOM_POLYGONS = 14
QUANTIZE_CHUNK = 4_000_000


# --- Tile math ---------------------------------------------------------------
#
# Standard Web Mercator XYZ helpers shared by both tiling paths.
# Tile ids are "z/x/y" strings; bboxes are [west, south, east, north] in EPSG:4326.


def tile_bbox(z: int, x: int, y: int) -> list[float]:
    """Lon/lat bounds of one XYZ tile. Used for the manifest and polygon intersects."""
    n = 1 << z
    west = x / n * 360.0 - 180.0
    east = (x + 1) / n * 360.0 - 180.0

    def y_to_lat(ty: float) -> float:
        # Inverse Web Mercator: tile row → latitude.
        n_pi = math.pi - 2.0 * math.pi * ty / n

        return math.degrees(math.atan(math.sinh(n_pi)))

    north = y_to_lat(y)
    south = y_to_lat(y + 1)

    return [west, south, east, north]


def tile_id(z: int, x: int, y: int) -> str:
    """Canonical tile key used in the manifest and as MapLibre-style XYZ ids."""
    return f"{z}/{x}/{y}"


def clamp_lat(lat: float) -> float:
    return max(-MERCATOR_MAX_LAT, min(MERCATOR_MAX_LAT, lat))


def lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    """Project a WGS84 point into the integer XYZ tile containing it at zoom z."""
    lat = clamp_lat(lat)
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    sin_y = math.sin(math.radians(lat))
    y = int((0.5 - math.log((1 + sin_y) / (1 - sin_y)) / (4 * math.pi)) * n)

    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


# --- I/O + Arrow helpers -----------------------------------------------------
#
# Input may be Feather, Arrow IPC file, or IPC stream. Geometry columns often
# arrive as ExtensionArrays; we always peel to storage before reading coords
# so FixedSizeList / List / Struct logic stays simple.


def read_table(path: Path) -> pa.Table:
    """Load a table, trying Feather then IPC file then IPC stream."""
    try:
        return feather.read_table(path)
    except Exception:
        pass

    try:
        return ipc.open_file(pa.memory_map(str(path))).read_all()
    except Exception:
        return ipc.open_stream(pa.memory_map(str(path))).read_all()


def combine_array(column: pa.ChunkedArray | pa.Array) -> pa.Array:
    """Collapse a ChunkedArray into a single Array (no-op if already one)."""
    if isinstance(column, pa.ChunkedArray):
        if column.num_chunks == 1:
            return column.chunk(0)

        if column.num_chunks == 0:
            return pa.array([], type=column.type)

        return pa.concat_arrays(column.chunks)

    return column


def storage_array(column: pa.ChunkedArray | pa.Array) -> pa.Array:
    """combine_array, then unwrap GeoArrow ExtensionArray → underlying storage."""
    combined = combine_array(column)
    if isinstance(combined, pa.ExtensionArray):
        return combined.storage

    return combined


# --- Geometry detection ------------------------------------------------------
#
# Decide which tiling path to run. Prefer ARROW:extension:name on the field;
# if missing (plain Arrow without GeoArrow metadata), infer from the storage
# type:
#   FixedSizeList[2] or struct {x,y}/{lon,lat}  → point
#   List nesting depth 2 ending in xy           → polygon  (rings → points)
#   List nesting depth 3 ending in xy           → multipolygon


def geometry_field_index(table: pa.Table, name: str) -> int:
    """Index of the geometry column: by --geometry-field name, else first GeoArrow geom."""
    names = table.schema.names
    if name in names:
        return names.index(name)

    wanted = {
        GEOARROW_POINT,
        GEOARROW_MULTIPOINT,
        GEOARROW_POLYGON,
        GEOARROW_MULTIPOLYGON,
    }
    for i, field in enumerate(table.schema):
        meta = field.metadata or {}
        if meta.get(b"ARROW:extension:name") in wanted:
            return i

    raise SystemExit(f"geometry column '{name}' not found")


def detect_geometry_kind(field: pa.Field, column: pa.ChunkedArray) -> str:
    """Return 'point', 'polygon', or 'multipolygon' (multipoint counts as point)."""
    meta = field.metadata or {}
    ext = meta.get(b"ARROW:extension:name", b"").decode()
    if ext in ("geoarrow.point", "geoarrow.multipoint"):
        return "point"
    if ext == "geoarrow.polygon":
        return "polygon"
    if ext == "geoarrow.multipolygon":
        return "multipolygon"

    arr = storage_array(column)
    t = arr.type
    if pa.types.is_fixed_size_list(t) and t.list_size == 2:
        return "point"
    if pa.types.is_struct(t):
        names = {f.name for f in t}
        if {"x", "y"} <= names or {"lon", "lat"} <= names:
            return "point"

    # Count List/LargeList wrappers above the xy FixedSizeList.
    depth = 0
    cur = t
    while pa.types.is_list(cur) or pa.types.is_large_list(cur):
        depth += 1
        cur = cur.value_type
    if pa.types.is_fixed_size_list(cur) and cur.list_size == 2:
        if depth == 3:
            return "multipolygon"
        if depth == 2:
            return "polygon"

    raise SystemExit(
        "unsupported geometry: expected point, polygon, or multipolygon "
        f"(extension={ext!r}, type={t})"
    )


# --- Point encode / decode ---------------------------------------------------
#
# Points are handled as parallel lon/lat numpy arrays while planning, then
# written back as interleaved FixedSizeList[2] with geoarrow.point metadata.
# Struct {x,y} / {lon,lat} inputs are accepted; struct {x,y} is NOT written
# (viewer requires interleaved).


def extract_lonlat(column: pa.ChunkedArray) -> tuple[np.ndarray, np.ndarray]:
    """Return lon/lat float64 arrays from FixedSizeList[2] or struct{x,y}/struct{lon,lat}."""
    combined = storage_array(column)
    t = combined.type

    if pa.types.is_fixed_size_list(t) and t.list_size == 2:
        # `.values` ignores the array offset, so slice it back in by hand.
        values = combined.values.slice(combined.offset * 2, len(combined) * 2)
        values = values.to_numpy(zero_copy_only=False)
        lon = values[0::2].astype(np.float64)
        lat = values[1::2].astype(np.float64)

        return lon, lat

    if pa.types.is_struct(t):
        names = [f.name for f in t]
        for x_name, y_name in (("x", "y"), ("lon", "lat")):
            if x_name in names and y_name in names:
                lon = combined.field(x_name).to_numpy(zero_copy_only=False).astype(np.float64)
                lat = combined.field(y_name).to_numpy(zero_copy_only=False).astype(np.float64)

                return lon, lat

    raise SystemExit(
        "point geometry must be FixedSizeList[2]<float> or struct {x,y} / {lon,lat}"
    )


def make_point_array(lon: np.ndarray, lat: np.ndarray) -> pa.Array:
    """Build interleaved FixedSizeList[2] storage from lon/lat arrays."""
    interleaved = np.empty(lon.size * 2, dtype=np.float64)
    interleaved[0::2] = lon
    interleaved[1::2] = lat
    values = pa.array(interleaved, type=pa.float64())

    return pa.FixedSizeListArray.from_arrays(values, type=POINT_TYPE)


def point_field(name: str) -> pa.Field:
    """Output schema field for points (extension name on the Field, not the type)."""
    return pa.field(
        name,
        POINT_TYPE,
        nullable=False,
        metadata={
            b"ARROW:extension:name": GEOARROW_POINT,
            b"ARROW:extension:metadata": b"{}",
        },
    )


def multipolygon_field(name: str, value_type: pa.DataType) -> pa.Field:
    """Output schema field for polygons — always tagged geoarrow.multipolygon."""
    return pa.field(
        name,
        value_type,
        nullable=False,
        metadata={
            b"ARROW:extension:name": GEOARROW_MULTIPOLYGON,
            b"ARROW:extension:metadata": b"{}",
        },
    )


# --- Polygon helpers ---------------------------------------------------------
#
# Membership uses per-feature bounding boxes, not exact polygon clipping.
# A feature is placed in every tile its bbox intersects (double-draw across
# adjacent tiles is accepted). Geometry is normalized to multipolygon so
# every batch shares one IPC schema (polygon rows become 1-element multipolys).


def _is_xy(pt) -> bool:
    """True if pt looks like [lon, lat] numbers (not a nested ring/poly)."""
    return (
        isinstance(pt, (list, tuple))
        and len(pt) >= 2
        and isinstance(pt[0], (int, float))
        and isinstance(pt[1], (int, float))
    )


def polygon_bboxes(column: pa.ChunkedArray) -> np.ndarray:
    """Return (n, 4) west,south,east,north for each polygon/multipolygon row.

    Walks Python-converted coords. Distinguishes polygon vs multipolygon by
    whether the first element's first child is an xy point (ring) or a ring
    (polygon). Empty/null geoms get a degenerate [0,0,0,0] bbox.
    """
    arr = storage_array(column)
    n = len(arr)
    out = np.empty((n, 4), dtype=np.float64)

    for i in range(n):
        geom = arr[i]
        py = geom.as_py() if geom is not None and hasattr(geom, "as_py") else None
        west = south = np.inf
        east = north = -np.inf

        def visit_ring(ring):
            nonlocal west, south, east, north
            if not ring:
                return
            for pt in ring:
                if not _is_xy(pt):
                    continue
                lon, lat = float(pt[0]), float(pt[1])
                if lon < west:
                    west = lon
                if lon > east:
                    east = lon
                if lat < south:
                    south = lat
                if lat > north:
                    north = lat

        def visit_polygon(poly):
            if not poly:
                return
            for ring in poly:
                visit_ring(ring)

        if not py:
            out[i] = [0.0, 0.0, 0.0, 0.0]
            continue

        first = py[0]
        if first and _is_xy(first[0]):
            # polygon: list of rings
            visit_polygon(py)
        else:
            # multipolygon: list of polygons
            for poly in py:
                visit_polygon(poly)

        if not np.isfinite(west):
            out[i] = [0.0, 0.0, 0.0, 0.0]
        else:
            out[i] = [west, south, east, north]

    return out


def as_multipolygon_column(column: pa.ChunkedArray, kind: str) -> pa.Array:
    """Return a multipolygon storage array (no extension wrapper).

    multipolygon input is returned as-is. polygon input is wrapped with a
    ListArray of offsets [0,1,2,...,n] so each row has exactly one polygon.
    """
    arr = storage_array(column)
    if kind == "multipolygon":
        return arr

    if kind != "polygon":
        raise SystemExit(f"cannot normalize kind={kind} to multipolygon")

    # Wrap each polygon in a single-element multipolygon list.
    n = len(arr)
    offsets = np.arange(0, n + 1, dtype=np.int32)

    return pa.ListArray.from_arrays(offsets, arr)


# --- Point spatial index (Morton) --------------------------------------------
#
# Points are 0-dimensional, so each lands in exactly one leaf cell. We:
#   1. Quantize every point to a z=24 XYZ tile and encode (x,y) as a Morton
#      (Z-order) key — interleaved bits of x and y.
#   2. Sort points by that key so spatially nearby points are contiguous.
#   3. Plan a quadtree over the sorted array: each node is a [start, end)
#      slice. Children are found with searchsorted on Morton prefixes (no
#      need to re-test each point). Empty quads are omitted.
#   4. Leaf when the slice has ≤ max_points rows, or z hits MAX_ZOOM_POINTS.
# Parents keep the full slice for planning but write only a random subsample.
#
# Because points are partitioned (not duplicated), there is no double-draw.


def spread_bits(values: np.ndarray) -> np.ndarray:
    """Spread the low 32 bits of each value into the even bit positions.

    Classic Morton helper: after spreading x and y, OR them as
    spread(x) | (spread(y) << 1) to interleave.
    """
    v = values.astype(np.uint64)
    for shift, mask in (
        (16, 0x0000FFFF0000FFFF),
        (8, 0x00FF00FF00FF00FF),
        (4, 0x0F0F0F0F0F0F0F0F),
        (2, 0x3333333333333333),
        (1, 0x5555555555555555),
    ):
        v = (v | (v << np.uint64(shift))) & np.uint64(mask)

    return v


def morton_keys(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """Morton key of each point's XYZ tile at MAX_ZOOM_POINTS.

    Chunked so large datasets don't allocate huge intermediate arrays at once.
    """
    n = 1 << MAX_ZOOM_POINTS
    keys = np.empty(lon.size, dtype=np.uint64)

    for start in range(0, lon.size, QUANTIZE_CHUNK):
        end = min(lon.size, start + QUANTIZE_CHUNK)
        chunk_lon = lon[start:end]
        chunk_lat = np.clip(lat[start:end], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT)

        x = np.floor((chunk_lon + 180.0) / 360.0 * n)
        sin_y = np.sin(np.radians(chunk_lat))
        y = np.floor((0.5 - np.log((1 + sin_y) / (1 - sin_y)) / (4 * math.pi)) * n)

        xi = np.clip(np.nan_to_num(x), 0, n - 1).astype(np.uint64)
        yi = np.clip(np.nan_to_num(y), 0, n - 1).astype(np.uint64)
        keys[start:end] = spread_bits(xi) | (spread_bits(yi) << np.uint64(1))

    return keys


def decode_prefix(prefix: int, z: int) -> tuple[int, int]:
    """Recover tile x/y from the top 2*z bits of a Morton key (de-interleave)."""
    x = y = 0
    for bit in range(z):
        x |= ((prefix >> (2 * bit)) & 1) << bit
        y |= ((prefix >> (2 * bit + 1)) & 1) << bit

    return x, y


def root_tile(sorted_keys: np.ndarray) -> tuple[int, int, int, int]:
    """Deepest single tile containing every point: (z, x, y, key prefix).

    Walk zoom down from MAX_ZOOM_POINTS until the first and last Morton keys
    share the same 2*z-bit prefix — that prefix is the root cell.
    """
    first = int(sorted_keys[0])
    last = int(sorted_keys[-1])
    z = MAX_ZOOM_POINTS
    while z > 0 and (first >> (2 * (MAX_ZOOM_POINTS - z))) != (
        last >> (2 * (MAX_ZOOM_POINTS - z))
    ):
        z -= 1

    prefix = first >> (2 * (MAX_ZOOM_POINTS - z))
    x, y = decode_prefix(prefix, z)

    return z, x, y, prefix


def plan_point_tree(
    sorted_keys: np.ndarray, max_points: int
) -> tuple[str, dict[str, dict], list[tuple[int, int, bool]]]:
    """Plan the point quadtree; runs are [start, end) slices of sorted order.

    Returns:
      root_id — "z/x/y" of the root
      tiles   — manifest entries keyed by tile id (batch index, bbox, children, …)
      runs    — parallel list of (start, end, leaf); batch i ↔ runs[i]
    """
    tiles: dict[str, dict] = {}
    runs: list[tuple[int, int, bool]] = []

    def build(z: int, x: int, y: int, prefix: int, start: int, end: int) -> str:
        tid = tile_id(z, x, y)
        size = end - start
        leaf = size <= max_points or z == MAX_ZOOM_POINTS
        entry = {
            "z": z,
            "x": x,
            "y": y,
            # Pre-order: batch index == position in `runs` / write order.
            "batch": len(runs),
            "bbox": tile_bbox(z, x, y),
            # Parents advertise the subsample size the writer will emit.
            "count": size if leaf else min(max_points, size),
            "leaf": leaf,
            "children": [],
        }
        tiles[tid] = entry
        runs.append((start, end, leaf))
        if leaf:
            return tid

        # Split the Morton-sorted slice into up to four child ranges.
        # Child quad q has prefix (parent_prefix << 2) | q; searchsorted finds
        # the cut points against the three interior boundaries.
        shift = 2 * (MAX_ZOOM_POINTS - z - 1)
        child_prefix = prefix << 2
        inner = np.array(
            [(child_prefix + quad) << shift for quad in (1, 2, 3)], dtype=np.uint64
        )
        cuts = np.searchsorted(sorted_keys[start:end], inner, side="left")
        bounds = [start, *(start + int(c) for c in cuts), end]

        for quad in range(4):
            child_start, child_end = bounds[quad], bounds[quad + 1]
            if child_start == child_end:
                continue

            # Quad bit layout matches XYZ child indexing: x bit in LSB, y in next.
            entry["children"].append(
                build(
                    z + 1,
                    x * 2 + (quad & 1),
                    y * 2 + (quad >> 1),
                    child_prefix + quad,
                    child_start,
                    child_end,
                )
            )

        return tid

    z, x, y, prefix = root_tile(sorted_keys)
    root_id = build(z, x, y, prefix, 0, sorted_keys.size)

    return root_id, tiles, runs


# --- Polygon spatial index (bbox-intersects) ---------------------------------
#
# Polygons can span many tiles, so membership is "bbox intersects tile"
# rather than Morton partition. That means the same feature id can appear in
# multiple sibling leaves (double-draw). Algorithm:
#   1. Compute per-feature bboxes and the data extent.
#   2. Root = deepest single XYZ tile covering that extent.
#   3. Recurse: filter parent ids to those intersecting each child tile bbox.
#   4. Leaf when n ≤ max_features OR z ≥ max_zoom. At max_zoom, keep all ids
#      even if over the cap (large features never drop out of children).
#   5. Parents store the full intersecting id list for later unique-id subsample.
# No Morton / contiguous runs — each run is an explicit id array.


def covering_tiles(z: int, west: float, south: float, east: float, north: float):
    """All XYZ tiles at zoom z that intersect the lon/lat rectangle."""
    x0, y1 = lonlat_to_tile(west, south, z)
    x1, y0 = lonlat_to_tile(east, north, z)
    if x0 > x1:
        x0, x1 = x1, x0
    if y0 > y1:
        y0, y1 = y1, y0

    return [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]


def root_from_extent(west: float, south: float, east: float, north: float) -> tuple[int, int, int]:
    """Deepest single XYZ tile covering the data extent.

    Grow zoom while both z and z+1 still cover the extent with exactly one
    tile; stop when going deeper would need multiple tiles.
    """
    z = 0
    tiles = covering_tiles(z, west, south, east, north)
    while z < 22:
        nxt = covering_tiles(z + 1, west, south, east, north)
        if len(tiles) == 1 and len(nxt) == 1:
            z += 1
            tiles = nxt
            continue
        break

    return tiles[0]


def ids_intersecting(ids: np.ndarray, bboxes: np.ndarray, bb: list[float]) -> np.ndarray:
    """Filter feature ids whose bbox intersects tile bbox bb=[w,s,e,n].

    Axis-aligned rectangle test: not disjoint in lon and not disjoint in lat.
    """
    if ids.size == 0:
        return ids

    feat = bboxes[ids]
    west, south, east, north = bb
    mask = (
        (feat[:, 0] <= east)
        & (feat[:, 2] >= west)
        & (feat[:, 1] <= north)
        & (feat[:, 3] >= south)
    )

    return ids[mask]


def plan_polygon_tree(
    bboxes: np.ndarray,
    max_features: int,
    max_zoom: int,
) -> tuple[str, dict[str, dict], list[tuple[np.ndarray, bool]], list[str]]:
    """Plan polygon quadtree with bbox-intersects membership.

    Returns root id, tiles, runs of (feature_ids, leaf), and over-cap leaf warnings.
    """
    tiles: dict[str, dict] = {}
    runs: list[tuple[np.ndarray, bool]] = []
    warnings: list[str] = []

    west = float(np.nanmin(bboxes[:, 0]))
    south = float(np.nanmin(bboxes[:, 1]))
    east = float(np.nanmax(bboxes[:, 2]))
    north = float(np.nanmax(bboxes[:, 3]))
    # Degenerate extent (all points coincident) breaks covering_tiles; nudge.
    if west == east:
        west -= 1e-6
        east += 1e-6
    if south == north:
        south -= 1e-6
        north += 1e-6

    rz, rx, ry = root_from_extent(west, south, east, north)
    all_ids = np.arange(bboxes.shape[0], dtype=np.int64)

    def build(z: int, x: int, y: int, ids: np.ndarray) -> str | None:
        if ids.size == 0:
            return None

        tid = tile_id(z, x, y)
        leaf = ids.size <= max_features or z >= max_zoom
        entry = {
            "z": z,
            "x": x,
            "y": y,
            "batch": len(runs),
            "bbox": tile_bbox(z, x, y),
            "count": int(ids.size if leaf else min(max_features, ids.size)),
            "leaf": leaf,
            "children": [],
        }
        tiles[tid] = entry
        # Parent runs keep the full intersecting set; writer will subsample.
        runs.append((ids, leaf))

        if leaf:
            if z >= max_zoom and ids.size > max_features:
                warnings.append(
                    f"{tid}: {ids.size} features at max-zoom (cap {max_features})"
                )
            return tid

        children: list[str] = []
        for quad in range(4):
            cx = x * 2 + (quad & 1)
            cy = y * 2 + (quad >> 1)
            child_bb = tile_bbox(z + 1, cx, cy)
            child_ids = ids_intersecting(ids, bboxes, child_bb)
            child = build(z + 1, cx, cy, child_ids)
            if child:
                children.append(child)

        if not children:
            # All four children empty despite parent having ids — treat as leaf.
            # Can happen with degenerate bboxes sitting on a boundary.
            entry["leaf"] = True
            entry["count"] = int(ids.size)
            runs[-1] = (ids, True)
            if ids.size > max_features:
                warnings.append(
                    f"{tid}: forced leaf with {ids.size} features (cap {max_features})"
                )
        else:
            entry["children"] = children

        return tid

    root_ids = ids_intersecting(all_ids, bboxes, tile_bbox(rz, rx, ry))
    root_id = build(rz, rx, ry, root_ids)
    if root_id is None:
        raise SystemExit("no features intersect the root tile")

    return root_id, tiles, runs, warnings


# --- Shared write helpers ----------------------------------------------------
#
# Attribute columns are copied into every tile batch alongside geometry.
# Dictionary-encoded columns are cast to their value type so the IPC file
# contains only record batches (no separate dictionary batches), which keeps
# Range reads simple: one byte range → one batch.


def attribute_columns(
    table: pa.Table, geom_index: int
) -> tuple[list[pa.Field], list[pa.ChunkedArray]]:
    """Non-geometry columns, dictionary-decoded so the file has no dictionary batches."""
    fields: list[pa.Field] = []
    columns: list[pa.ChunkedArray] = []

    for i, field in enumerate(table.schema):
        if i == geom_index:
            continue

        column = table.column(i)
        if pa.types.is_dictionary(field.type):
            column = column.cast(field.type.value_type)
            field = pa.field(
                field.name, field.type.value_type, field.nullable, field.metadata
            )

        fields.append(field)
        columns.append(column)

    return fields, columns


def take_array(column: pa.ChunkedArray | pa.Array, indices: pa.Array) -> pa.Array:
    """Gather rows by index and always return a single (non-chunked) Array."""
    taken = column.take(indices)
    if isinstance(taken, pa.ChunkedArray):
        if taken.num_chunks == 1:
            return taken.chunk(0)

        if taken.num_chunks == 0:
            return pa.array([], type=taken.type)

        return pa.concat_arrays(taken.chunks)

    return taken


# --- Writers -----------------------------------------------------------------
#
# Both writers:
#   1. Plan the tree (tiles dict + runs list).
#   2. Build one shared schema with the JSON manifest in schema metadata.
#   3. Write one RecordBatch per run in pre-order so footer batch index ==
#      manifest entry["batch"].
#
# Manifest fields the viewer uses:
#   roots, tiles[id].{z,x,y,batch,bbox,count,leaf,children}, geometryType, …
# Byte offsets are NOT in the manifest — the Arrow IPC footer provides them.


def write_point_file(
    args: argparse.Namespace,
    table: pa.Table,
    geom_index: int,
    geom_name: str,
    log,
) -> int:
    """Morton-sort points, plan the tree, write leaf slices / parent subsamples."""
    lon, lat = extract_lonlat(table.column(geom_index))
    if lon.size == 0:
        raise SystemExit("no points in input")

    log(f"read {lon.size:,} points from {args.input}")

    keys = morton_keys(lon, lat)
    order = np.argsort(keys, kind="stable")
    sorted_keys = keys[order]
    del keys
    root_id, tiles, runs = plan_point_tree(sorted_keys, args.max_points)
    del sorted_keys
    leaves = sum(1 for _, _, leaf in runs if leaf)
    log(f"planned {len(runs):,} tiles ({leaves:,} leaves), root {root_id}")

    if args.geometry_only:
        attr_fields, attr_columns = [], []
    else:
        attr_fields, attr_columns = attribute_columns(table, geom_index)

    manifest = {
        "version": 1,
        "grid": "xyz",
        "crs": "EPSG:4326",
        "geometryField": geom_name,
        "geometryType": "point",
        "maxPointsPerTile": args.max_points,
        "roots": [root_id],
        "tiles": tiles,
    }
    schema = pa.schema(
        [point_field(geom_name), *attr_fields],
        metadata={MANIFEST_KEY: json.dumps(manifest, separators=(",", ":"))},
    )

    rng = np.random.default_rng(args.seed)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    rows_written = 0
    last_report = time.monotonic()

    with pa.OSFile(str(args.out), "wb") as sink, ipc.new_file(sink, schema) as writer:
        for batch_index, (start, end, leaf) in enumerate(runs):
            if leaf:
                # Every point in this cell, in Morton order.
                rows = order[start:end]
            else:
                # Overview: random subsample of the parent's contiguous run.
                picks = rng.choice(end - start, size=args.max_points, replace=False)
                picks.sort()
                rows = order[start + picks]

            arrays = [make_point_array(lon[rows], lat[rows])]
            if attr_columns:
                indices = pa.array(rows, type=pa.int64())
                arrays.extend(take_array(column, indices) for column in attr_columns)

            writer.write_batch(pa.RecordBatch.from_arrays(arrays, schema=schema))
            rows_written += rows.size

            now = time.monotonic()
            if now - last_report >= 5:
                last_report = now
                log(f"wrote {batch_index + 1:,}/{len(runs):,} tiles")

    size_mb = args.out.stat().st_size / 1e6
    log(
        f"wrote {len(runs):,} tiles ({leaves:,} leaves), {rows_written:,} rows, "
        f"{size_mb:,.1f} MB -> {args.out}"
    )

    return 0


def write_polygon_file(
    args: argparse.Namespace,
    table: pa.Table,
    geom_index: int,
    geom_name: str,
    kind: str,
    log,
) -> int:
    """Bbox-intersects tree; leaves write all ids; parents write unique-id subsample."""
    max_zoom = args.max_zoom if args.max_zoom is not None else MAX_ZOOM_POLYGONS
    log(f"computing bboxes for {table.num_rows:,} {kind} features…")
    bboxes = polygon_bboxes(table.column(geom_index))
    log("planning bbox-intersects quadtree…")
    root_id, tiles, runs, warnings = plan_polygon_tree(
        bboxes, args.max_points, max_zoom
    )
    leaves = sum(1 for _, leaf in runs if leaf)
    log(f"planned {len(runs):,} tiles ({leaves:,} leaves), root {root_id}")
    for message in warnings:
        log(f"warning: {message}")

    # One storage type for the whole file (polygon → multipolygon if needed).
    multipoly = as_multipolygon_column(table.column(geom_index), kind)
    if args.geometry_only:
        attr_fields, attr_columns = [], []
    else:
        attr_fields, attr_columns = attribute_columns(table, geom_index)

    geom_out_field = multipolygon_field(geom_name, multipoly.type)
    manifest = {
        "version": 1,
        "grid": "xyz",
        "crs": "EPSG:4326",
        "geometryField": geom_name,
        "geometryType": "multipolygon",
        "maxPointsPerTile": args.max_points,
        "roots": [root_id],
        "tiles": tiles,
    }
    schema = pa.schema(
        [geom_out_field, *attr_fields],
        metadata={MANIFEST_KEY: json.dumps(manifest, separators=(",", ":"))},
    )

    rng = np.random.default_rng(args.seed)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    rows_written = 0
    last_report = time.monotonic()

    with pa.OSFile(str(args.out), "wb") as sink, ipc.new_file(sink, schema) as writer:
        for batch_index, (ids, leaf) in enumerate(runs):
            if leaf:
                rows = ids
            else:
                # Id-aware subsample: unique first, then rng.choice up to cap.
                # Full geometry is written (no simplification in v1).
                unique = np.unique(ids)
                n = min(args.max_points, unique.size)
                if n < unique.size:
                    picks = rng.choice(unique.size, size=n, replace=False)
                    picks.sort()
                    rows = unique[picks]
                else:
                    rows = unique

            indices = pa.array(rows, type=pa.int64())
            arrays = [take_array(multipoly, indices)]
            if attr_columns:
                arrays.extend(take_array(column, indices) for column in attr_columns)

            writer.write_batch(pa.RecordBatch.from_arrays(arrays, schema=schema))
            rows_written += int(rows.size)

            now = time.monotonic()
            if now - last_report >= 5:
                last_report = now
                log(f"wrote {batch_index + 1:,}/{len(runs):,} tiles")

    size_mb = args.out.stat().st_size / 1e6
    log(
        f"wrote {len(runs):,} tiles ({leaves:,} leaves), {rows_written:,} rows, "
        f"{size_mb:,.1f} MB -> {args.out}"
    )

    return 0


# --- CLI ---------------------------------------------------------------------
#
# --max-points caps features per tile (points or polygons; parents subsample
# down to this). --max-zoom defaults by geometry kind; for points the Morton
# depth is fixed at 24 so --max-zoom is ignored there. --geometry-only drops
# attributes. --seed makes parent subsamples reproducible.


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument(
        "--out",
        required=True,
        type=Path,
        help="output Arrow IPC file (e.g. points.tiles.arrow)",
    )
    parser.add_argument(
        "--max-points",
        type=int,
        default=65536,
        help="max features per tile (points or polygons)",
    )
    parser.add_argument(
        "--max-zoom",
        type=int,
        default=None,
        help="deepest zoom (default 24 for points, 14 for polygons)",
    )
    parser.add_argument("--geometry-field", default="geometry")
    parser.add_argument(
        "--geometry-only",
        action="store_true",
        help="write only the geometry column (drop attributes)",
    )
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args(argv)

    if args.max_points < 1:
        raise SystemExit("--max-points must be at least 1")

    if args.max_zoom is not None and args.max_zoom < 0:
        raise SystemExit("--max-zoom must be >= 0")

    if args.out.is_dir():
        raise SystemExit(f"--out must be a file path, but {args.out} is a directory")

    started = time.monotonic()

    def log(message: str) -> None:
        print(
            f"[{time.monotonic() - started:7.1f}s] {message}",
            file=sys.stderr,
            flush=True,
        )

    table = read_table(args.input)
    geom_index = geometry_field_index(table, args.geometry_field)
    geom_field = table.schema.field(geom_index)
    geom_name = geom_field.name
    kind = detect_geometry_kind(geom_field, table.column(geom_index))
    log(f"detected geometry kind={kind}")

    if kind == "point":
        if args.max_zoom is not None and args.max_zoom != MAX_ZOOM_POINTS:
            log(
                f"note: point tiling uses Morton depth {MAX_ZOOM_POINTS}; "
                f"--max-zoom={args.max_zoom} is ignored for points"
            )

        return write_point_file(args, table, geom_index, geom_name, log)

    return write_polygon_file(args, table, geom_index, geom_name, kind, log)


if __name__ == "__main__":
    raise SystemExit(main())
