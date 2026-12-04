import {
  GeoJsonLayer,
  PolygonLayer,
  type GeoJsonLayerProps,
} from '@deck.gl/layers';
import {
  GeoArrowPolygonLayer,
  GeoArrowScatterplotLayer,
} from '@geoarrow/deck.gl-geoarrow';
import type {
  IGeoArrowLayer,
  IGeoArrowSource,
  IGeoJsonLayer,
  IJGISLayer,
  IJGISSource,
  IPolygonLayer,
  IPolygonSource,
} from '@jupytergis/schema';
import type { DataType, RecordBatch } from 'apache-arrow';

import { errorMessage } from '@/src/tools';

import {
  GEOARROW_PROPERTY_SAMPLE_ROWS,
  sampleRowsFromBatches,
} from './geoArrowTiles';
import {
  grammarToDeckAccessors,
  type DeckColor,
  type DeckColorAccessor,
  type DeckNumberAccessor,
} from './grammarToDeckAccessors';

export const DEFAULT_POLYGON_FIELD = 'polygon';
export const DEFAULT_GEOARROW_GEOMETRY_FIELD = 'geometry';

export const JSON_RECORD_SOURCES = new Set(['PolygonSource']);

export const DECK_OVERLAY_LAYER_TYPES = new Set([
  'PolygonLayer',
  'GeoJsonLayer',
  'GeoArrowLayer',
]);

const GEOARROW_POINT_EXTENSIONS = new Set([
  'geoarrow.point',
  'geoarrow.multipoint',
]);

const GEOARROW_POLYGON_EXTENSIONS = new Set([
  'geoarrow.polygon',
  'geoarrow.multipolygon',
]);

type LngLat = [longitude: number, latitude: number];

export type RecordGetter = (record: unknown) => unknown;

export type LogFn = (
  level: 'debug' | 'info' | 'warning' | 'error' | 'critical',
  message: string,
) => void;

export interface IDeckLayerBuildContext {
  jsonRecords: Map<string, unknown[]>;
  geoJsonData: Map<string, unknown>;
  /** Resident GeoArrow tile batches keyed by source id → tile id. */
  arrowTiles: Map<string, Map<string, RecordBatch>>;
  getSource: (id: string) => IJGISSource | undefined;
  getter: (expression: string) => RecordGetter;
  log: LogFn;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MEMBER_PATH = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

/**
 * Reads a property path from a record.
 *
 * `name` and `name.a.b` walk the record. `param => param.a.b` walks from
 * the parameter, which stands for the record. Parentheses around the
 * parameter are optional. Anything else is rejected.
 */
export function compileGetter(expression: string): RecordGetter {
  const keys = propertyKeys(expression.trim());
  if (!keys) {
    throw new Error(`Unsupported getter "${expression.trim()}"`);
  }

  return readProperties(keys);
}

function propertyKeys(expression: string): string[] | null {
  const arrowAt = expression.indexOf('=>');
  if (arrowAt === -1) {
    return MEMBER_PATH.test(expression) ? expression.split('.') : null;
  }

  let parameter = expression.slice(0, arrowAt).trim();
  if (parameter.startsWith('(') && parameter.endsWith(')')) {
    parameter = parameter.slice(1, -1).trim();
  }

  if (!IDENTIFIER.test(parameter)) {
    return null;
  }

  const body = expression.slice(arrowAt + 2).trim();
  if (!body.startsWith(`${parameter}.`) || !MEMBER_PATH.test(body)) {
    return null;
  }

  return body.split('.').slice(1);
}

function elevationAccessor(
  elevation: DeckNumberAccessor | null,
): DeckNumberAccessor | undefined {
  if (elevation === null) {
    return undefined;
  }

  if (typeof elevation === 'number') {
    return elevation;
  }

  return (feature) => {
    const height = elevation(feature);
    return height;
  };
}

function geometryField(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function sourceParameters<T>(
  ctx: IDeckLayerBuildContext,
  sourceId: string | undefined,
): T | undefined {
  if (!sourceId) {
    return undefined;
  }

  return ctx.getSource(sourceId)?.parameters as T | undefined;
}

function readProperties(keys: string[]): RecordGetter {
  return (record) => {
    let value = record;
    for (const key of keys) {
      if (value === null || typeof value !== 'object') {
        return undefined;
      }

      value = (value as Record<string, unknown>)[key];
    }

    return value;
  };
}

export function isRing(value: unknown, minLength = 2): value is unknown[] {
  return Array.isArray(value) && value.length >= minLength;
}

/**
 * Bounding box [minLng, minLat, maxLng, maxLat] for PolygonSource records.
 */
export function computePolygonRecordsExtent(
  records: unknown[] | undefined,
  polygonField?: string,
): number[] | undefined {
  if (!records?.length) {
    return undefined;
  }

  const field = geometryField(polygonField, DEFAULT_POLYGON_FIELD);
  const getPolygon = compileGetter(field);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const record of records) {
    const ring = getPolygon(record);
    if (!isRing(ring, 3)) {
      continue;
    }

    for (const coord of ring) {
      if (
        !Array.isArray(coord) ||
        typeof coord[0] !== 'number' ||
        typeof coord[1] !== 'number'
      ) {
        continue;
      }
      minX = Math.min(minX, coord[0]);
      minY = Math.min(minY, coord[1]);
      maxX = Math.max(maxX, coord[0]);
      maxY = Math.max(maxY, coord[1]);
    }
  }

  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return undefined;
  }

