import { RecordBatchReader, type RecordBatch } from 'apache-arrow';

import { GEOARROW_TILES_METADATA_KEY } from './geoArrowTiles';

interface ICachedRange {
  start: number;
  bytes: Uint8Array;
}

/**
 * Random-access reader for a local quadtiled Arrow IPC file.
 *
 * Bytes are fetched with HTTP Range against a Contents download URL; the whole
 * file is never downloaded. Decoding is serialized because apache-arrow's file
 * reader shares a single seek position.
 */
export class GeoArrowRangeFile {
  static async open(url: string): Promise<GeoArrowRangeFile> {
    const file = new GeoArrowRangeFile(url);
    await file._init();

    return file;
  }

  get manifestJson(): string | undefined {
    return this._reader.schema.metadata.get(GEOARROW_TILES_METADATA_KEY);
  }

  get numRecordBatches(): number {
    return this._reader.numRecordBatches;
  }

  async readBatch(index: number, signal: AbortSignal): Promise<RecordBatch> {
    if (signal.aborted) {
      throw abortError();
    }

    const footer = this._reader.footer;
    if (!footer) {
      throw new Error('Arrow file footer is not loaded');
    }

    const block = footer.getRecordBatch(index);
    if (!block) {
      throw new Error(`No record batch at index ${index}`);
    }

    const start = Number(block.offset);
    const length = block.metaDataLength + Number(block.bodyLength);
    const bytes = await this._fetchRange(start, length, signal);

    return this._enqueue(async () => {
      if (signal.aborted) {
        throw abortError();
      }

      this._cache = { start, bytes };

      try {
        const batch = await this._reader.readRecordBatch(index);
        if (!batch) {
          throw new Error(`Failed to decode record batch ${index}`);
        }

        return batch;
      } finally {
        this._cache = undefined;
      }
    });
  }

  private constructor(private readonly _url: string) {}

  private async _init(): Promise<void> {
    // Prove Range works and learn the file size from Content-Range.
    await this._fetchRange(0, 8);

    const handle = {
      fd: 0,
      stat: async () => ({ size: this._size }),
      read: async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
      ) => {
        const available = Math.max(0, Math.min(length, this._size - position));
        if (available === 0) {
          return { bytesRead: 0, buffer };
        }

        const bytes = await this._readBytes(position, available);
        buffer.set(bytes.subarray(0, available), offset);

        return { bytesRead: available, buffer };
      },
      close: async () => undefined,
    };

    // Duck-typed FileHandle: apache-arrow only checks for `stat` + numeric `fd`.
    const reader = (await RecordBatchReader.from(
      handle as Parameters<typeof RecordBatchReader.from>[0],
    )) as RecordBatchReader;
    await reader.open();

    if (!reader.isFile()) {
      throw new Error('Expected an Arrow IPC file (got a stream)');
    }

    this._reader = reader;
  }

  private async _fetchRange(
    start: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (length <= 0) {
      return new Uint8Array(0);
    }

    if (signal?.aborted) {
      throw abortError();
    }

    const end = start + length - 1;
    const response = await fetch(this._url, {
      headers: { Range: `bytes=${start}-${end}` },
      cache: 'no-store',
      signal,
    });

    if (response.status !== 206) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel failures; the important part is not buffering the body.
      }

      throw new Error(
        `URL does not support HTTP Range (got HTTP ${response.status}); refusing to download the whole file`,
      );
    }

    const contentRange = response.headers.get('Content-Range');
    const match = contentRange?.match(/\/(\d+)\s*$/);
    if (!match) {
      throw new Error('Range response missing Content-Range total size');
    }

    this._size = Number(match[1]);
    if (!Number.isFinite(this._size) || this._size <= 0) {
      throw new Error(`Invalid Content-Range size: ${contentRange}`);
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  private async _readBytes(position: number, length: number): Promise<Uint8Array> {
    const cache = this._cache;
    if (
      cache &&
      position >= cache.start &&
      position + length <= cache.start + cache.bytes.byteLength
    ) {
      const offset = position - cache.start;

      return cache.bytes.subarray(offset, offset + length);
    }

    return this._fetchRange(position, length);
  }

  private _enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this._decodeQueue.then(task, task);
    // Keep the queue alive even when a task fails.
    this._decodeQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private _size = 0;
  private _cache: ICachedRange | undefined;
  private _reader!: RecordBatchReader;
  private _decodeQueue: Promise<void> = Promise.resolve();
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}
