#!/usr/bin/env python3
"""Offline GeoArrow XYZ feather tiler for JupyterGIS.

Builds a Web Mercator XYZ quadtree of Arrow IPC (feather) tiles:
  - leaves: full schema + __id
  - parents: geometry + __id subsample only
  - omit empty children; roots = minimal XYZ cover of data extent

Requires: pyarrow, numpy

Example:
  python scripts/geoarrow_quadtile.py --input points.arrows --out tiles/points --max-points 65536
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.feather as feather
import pyarrow.ipc as ipc

MERCATOR_MAX_LAT = 85.05112878
GEOARROW_POINT = b"geoarrow.point"
ID_FIELD = "__id"


def clamp_lat(lat: float) -> float:
    return max(-MERCATOR_MAX_LAT, min(MERCATOR_MAX_LAT, lat))


def lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    lat = clamp_lat(lat)
    n = 1 << z
    x = int((lon + 180.0) / 360.0 * n)
    sin_y = math.sin(math.radians(lat))
    y = int((0.5 - math.log((1 + sin_y) / (1 - sin_y)) / (4 * math.pi)) * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_bbox(z: int, x: int, y: int) -> list[float]:
    n = 1 << z
    west = x / n * 360.0 - 180.0
    east = (x + 1) / n * 360.0 - 180.0

    def y_to_lat(ty: float) -> float:
        n_pi = math.pi - 2.0 * math.pi * ty / n
        return math.degrees(math.atan(math.sinh(n_pi)))

    north = y_to_lat(y)
    south = y_to_lat(y + 1)
    return [west, south, east, north]


def tile_id(z: int, x: int, y: int) -> str:
    return f"{z}/{x}/{y}"


def read_table(path: Path) -> pa.Table:
    raw = path.read_bytes()
    try:
        return feather.read_table(path)
    except Exception:
        pass
    try:
        reader = ipc.open_file(pa.py_buffer(raw))
        return reader.read_all()
    except Exception:
        reader = ipc.open_stream(pa.py_buffer(raw))
        return reader.read_all()


def geometry_field_index(table: pa.Table, name: str) -> int:
    names = table.schema.names
    if name in names:
        return names.index(name)
    for i, field in enumerate(table.schema):
        meta = field.metadata or {}
        if meta.get(b"ARROW:extension:name") in (GEOARROW_POINT, b"geoarrow.multipoint"):
            return i
    raise SystemExit(f"geometry column '{name}' not found")


def extract_lonlat(column: pa.ChunkedArray) -> tuple[np.ndarray, np.ndarray]:
    """Return lon/lat float64 arrays from FixedSizeList[2] or struct{x,y}/struct{lon,lat}."""
    combined = column.combine_chunks()
    t = combined.type

    if pa.types.is_fixed_size_list(t) and t.list_size == 2:
        values = combined.values.to_numpy(zero_copy_only=False)
        lon = values[0::2].astype(np.float64, copy=False)
        lat = values[1::2].astype(np.float64, copy=False)
        return lon, lat

    if pa.types.is_struct(t):
        names = [f.name for f in t]
        if "x" in names and "y" in names:
            lon = combined.field("x").to_numpy(zero_copy_only=False).astype(np.float64)
            lat = combined.field("y").to_numpy(zero_copy_only=False).astype(np.float64)
            return lon, lat
        if "lon" in names and "lat" in names:
            lon = combined.field("lon").to_numpy(zero_copy_only=False).astype(np.float64)
            lat = combined.field("lat").to_numpy(zero_copy_only=False).astype(np.float64)
            return lon, lat

    raise SystemExit(
        "geometry must be FixedSizeList[2]<float> or struct {x,y} / {lon,lat}"
    )


def make_point_array(lon: np.ndarray, lat: np.ndarray) -> pa.Array:
    interleaved = np.empty(lon.size * 2, dtype=np.float64)
    interleaved[0::2] = lon
    interleaved[1::2] = lat
    values = pa.array(interleaved, type=pa.float64())
    return pa.FixedSizeListArray.from_arrays(values, 2)


def point_field(name: str) -> pa.Field:
    return pa.field(
        name,
        pa.list_(pa.field("xy", pa.float64()), 2),
        nullable=False,
        metadata={
            b"ARROW:extension:name": GEOARROW_POINT,
            b"ARROW:extension:metadata": b"{}",
        },
    )


def write_leaf(
    out_dir: Path,
    z: int,
    x: int,
    y: int,
    table: pa.Table,
    indices: np.ndarray,
    geom_name: str,
    ids: np.ndarray,
) -> dict:
    subset = table.take(pa.array(indices))
    id_col = pa.array(ids[indices], type=pa.uint64())
    # Replace geometry with interleaved geoarrow.point
    lon, lat = extract_lonlat(subset.column(geom_name))
    geom = make_point_array(lon, lat)

    arrays = []
    fields = []
    for i, field in enumerate(subset.schema):
        if field.name == geom_name:
            fields.append(point_field(geom_name))
            arrays.append(geom)
        else:
            fields.append(field)
            arrays.append(subset.column(i))
    fields.append(pa.field(ID_FIELD, pa.uint64(), nullable=False))
    arrays.append(id_col)

    out = pa.Table.from_arrays(arrays, schema=pa.schema(fields))
    rel = f"{z}/{x}/{y}.feather"
    path = out_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    feather.write_feather(out, path, compression="uncompressed")
    return {
        "z": z,
        "x": x,
        "y": y,
        "path": rel,
        "bbox": tile_bbox(z, x, y),
        "count": len(indices),
        "leaf": True,
        "children": [],
    }


def write_parent(
    out_dir: Path,
    z: int,
    x: int,
    y: int,
    lon: np.ndarray,
    lat: np.ndarray,
    ids: np.ndarray,
    geom_name: str,
    sample_n: int,
) -> dict:
    n = lon.size
    if n > sample_n:
        pick = np.array(random.sample(range(n), sample_n), dtype=np.int64)
        lon = lon[pick]
        lat = lat[pick]
        ids = ids[pick]

    geom = make_point_array(lon, lat)
    out = pa.table(
        {
            geom_name: geom,
            ID_FIELD: pa.array(ids, type=pa.uint64()),
        },
        schema=pa.schema(
            [
                point_field(geom_name),
                pa.field(ID_FIELD, pa.uint64(), nullable=False),
            ]
        ),
    )
    rel = f"{z}/{x}/{y}.feather"
    path = out_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    feather.write_feather(out, path, compression="uncompressed")
    return {
        "z": z,
        "x": x,
        "y": y,
        "path": rel,
        "bbox": tile_bbox(z, x, y),
        "count": int(lon.size),
        "leaf": False,
        "children": [],
    }


def covering_tiles(z: int, west: float, south: float, east: float, north: float):
    x0, y1 = lonlat_to_tile(west, south, z)
    x1, y0 = lonlat_to_tile(east, north, z)
    if x0 > x1:
        x0, x1 = x1, x0
    if y0 > y1:
        y0, y1 = y1, y0
    return [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]


def minimal_roots(west: float, south: float, east: float, north: float):
    z = 0
    tiles = covering_tiles(z, west, south, east, north)
    while z < 22:
        nxt = covering_tiles(z + 1, west, south, east, north)
        if len(tiles) == 1 and len(nxt) == 1:
            z += 1
            tiles = nxt
            continue
        break
    return tiles


def partition_indices(
    lon: np.ndarray,
    lat: np.ndarray,
    indices: np.ndarray,
    z: int,
    x: int,
    y: int,
) -> dict[tuple[int, int], np.ndarray]:
    """Split indices into the four child tiles at z+1."""
    buckets: dict[tuple[int, int], list[int]] = {
        (x * 2, y * 2): [],
        (x * 2 + 1, y * 2): [],
        (x * 2, y * 2 + 1): [],
        (x * 2 + 1, y * 2 + 1): [],
    }
    cz = z + 1
    for idx in indices:
        cx, cy = lonlat_to_tile(float(lon[idx]), float(lat[idx]), cz)
        # Clamp into this parent's children (numerical edge cases)
        cx = min(max(cx, x * 2), x * 2 + 1)
        cy = min(max(cy, y * 2), y * 2 + 1)
        buckets[(cx, cy)].append(int(idx))
    return {k: np.array(v, dtype=np.int64) for k, v in buckets.items() if v}


def build_leaves(
    out_dir: Path,
    table: pa.Table,
    lon: np.ndarray,
    lat: np.ndarray,
    ids: np.ndarray,
    geom_name: str,
    max_points: int,
    z: int,
    x: int,
    y: int,
    indices: np.ndarray,
    tiles: dict[str, dict],
) -> str | None:
    if indices.size == 0:
        return None

    tid = tile_id(z, x, y)
    if indices.size <= max_points:
        tiles[tid] = write_leaf(
            out_dir, z, x, y, table, indices, geom_name, ids
        )
        return tid

    children = []
    for (cx, cy), child_idx in partition_indices(lon, lat, indices, z, x, y).items():
        child_id = build_leaves(
            out_dir,
            table,
            lon,
            lat,
            ids,
            geom_name,
            max_points,
            z + 1,
            cx,
            cy,
            child_idx,
            tiles,
        )
        if child_id:
            children.append(child_id)

    if not children:
        return None

    # Placeholder parent; filled in pass 2
    tiles[tid] = {
        "z": z,
        "x": x,
        "y": y,
        "path": f"{z}/{x}/{y}.feather",
        "bbox": tile_bbox(z, x, y),
        "count": 0,
        "leaf": False,
        "children": children,
    }
    return tid


def reservoir_from_leaves(
    out_dir: Path,
    tiles: dict[str, dict],
    node_id: str,
    geom_name: str,
    max_points: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Reservoir-sample lon/lat/id from descendant leaves (bounded RAM)."""
    node = tiles[node_id]
    if node["leaf"]:
        table = feather.read_table(out_dir / node["path"])
        lon, lat = extract_lonlat(table.column(geom_name))
        ids = table.column(ID_FIELD).to_numpy(zero_copy_only=False).astype(np.uint64)
        return lon, lat, ids

    sample_lon: list[float] = []
    sample_lat: list[float] = []
    sample_ids: list[int] = []
    seen = 0

    def consider(lon_a, lat_a, ids_a):
        nonlocal seen
        for i in range(lon_a.size):
            seen += 1
            if len(sample_lon) < max_points:
                sample_lon.append(float(lon_a[i]))
                sample_lat.append(float(lat_a[i]))
                sample_ids.append(int(ids_a[i]))
            else:
                j = random.randint(0, seen - 1)
                if j < max_points:
                    sample_lon[j] = float(lon_a[i])
                    sample_lat[j] = float(lat_a[i])
                    sample_ids[j] = int(ids_a[i])

    stack = list(node["children"])
    while stack:
        cid = stack.pop()
        child = tiles[cid]
        if child["leaf"]:
            table = feather.read_table(out_dir / child["path"])
            lon, lat = extract_lonlat(table.column(geom_name))
            ids = table.column(ID_FIELD).to_numpy(zero_copy_only=False).astype(np.uint64)
            consider(lon, lat, ids)
        else:
            stack.extend(child["children"])

    return (
        np.array(sample_lon, dtype=np.float64),
        np.array(sample_lat, dtype=np.float64),
        np.array(sample_ids, dtype=np.uint64),
    )