  return [minX, minY, maxX, maxY];
}

export function createPolygonLayer(
  id: string,
  layer: IJGISLayer,
  ctx: IDeckLayerBuildContext,
): PolygonLayer | undefined {
  const parameters = layer.parameters as IPolygonLayer | undefined;
  const records = parameters?.source
    ? ctx.jsonRecords.get(parameters.source)
    : undefined;
  if (!records || records.length === 0) {
    return undefined;
  }

  const sourceParams = sourceParameters<IPolygonSource>(
    ctx,
    parameters?.source,
  );
  const polygonField = geometryField(
    sourceParams?.polygonField,
    DEFAULT_POLYGON_FIELD,
  );
  const getPolygon = ctx.getter(polygonField);
  const polygons = records.filter((record) => isRing(getPolygon(record), 3));
  if (polygons.length === 0) {
    ctx.log(
      'warning',
      `polygon layer "${layer.name ?? id}" has no polygons for ${polygonField}.`,
    );
    return undefined;
  }

  const style = grammarToDeckAccessors(parameters?.symbologyState, polygons);
  const symbologyKey = JSON.stringify(parameters?.symbologyState ?? null);
  const getElevation = elevationAccessor(style.getElevation);

  return new PolygonLayer({
    id,
    data: polygons,
    getPolygon: (record) => getPolygon(record) as LngLat[],
    ...(getElevation !== undefined ? { getElevation } : {}),
    filled: parameters?.filled,
    stroked: parameters?.stroked,
    extruded: parameters?.extruded,
    ...(style.getFillColor !== null
      ? { getFillColor: style.getFillColor }
      : {}),
    ...(style.getLineColor !== null
      ? { getLineColor: style.getLineColor }
      : {}),
    ...(style.getLineWidth !== null
      ? {
          getLineWidth: style.getLineWidth,
          lineWidthUnits: 'pixels' as const,
          lineWidthMinPixels:
            typeof style.getLineWidth === 'number' ? style.getLineWidth : 0,
        }
      : {}),
    opacity: parameters?.opacity,
    visible: layer.visible ?? true,
    pickable: true,
    updateTriggers: {
      getFillColor: symbologyKey,
      getLineColor: symbologyKey,
      getLineWidth: symbologyKey,
      getElevation: symbologyKey,
      getPolygon: polygonField,
    },
  });
}

