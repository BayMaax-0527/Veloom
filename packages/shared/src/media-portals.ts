export type MediaPortalKind = "image" | "video";

export type MediaPortalVendor = "google" | "codex";

export interface MediaPortalPreset {
  id: string;
  label: string;
  url: string;
  hint: string;
}

export interface MediaPortalProvider {
  id: string;
  kind: MediaPortalKind;
  vendor: MediaPortalVendor;
  name: string;
  monogram: string;
  subtitle: string;
  defaultUrl: string;
  presets: MediaPortalPreset[];
}

export interface MountedMediaPortal {
  projectRoot: string | null;
  providerId: string;
}

export interface MediaPortalContextPayload extends MountedMediaPortal {
  guestId: number;
}

export interface MediaDownloadNotice {
  projectRoot: string | null;
  filePath: string;
  relativePath: string | null;
  fileName: string;
  mediaKind: MediaPortalKind;
  providerId: string;
  providerLabel: string;
  size: number;
  archivedToProject: boolean;
}

export const MEDIA_PORTAL_PARTITION = "persist:veloom-media";

export const MEDIA_ARCHIVE_SUBDIRS: Record<MediaPortalKind, string> = {
  image: "assets/images",
  video: "assets/videos",
};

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

export const MEDIA_PORTAL_PROVIDERS: readonly MediaPortalProvider[] = [
  {
    id: "google-image",
    kind: "image",
    vendor: "google",
    name: "Google",
    monogram: "G",
    subtitle: "Gemini · 官方生图",
    defaultUrl: "https://gemini.google.com/app",
    presets: [
      {
        id: "gemini",
        label: "Gemini",
        url: "https://gemini.google.com/app",
        hint: "Google Gemini 官方图像生成与编辑",
      },
      {
        id: "whisk",
        label: "Whisk",
        url: "https://labs.google/fx/tools/whisk",
        hint: "Google Labs 图像参考与风格混合",
      },
    ],
  },
  {
    id: "codex-image",
    kind: "image",
    vendor: "codex",
    name: "Codex",
    monogram: "C",
    subtitle: "ChatGPT · 官方生图",
    defaultUrl: "https://chatgpt.com/images",
    presets: [
      {
        id: "chatgpt-images",
        label: "Images",
        url: "https://chatgpt.com/images",
        hint: "OpenAI ChatGPT Images 专属生图入口",
      },
      {
        id: "chatgpt-home",
        label: "ChatGPT",
        url: "https://chatgpt.com/",
        hint: "ChatGPT 对话式图像创作",
      },
    ],
  },
  {
    id: "google-video",
    kind: "video",
    vendor: "google",
    name: "Google",
    monogram: "G",
    subtitle: "Flow · Veo 官方视频",
    defaultUrl: "https://flow.google",
    presets: [
      {
        id: "flow",
        label: "Flow (Veo)",
        url: "https://flow.google",
        hint: "Google Flow (Veo) 官方 AI 视频创作工作台",
      },
      {
        id: "gemini-video",
        label: "Gemini",
        url: "https://gemini.google.com/app",
        hint: "Google Gemini 内置 Veo 视频生成",
      },
    ],
  },
] as const;

export function getMediaPortalsByKind(kind: MediaPortalKind): MediaPortalProvider[] {
  return MEDIA_PORTAL_PROVIDERS.filter((provider) => provider.kind === kind);
}

export function findMediaPortalById(id: string): MediaPortalProvider | undefined {
  return MEDIA_PORTAL_PROVIDERS.find((provider) => provider.id === id);
}