def fill_parents(
    out_dir: Path,
    tiles: dict[str, dict],
    node_id: str,
    geom_name: str,
    max_points: int,
) -> None:
    node = tiles[node_id]
    if node["leaf"]:
        return
    for child_id in node["children"]:
        fill_parents(out_dir, tiles, child_id, geom_name, max_points)

    lon, lat, ids = reservoir_from_leaves(
        out_dir, tiles, node_id, geom_name, max_points
    )
    written = write_parent(
        out_dir,
        node["z"],
        node["x"],
        node["y"],
        lon,
        lat,
        ids,
        geom_name,
        max_points,
    )
    written["children"] = node["children"]
    tiles[node_id] = written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--max-points", type=int, default=65536)
    parser.add_argument("--geometry-field", default="geometry")
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args(argv)

    random.seed(args.seed)
    table = read_table(args.input)
    geom_i = geometry_field_index(table, args.geometry_field)
    geom_name = table.schema.field(geom_i).name
    lon, lat = extract_lonlat(table.column(geom_i))
    n = lon.size
    if n == 0:
        raise SystemExit("no points in input")

    ids = np.arange(n, dtype=np.uint64)
    west, east = float(lon.min()), float(lon.max())
    south, north = float(lat.min()), float(lat.max())
    # pad degenerate extent
    if west == east:
        west -= 1e-6
        east += 1e-6
    if south == north:
        south -= 1e-6
        north += 1e-6

    roots = minimal_roots(west, south, east, north)
    args.out.mkdir(parents=True, exist_ok=True)
    tiles: dict[str, dict] = {}
    root_ids: list[str] = []

    # Assign each point to a root tile, then recurse
    root_buckets: dict[tuple[int, int, int], list[int]] = {r: [] for r in roots}
    for i in range(n):
        # find which root contains the point
        placed = False
        for z, x, y in roots:
            tx, ty = lonlat_to_tile(float(lon[i]), float(lat[i]), z)
            if (tx, ty) == (x, y):
                root_buckets[(z, x, y)].append(i)
                placed = True
                break
        if not placed:
            # fallback: first root (numerical edge)
            z, x, y = roots[0]
            root_buckets[(z, x, y)].append(i)

    for (z, x, y), idxs in root_buckets.items():
        if not idxs:
            continue
        rid = build_leaves(
            args.out,
            table,
            lon,
            lat,
            ids,
            geom_name,
            args.max_points,
            z,
            x,
            y,
            np.array(idxs, dtype=np.int64),
            tiles,
        )
        if rid:
            root_ids.append(rid)

    for rid in root_ids:
        fill_parents(args.out, tiles, rid, geom_name, args.max_points)

    manifest = {
        "version": 1,
        "grid": "xyz",
        "crs": "EPSG:4326",
        "geometryField": geom_name,
        "maxPointsPerTile": args.max_points,
        "roots": root_ids,
        "tiles": tiles,
    }
    (args.out / "manifest.json").write_text(json.dumps(manifest))
    print(
        f"wrote {len(tiles)} tiles ({sum(1 for t in tiles.values() if t['leaf'])} leaves) "
        f"→ {args.out}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
