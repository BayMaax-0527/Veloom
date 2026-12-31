import { isOfficeDocExt, isSpreadsheetExt } from "@veloom/shared/AttachmentTypes.js";
import { isImageMediaExt, isPreviewableMediaExt } from "@veloom/shared/MediaPortals.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export interface ZipEntryInfo {
  path: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  compressedBytes: number;
  modifiedAt?: number;
  encrypted?: boolean;
}

export interface ZipArchivePreviewData {
  fileName: string;
  totalEntries: number;
  totalUncompressedBytes: number;
  truncated: boolean;
  skippedUnsafeCount: number;
  entries: ZipEntryInfo[];
}

export interface ExtractZipResult {
  ok: boolean;
  targetDir?: string;
  relativeTargetDir?: string;
  extractedCount?: number;
  error?: string;
}

export interface EmlAttachmentMeta {
  index: number;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  contentId?: string;
  isInline?: boolean;
}

export interface EmlPreviewData {
  subject: string;
  from: string;
  to: string;
  cc?: string;
  date?: string;
  textBody: string;
  sanitizedHtmlBody?: string;
  blockedRemoteImagesCount: number;
  attachments: EmlAttachmentMeta[];
}

export interface SaveEmlAttachmentResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  error?: string;
}

export interface ExtraFormatFilesApi {
  inspectZipEntries?: (filePath: string, projectRoot: string) => Promise<ZipArchivePreviewData>;
  extractZipToSubfolder?: (filePath: string, projectRoot: string) => Promise<ExtractZipResult>;
  readEmlPreview?: (filePath: string, projectRoot: string) => Promise<EmlPreviewData>;
  saveEmlAttachment?: (
    filePath: string,
    projectRoot: string,
    attachmentIndex: number
  ) => Promise<SaveEmlAttachmentResult>;
  readImageDataUrl?: (
    filePath: string,
    projectRoot: string
  ) => Promise<{ dataUrl: string; size: number; mimeType: string }>;
}

const HEIC_EXTS = new Set([".heic", ".heif"]);

export function isArchiveFileExt(ext: string): boolean {
  return ext.toLowerCase() === ".zip";
}

export function isEmailDocExt(ext: string): boolean {
  return ext.toLowerCase() === ".eml";
}

export function isHeicMediaExt(ext: string): boolean {
  return HEIC_EXTS.has(ext.toLowerCase());
}

export function isLegacyXlsExt(extOrPath: string): boolean {
  return extOrPath.toLowerCase().endsWith(".xls");
}

export function isExtendedSpreadsheetExt(ext: string): boolean {
  return isSpreadsheetExt(ext) || ext.toLowerCase() === ".xls";
}

export function isExtendedOfficeDocExt(ext: string): boolean {
  return isOfficeDocExt(ext) || ext.toLowerCase() === ".ppt";
}

export function isExtendedImageExt(ext: string): boolean {
  return isImageMediaExt(ext) || isHeicMediaExt(ext);
}

export function isExtendedMediaExt(ext: string): boolean {
  return isPreviewableMediaExt(ext) || isHeicMediaExt(ext);
}

export function formatArchiveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getExtraFormatFilesApi(): ExtraFormatFilesApi | null {
  const client = tryGetVeloomClient();
  if (!client?.files) return null;
  return client.files as unknown as ExtraFormatFilesApi;
}

export async function inspectZipEntriesSafe(
  filePath: string,
  projectRoot: string
): Promise<ZipArchivePreviewData> {
  const fn = getExtraFormatFilesApi()?.inspectZipEntries;
  if (!fn) throw new Error("ZIP inspection API is unavailable");
  return fn(filePath, projectRoot);
}

export async function extractZipToSubfolderSafe(
  filePath: string,
  projectRoot: string
): Promise<ExtractZipResult> {
  const fn = getExtraFormatFilesApi()?.extractZipToSubfolder;
  if (!fn) return { ok: false, error: "ZIP extraction API is unavailable" };
  return fn(filePath, projectRoot);
}

export async function readEmlPreviewSafe(filePath: string, projectRoot: string): Promise<EmlPreviewData> {
  const fn = getExtraFormatFilesApi()?.readEmlPreview;
  if (!fn) throw new Error("EML preview API is unavailable");
  return fn(filePath, projectRoot);
}

export async function saveEmlAttachmentSafe(
  filePath: string,
  projectRoot: string,
  attachmentIndex: number
): Promise<SaveEmlAttachmentResult> {
  const fn = getExtraFormatFilesApi()?.saveEmlAttachment;
  if (!fn) return { ok: false, error: "EML attachment API is unavailable" };
  return fn(filePath, projectRoot, attachmentIndex);
}

export async function readImageDataUrlSafe(
  filePath: string,
  projectRoot: string
): Promise<{ dataUrl: string; size: number; mimeType: string }> {
  const fn = getExtraFormatFilesApi()?.readImageDataUrl;
  if (!fn) throw new Error("Image preview API is unavailable");
  return fn(filePath, projectRoot);
}
