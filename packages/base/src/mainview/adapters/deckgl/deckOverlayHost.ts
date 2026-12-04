import { MapLibreOverlay } from '@deck.gl/maplibre';
import type {
  IGeoArrowSource,
  IJGISSource,
  IJupyterGISModel,
  IPolygonSource,
  IGeoJSONSource,
} from '@jupytergis/schema';
import { PathExt } from '@jupyterlab/coreutils';
import type { RecordBatch } from 'apache-arrow';
import type { Map as MlMap } from 'maplibre-gl';

import { errorMessage, fetchWithProxies } from '@/src/tools';

import {
  buildDeckOverlayLayers,
  DECK_OVERLAY_LAYER_TYPES,
  JSON_RECORD_SOURCES,
  makeCachedGetter,
  type LogFn,
  type RecordGetter,
} from './createDeckLayers';
import { GeoArrowRangeFile } from './geoArrowRangeFile';
import {
  GEOARROW_MAX_RESIDENT_POINTS,
  parseGeoArrowManifest,
  selectGeoArrowTiles,
  type BBox,
  type IGeoArrowTileEntry,
  type IGeoArrowTileManifest,
} from './geoArrowTiles';

interface IGeoArrowSourceState {
  file: GeoArrowRangeFile;
  manifest: IGeoArrowTileManifest;
  /** Decoded resident tiles (tile id → batch). */
  tiles: Map<string, RecordBatch>;
  /** Touch order for LRU eviction. */
  lru: string[];
  residentPoints: number;
}

/**
 * Hosts a MapLibreOverlay and builds Polygon/GeoJson/GeoArrow deck layers for
 * the MapLibre adapter.
 */
export class DeckOverlayHost {
  constructor(model: IJupyterGISModel, log: LogFn) {
    this._model = model;
    this._log = log;
    this._getter = makeCachedGetter(this._getters, log, 'MapLibreDeck');
  }

  attach(map: MlMap): void {
    this._overlay = new MapLibreOverlay({
      interleaved: false,
      layers: [],
    });
    map.addControl(this._overlay);
  }

  detach(map?: MlMap): void {
    if (this._overlay) {
      if (map) {
        try {
          map.removeControl(this._overlay);
        } catch {
          this._overlay.finalize();
        }
      } else {
        this._overlay.finalize();
      }
    }
    this._overlay = undefined;
    this._layerIds = [];
  }

  isDeckLayerType(type: string): boolean {
    return DECK_OVERLAY_LAYER_TYPES.has(type);
  }

  async ensureSource(id: string, source: IJGISSource): Promise<boolean> {
    if (JSON_RECORD_SOURCES.has(source.type)) {
      if (this._jsonRecords.has(id)) {
        return true;
      }

      const label = 'polygon';
      const data = await this._loadJsonPayload(
        id,
        source,
        source.parameters as IPolygonSource | undefined,
        label,
      );
      if (!data) {
        return false;
      }

      this._jsonRecords.set(
        id,
        this._asJsonRecordArray(data, source.name ?? id, label),
      );
      return true;
    }

    if (source.type === 'GeoJSONSource') {
      if (this._geoJsonData.has(id)) {
        return true;
      }

      const data = await this._loadJsonPayload(
        id,
        source,
        source.parameters as IGeoJSONSource | undefined,
        'geojson',
      );
      if (!data) {
        return false;
      }

      this._geoJsonData.set(id, data);
      return true;
    }

    if (source.type === 'GeoArrowSource') {
      if (this._arrowSources.has(id)) {
        return true;
      }

      const state = await this._loadArrowSource(
        id,
        source,
        source.parameters as IGeoArrowSource | undefined,
      );
      if (!state) {
        return false;
      }

      this._arrowSources.set(id, state);
      this._arrowTiles.set(id, state.tiles);

      return true;
    }

    return false;
  }

  /** Prefer already-loaded GeoJSON (e.g. MapLibre native source cache). */
  setGeoJsonData(id: string, data: unknown): void {
    this._geoJsonData.set(id, data);
  }

  /** Loaded JSON-record payloads for PolygonSource (and similar). */
  getJsonRecords(id: string): unknown[] | undefined {
    return this._jsonRecords.get(id);
  }

  removeSource(id: string): void {
    this._jsonRecords.delete(id);
    this._geoJsonData.delete(id);
    this._arrowSources.delete(id);
    this._arrowTiles.delete(id);
  }

