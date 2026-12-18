import JSZip from "jszip";

export const MAX_OFFICE_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const MAX_OFFICE_ZIP_ENTRIES = 2500;
export const MAX_OFFICE_SINGLE_XML_BYTES = 16 * 1024 * 1024;
export const MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

export interface ZipByteTracker {
  totalUncompressedBytes: number;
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
 * Streams a single entry from `JSZip` as a raw `Buffer` with strict per-entry and cumulative
 * uncompressed byte caps to prevent Zip Bomb main-process OOM.
 */
export async function readBoundedZipBuffer(
  entry: JSZip.JSZipObject,
  tracker?: ZipByteTracker,
  maxEntryBytes = MAX_OFFICE_SINGLE_XML_BYTES
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let settled = false;
    const stream = entry.nodeStream("nodebuffer");
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        (stream as unknown as { destroy?: () => void }).destroy?.();
      } catch {
        // ignore stream destroy errors
      }
      reject(err);
    };
    stream.on("data", (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      entryBytes += buf.byteLength;
      if (entryBytes > maxEntryBytes) {
        fail(
          new Error(
            `Office 部件「${entry.name}」解压体积超过 ${Math.round(maxEntryBytes / (1024 * 1024))} MB 安全上限`
          )
        );
        return;
      }
      if (tracker) {
        tracker.totalUncompressedBytes += buf.byteLength;
        if (tracker.totalUncompressedBytes > MAX_OFFICE_TOTAL_UNCOMPRESSED_BYTES) {
          fail(new Error("Office 文档累计解压体积超过 64 MB 安全上限，已中止解析"));
          return;
        }
      }
      chunks.push(buf);
    });
    stream.on("error", (err: unknown) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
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
