export interface QuickInboxImageInput {
  fileName: string;
  mimeType: string;
  dataBase64: string;
}

export interface QuickInboxFileInput {
  path: string;
  /** Only applies to files outside the current project directory; defaults to false (stay in place). */
  copyToProject?: boolean;
}

export interface QuickInboxSubmitInput {
  /** Optional active workspace ID (only used when user explicitly opts to copy an external file into workspace). */
  projectId?: string;
  /** Work vs Personal domain scope for authorized Loom reading and task isolation. */
  domainScope?: "work" | "personal";
  text?: string;
  images?: QuickInboxImageInput[];
  files?: QuickInboxFileInput[];
}

export interface QuickInboxRecordedFile {
  name: string;
  sourcePath: string;
  disposition: "project_in_place" | "external_in_place" | "copied_to_project";
  workspaceId?: string;
  workspaceRoot?: string;
  projectRelativePath?: string;
  sha256?: string;
  sizeBytes?: number;
}

export interface QuickInboxSubmitResult {
  ok: boolean;
  entryId?: string;
  date?: string;
  rawFilePath?: string;
  savedImages?: number;
  recordedFiles?: QuickInboxRecordedFile[];
  error?: string;
}

export interface QuickInboxDaySummary {
  date: string;
  entryCount: number;
  sizeBytes: number;
  updatedAt: string;
  filePath: string;
}

export interface QuickInboxDayDetail {
  date: string;
  filePath: string;
  markdown: string;
  externalPaths: string[];
  assetPaths: string[];
  preview?: {
    entries: Array<{ time: string; domain: "work" | "personal"; externalPaths: string[]; text: string }>;
    target?: { id: string; path: string; name: string; domain: "work" | "personal"; revision: string };
  };
}

export interface QuickInboxPromotion {
  domain: "work" | "personal";
  revision: string;
}
