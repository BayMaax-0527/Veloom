import { tryGetVeloomClient } from "../services/VeloomClient.js";

export type DocumentCompareSheetAlignMode = "coordinate" | "first_column_key";

export interface DocumentCompareRequest {
  projectRoot: string;
  basePath: string;
  targetPath: string;
  sheetAlignMode?: DocumentCompareSheetAlignMode;
}

export interface DocumentCompareWordSpan {
  kind: "equal" | "added" | "removed";
  value: string;
}

export interface DocumentCompareTextHunk {
  id: string;
  kind: "added" | "removed" | "modified";
  locationLabel: string;
  baseLocation?: string;
  targetLocation?: string;
  baseText: string;
  targetText: string;
  wordDiff?: DocumentCompareWordSpan[];
}

export interface DocumentCompareCellChange {
  rowKey?: string;
  address: string;
  baseValue: string;
  targetValue: string;
  baseFormula?: string;
  targetFormula?: string;
}

export interface DocumentCompareSheetDiff {
  sheetName: string;
  status: "added" | "removed" | "modified" | "unchanged";
  changedCells: DocumentCompareCellChange[];
  truncated?: boolean;
}

export interface DocumentCompareResult {
  ok: boolean;
  kind?: "text" | "spreadsheet";
  baseFileName?: string;
  targetFileName?: string;
  baseRelativePath?: string;
  targetRelativePath?: string;
  sheetAlignMode?: DocumentCompareSheetAlignMode;
  summary?: {
    addedCount: number;
    removedCount: number;
    modifiedCount: number;
    totalChanges: number;
    identical: boolean;
    elapsedMs: number;
  };
  textHunks?: DocumentCompareTextHunk[];
  sheetDiffs?: DocumentCompareSheetDiff[];
  truncated?: boolean;
  aiReviewPrompt?: string;
  error?: string;
}

export interface DocumentCompareOpenRequest {
  basePath: string;
  targetPath?: string;
  seq: number;
}

const COMPARABLE_DOC_EXTS = new Set([
  ".docx",
  ".doc",
  ".pdf",
  ".md",
  ".markdown",
  ".txt",
  ".xlsx",
  ".xls",
  ".csv",
  ".tsv",
]);

export function isComparableDocumentExt(extOrName: string): boolean {
  const lower = extOrName.toLowerCase();
  if (COMPARABLE_DOC_EXTS.has(lower)) return true;
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && COMPARABLE_DOC_EXTS.has(lower.slice(dot));
}

let pendingCompareBasePath: string | null = null;
let lastCompareRequest: DocumentCompareOpenRequest | null = null;
let compareReqSeq = 0;
let pendingCompareOpenSeq = 0;

const compareListeners = new Set<(req: DocumentCompareOpenRequest) => void>();
const baseListeners = new Set<(basePath: string | null) => void>();

export function getPendingCompareBase(): string | null {
  return pendingCompareBasePath;
}

export function setPendingCompareBase(filePath: string | null): void {
  pendingCompareBasePath = filePath;
  for (const listener of baseListeners) listener(pendingCompareBasePath);
}

export function getLastCompareRequest(): DocumentCompareOpenRequest | null {
  return lastCompareRequest;
}

export function consumePendingCompareOpen(): boolean {
  if (pendingCompareOpenSeq <= 0) return false;
  pendingCompareOpenSeq = 0;
  return true;
}

export function clearCompareEventState(): void {
  pendingCompareBasePath = null;
  lastCompareRequest = null;
  pendingCompareOpenSeq = 0;
  for (const listener of baseListeners) listener(null);
}

export function openDocumentCompare(params: { basePath: string; targetPath?: string }): void {
  const req: DocumentCompareOpenRequest = {
    basePath: params.basePath,
    ...(params.targetPath ? { targetPath: params.targetPath } : {}),
    seq: ++compareReqSeq,
  };
  lastCompareRequest = req;
  pendingCompareOpenSeq = req.seq;
  for (const listener of compareListeners) listener(req);
}

export function subscribeDocumentCompare(listener: (req: DocumentCompareOpenRequest) => void): () => void {
  compareListeners.add(listener);
  return () => {
    compareListeners.delete(listener);
  };
}

export function subscribePendingCompareBase(listener: (basePath: string | null) => void): () => void {
  baseListeners.add(listener);
  return () => {
    baseListeners.delete(listener);
  };
}

interface CompareFilesApi {
  compareDocuments?: (input: DocumentCompareRequest) => Promise<DocumentCompareResult>;
}

export async function compareDocumentsSafe(input: DocumentCompareRequest): Promise<DocumentCompareResult> {
  const api = tryGetVeloomClient()?.files as unknown as CompareFilesApi | undefined;
  if (!api?.compareDocuments) {
    return { ok: false, error: "Document comparison API is unavailable" };
  }
  return api.compareDocuments(input);
}
