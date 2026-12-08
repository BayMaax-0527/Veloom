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
  /** Work vs Personal domain scope for background Loom distillation & todo isolation. */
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
  distillQueued?: boolean;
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
}

export interface QuickInboxWindowContext {
  projects: Array<{ id: string; name: string; path: string }>;
  activeProjectId: string | null;
  activeWorkspaceName?: string | null;
  activeWorkspacePath?: string | null;
  activeEngineLabel: string | null;
  theme: "light" | "dark";
}