export function createGeoJsonLayer(
  id: string,
  layer: IJGISLayer,
  ctx: IDeckLayerBuildContext,
): GeoJsonLayer | undefined {
  const parameters = layer.parameters as IGeoJsonLayer | undefined;
  const data = parameters?.source
    ? ctx.geoJsonData.get(parameters.source)
    : undefined;
  if (!data) {
    return undefined;
  }

  const style = grammarToDeckAccessors(parameters?.symbologyState, data);
  const getElevation = elevationAccessor(style.getElevation);
  // deck.gl keeps attribute buffers while `data` is the same object.
  // Accessor functions are not compared, so the grammar string is the trigger.
  const symbologyKey = JSON.stringify(parameters?.symbologyState ?? null);

  return new GeoJsonLayer({
    id,
    data: data as GeoJsonLayerProps['data'],
    filled: parameters?.filled,
    stroked: parameters?.stroked,
    extruded: parameters?.extruded,
    wireframe: parameters?.wireframe,
    ...(style.getFillColor !== null
      ? { getFillColor: style.getFillColor }
      : {}),
    ...(style.getLineColor !== null
      ? { getLineColor: style.getLineColor }
      : {}),
    ...(style.getLineWidth !== null
      ? {
          getLineWidth: style.getLineWidth,
          lineWidthUnits: 'pixels' as const,
          lineWidthMinPixels:
            typeof style.getLineWidth === 'number' ? style.getLineWidth : 0,
        }
      : {}),
    ...(style.getPointRadius !== null
      ? {
          getPointRadius: style.getPointRadius,
          pointRadiusUnits: 'pixels' as const,
        }
      : {}),
    ...(getElevation !== undefined ? { getElevation } : {}),
    opacity: parameters?.opacity,
    visible: layer.visible ?? true,
    pickable: true,
    updateTriggers: {
      getFillColor: symbologyKey,
      getLineColor: symbologyKey,
      getLineWidth: symbologyKey,
      getPointRadius: symbologyKey,
      getElevation: symbologyKey,
    },
  });
}

function geoArrowExtensionName(field: {
  metadata?: Map<string, string>;
}): string | undefined {
  // Extension name lives on the Field, not the DataType.
  return field.metadata?.get('ARROW:extension:name');
}

function isInterleavedFixedSizeList2(type: DataType): boolean {
  const t = type as {
    typeId?: number;
    listSize?: number;
    valueType?: { typeId?: number };
  };
  // FixedSizeList typeId is 16 in apache-arrow; listSize === 2.
  return t.listSize === 2;
}

/**
 * Wrap a grammar (feature) => value accessor for GeoArrowScatterplotLayer,
 * which calls accessors with `{ index, data: { data: RecordBatch } }`.
 */
export function wrapArrowColorAccessor(
  accessor: DeckColorAccessor,
): DeckColor | ((objectInfo: { index: number; data: { data: RecordBatch } }) => DeckColor) {
  if (typeof accessor !== 'function') {
    return accessor;
  }

  return (objectInfo) => {
    const batch = objectInfo.data.data;
    const row = batch.get(objectInfo.index);

    return accessor(row);
  };
}

export function wrapArrowNumberAccessor(
  accessor: DeckNumberAccessor,
): number | ((objectInfo: { index: number; data: { data: RecordBatch } }) => number) {
  if (typeof accessor !== 'function') {
    return accessor;
  }

  return (objectInfo) => {
    const batch = objectInfo.data.data;
    const row = batch.get(objectInfo.index);

    return accessor(row);
  };
}

function normalizeDeckColor(
  color: number[] | undefined,
): DeckColor {
  const [r = 0, g = 122, b = 255, a = 255] = color ?? [];

  return [r, g, b, a];
}

/**
 * GeoArrow points (scatterplot) or polygons (polygon layer) — one layer per
 * resident tile batch. Geometry kind is taken from the column extension name.
 */
