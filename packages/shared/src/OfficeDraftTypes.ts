import type { DocumentCompareWordSpan } from "./WorkspaceTypes.js";

export type OfficeDraftFormat = "xlsx" | "docx" | "pptx";

export interface OfficeDraftDiffRow {
  id: string;
  anchor: string;
  kind: "added" | "removed" | "modified";
  before: string;
  after: string;
  sheet?: string;
  wordDiff?: DocumentCompareWordSpan[];
}

export interface OfficeDraftMeta {
  format: OfficeDraftFormat;
  stagedPath: string;
  baseRevision: string;
  opsSummary: string;
  diffRows: OfficeDraftDiffRow[];
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  totalChanges: number;
  invalidatedCaches?: number;
  truncated?: boolean;
}
