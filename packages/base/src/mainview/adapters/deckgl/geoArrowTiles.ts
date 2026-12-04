import type { RecordBatch } from 'apache-arrow';

/** GeoArrow XYZ tile manifest parse + viewport selection. */

export const GEOARROW_MAX_RESIDENT_POINTS = 10_000_000;
export const GEOARROW_REFINE_BIAS = 1;
/** Max rows to sample for symbology attribute domains / classification. */
export const GEOARROW_PROPERTY_SAMPLE_ROWS = 50_000;
/** Arrow schema metadata key holding the JSON tile manifest. */
export const GEOARROW_TILES_METADATA_KEY = 'jupytergis:quadtiles';

/** Minimal file interface used when sampling attribute domains via Range. */
export interface IGeoArrowBatchSource {
  numRecordBatches: number;
  readBatch(index: number, signal: AbortSignal): Promise<RecordBatch>;
}

export type BBox = [west: number, south: number, east: number, north: number];

export interface IGeoArrowTileEntry {
  z: number;
  x: number;
  y: number;
  /** Index of this tile's record batch in the Arrow IPC file. */
  batch: number;
  bbox: BBox;
  /** Rows in this tile's record batch (not subtree population). */
  count: number;
  leaf: boolean;
  children: string[];
}

export type GeoArrowTileGeometryType = 'point' | 'multipolygon';

export interface IGeoArrowTileManifest {
  version: number;
  grid: string;
  crs: string;
  geometryField: string;
  /** Output geometry kind; omitted/legacy manifests default to point. */
  geometryType?: GeoArrowTileGeometryType;
  maxPointsPerTile: number;
  roots: string[];
  tiles: Record<string, IGeoArrowTileEntry>;
}

function asNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid GeoArrow manifest ${label}`);
  }

  return value;
}

function asBBox(value: unknown): BBox {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new Error('Invalid GeoArrow manifest bbox');
  }

  return [
    asNumber(value[0], 'bbox[0]'),
    asNumber(value[1], 'bbox[1]'),
    asNumber(value[2], 'bbox[2]'),
    asNumber(value[3], 'bbox[3]'),
  ];
}

export function parseGeoArrowManifest(value: unknown): IGeoArrowTileManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('GeoArrow manifest must be an object');
  }

  const raw = value as Record<string, unknown>;
  if (!raw.tiles || typeof raw.tiles !== 'object') {
    throw new Error('GeoArrow manifest missing tiles');
  }

  const roots = Array.isArray(raw.roots)
    ? raw.roots.map((id) => {
        if (typeof id !== 'string') {
          throw new Error('GeoArrow manifest roots must be strings');
        }

        return id;
      })
    : [];

  if (roots.length === 0) {
    throw new Error('GeoArrow manifest has no roots');
  }

  const tiles: Record<string, IGeoArrowTileEntry> = {};
  for (const [id, entry] of Object.entries(
    raw.tiles as Record<string, unknown>,
  )) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid tile entry ${id}`);
    }

    const e = entry as Record<string, unknown>;
    const children = Array.isArray(e.children)
      ? e.children.map((c) => {
          if (typeof c !== 'string') {
            throw new Error(`Invalid children on tile ${id}`);
          }

          return c;
        })
      : [];

    const batch = asNumber(e.batch, `${id}.batch`);
    if (!Number.isInteger(batch) || batch < 0) {
      throw new Error(`Invalid GeoArrow manifest ${id}.batch`);
    }

    tiles[id] = {
      z: asNumber(e.z, `${id}.z`),
      x: asNumber(e.x, `${id}.x`),
      y: asNumber(e.y, `${id}.y`),
      batch,
      bbox: asBBox(e.bbox),
      count: asNumber(e.count, `${id}.count`),
      leaf: Boolean(e.leaf),
      children,
    };
  }

  for (const root of roots) {
    if (!tiles[root]) {
      throw new Error(`GeoArrow manifest root "${root}" missing from tiles`);
    }
  }

  const geometryType = parseGeometryType(raw.geometryType);

  return {
    version: asNumber(raw.version ?? 1, 'version'),
    grid: typeof raw.grid === 'string' ? raw.grid : 'xyz',
    crs: typeof raw.crs === 'string' ? raw.crs : 'EPSG:4326',
    geometryField:
      typeof raw.geometryField === 'string' ? raw.geometryField : 'geometry',
    geometryType,
    maxPointsPerTile: asNumber(raw.maxPointsPerTile ?? 65536, 'maxPointsPerTile'),
    roots,
    tiles,
  };
}

function parseGeometryType(value: unknown): GeoArrowTileGeometryType {
  if (value === undefined || value === null) {
    return 'point';
  }

  if (value === 'point' || value === 'multipolygon') {
    return value;
  }

  throw new Error(
    `Invalid GeoArrow manifest geometryType (expected "point" or "multipolygon")`,
  );
}

