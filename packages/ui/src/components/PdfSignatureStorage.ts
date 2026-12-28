const STORAGE_KEY = "veloom:pdf-signatures:v1";
const MAX_SAVED_SIGNATURES = 3;
const MAX_WIDTH = 480;
const MAX_HEIGHT = 200;

export function loadSavedPdfSignatures(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.startsWith("data:image/png;base64,"))
      .slice(0, MAX_SAVED_SIGNATURES);
  } catch {
    return [];
  }
}

export function savePdfSignature(dataUrl: string): string[] {
  if (!dataUrl.startsWith("data:image/png;base64,")) return loadSavedPdfSignatures();
  const prev = loadSavedPdfSignatures().filter((item) => item !== dataUrl);
  const next = [dataUrl, ...prev].slice(0, MAX_SAVED_SIGNATURES);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // quota or disabled storage — keep UI functional
  }
  return next;
}

export function removeSavedPdfSignature(index: number): string[] {
  const next = loadSavedPdfSignatures().filter((_, idx) => idx !== index);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export async function normalizeSignatureImageFile(file: File): Promise<string> {
  if (file.type !== "image/png" && file.type !== "image/jpeg") {
    throw new Error("Unsupported image type");
  }
  if (file.size > 4 * 1024 * 1024) {
    throw new Error("Image exceeds 4 MiB");
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Read failed"));
    reader.onerror = () => reject(new Error("Read failed"));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Image decode failed"));
    el.src = dataUrl;
  });
  const ratio = Math.min(
    1,
    MAX_WIDTH / Math.max(1, img.naturalWidth),
    MAX_HEIGHT / Math.max(1, img.naturalHeight)
  );
  const targetW = Math.max(1, Math.round(img.naturalWidth * ratio));
  const targetH = Math.max(1, Math.round(img.naturalHeight * ratio));
  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.drawImage(img, 0, 0, targetW, targetH);
  return canvas.toDataURL("image/png");
}

export function dataUrlToPngBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}
