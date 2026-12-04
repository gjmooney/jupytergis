jest.mock(
  '@deck.gl/layers',
  () => ({
    BitmapLayer: class {},
    GeoJsonLayer: class {},
    PolygonLayer: class {
      props: unknown;
      constructor(props: unknown) {
        this.props = props;
      }
    },
  }),
  { virtual: true },
);
jest.mock(
  '@geoarrow/deck.gl-geoarrow',
  () => ({
    GeoArrowScatterplotLayer: class {
      props: unknown;
      constructor(props: unknown) {
        this.props = props;
      }
    },
    GeoArrowPolygonLayer: class {
      props: unknown;
      constructor(props: unknown) {
        this.props = props;
      }
    },
  }),
  { virtual: true },
);
jest.mock('geotiff', () => ({ Pool: class {}, fromUrl: jest.fn() }));
jest.mock('ol/style/flat', () => ({}));
jest.mock('@/src/tools', () => ({
  debounce: (fn: unknown) => fn,
  throttle: (fn: unknown) => fn,
  fetchWithProxies: jest.fn(),
}));
jest.mock('../CollaboratorPointers', () => ({}));

import type { IJGISSource } from '@jupytergis/schema';

import {
  compileGetter,
  computePolygonRecordsExtent,
  createGeoArrowLayers,
  createPolygonLayer,
  wrapArrowColorAccessor,
  type IDeckLayerBuildContext,
} from '../adapters/deckgl/createDeckLayers';
import type { DeckColor } from '../adapters/deckgl/grammarToDeckAccessors';

const record = {
  path: [
    [0, 0],
    [1, 1],
  ],
  timestamps: [10, 20],
  height: 12,
  polygon: [
    [0, 0],
    [1, 0],
    [1, 1],
  ],
  nested: { value: 4 },
};

describe('compileGetter', () => {
  it('reads a bare property path from the record', () => {
    expect(compileGetter('height')(record)).toBe(12);
    expect(compileGetter('nested.value')(record)).toBe(4);
  });

  it('reads an arrow property path', () => {
    expect(compileGetter('d => d.path')(record)).toBe(record.path);
    expect(compileGetter('d => d.timestamps')(record)).toEqual([10, 20]);
    expect(compileGetter('(d) => d.height')(record)).toBe(12);
    expect(compileGetter('d => d.polygon')(record)).toBe(record.polygon);
    expect(compileGetter('d=>d.nested.value')(record)).toBe(4);
  });

  it('returns undefined when a step is missing', () => {
    expect(compileGetter('d => d.missing')(record)).toBeUndefined();
    expect(compileGetter('d => d.height.extra')(record)).toBeUndefined();
    expect(compileGetter('height')(null)).toBeUndefined();
  });

  it('rejects expressions that are not property paths', () => {
    expect(() => compileGetter('d => d.path()')).toThrow(/Unsupported getter/);
    expect(() => compileGetter('d => alert(1)')).toThrow(/Unsupported getter/);
    expect(() => compileGetter('() => d.path')).toThrow(/Unsupported getter/);
    expect(() => compileGetter('')).toThrow(/Unsupported getter/);
  });
});

function deckContext(
  records: unknown[],
  parameters: Record<string, string>,
): IDeckLayerBuildContext {
  return {
    jsonRecords: new Map([['src', records]]),
    geoJsonData: new Map(),
    arrowTiles: new Map(),
    getSource: () =>
      ({
        type: 'PolygonSource',
        parameters,
      }) as unknown as IJGISSource,
    getter: (expression) => compileGetter(expression),
    log: () => undefined,
  };
}

describe('computePolygonRecordsExtent', () => {
  it('returns lng/lat bbox from polygon rings', () => {
    expect(
      computePolygonRecordsExtent([
        {
          polygon: [
            [0, 10],
            [2, 10],
            [2, 12],
            [0, 10],
          ],
        },
        {
          polygon: [
            [-1, 9],
            [1, 9],
            [1, 11],
            [-1, 9],
          ],
        },
      ]),
    ).toEqual([-1, 9, 2, 12]);
  });

  it('uses polygonField when provided', () => {
    expect(
      computePolygonRecordsExtent(
        [
          {
            ring: [
              [5, 5],
              [6, 5],
              [6, 6],
              [5, 5],
            ],
          },
        ],
        'ring',
      ),
    ).toEqual([5, 5, 6, 6]);
  });

  it('returns undefined when there are no usable rings', () => {
    expect(computePolygonRecordsExtent([])).toBeUndefined();
    expect(
      computePolygonRecordsExtent([{ polygon: [[0, 0]] }]),
    ).toBeUndefined();
  });
});

describe('source record fields', () => {
  const polygon = {
    name: 'Polygons',
    type: 'PolygonLayer',
    visible: true,
    parameters: { source: 'src' },
  };

  it('reads polygon rings from the source field name', () => {
    const record = {
      ring: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    };
    const created = createPolygonLayer(
      'layer',
      polygon as never,
      deckContext([record], { polygonField: 'ring' }),
    );
    const props = (
      created as unknown as {
        props: { getPolygon: (row: unknown) => unknown };
      }
    ).props;

    expect(props.getPolygon(record)).toEqual(record.ring);
  });
});

