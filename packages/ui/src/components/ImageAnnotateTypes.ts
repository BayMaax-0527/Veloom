import type { PromptAttachment } from "@veloom/shared";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export type ImageAnnotateMode = "inspect" | "compose";

export type ImageAnnotateTool = "pan" | "rect" | "arrow" | "step" | "text" | "redact" | "crop";

export type RedactStyle = "mosaic" | "solid_dark" | "solid_light";

export type BrushColorId = "red" | "amber" | "blue" | "contrast";

export interface BrushColorPreset {
  id: BrushColorId;
  labelKey:
    | "cm.annotate.colorRed"
    | "cm.annotate.colorAmber"
    | "cm.annotate.colorBlue"
    | "cm.annotate.colorContrast";
  stroke: string;
  ink: string;
  halo: string;
  swatchClass: "swatchRed" | "swatchAmber" | "swatchBlue" | "swatchContrast";
}

export const IMAGE_ANNOTATE_BRUSHES: readonly BrushColorPreset[] = [
  {
    id: "red",
    labelKey: "cm.annotate.colorRed",
    stroke: "#e11d48",
    ink: "#ffffff",
    halo: "#ffffff",
    swatchClass: "swatchRed",
  },
  {
    id: "amber",
    labelKey: "cm.annotate.colorAmber",
    stroke: "#d97706",
    ink: "#ffffff",
    halo: "#ffffff",
    swatchClass: "swatchAmber",
  },
  {
    id: "blue",
    labelKey: "cm.annotate.colorBlue",
    stroke: "#2563eb",
    ink: "#ffffff",
    halo: "#ffffff",
    swatchClass: "swatchBlue",
  },
  {
    id: "contrast",
    labelKey: "cm.annotate.colorContrast",
    stroke: "#111827",
    ink: "#ffffff",
    halo: "#ffffff",
    swatchClass: "swatchContrast",
  },
] as const;

export function getBrushPreset(id: BrushColorId): BrushColorPreset {
  return IMAGE_ANNOTATE_BRUSHES.find((item) => item.id === id) ?? IMAGE_ANNOTATE_BRUSHES[0]!;
}

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ImageAnnotateOp =
  | { id: string; kind: "rect"; colorId: BrushColorId; rect: NormalizedRect }
  | { id: string; kind: "arrow"; colorId: BrushColorId; x1: number; y1: number; x2: number; y2: number }
  | { id: string; kind: "step"; colorId: BrushColorId; x: number; y: number; index: number }
  | { id: string; kind: "text"; colorId: BrushColorId; x: number; y: number; text: string }
  | { id: string; kind: "redact"; style: RedactStyle; rect: NormalizedRect };

export interface ImageAnnotateSnapshot {
  ops: ImageAnnotateOp[];
  crop: NormalizedRect | null;
}

export interface ImageAnnotateDraftState {
  originalSrc: string;
  originalMimeType: string;
  originalName: string;
  ops: ImageAnnotateOp[];
  crop: NormalizedRect | null;
}

export interface RasterizedImageResult {
  dataUrl: string;
  dataBase64: string;
  mimeType: string;
  size: number;
  width: number;
  height: number;
}

export const MAX_CHAT_IMAGE_BYTES = 15 * 1024 * 1024;
export const MIN_REDACT_MOSAIC_BLOCK_PX = 16;

// In-memory draft store for unsent composer images. Disposed on send, remove, or session switch.
const imageAnnotateDraftStore = new Map<string, ImageAnnotateDraftState>();

export function getImageAnnotateDraft(attachmentId: string): ImageAnnotateDraftState | undefined {
  return imageAnnotateDraftStore.get(attachmentId);
}

export function setImageAnnotateDraft(attachmentId: string, state: ImageAnnotateDraftState): void {
  imageAnnotateDraftStore.set(attachmentId, {
    ...state,
    ops: state.ops.map((op) => ({ ...op })),
    crop: state.crop ? { ...state.crop } : null,
  });
}

export function disposeImageAnnotateDraft(attachmentId: string): void {
  imageAnnotateDraftStore.delete(attachmentId);
}

