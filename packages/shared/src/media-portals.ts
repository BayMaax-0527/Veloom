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
]);

export const VIDEO_MEDIA_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);

export function isImageMediaExt(ext: string): boolean {
  return IMAGE_MEDIA_EXTS.has(ext.toLowerCase());
}

export function isVideoMediaExt(ext: string): boolean {
  return VIDEO_MEDIA_EXTS.has(ext.toLowerCase());
}

export function isPreviewableMediaExt(ext: string): boolean {
  return isImageMediaExt(ext) || isVideoMediaExt(ext);
}

export function buildLocalMediaUrl(projectRoot: string, filePath: string): string {
  const params = new URLSearchParams({
    root: projectRoot,
    path: filePath,
  });
  return `veloom-media://asset?${params.toString()}`;
}
