import * as fs from 'fs';
import * as path from 'path';

import { GeoArrowRangeFile } from '../adapters/deckgl/geoArrowRangeFile';
import { parseGeoArrowManifest } from '../adapters/deckgl/geoArrowTiles';

const FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'geoarrow_range_sample.arrow'),
);

function mockRangeFetch(file: Uint8Array, opts?: { forceStatus?: number }) {
  const fetches: Array<{ start: number; end: number }> = [];

  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    expect(range).toMatch(/^bytes=\d+-\d+$/);
    const [, startStr, endStr] = range!.match(/^bytes=(\d+)-(\d+)$/)!;
    const start = Number(startStr);
    const end = Number(endStr);
    fetches.push({ start, end });

    if (opts?.forceStatus !== undefined && opts.forceStatus !== 206) {
      return {
        status: opts.forceStatus,
        headers: { get: () => null },
        body: { cancel: jest.fn(async () => undefined) },
        arrayBuffer: async () => file.buffer,
      } as unknown as Response;
    }

    const slice = file.subarray(start, end + 1);

    return {
      status: 206,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-range'
            ? `bytes ${start}-${end}/${file.byteLength}`
            : null,
      },
      body: null,
      arrayBuffer: async () =>
        slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    } as unknown as Response;
  });

  return { fetchMock, fetches };
}

describe('GeoArrowRangeFile', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('opens a file and exposes the embedded manifest', async () => {
    const { fetchMock, fetches } = mockRangeFetch(FIXTURE);
    global.fetch = fetchMock as unknown as typeof fetch;

    const file = await GeoArrowRangeFile.open('http://test/local.arrow');
    expect(file.manifestJson).toBeTruthy();
    const manifest = parseGeoArrowManifest(JSON.parse(file.manifestJson!));
    expect(manifest.roots).toEqual(['0/0/0']);
    expect(file.numRecordBatches).toBe(3);
    // Open should only have pulled the head + footer, never the whole file.
    const total = fetches.reduce((sum, f) => sum + (f.end - f.start + 1), 0);
    expect(total).toBeLessThan(FIXTURE.byteLength);
  });

  it('reads each batch with one range request for the block', async () => {
    const { fetchMock, fetches } = mockRangeFetch(FIXTURE);
    global.fetch = fetchMock as unknown as typeof fetch;

    const file = await GeoArrowRangeFile.open('http://test/local.arrow');
    const openFetches = fetches.length;

    const batch = await file.readBatch(1, new AbortController().signal);
    expect(batch.numRows).toBe(5);
    expect(batch.getChild('name')?.get(0)).toBe('b-0');
    expect(fetches.length).toBe(openFetches + 1);
  });

  it('decodes concurrent readBatch calls', async () => {
    const { fetchMock } = mockRangeFetch(FIXTURE);
    global.fetch = fetchMock as unknown as typeof fetch;

    const file = await GeoArrowRangeFile.open('http://test/local.arrow');
    const [a, b, c] = await Promise.all([
      file.readBatch(0, new AbortController().signal),
      file.readBatch(1, new AbortController().signal),
      file.readBatch(2, new AbortController().signal),
    ]);

    expect(a.numRows).toBe(3);
    expect(b.numRows).toBe(5);
    expect(c.numRows).toBe(2);
    expect(a.getChild('name')?.get(0)).toBe('a-0');
    expect(c.getChild('name')?.get(0)).toBe('c-0');
  });

  it('refuses a non-206 response so the whole file is never downloaded', async () => {
    const { fetchMock } = mockRangeFetch(FIXTURE, { forceStatus: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(GeoArrowRangeFile.open('http://test/local.arrow')).rejects.toThrow(
      /does not support HTTP Range/,
    );
  });
});