export function disposeImageAnnotateDrafts(attachmentIds: Iterable<string>): void {
  for (const id of attachmentIds) {
    imageAnnotateDraftStore.delete(id);
  }
}

export function clearImageAnnotateDrafts(): void {
  imageAnnotateDraftStore.clear();
}

export function getImageAnnotateDraftCount(): number {
  return imageAnnotateDraftStore.size;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function normalizeRect(x1: number, y1: number, x2: number, y2: number): NormalizedRect {
  const left = clamp01(Math.min(x1, x2));
  const top = clamp01(Math.min(y1, y2));
  const right = clamp01(Math.max(x1, x2));
  const bottom = clamp01(Math.max(y1, y2));
  return {
    x: left,
    y: top,
    w: Math.max(0, right - left),
    h: Math.max(0, bottom - top),
  };
}

export function nextStepPinIndex(ops: ReadonlyArray<ImageAnnotateOp>): number {
  let maxIndex = 0;
  for (const op of ops) {
    if (op.kind === "step" && op.index > maxIndex) {
      maxIndex = op.index;
    }
  }
  return maxIndex + 1;
}

function buildAnnotatedFileName(baseName: string, mimeType: string): string {
  const ext = mimeType.includes("jpeg") ? "jpg" : mimeType.includes("webp") ? "webp" : "png";
  const cleaned = (baseName || "annotated-image")
    .replace(/\.(?:png|jpe?g|webp|gif|heic|heif|bmp)$/i, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim()
    .slice(0, 48);
  return `${cleaned || "annotated-image"}-annotated.${ext}`;
}

export function buildAnnotatedFollowUpAttachment(
  result: Pick<RasterizedImageResult, "dataBase64" | "mimeType" | "size">,
  sourceAlt: string
): PromptAttachment {
  return {
    id: `img-annotated-${crypto.randomUUID()}`,
    kind: "image",
    name: buildAnnotatedFileName(sourceAlt, result.mimeType),
    mimeType: result.mimeType,
    dataBase64: result.dataBase64,
    size: result.size,
  };
}

export interface SanitizeEditedImageResult {
  updatedAttachment: PromptAttachment;
  revokedPath?: string;
}

/**
 * Replaces an unsent composer image attachment's bytes with the burned-in redacted/annotated copy
 * and MANDATORILY severs all local disk path / document / file identity bindings so ACP engines
 * can never bypass redaction by reading the original unredacted disk file.
 */
export function applyEditedImageToPromptAttachment(
  attachment: PromptAttachment,
  edited: Pick<RasterizedImageResult, "dataBase64" | "mimeType" | "size">,
  allAttachments: ReadonlyArray<PromptAttachment>
): SanitizeEditedImageResult {
  const oldPath = attachment.path;
  const stillReferencedByOther = Boolean(
    oldPath && allAttachments.some((other) => other.id !== attachment.id && other.path === oldPath)
  );
  const updatedAttachment: PromptAttachment = {
    ...attachment,
    dataBase64: edited.dataBase64,
    mimeType: edited.mimeType,
    size: edited.size,
    path: undefined,
    relativePath: undefined,
    documentRef: undefined,
    fileIdentity: undefined,
    isExternal: undefined,
  };
  return {
    updatedAttachment,
    revokedPath: oldPath && !stillReferencedByOther ? oldPath : undefined,
  };
}

type ChatBridgeWithTempPathRevoke = {
  revokeTempAttachmentPaths?: (paths: string[]) => Promise<{ ok: boolean; revokedCount: number }>;
};

export async function revokeTempAttachmentPathsSafe(paths: string[]): Promise<void> {
  const unique = [...new Set(paths.filter((p) => typeof p === "string" && p.trim().length > 0))];
  if (unique.length === 0) return;
  const chatBridge = tryGetVeloomClient()?.chat as ChatBridgeWithTempPathRevoke | undefined;
  const revokeFn = chatBridge?.revokeTempAttachmentPaths;
  if (typeof revokeFn !== "function") return;
  try {
    await revokeFn(unique);
  } catch {
    // Non-fatal: the attachment itself has already severed path/relativePath/documentRef/fileIdentity.
  }
}
