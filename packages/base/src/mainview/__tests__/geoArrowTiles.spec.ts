import {
  arrowRowToIdentifyProps,
  bboxesIntersect,
  parseGeoArrowManifest,
  selectGeoArrowTiles,
  type IGeoArrowTileManifest,
} from '../adapters/deckgl/geoArrowTiles';

function manifest(): IGeoArrowTileManifest {
  return parseGeoArrowManifest({
    version: 1,
    grid: 'xyz',
    crs: 'EPSG:4326',
    geometryField: 'geometry',
    maxPointsPerTile: 100,
    roots: ['1/0/0'],
    tiles: {
      '1/0/0': {
        z: 1,
        x: 0,
        y: 0,
        batch: 0,
        bbox: [-180, -85, 0, 85],
        count: 50,
        leaf: false,
        children: ['2/0/0', '2/0/1'],
      },
      '2/0/0': {
        z: 2,
        x: 0,
        y: 0,
        batch: 1,
        bbox: [-180, 0, -90, 85],
        count: 40,
        leaf: true,
        children: [],
      },
      '2/0/1': {
        z: 2,
        x: 0,
        y: 1,
        batch: 2,
        bbox: [-180, -85, -90, 0],
        count: 40,
        leaf: true,
        children: [],
      },
    },
  });
}

describe('parseGeoArrowManifest', () => {
  it('parses a valid manifest', () => {
    const parsed = manifest();
    expect(parsed.roots).toEqual(['1/0/0']);
    expect(parsed.tiles['2/0/0'].leaf).toBe(true);
    expect(parsed.tiles['2/0/0'].batch).toBe(1);
  });

  it('rejects missing roots', () => {
    expect(() =>
      parseGeoArrowManifest({ version: 1, tiles: {}, roots: [] }),
    ).toThrow(/no roots/);
  });

  it('rejects a tile without batch', () => {
    expect(() =>
      parseGeoArrowManifest({
        version: 1,
        roots: ['0/0/0'],
        tiles: {
          '0/0/0': {
            z: 0,
            x: 0,
            y: 0,
            bbox: [-180, -85, 180, 85],
            count: 1,
            leaf: true,
            children: [],
          },
        },
      }),
    ).toThrow(/batch/);
  });
});

describe('bboxesIntersect', () => {
  it('detects overlap', () => {
    expect(bboxesIntersect([-10, -10, 10, 10], [0, 0, 20, 20])).toBe(true);
    expect(bboxesIntersect([-10, -10, -5, -5], [0, 0, 5, 5])).toBe(false);
  });
});

describe('selectGeoArrowTiles', () => {
  it('keeps the parent when zoom is below z + bias', () => {
    const selected = selectGeoArrowTiles(
      manifest(),
      [-100, 10, -50, 50],
      /* mapZoom */ 1,
      10_000_000,
      1,
    );
    expect(selected.map((t) => `${t.z}/${t.x}/${t.y}`)).toEqual(['1/0/0']);
  });

  it('refines into intersecting children when zoom allows', () => {
    const selected = selectGeoArrowTiles(
      manifest(),
      [-100, 10, -50, 50],
      /* mapZoom */ 3,
      10_000_000,
      1,
    );
    expect(selected.map((t) => `${t.z}/${t.x}/${t.y}`)).toEqual(['2/0/0']);
  });

  it('keeps parent when refining would exceed the point budget', () => {
    const selected = selectGeoArrowTiles(
      manifest(),
      [-180, -85, 0, 85],
      /* mapZoom */ 5,
      /* maxPoints */ 50,
      1,
    );
    expect(selected.map((t) => `${t.z}/${t.x}/${t.y}`)).toEqual(['1/0/0']);
  });
});

describe('arrowRowToIdentifyProps', () => {
  it('keeps scalars and serializes geometry as [lng, lat]', () => {
    expect(
      arrowRowToIdentifyProps({
        name: 'building-1',
        height: 12,
        active: true,
        geometry: [-122.4, 37.8],
        missing: null,
      }),
    ).toEqual({
      name: 'building-1',
      height: 12,
      active: true,
      geometry: '[-122.4, 37.8]',
      missing: null,
    });
  });

  it('uses toJSON when present (StructRow-like)', () => {
    const row = {
      toJSON: () => ({
        name: 'a-0',
        geometry: [100, 100.5],
      }),
    };

    expect(arrowRowToIdentifyProps(row)).toEqual({
      name: 'a-0',
      geometry: '[100, 100.5]',
    });
  });
});
