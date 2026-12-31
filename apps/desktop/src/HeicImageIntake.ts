import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { detectImageMime } from "@veloom/shared/DocumentVisual.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";

const execFileAsync = promisify(execFile);

export const MAX_HEIC_SOURCE_BYTES = 25 * 1024 * 1024;
export const MAX_HEIC_TRANSCODED_JPEG_BYTES = 15 * 1024 * 1024;

const HEIC_FTYP_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
]);

/**
 * Validates ISO Base Media File Format (`ftyp` box) major and compatible brands for HEIC/HEIF.
 */
export function isHeicBuffer(buf: Uint8Array): boolean {
  if (buf.byteLength < 12) return false;
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const boxSize = view.readUInt32BE(0);
  if (boxSize !== 0 && boxSize !== 1 && boxSize < 12) return false;
  if (view.toString("ascii", 4, 8) !== "ftyp") return false;

  const majorBrand = view.toString("ascii", 8, 12).toLowerCase();
  if (HEIC_FTYP_BRANDS.has(majorBrand)) return true;

  const scanLimit = Math.min(view.byteLength, boxSize >= 12 ? boxSize : view.byteLength, 128);
  for (let offset = 16; offset + 4 <= scanLimit; offset += 4) {
    const brand = view.toString("ascii", offset, offset + 4).toLowerCase();
    if (HEIC_FTYP_BRANDS.has(brand)) return true;
  }
  return false;
}

export interface HeicTranscodeResult {
  buffer: Buffer;
  mimeType: string;
  transcoded: boolean;
}

export interface TranscodeHeicOptions {
  platform?: NodeJS.Platform;
  maxSourceBytes?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  execFileImpl?: (
    file: string,
    args: readonly string[],
    opts: { timeout?: number; maxBuffer?: number; signal?: AbortSignal }
  ) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;
  tryNativeImageJpeg?: (filePath: string) => Promise<Buffer | null>;
}

async function readHeadBytes(filePath: string, maxBytes: number): Promise<Buffer> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function defaultTryNativeImageJpeg(filePath: string): Promise<Buffer | null> {
  try {
    const electron = await import("electron");
    const img = electron.nativeImage?.createFromPath?.(filePath);
    if (!img || img.isEmpty()) return null;
    const jpg = img.toJPEG(88);
    return jpg && jpg.byteLength > 0 ? Buffer.from(jpg) : null;
  } catch {
    return null;
  }
}

/**
 * Validates and transcodes a `.heic`/`.heif` image into a standard JPEG buffer
 * suitable for Chromium renderer display, vision model input, and ImageAnnotate.
 * On macOS uses native `/usr/bin/sips` into an isolated temp dir cleaned via System Trash.
 */
export async function transcodeHeicFileToJpegBuffer(
  filePath: string,
  options?: TranscodeHeicOptions
): Promise<HeicTranscodeResult> {
  const platform = options?.platform ?? process.platform;
  const maxSourceBytes = options?.maxSourceBytes ?? MAX_HEIC_SOURCE_BYTES;
  const maxOutputBytes = options?.maxOutputBytes ?? MAX_HEIC_TRANSCODED_JPEG_BYTES;

  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error("HEIC 图片文件不存在或为空");
  }
  if (info.size > maxSourceBytes) {
    throw new Error(`HEIC 图片超过 ${Math.round(maxSourceBytes / (1024 * 1024))} MB 读取上限`);
  }

  const head = await readHeadBytes(filePath, 128);
  if (!isHeicBuffer(head)) {
    // Gracefully support standard raster images misnamed with a .heic/.heif extension.
    try {
      const detected = detectImageMime(head);
      if (info.size <= maxOutputBytes) {
        const raw = await readFile(filePath, { signal: options?.signal });
        return { buffer: raw, mimeType: detected, transcoded: false };
      }
      throw new Error(`图片超过 ${Math.round(maxOutputBytes / (1024 * 1024))} MB 大小上限`);
    } catch (err) {
      if (err instanceof Error && err.message.includes("大小上限")) throw err;
      throw new Error("文件不是有效的 HEIC/HEIF 图像格式（缺少合法 ISO BMFF ftyp 标识）");
    }
  }

  if (platform === "darwin") {
    const execImpl = options?.execFileImpl ?? ((f, a, o) => execFileAsync(f, [...a], o));
    const tmpBase = await realpath(tmpdir()).catch(() => tmpdir());
    await mkdir(tmpBase, { recursive: true });
    const workDir = await mkdtemp(join(tmpBase, "veloom-heic-"));
    const outPath = join(workDir, "preview.jpg");
    try {
      await execImpl(
        "/usr/bin/sips",
        ["-s", "format", "jpeg", "-s", "formatOptions", "88", filePath, "--out", outPath],
        { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal: options?.signal }
      );
      let jpgBytes = await readFile(outPath, { signal: options?.signal });
      if (jpgBytes.byteLength > maxOutputBytes) {
        const outSmallPath = join(workDir, "preview-compact.jpg");
        await execImpl(
          "/usr/bin/sips",
          [
            "-s",
            "format",
            "jpeg",
            "-s",
            "formatOptions",
            "72",
            "-Z",
            "2560",
            filePath,
            "--out",
            outSmallPath,
          ],
          { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal: options?.signal }
        );
        jpgBytes = await readFile(outSmallPath, { signal: options?.signal });
      }
      if (jpgBytes.byteLength === 0 || jpgBytes.byteLength > maxOutputBytes) {
        throw new Error(`HEIC 转码后的 JPEG 超过 ${Math.round(maxOutputBytes / (1024 * 1024))} MB 上限`);
      }
      if (detectImageMime(jpgBytes) !== "image/jpeg") {
        throw new Error("HEIC 转码输出不是有效的 JPEG 图像");
      }
      return { buffer: jpgBytes, mimeType: "image/jpeg", transcoded: true };
    } finally {
      await moveToSystemTrash(workDir).catch(() => {});
    }
  }

  const nativeTry = options?.tryNativeImageJpeg ?? defaultTryNativeImageJpeg;
  const nativeJpg = await nativeTry(filePath);
  if (
    nativeJpg &&
    nativeJpg.byteLength > 0 &&
    nativeJpg.byteLength <= maxOutputBytes &&
    detectImageMime(nativeJpg) === "image/jpeg"
  ) {
    return { buffer: nativeJpg, mimeType: "image/jpeg", transcoded: true };
  }

  throw new Error("当前操作系统暂不支持直接解码 .heic/.heif，请在 macOS 上打开或先转换为 JPG/PNG 格式");
}
