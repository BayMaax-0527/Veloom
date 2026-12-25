import { inflateRawSync } from "node:zlib";
import JSZip from "jszip";

export const MAX_OFFICE_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const MAX_OFFICE_ZIP_ENTRIES = 2500;
export const MAX_OFFICE_SINGLE_XML_BYTES = 16 * 1024 * 1024;
export const MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

export interface ZipByteTracker {
  totalUncompressedBytes: number;
}

interface JsZipCompressedData {
  compressedSize?: number;
  uncompressedSize?: number;
  compression?: { magic?: string };
  compressedContent?: Uint8Array | Buffer;
}

interface JsZipWorkerLike {
  isPaused?: boolean;
  isFinished?: boolean;
  previous?: JsZipWorkerLike | null;
  cleanUp?: () => void;
  pause?: () => void;
}

interface JsZipInternalStreamLike {
  _worker?: JsZipWorkerLike;
  on: (event: string, cb: (...args: unknown[]) => void) => JsZipInternalStreamLike;
  resume: () => JsZipInternalStreamLike;
  pause: () => JsZipInternalStreamLike;
}

function entryLimitError(entryName: string, maxEntryBytes: number): Error {
  return new Error(
    `Office 部件「${entryName}」解压体积超过 ${Math.max(1, Math.round(maxEntryBytes / (1024 * 1024)))} MB 安全上限`
  );
}

function totalLimitError(): Error {
  return new Error("Office 文档累计解压体积超过 64 MB 安全上限，已中止解析");
}

function isZlibMaxOutputError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === "ERR_BUFFER_TOO_LARGE" ||
    (typeof message === "string" && message.includes("Cannot create a Buffer larger than"))
  );
}

function haltJsZipWorkerChain(worker?: JsZipWorkerLike): void {
  const chain: JsZipWorkerLike[] = [];
  const seen = new Set<JsZipWorkerLike>();
  let cur: JsZipWorkerLike | null | undefined = worker;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur.isPaused = true;
    cur.isFinished = true;
    cur = cur.previous;
  }
  // Defer cleanUp() until after GenericWorker.emit()'s synchronous loop unwinds;
  // mutating `_listeners` inside a `data` handler throws in GenericWorker.emit().
  queueMicrotask(() => {
    for (const w of chain) {
      try {
        w.cleanUp?.();
      } catch {
        // ignore
      }
    }
  });
}

/**
 * Loads an OOXML (`.docx` / `.xlsx` / `.pptx`) ZIP buffer while enforcing archive size,
 * entry count, and path safety limits before any entry decompression occurs.
 */
export async function loadBoundedOfficeZip(
  buffer: Buffer,
  maxArchiveBytes = MAX_OFFICE_ARCHIVE_BYTES
): Promise<JSZip> {
  if (buffer.byteLength > maxArchiveBytes) {
    throw new Error(
      `Office 文档体积过大（${Math.round(buffer.byteLength / (1024 * 1024))} MB），超出安全处理上限`
    );
  }
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files);
  if (names.length > MAX_OFFICE_ZIP_ENTRIES) {
    throw new Error(`Office 文档内部条目过多（${names.length} 项），疑似异常压缩包，已中止解析`);
  }
  let declaredTotal = 0;
  for (const name of names) {
    const norm = name.replaceAll("\\", "/");
    if (norm.startsWith("/") || norm.split("/").includes("..")) {
      throw new Error(`Office 文档包含非法内部路径：${name}`);
    }
    const entry = zip.files[name] as unknown as { _data?: { uncompressedSize?: number } };
    const hint = entry?._data?.uncompressedSize;
    if (typeof hint === "number" && Number.isFinite(hint) && hint > 0) {
      declaredTotal += hint;
      if (declaredTotal > MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES * 2) {
        throw new Error("Office 文档解压后体积超出安全上限，已中止解析");
      }
    }
  }
  return zip;
}

/**
 * Reads a single entry from `JSZip` as a raw `Buffer` with hard per-entry and cumulative
 * uncompressed byte caps that genuinely terminate decompression at the C/zlib boundary
 * (avoiding JSZip's non-cancellable `nodeStream` / `stream.push() after EOF` Zip Bomb leak).
 */
export async function readBoundedZipBuffer(
  entry: JSZip.JSZipObject,
  tracker?: ZipByteTracker,
  maxEntryBytes = MAX_OFFICE_SINGLE_XML_BYTES
): Promise<Buffer> {
  const safeMaxEntry = Math.max(0, Math.floor(maxEntryBytes));
  const remainingTotal = tracker
    ? MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES - tracker.totalUncompressedBytes
    : Number.POSITIVE_INFINITY;
  if (remainingTotal < 0) {
    throw totalLimitError();
  }
  const effectiveLimit = Math.min(safeMaxEntry, remainingTotal);

  const rawData = (entry as unknown as { _data?: JsZipCompressedData })._data;
  const magic = rawData?.compression?.magic;
  const compressed = rawData?.compressedContent;

  if (compressed instanceof Uint8Array && (magic === "\x00\x00" || magic === "\x08\x00")) {
    let out: Buffer;
    if (magic === "\x00\x00") {
      if (compressed.byteLength > safeMaxEntry) {
        throw entryLimitError(entry.name, safeMaxEntry);
      }
      if (tracker && compressed.byteLength > remainingTotal) {
        throw totalLimitError();
      }
      out = Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    } else {
      try {
        out = inflateRawSync(compressed, { maxOutputLength: Math.max(1, effectiveLimit) });
      } catch (err) {
        if (isZlibMaxOutputError(err)) {
          if (tracker && remainingTotal < safeMaxEntry) {
            throw totalLimitError();
          }
          throw entryLimitError(entry.name, safeMaxEntry);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (out.byteLength > safeMaxEntry) {
        throw entryLimitError(entry.name, safeMaxEntry);
      }
      if (tracker && out.byteLength > remainingTotal) {
        throw totalLimitError();
      }
    }
    if (tracker) {
      tracker.totalUncompressedBytes += out.byteLength;
    }
    return out;
  }

  // Fallback for in-memory or Promise-backed JSZip entries: stream through internalStream
  // (bypassing NodejsStreamOutputAdapter) and immediately halt the entire GenericWorker chain on cap breach.
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let settled = false;
    const helper = (
      entry as unknown as { internalStream: (type: "nodebuffer") => JsZipInternalStreamLike }
    ).internalStream("nodebuffer");

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        helper.pause();
      } catch {
        // ignore
      }
      haltJsZipWorkerChain(helper._worker);
      reject(err);
    };

    helper
      .on("data", (chunk: unknown) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk));
        entryBytes += buf.byteLength;
        if (entryBytes > safeMaxEntry) {
          fail(entryLimitError(entry.name, safeMaxEntry));
          return;
        }
        if (tracker) {
          tracker.totalUncompressedBytes += buf.byteLength;
          if (tracker.totalUncompressedBytes > MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES) {
            fail(totalLimitError());
            return;
          }
        }
        chunks.push(buf);
      })
      .on("error", (err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      })
      .on("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      })
      .resume();
  });
}

/**
 * Streams a single XML/text entry from `JSZip` with strict per-entry and cumulative
 * uncompressed byte caps to prevent Zip Bomb main-process OOM.
 */
export async function readBoundedZipText(
  entry: JSZip.JSZipObject,
  tracker?: ZipByteTracker,
  maxEntryBytes = MAX_OFFICE_SINGLE_XML_BYTES
): Promise<string> {
  const buf = await readBoundedZipBuffer(entry, tracker, maxEntryBytes);
  return buf.toString("utf8");
}
