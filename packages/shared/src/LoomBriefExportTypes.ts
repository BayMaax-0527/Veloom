import type { ExportIssue } from "./LoomExport.js";
import type { LiteDomain } from "./LoomLite.js";

export type LoomBriefExportFormat = "markdown" | "docx" | "pdf";
export type LoomBriefExportMode = "turn" | "brief" | "compiled_daily";

export type LoomBriefExportScope =
  | { mode: "turn"; turnId: string }
  | { mode: "brief"; turnId: string }
  | { mode: "compiled_daily"; date: string; domain?: LiteDomain | "all"; turnIds?: string[] };

export interface LoomBriefExportInclude {
  body: boolean;
  tables: boolean;
  artifacts: boolean;
  charts: boolean;
  events: boolean;
  sources: boolean;
  /** Unsent reply drafts are opt-in only and default to false. */
  replyDrafts: boolean;
}

export const DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE: LoomBriefExportInclude = {
  body: true,
  tables: true,
  artifacts: true,
  charts: true,
  events: true,
  sources: true,
  replyDrafts: false,
};

export interface LoomBriefExportPreviewItem {
  id: string;
  kind: "body" | "table" | "artifact" | "chart" | "event" | "source" | "reply_draft";
  title: string;
  defaultSelected: boolean;
  unsentDraft?: boolean;
}

export interface LoomBriefExportPreviewRequest {
  scope: LoomBriefExportScope;
}

export type LoomBriefExportPreview =
  | {
      ok: true;
      mode: LoomBriefExportMode;
      isCompiledDaily: boolean;
      title: string;
      versionDigest: string;
      domain: LiteDomain | "mixed";
      /** Separated from deliverable body; shown in UI preview only and never mixed into exported body. */
      sensitiveNotices: string[];
      redactedCredentialsCount: number;
      counts: {
        turns: number;
        body: number;
        tables: number;
        artifacts: number;
        charts: number;
        events: number;
        sources: number;
        replyDrafts: number;
      };
      items: LoomBriefExportPreviewItem[];
    }
  | {
      ok: false;
      error: string;
      reason?: "revoked" | "empty" | "unavailable";
    };

export interface LoomBriefExportRequest {
  scope: LoomBriefExportScope;
  versionDigest: string;
  format: LoomBriefExportFormat;
  include: LoomBriefExportInclude;
  selectedItemIds?: string[];
}

export interface LoomBriefExportFileRecord {
  relativePath: string;
  kind: "document" | "image";
  sha256: string;
  bytes: number;
}

export interface LoomBriefExportFailureRecord {
  label: string;
  issue: ExportIssue;
  file?: string;
}

export interface LoomBriefExportResult {
  status: "canceled" | "written" | "partial" | "failed";
  format: LoomBriefExportFormat;
  isCompiledDaily: boolean;
  folder?: string;
  writtenFiles: LoomBriefExportFileRecord[];
  failedItems: LoomBriefExportFailureRecord[];
  unverifiedItems: LoomBriefExportFailureRecord[];
  error?: string;
}