  /**
   * Refresh resident GeoArrow tiles for the current map viewport.
   * Call from MapLibre `moveend` (and after ensureSource).
   */
  async setViewport(bounds: BBox, zoom: number): Promise<void> {
    this._viewBounds = bounds;
    this._viewZoom = zoom;
    const generation = ++this._viewportGeneration;
    this._fetchAbort?.abort();
    this._fetchAbort = new AbortController();
    const signal = this._fetchAbort.signal;

    const tasks: Promise<void>[] = [];
    for (const [id, state] of this._arrowSources) {
      tasks.push(this._refreshArrowViewport(id, state, generation, signal));
    }
    await Promise.all(tasks);

    if (generation === this._viewportGeneration) {
      this.syncLayers(this._layerIds);
    }
  }

  syncLayers(layerIds: string[]): void {
    if (!this._overlay) {
      return;
    }

    this._layerIds = layerIds.filter((id) => {
      const layer = this._model.getLayer(id);
      return layer && this.isDeckLayerType(layer.type);
    });

    const ctx = {
      jsonRecords: this._jsonRecords,
      geoJsonData: this._geoJsonData,
      arrowTiles: this._arrowTiles,
      getSource: (id: string) => this._model.getSource(id),
      getter: this._getter,
      log: this._log,
    };

    const layers = buildDeckOverlayLayers(
      this._layerIds,
      (id) => this._model.getLayer(id),
      ctx,
    );

    this._overlay.setProps({ layers: layers as any });
  }

  /**
   * Pick the top deck object under the screen point.
   * When `layerIdPrefix` is set, only accept hits whose deck layer id starts
   * with that prefix (e.g. `${documentLayerId}-`).
   */
  pickObject(
    x: number,
    y: number,
    radius = 5,
    layerIdPrefix?: string,//s
  ): {
    object: unknown;
    coordinate?: number[] | null;
    layerId?: string;
  } | null {
    if (!this._overlay) {
      return null;
    }

    const info = this._overlay.pickObject({ x, y, radius });
    if (!info || info.object === undefined || info.object === null) {
      return null;
    }

    const deckLayerId = info.layer?.id;
    if (
      layerIdPrefix &&
      !(typeof deckLayerId === 'string' && deckLayerId.startsWith(layerIdPrefix))
    ) {
      return null;
    }

    return {
      object: info.object,
      coordinate: info.coordinate ?? null,
      layerId: deckLayerId,
    };
  }

  private async _loadJsonPayload(
    id: string,
    source: IJGISSource,
    parameters: { path?: string | null; data?: unknown } | undefined,
    label: string,
  ): Promise<unknown> {
    if (parameters?.data !== undefined && parameters?.data !== null) {
      if (!Array.isArray(parameters.data) || parameters.data.length > 0) {
        return parameters.data;
      }
    }

    if (!parameters?.path) {
      this._log(
        'error',
        `MapLibreDeck: ${label} source "${source.name ?? id}" has no data or path.`,
      );
      return undefined;
    }

    const path = parameters.path;
    let data: unknown;
    try {
      if (path.startsWith('http://') || path.startsWith('https://')) {
        data = await fetchWithProxies(path, this._model, async (response) =>
          response.json(),
        );
      } else {
        data = await this._readLocalJson(path);
      }

      if (typeof data === 'string') {
        data = JSON.parse(data) as unknown;
      }
    } catch (error) {
      this._log(
        'error',
        `MapLibreDeck: ${label} source "${source.name ?? id}" could not be loaded: ${errorMessage(error)}`,
      );
      return undefined;
    }

    if (!data) {
      this._log(
        'error',
        `MapLibreDeck: ${label} source "${source.name ?? id}" could not be loaded.`,
      );
      return undefined;
    }

    return data;
  }

  private async _readLocalJson(path: string): Promise<unknown> {
    if (!this._model.contentsManager || !this._model.filePath) {
      throw new Error('ContentsManager or filePath is not initialized.');
    }

    const absolutePath = PathExt.resolve(
      PathExt.dirname(this._model.filePath),
      path,
    );
    const file = await this._model.contentsManager.get(absolutePath, {
      content: true,
    });
    if (!file.content) {
      throw new Error(`File at ${absolutePath} is empty or inaccessible.`);
    }

    switch (file.format) {
      case 'json':
        return file.content;
      case 'text':
        return JSON.parse(file.content) as unknown;
      case 'base64':
        return JSON.parse(atob(file.content)) as unknown;
      default:
        throw new Error(`Invalid deck source file format: ${file.format}.`);
    }
  }

  private _asJsonRecordArray(
    data: unknown,
    sourceName: string,
    label: string,
  ): unknown[] {
    if (!Array.isArray(data)) {
      this._log(
        'warning',
        `MapLibreDeck: ${label} source "${sourceName}" is not a JSON array.`,
      );
      return [];
    }
    return data;
  }

