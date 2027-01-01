import {
  type HeicTranscodeResult,
  isHeicBuffer,
  MAX_HEIC_SOURCE_BYTES,
  MAX_HEIC_TRANSCODED_JPEG_BYTES,
  type TranscodeHeicOptions,
  transcodeHeicFileToJpegBufferShared,
} from "@veloom/shared/HeicTranscode.js";

export {
  type HeicTranscodeResult,
  isHeicBuffer,
  MAX_HEIC_SOURCE_BYTES,
  MAX_HEIC_TRANSCODED_JPEG_BYTES,
  type TranscodeHeicOptions,
};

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

export async function transcodeHeicFileToJpegBuffer(
  filePath: string,
  options?: TranscodeHeicOptions
): Promise<HeicTranscodeResult> {
  return transcodeHeicFileToJpegBufferShared(filePath, {
    ...options,
    tryNativeImageJpeg: options?.tryNativeImageJpeg ?? defaultTryNativeImageJpeg,
  });
}