export function bboxesIntersect(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/**
 * Select tiles for the viewport: refine when mapZoom >= tile.z + bias and the
 * 10M row budget allows; never select a parent together with descendants.
 */
export function selectGeoArrowTiles(
  manifest: IGeoArrowTileManifest,
  view: BBox,
  mapZoom: number,
  maxPoints: number = GEOARROW_MAX_RESIDENT_POINTS,
  refineBias: number = GEOARROW_REFINE_BIAS,
): IGeoArrowTileEntry[] {
  const selected: IGeoArrowTileEntry[] = [];
  let used = 0;

  const visit = (id: string): void => {
    const tile = manifest.tiles[id];
    if (!tile || !bboxesIntersect(tile.bbox, view)) {
      return;
    }

    const canRefine =
      !tile.leaf &&
      tile.children.length > 0 &&
      mapZoom >= tile.z + refineBias;

    if (canRefine) {
      const childCounts = tile.children.reduce((sum, childId) => {
        const child = manifest.tiles[childId];
        return sum + (child?.count ?? 0);
      }, 0);

      if (used + childCounts <= maxPoints) {
        for (const childId of tile.children) {
          visit(childId);
        }

        return;
      }
    }

    if (used + tile.count <= maxPoints) {
      selected.push(tile);
      used += tile.count;
    }
  };

  for (const root of manifest.roots) {
    visit(root);
  }

  return selected;
}

/**
 * Sample non-geometry attribute domains from the start of a quadtiled Arrow file.
 * Walks batches from index 0 (root overview first) up to `maxRows` rows.
 */
export async function sampleGeoArrowProperties(
  file: IGeoArrowBatchSource,
  options: {
    geometryField?: string;
    maxRows?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Record<string, Set<unknown>>> {
  const geometryField = options.geometryField?.trim() || 'geometry';
  const maxRows = options.maxRows ?? GEOARROW_PROPERTY_SAMPLE_ROWS;
  const signal = options.signal ?? new AbortController().signal;
  const result: Record<string, Set<unknown>> = {};
  let sampled = 0;

  for (
    let batchIndex = 0;
    batchIndex < file.numRecordBatches && sampled < maxRows;
    batchIndex++
  ) {
    const batch = await file.readBatch(batchIndex, signal);
    const fieldNames = batch.schema.fields
      .map((field) => field.name)
      .filter((name) => name !== geometryField);

    for (const name of fieldNames) {
      if (!result[name]) {
        result[name] = new Set();
      }
    }

    const remaining = maxRows - sampled;
    const rows = Math.min(batch.numRows, remaining);
    for (let i = 0; i < rows; i++) {
      const row = batch.get(i) as Record<string, unknown> | null;
      if (!row) {
        continue;
      }

      for (const name of fieldNames) {
        const value = row[name];
        if (
          value === null ||
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          result[name].add(value);
        } else if (typeof value === 'bigint') {
          result[name].add(Number(value));
        }
      }
    }

    sampled += rows;
  }

  return result;
}

/**
 * Collect plain row objects from resident tile batches for grammar classification.
 */
export function sampleRowsFromBatches(
  batches: Iterable<RecordBatch>,
  maxRows: number = GEOARROW_PROPERTY_SAMPLE_ROWS,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];

  for (const batch of batches) {
    for (let i = 0; i < batch.numRows && rows.length < maxRows; i++) {
      const row = batch.get(i);
      if (!row) {
        continue;
      }

      if (typeof (row as { toJSON?: () => unknown }).toJSON === 'function') {
        rows.push(
          (row as { toJSON: () => Record<string, unknown> }).toJSON() ?? {},
        );
      } else {
        rows.push(row as Record<string, unknown>);
      }
    }

    if (rows.length >= maxRows) {
      break;
    }
  }

  return rows;
}

/**
 * Flatten an Arrow StructRow (or plain object) into identify-panel props.
 * Geometry FixedSizeList[2] / [lng, lat] arrays become a "[lng, lat]" string so
 * FeatureAttributeList can render them.
 */
export function arrowRowToIdentifyProps(
  row: unknown,
): Record<string, string | number | boolean | null> {
  const props: Record<string, string | number | boolean | null> = {};
  if (row === null || row === undefined) {
    return props;
  }

  const entries =
    typeof row === 'object' &&
    row !== null &&
    typeof (row as { toJSON?: () => unknown }).toJSON === 'function'
      ? Object.entries(
          (row as { toJSON: () => Record<string, unknown> }).toJSON() ?? {},
        )
      : Object.entries(row as Record<string, unknown>);

  for (const [key, value] of entries) {
    props[key] = coerceIdentifyValue(value);
  }

  return props;
}

function coerceIdentifyValue(
  value: unknown,
): string | number | boolean | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  // Interleaved point: FixedSizeList[2] / number[] / TypedArray-like
  const point = asLngLat(value);
  if (point) {
    return `[${point[0]}, ${point[1]}]`;
  }

  if (typeof value === 'bigint') {
    return Number(value);
  }

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  return String(value);
}

function asLngLat(value: unknown): [number, number] | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const lng = Number(value[0]);
    const lat = Number(value[1]);
    if (Number.isFinite(lng) && Number.isFinite(lat)) {
      return [lng, lat];
    }
  }

  if (
    value &&
    typeof value === 'object' &&
    'length' in value &&
    typeof (value as { length: unknown }).length === 'number' &&
    (value as { length: number }).length >= 2 &&
    typeof (value as { [i: number]: unknown })[0] === 'number'
  ) {
    const lng = Number((value as { [i: number]: number })[0]);
    const lat = Number((value as { [i: number]: number })[1]);
    if (Number.isFinite(lng) && Number.isFinite(lat)) {
      return [lng, lat];
    }
  }

  return undefined;
}
