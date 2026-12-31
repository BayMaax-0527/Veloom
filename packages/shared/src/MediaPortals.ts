export const IMAGE_MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
  ".heic",
  ".heif",
]);

export const VIDEO_MEDIA_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);

export const AUDIO_MEDIA_EXTS = new Set([".wav", ".mp3", ".m4a", ".ogg", ".flac", ".aac"]);

export function isImageMediaExt(ext: string): boolean {
  return IMAGE_MEDIA_EXTS.has(ext.toLowerCase());
}

export function isVideoMediaExt(ext: string): boolean {
  return VIDEO_MEDIA_EXTS.has(ext.toLowerCase());
}

export function isAudioMediaExt(ext: string): boolean {
  return AUDIO_MEDIA_EXTS.has(ext.toLowerCase());
}

export function isPreviewableMediaExt(ext: string): boolean {
  return isImageMediaExt(ext) || isVideoMediaExt(ext) || isAudioMediaExt(ext);
}

export function buildLocalMediaUrl(projectRoot: string, filePath: string): string {
  const params = new URLSearchParams({
    root: projectRoot,
    path: filePath,
  });
  return `veloom-media://asset?${params.toString()}`;
}