describe('createGeoArrowLayers', () => {
  it('returns no layers when the source has no resident tiles', () => {
    const layer = {
      name: 'Points',
      type: 'GeoArrowLayer',
      visible: true,
      parameters: { source: 'arrow' },
    };
    const ctx: IDeckLayerBuildContext = {
      jsonRecords: new Map(),
      geoJsonData: new Map(),
      arrowTiles: new Map([['arrow', new Map()]]),
      getSource: () =>
        ({
          type: 'GeoArrowSource',
          parameters: { path: 'tiles/points', geometryField: 'geometry' },
        }) as unknown as IJGISSource,
      getter: (expression) => compileGetter(expression),
      log: () => undefined,
    };

    expect(createGeoArrowLayers('layer', layer as never, ctx)).toEqual([]);
  });

  it('applies a constant grammar fill color', () => {
    const batch = {
      schema: {
        fields: [
          {
            name: 'geometry',
            type: { listSize: 2 },
            metadata: new Map([['ARROW:extension:name', 'geoarrow.point']]),
          },
          { name: 'name', type: {} },
        ],
      },
      numRows: 1,
      getChild: (name: string) =>
        name === 'geometry' ? { data: [{}] } : null,
      get: (index: number) => ({ name: `row-${index}` }),
    };

    const layer = {
      name: 'Points',
      type: 'GeoArrowLayer',
      visible: true,
      parameters: {
        source: 'arrow',
        fillColor: [1, 2, 3, 4],
        symbologyState: {
          layers: [
            {
              id: 'l1',
              rules: [
                {
                  id: 'r1',
                  mappings: [
                    {
                      scale: {
                        scheme: 'constant_rgba',
                        params: { value: [10, 20, 30, 1] },
                      },
                      encodings: ['circle-fill-color'],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };
    const ctx: IDeckLayerBuildContext = {
      jsonRecords: new Map(),
      geoJsonData: new Map(),
      arrowTiles: new Map([['arrow', new Map([['0/0/0', batch as never]])]]),
      getSource: () =>
        ({
          type: 'GeoArrowSource',
          parameters: { path: 'points.arrow', geometryField: 'geometry' },
        }) as unknown as IJGISSource,
      getter: (expression) => compileGetter(expression),
      log: () => undefined,
    };

    const layers = createGeoArrowLayers('layer', layer as never, ctx) as Array<{
      props: { getFillColor: DeckColor };
    }>;
    expect(layers).toHaveLength(1);
    // constant_rgba alpha is 0–1 in grammar; deck accessors use 0–255.
    expect(layers[0].props.getFillColor).toEqual([10, 20, 30, 255]);
  });

  it('builds a GeoArrowPolygonLayer for multipolygon batches', () => {
    const polygonData = { kind: 'multipolygon-data' };
    const batch = {
      schema: {
        fields: [
          {
            name: 'geometry',
            type: {},
            metadata: new Map([
              ['ARROW:extension:name', 'geoarrow.multipolygon'],
            ]),
          },
          { name: 'name', type: {} },
        ],
      },
      numRows: 1,
      getChild: (name: string) =>
        name === 'geometry' ? { data: [polygonData] } : null,
      get: () => ({ name: 'poly-0' }),
    };

    const layer = {
      name: 'Polygons',
      type: 'GeoArrowLayer',
      visible: true,
      parameters: {
        source: 'arrow',
        fillColor: [5, 6, 7, 8],
      },
    };
    const ctx: IDeckLayerBuildContext = {
      jsonRecords: new Map(),
      geoJsonData: new Map(),
      arrowTiles: new Map([['arrow', new Map([['1/0/0', batch as never]])]]),
      getSource: () =>
        ({
          type: 'GeoArrowSource',
          parameters: { path: 'polys.arrow', geometryField: 'geometry' },
        }) as unknown as IJGISSource,
      getter: (expression) => compileGetter(expression),
      log: () => undefined,
    };

    const layers = createGeoArrowLayers('layer', layer as never, ctx) as Array<{
      props: {
        id: string;
        getPolygon: unknown;
        getFillColor: DeckColor;
        pickable: boolean;
        filled: boolean;
        stroked: boolean;
      };
    }>;

    expect(layers).toHaveLength(1);
    expect(layers[0].props.id).toContain('geoarrow-polygon');
    expect(layers[0].props.getPolygon).toBe(polygonData);
    expect(layers[0].props.getFillColor).toEqual([5, 6, 7, 8]);
    expect(layers[0].props.pickable).toBe(true);
    expect(layers[0].props.filled).toBe(true);
    expect(layers[0].props.stroked).toBe(true);
  });
});

describe('wrapArrowColorAccessor', () => {
  it('reads the row at objectInfo.index from the batch', () => {
    const accessor = wrapArrowColorAccessor((row: unknown) => {
      const name = (row as { name?: string }).name;

      return name === 'hit' ? [1, 2, 3, 4] : [0, 0, 0, 0];
    });

    expect(typeof accessor).toBe('function');
    if (typeof accessor !== 'function') {
      return;
    }

    const batch = {
      get: (index: number) => ({ name: index === 1 ? 'hit' : 'miss' }),
    };
    expect(
      accessor({ index: 1, data: { data: batch as never } }),
    ).toEqual([1, 2, 3, 4]);
  });
});

