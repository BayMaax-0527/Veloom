import { nativeCaptureRead } from "./CoreCaptureVision.js";

export const DEFAULT_IMAGE_OCR_FALLBACK_MAX_CHARS = 16_000;

export interface ImageOcrFallbackParams {
  dataBase64: string;
  mimeType: string;
  label: string;
  signal?: AbortSignal;
  ocrRunner?: typeof nativeCaptureRead;
  maxChars?: number;
}

export interface ImageOcrFallbackResult {
  ok: boolean;
  text: string;
  partial: boolean;
}

export async function extractImageOcrFallback(
  params: ImageOcrFallbackParams
): Promise<ImageOcrFallbackResult> {
  params.signal?.throwIfAborted();
  if (!params.dataBase64 || !params.mimeType.startsWith("image/")) {
    return { ok: false, text: "", partial: false };
  }
  const maxChars = Math.max(
    1,
    Math.min(
      DEFAULT_IMAGE_OCR_FALLBACK_MAX_CHARS * 4,
      Math.floor(params.maxChars ?? DEFAULT_IMAGE_OCR_FALLBACK_MAX_CHARS)
    )
  );
  const runner = params.ocrRunner ?? nativeCaptureRead;
  try {
    const bytes = Buffer.from(params.dataBase64, "base64");
    if (bytes.length === 0) return { ok: false, text: "", partial: false };
    const result = await runner(bytes, false, params.signal ?? new AbortController().signal);
    const trimmed = typeof result?.text === "string" ? result.text.trim() : "";
    if (!trimmed) {
      return { ok: false, text: "", partial: Boolean(result?.partial) };
    }
    if (trimmed.length > maxChars) {
      return {
        ok: true,
        text: trimmed.slice(0, maxChars),
        partial: true,
      };
    }
    return {
      ok: true,
      text: trimmed,
      partial: Boolean(result?.partial),
    };
  } catch (err) {
    if (params.signal?.aborted) throw err;
    return { ok: false, text: "", partial: false };
  }
}

export function formatImageOcrFallbackBlock(label: string, text: string, partial: boolean): string {
  const safeLabel = (label || "image").replace(/["<>]/g, "'");
  return `<veloom_image_ocr_fallback label="${safeLabel}" partial="${partial ? "true" : "false"}">\n${text}\n</veloom_image_ocr_fallback>`;
}