  private async _loadArrowSource(
    id: string,
    source: IJGISSource,
    parameters: IGeoArrowSource | undefined,
  ): Promise<IGeoArrowSourceState | undefined> {
    const path = parameters?.path?.trim();
    if (!path) {
      this._log(
        'error',
        `MapLibreDeck: geoarrow source "${source.name ?? id}" has no path.`,
      );
      return undefined;
    }

    if (path.startsWith('http://') || path.startsWith('https://')) {
      this._log(
        'error',
        `MapLibreDeck: geoarrow source "${source.name ?? id}" must be a local Contents path to a .arrow file (got URL).`,
      );
      return undefined;
    }

    if (!this._model.contentsManager) {
      this._log(
        'error',
        `MapLibreDeck: geoarrow source "${source.name ?? id}" needs ContentsManager.`,
      );
      return undefined;
    }

    try {
      const absolutePath = this._resolvePath(path);
      const url = await this._model.contentsManager.getDownloadUrl(absolutePath);
      const file = await GeoArrowRangeFile.open(url);
      const manifestJson = file.manifestJson;
      if (!manifestJson) {
        throw new Error(
          'file is missing jupytergis:quadtiles schema metadata (not a quadtiled GeoArrow file)',
        );
      }

      const manifest = parseGeoArrowManifest(JSON.parse(manifestJson));

      return {
        file,
        manifest,
        tiles: new Map(),
        lru: [],
        residentPoints: 0,
      };
    } catch (error) {
      this._log(
        'error',
        `MapLibreDeck: geoarrow source "${source.name ?? id}" could not open quadtiled file: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private async _refreshArrowViewport(
    id: string,
    state: IGeoArrowSourceState,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this._viewBounds) {
      return;
    }

    const wanted = selectGeoArrowTiles(
      state.manifest,
      this._viewBounds,
      this._viewZoom,
    );
    const wantedIds = new Set(wanted.map((t) => tileKey(t)));

    for (const tileId of [...state.tiles.keys()]) {
      if (!wantedIds.has(tileId)) {
        this._evictTile(state, tileId);
      }
    }

    const missing = wanted.filter((t) => !state.tiles.has(tileKey(t)));
    await Promise.all(
      missing.map((tile) => this._fetchTile(state, tile, signal)),
    );

    if (generation !== this._viewportGeneration || signal.aborted) {
      return;
    }

    this._arrowTiles.set(id, state.tiles);
  }

  private async _fetchTile(
    state: IGeoArrowSourceState,
    tile: IGeoArrowTileEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const id = tileKey(tile);
    if (state.tiles.has(id)) {
      this._touch(state, id);
      return;
    }

    try {
      const batch = await state.file.readBatch(tile.batch, signal);
      if (signal.aborted) {
        return;
      }

      this._ensureBudget(state, tile.count);
      state.tiles.set(id, batch);
      state.residentPoints += tile.count;
      this._touch(state, id);
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      this._log(
        'warning',
        `MapLibreDeck: failed to load geoarrow tile ${id}: ${errorMessage(error)}`,
      );
    }
  }

  private _ensureBudget(state: IGeoArrowSourceState, incoming: number): void {
    while (
      state.lru.length > 0 &&
      state.residentPoints + incoming > GEOARROW_MAX_RESIDENT_POINTS
    ) {
      const oldest = state.lru[0];
      this._evictTile(state, oldest);
    }
  }

  private _evictTile(state: IGeoArrowSourceState, tileId: string): void {
    const batch = state.tiles.get(tileId);
    if (!batch) {
      state.lru = state.lru.filter((id) => id !== tileId);
      return;
    }

    state.tiles.delete(tileId);
    state.residentPoints = Math.max(0, state.residentPoints - batch.numRows);
    state.lru = state.lru.filter((id) => id !== tileId);
  }

  private _touch(state: IGeoArrowSourceState, tileId: string): void {
    state.lru = state.lru.filter((id) => id !== tileId);
    state.lru.push(tileId);
  }

  private _resolvePath(path: string): string {
    if (!this._model.contentsManager || !this._model.filePath) {
      throw new Error('ContentsManager or filePath is not initialized.');
    }

    return PathExt.resolve(PathExt.dirname(this._model.filePath), path);
  }

  private readonly _model: IJupyterGISModel;
  private readonly _log: LogFn;
  private _overlay?: MapLibreOverlay;
  private _layerIds: string[] = [];
  private _jsonRecords = new Map<string, unknown[]>();
  private _geoJsonData = new Map<string, unknown>();
  private _arrowSources = new Map<string, IGeoArrowSourceState>();
  private _arrowTiles = new Map<string, Map<string, RecordBatch>>();
  private _getters = new Map<string, RecordGetter>();
  private _getter: (expression: string) => RecordGetter;
  private _viewBounds?: BBox;
  private _viewZoom = 0;
  private _viewportGeneration = 0;
  private _fetchAbort?: AbortController;
}

function tileKey(tile: IGeoArrowTileEntry): string {
  return `${tile.z}/${tile.x}/${tile.y}`;
}