export function createGeoArrowLayers(
  id: string,
  layer: IJGISLayer,
  ctx: IDeckLayerBuildContext,
): unknown[] {
  const parameters = layer.parameters as IGeoArrowLayer | undefined;
  const sourceId = parameters?.source;
  if (!sourceId) {
    return [];
  }

  const batches = ctx.arrowTiles.get(sourceId);
  if (!batches || batches.size === 0) {
    return [];
  }

  const sourceParams = sourceParameters<IGeoArrowSource>(ctx, sourceId);
  const geomField =
    sourceParams?.geometryField?.trim() || DEFAULT_GEOARROW_GEOMETRY_FIELD;
  const opacity = parameters?.opacity ?? 1;
  const fallbackRadius = parameters?.radius ?? 5;
  const fallbackFill = normalizeDeckColor(parameters?.fillColor);

  const sample = sampleRowsFromBatches(
    batches.values(),
    GEOARROW_PROPERTY_SAMPLE_ROWS,
  );
  const style = grammarToDeckAccessors(parameters?.symbologyState, sample);
  const symbologyKey = JSON.stringify(parameters?.symbologyState ?? null);

  const getFillColor =
    style.getFillColor !== null
      ? wrapArrowColorAccessor(style.getFillColor)
      : fallbackFill;
  const getRadius =
    style.getPointRadius !== null
      ? wrapArrowNumberAccessor(style.getPointRadius)
      : fallbackRadius;
  const getLineColor =
    style.getLineColor !== null
      ? wrapArrowColorAccessor(style.getLineColor)
      : undefined;

  const created: unknown[] = [];

  for (const [tileId, batch] of batches) {
    const field = batch.schema.fields.find((f) => f.name === geomField);
    if (!field) {
      ctx.log(
        'error',
        `geoarrow layer "${layer.name ?? id}" is missing geometry column "${geomField}".`,
      );
      return [];
    }

    const extension = geoArrowExtensionName(field);
    const vector = batch.getChild(geomField);
    if (!vector) {
      continue;
    }

    const tileKey = tileId.replace(/\//g, '_');

    if (extension && GEOARROW_POINT_EXTENSIONS.has(extension)) {
      if (!isInterleavedFixedSizeList2(field.type)) {
        ctx.log(
          'error',
          `geoarrow layer "${layer.name ?? id}" requires interleaved FixedSizeList[2] geometry (struct {x,y} is not supported).`,
        );
        return [];
      }

      created.push(
        new GeoArrowScatterplotLayer({
          id: `${id}-geoarrow-scatterplot-${tileKey}`,
          data: batch,
          getPosition: vector.data[0],
          getRadius,
          getFillColor,
          radiusUnits: 'pixels',
          opacity,
          visible: layer.visible,
          pickable: true,
          updateTriggers: {
            getFillColor: symbologyKey,
            getRadius: symbologyKey,
          },
        }),
      );
      continue;
    }

    if (extension && GEOARROW_POLYGON_EXTENSIONS.has(extension)) {
      created.push(
        new GeoArrowPolygonLayer({
          id: `${id}-geoarrow-polygon-${tileKey}`,
          data: batch,
          getPolygon: vector.data[0],
          getFillColor,
          ...(getLineColor !== undefined ? { getLineColor } : {}),
          filled: true,
          stroked: true,
          opacity,
          visible: layer.visible,
          pickable: true,
          updateTriggers: {
            getFillColor: symbologyKey,
            getLineColor: symbologyKey,
          },
        }),
      );
      continue;
    }

    ctx.log(
      'error',
      `geoarrow layer "${layer.name ?? id}" supports point/multipoint or polygon/multipolygon (got "${extension ?? 'none'}" on "${geomField}").`,
    );
    return [];
  }

  return created;
}

/**
 * Build deck.gl overlay layers for the given document layer ids.
 * Only Polygon / GeoJson / GeoArrow are produced; other types are skipped.
 */
export function buildDeckOverlayLayers(
  layerIds: string[],
  getLayer: (id: string) => IJGISLayer | undefined,
  ctx: IDeckLayerBuildContext,
): unknown[] {
  const layers: unknown[] = [];

  for (const id of layerIds) {
    const layer = getLayer(id);
    if (!layer) {
      continue;
    }

    switch (layer.type) {
      case 'PolygonLayer': {
        const created = createPolygonLayer(id, layer, ctx);
        if (created) {
          layers.push(created);
        }
        break;
      }
      case 'GeoJsonLayer': {
        const created = createGeoJsonLayer(id, layer, ctx);
        if (created) {
          layers.push(created);
        }
        break;
      }
      case 'GeoArrowLayer': {
        layers.push(...createGeoArrowLayers(id, layer, ctx));
        break;
      }
    }
  }

  return layers;
}

// !TODO this is getting repeated a lot should centralize
export function makeCachedGetter(
  cache: Map<string, RecordGetter>,
  log: LogFn,
  prefix = 'DeckGL',
): (expression: string) => RecordGetter {
  return (expression: string) => {
    const cached = cache.get(expression);
    if (cached) {
      return cached;
    }

    let getter: RecordGetter;
    try {
      const compiled = compileGetter(expression);
      let logged = false;
      getter = (record) => {
        try {
          return compiled(record);
        } catch (error) {
          if (!logged) {
            logged = true;
            log(
              'error',
              `${prefix}: getter "${expression}" failed: ${errorMessage(error)}`,
            );
          }
          return undefined;
        }
      };
    } catch (error) {
      log(
        'error',
        `${prefix}: getter "${expression}" is not a function: ${errorMessage(error)}`,
      );
      getter = () => undefined;
    }

    cache.set(expression, getter);
    return getter;
  };
}
