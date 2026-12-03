#!/usr/bin/env python3
"""Offline GeoArrow XYZ quadtile packer for JupyterGIS.

Packs a point dataset into ONE Arrow IPC file laid out as a Web Mercator XYZ
quadtree:
  - every tile is one record batch, and all batches share one schema
  - leaves hold every point in their cell
  - parents hold a random row subsample of their subtree (at most --max-points)
  - empty children are omitted; the root is the smallest XYZ tile covering the data
  - the spatial manifest is JSON stored in the schema metadata under
    "jupytergis:quadtiles"; byte offsets come from the Arrow file footer

The viewer reads the footer, then fetches one byte range per visible tile.

Requires: pyarrow, numpy

Example:
  python scripts/geoarrow_quadtile.py --input points.arrow --out points.tiles.arrow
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

MERCATOR_MAX_LAT = 85.05112878
GEOARROW_POINT = b"geoarrow.point"
POINT_TYPE = pa.list_(pa.field("xy", pa.float64()), 2)
MANIFEST_KEY = b"jupytergis:quadtiles"
# Points are quantized to tile coordinates at this zoom; it is also the deepest
# zoom a tile can have.
MAX_ZOOM = 24
QUANTIZE_CHUNK = 4_000_000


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
    try:
        return feather.read_table(path)
    except Exception:
        pass

    try:
        return ipc.open_file(pa.memory_map(str(path))).read_all()
    except Exception:
        return ipc.open_stream(pa.memory_map(str(path))).read_all()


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
    if isinstance(combined, pa.ChunkedArray):
        combined = (
            pa.concat_arrays(combined.chunks)
            if combined.num_chunks
            else pa.array([], type=combined.type)
        )

    if isinstance(combined, pa.ExtensionArray):
        combined = combined.storage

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
        "geometry must be FixedSizeList[2]<float> or struct {x,y} / {lon,lat}"
    )


def make_point_array(lon: np.ndarray, lat: np.ndarray) -> pa.Array:
    interleaved = np.empty(lon.size * 2, dtype=np.float64)
    interleaved[0::2] = lon
    interleaved[1::2] = lat
    values = pa.array(interleaved, type=pa.float64())

    return pa.FixedSizeListArray.from_arrays(values, type=POINT_TYPE)


def point_field(name: str) -> pa.Field:
    return pa.field(
        name,
        POINT_TYPE,
        nullable=False,
        metadata={
            b"ARROW:extension:name": GEOARROW_POINT,
            b"ARROW:extension:metadata": b"{}",
        },
    )


def spread_bits(values: np.ndarray) -> np.ndarray:
    """Spread the low 32 bits of each value so they occupy the even bit positions."""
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
    """Morton key of each point's XYZ tile at MAX_ZOOM (x in even bits, y in odd).

    Sorting by this key makes every quadtree tile, at any zoom, a contiguous run.
    """
    n = 1 << MAX_ZOOM
    keys = np.empty(lon.size, dtype=np.uint64)

    for start in range(0, lon.size, QUANTIZE_CHUNK):
        end = min(lon.size, start + QUANTIZE_CHUNK)
        chunk_lon = lon[start:end]
        chunk_lat = np.clip(lat[start:end], -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT)

        x = np.floor((chunk_lon + 180.0) / 360.0 * n)
        sin_y = np.sin(np.radians(chunk_lat))
        y = np.floor((0.5 - np.log((1 + sin_y) / (1 - sin_y)) / (4 * math.pi)) * n)

        # NaN coordinates land in tile 0 rather than poisoning the cast.
        xi = np.clip(np.nan_to_num(x), 0, n - 1).astype(np.uint64)
        yi = np.clip(np.nan_to_num(y), 0, n - 1).astype(np.uint64)
        keys[start:end] = spread_bits(xi) | (spread_bits(yi) << np.uint64(1))

    return keys


def decode_prefix(prefix: int, z: int) -> tuple[int, int]:
    """Tile x/y from the top 2*z bits of a Morton key."""
    x = y = 0
    for bit in range(z):
        x |= ((prefix >> (2 * bit)) & 1) << bit
        y |= ((prefix >> (2 * bit + 1)) & 1) << bit

    return x, y


def root_tile(sorted_keys: np.ndarray) -> tuple[int, int, int, int]:
    """Deepest single tile containing every point: (z, x, y, key prefix)."""
    first = int(sorted_keys[0])
    last = int(sorted_keys[-1])
    z = MAX_ZOOM
    while z > 0 and (first >> (2 * (MAX_ZOOM - z))) != (last >> (2 * (MAX_ZOOM - z))):
        z -= 1

    prefix = first >> (2 * (MAX_ZOOM - z))
    x, y = decode_prefix(prefix, z)

    return z, x, y, prefix


def plan_tree(
    sorted_keys: np.ndarray, max_points: int
) -> tuple[str, dict[str, dict], list[tuple[int, int, bool]]]:
    """Plan the quadtree without touching the data.

    Returns the root id, the manifest tiles, and per record batch (in batch
    order) the [start, end) run of the sorted order it draws from plus whether
    it is a leaf.
    """
    tiles: dict[str, dict] = {}
    runs: list[tuple[int, int, bool]] = []

    def build(z: int, x: int, y: int, prefix: int, start: int, end: int) -> str:
        tid = tile_id(z, x, y)
        size = end - start
        leaf = size <= max_points or z == MAX_ZOOM
        entry = {
            "z": z,
            "x": x,
            "y": y,
            "batch": len(runs),
            "bbox": tile_bbox(z, x, y),
            "count": size if leaf else min(max_points, size),
            "leaf": leaf,
            "children": [],
        }
        tiles[tid] = entry
        runs.append((start, end, leaf))
        if leaf:
            return tid

        # The four children are consecutive runs; find the three inner boundaries.
        shift = 2 * (MAX_ZOOM - z - 1)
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


def take_array(column: pa.ChunkedArray, indices: pa.Array) -> pa.Array:
    taken = column.take(indices)
    if isinstance(taken, pa.ChunkedArray):
        if taken.num_chunks == 1:
            return taken.chunk(0)

        if taken.num_chunks == 0:
            return pa.array([], type=taken.type)

        return pa.concat_arrays(taken.chunks)

    return taken


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument(
        "--out", required=True, type=Path, help="output Arrow IPC file (e.g. points.tiles.arrow)"
    )
    parser.add_argument("--max-points", type=int, default=65536)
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

    if args.out.is_dir():
        raise SystemExit(f"--out must be a file path, but {args.out} is a directory")

    started = time.monotonic()

    def log(message: str) -> None:
        print(f"[{time.monotonic() - started:7.1f}s] {message}", file=sys.stderr, flush=True)

    table = read_table(args.input)
    geom_index = geometry_field_index(table, args.geometry_field)
    geom_name = table.schema.field(geom_index).name
    lon, lat = extract_lonlat(table.column(geom_index))
    if lon.size == 0:
        raise SystemExit("no points in input")

    log(f"read {lon.size:,} points from {args.input}")

    # Pass 1: one sort, then plan every tile as a run of the sorted order.
    keys = morton_keys(lon, lat)
    order = np.argsort(keys, kind="stable")
    sorted_keys = keys[order]
    del keys
    root_id, tiles, runs = plan_tree(sorted_keys, args.max_points)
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
        "maxPointsPerTile": args.max_points,
        "roots": [root_id],
        "tiles": tiles,
    }
    schema = pa.schema(
        [point_field(geom_name), *attr_fields],
        metadata={MANIFEST_KEY: json.dumps(manifest, separators=(",", ":"))},
    )

    # Pass 2: write one record batch per tile, in batch-index order.
    rng = np.random.default_rng(args.seed)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    rows_written = 0
    last_report = time.monotonic()

    with pa.OSFile(str(args.out), "wb") as sink, ipc.new_file(sink, schema) as writer:
        for batch_index, (start, end, leaf) in enumerate(runs):
            if leaf:
                rows = order[start:end]
            else:
                # Parents are a row subsample of their subtree, kept in sorted order.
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


if __name__ == "__main__":
    raise SystemExit(main())
