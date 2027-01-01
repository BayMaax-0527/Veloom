import type { SessionDeliverableItem } from "./AgentRuntimeTypes.js";
import type {
  AvailableCommandItem,
  ElicitationRequestPayload,
  LoomRecallBlockItem,
  LoomRecallClueItem,
  MessageRecord,
  PermissionRequestPayload,
  PlanEntryItem,
  ProviderConfigState,
  ProviderId,
  SearchLocation,
  SessionRecord,
  TimelineBlock,
  ToolCallDiffPreview,
  ToolCallImagePreview,
  ToolCallItem,
  ToolCallLocationItem,
  TurnStage,
  UsageInfo,
} from "./CoreTypes.js";
import type { OfficeDraftMeta } from "./OfficeDraftTypes.js";
import type { PersonalSkillReviewDraft, PluginAuthProbeResult } from "./PluginMarketplaceTypes.js";

export interface FileEntry {
  name: string;
  path: string;
  relativePath: string;
  isDirectory: boolean;
  size: number;
  ext: string;
  mtimeMs?: number;
}

export interface PdfRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const CANVAS_SELECTION_LIMIT = 100_000;
export const CANVAS_NODE_PATH_LIMIT = 64;

export interface ActiveCanvasState {
  filePath: string;
  targetId?: string;
  title: string;
  kind: "markdown" | "text" | "mindmap" | "spreadsheet" | "pdf" | "word" | "ppt" | "office" | "other";
  selectedText?: string;
  lineRange?: [number, number];
  mindmapNodeId?: string;
  mindmapNodePath?: string[];
  sheetRange?: string;
  pageNumber?: number;
  regionRect?: PdfRegionRect;
  paragraphIndex?: number;
  slideNumber?: number;
  slideBlockId?: string;
  revision?: string;
}

export interface WordBlockPreview {
  /** Native DOCX paragraphs; preview indexes count a whole table or list once. */
  startParagraph?: number;
  endParagraph?: number;
  cellParagraphs?: ([number, number] | null)[][];
  id: string;
  index: number;
  type: "heading" | "paragraph" | "list" | "table";
  level?: number;
  text: string;
  rows?: string[][];
}

export interface PptTextRunPreview {
  text: string;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  fontFamily?: string;
}

export interface PptParagraphPreview {
  align?: "left" | "center" | "right" | "justify";
  bullet?: string;
  level?: number;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  lineHeight?: number;
  lineHeightPt?: number;
  runs: PptTextRunPreview[];
}

export interface PptTableCellPreview {
  text: string;
  colIndex?: number;
  colSpan?: number;
  rowSpan?: number;
  fill?: string;
  color?: string;
  bold?: boolean;
  align?: "left" | "center" | "right";
  fontSizePt?: number;
}

export interface PptBlockPreview {
  id: string;
  kind: "title" | "text" | "table" | "image" | "shape";
  text: string;
  rows?: string[][];
  tableIndex?: number;
  imageIndex?: number;
  box?: PdfRegionRect;
  decorative?: boolean;
  rotation?: number;
  shapeKind?: "rect" | "roundRect" | "ellipse" | "line";
  fill?: string;
  borderColor?: string;
  borderWidthPt?: number;
  textAlign?: "left" | "center" | "right" | "justify";
  verticalAlign?: "top" | "middle" | "bottom";
  paddingPt?: [number, number, number, number];
  paragraphs?: PptParagraphPreview[];
  imageDataUrl?: string;
  objectFit?: "contain" | "cover";
  styledRows?: PptTableCellPreview[][];
  colWidths?: number[];
}

export interface PptSlidePreview {
  slideNumber: number;
  title: string;
  blocks: PptBlockPreview[];
  notes: string;
  background?: string;
  backgroundImageDataUrl?: string;
  slideWidthPx?: number;
  slideHeightPx?: number;
}

export interface OfficePreviewData {
  kind: "pdf" | "word" | "ppt";
  /** Desktop PDFs travel as bytes. Converted document layers and legacy readers use Base64. */
  pdfBytes?: ArrayBuffer;
  pdfBase64?: string;
  libreOfficeUsed?: boolean;
  pdfCjkDegraded?: boolean;
  readOnly?: boolean;
  wordBlocks?: WordBlockPreview[];
  pptSlides?: PptSlidePreview[];
  aspectRatio?: number;
  warnings?: string[];
  revision?: string;
}

export interface CanvasDraftRecord {
  draftId: string;
  targetId: string;
  filePath: string;
  kind?: "text" | "mindmap" | "office";
  originalText: string;
  replacement: string;
  rationale: string;
  status: "pending" | "applied" | "rejected";
  createdAt: string;
  baseRevision?: string;
  projectRoot?: string;
  officeMeta?: OfficeDraftMeta;
}

export interface DraftResolutionInput {
  draftId: string;
  status: "applied" | "rejected";
  projectRoot: string;
  nextContent?: string;
  expectedRevision?: string;
  saveAsCopy?: boolean;
}

export type DraftResolution =
  | { ok: true; updatedContent?: string; revision?: string; copyPath?: string }
  | { ok: false; error: string; conflict?: boolean };

export interface SpreadsheetSheetPreview {
  rowOffset?: number;
  columnOffset?: number;
  name: string;
  rows: string[][];
  /** Original numbers in this visible window. Display strings may be rounded, grouped or scaled. */
  numericRows?: (number | null)[][];
  totalRows: number;
  totalCols: number;
}

export interface SpreadsheetPreviewData {
  sheets: SpreadsheetSheetPreview[];
  truncated: boolean;
  revision?: string;
  readOnly?: boolean;
}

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

export interface MergeFilesToPdfInput {
  projectRoot: string;
  filePaths: string[];
  outputFileName?: string;
  targetDir?: string | null;
}

export interface MergeFilesToPdfResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  pageCount?: number;
  sourceCount?: number;
  error?: string;
}

export interface PackCleanZipInput {
  projectRoot: string;
  paths: string[];
  outputFileName?: string;
  targetDir?: string | null;
}

export interface PackCleanZipResult {
  ok: boolean;
  savedPath?: string;
  relativePath?: string;
  entryCount?: number;
  skippedJunkCount?: number;
  skippedProtectedCount?: number;
  skippedSymlinks?: string[];
  totalBytes?: number;
  error?: string;
}

export interface ExportMarkdownTableXlsxInput {
  headers: string[];
  rows: string[][];
  title?: string;
  projectRoot?: string | null;
  saveToSpace?: boolean;
}

export interface ExportMarkdownTableXlsxResult {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  relativePath?: string;
  error?: string;
}

export interface LoomNoteFields {
  title: string;
  tags: string[];
  summary: string;
}

export interface LoomNoteWriteInput {
  slug?: string;
  title: string;
  tags?: string[];
  summary?: string;
  content: string;
  mode?: "append" | "replace" | "create";
  expectedRevision?: string;
}

export interface LoomNoteMetadataUpdate {
  slug: string;
  base: LoomNoteFields;
  changes: Partial<LoomNoteFields>;
}

export interface LoomFileSnapshot {
  revision: string | null;
  path: string;
  content: string;
  updatedAt: string | null;
  chars: number;
}

export interface LoomNoteMeta {
  slug: string;
  title: string;
  tags: string[];
  summary: string;
  path: string;
  relativePath: string;
  updatedAt: string;
  size: number;
}

export interface LoomProfile {
  id: string;
  name: string;
  description: string;
  dir: string;
  createdAt: string;
}

export interface LoomRegistryState {
  activeLoomId: string | null;
  looms: LoomProfile[];
}

export interface LoomOverview {
  loomId?: string;
  loomName?: string;
  dir: string;
  initialized: boolean;
  summary: LoomFileSnapshot;
  index: LoomFileSnapshot;
  notes: LoomNoteMeta[];
}

export interface LoomSearchHit {
  slug: string;
  title: string;
  relativePath: string;
  tags: string[];
  updatedAt: string;
  snippet: string;
}

export interface LoomTodoItem {
  id: string;
  text: string;
  done: boolean;
  relativePath: string;
  noteTitle: string;
  lineNumber: number;
}

export interface ScheduledTaskPermissions {
  /** Explicitly attached detail bindings only. Missing in older jobs, which never opt in implicitly. */
  calendarSources?: string[];
  projectWrites: boolean;
  commands: boolean;
  externalMcp: boolean;
  webSearch?: boolean;
  nativeAgent: boolean;
  loomWrites: boolean;
}

export interface ScheduledLoomTarget {
  id: string;
  dir: string;
  cycleMode?: "fast" | "slow";
}
export interface DingTalkScheduleSource {
  profile: string;
  groupId: string | null;
}

export interface ScheduledTaskRecord {
  id: string;
  projectId: string;
  name: string;
  cron: string;
  enabled: boolean;
  /** Derived by the desktop from the stored rule. Such entries can only be inspected, stopped or removed. */
  retiredReason?: string;
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  prompt: string;
  selectedSkillId?: string | null;
  mindmapPath: string | null;
  docPaths: string[];
  externalPaths: string[];
  permissions: ScheduledTaskPermissions;
  loom: ScheduledLoomTarget | null;
  dingtalk: DingTalkScheduleSource | null;
  scheduleSince: string;
  lastScheduledAt: string | null;
  collectionCursor: string | null;
  collectionPendingUntil: string | null;
  lastRunAt: string | null;
  lastRunStatus: ScheduledTaskRunRecord["status"] | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledTaskInput {
  id?: string;
  projectId: string;
  name: string;
  cron: string;
  enabled: boolean;
  providerId: ProviderId;
  modelId?: string | null;
  thoughtLevel?: string | null;
  prompt: string;
  selectedSkillId?: string | null;
  mindmapPath?: string | null;
  docPaths?: string[];
  externalPaths?: string[];
  permissions?: Partial<ScheduledTaskPermissions>;
  loomId?: string | null;
  loomCycleMode?: "fast" | "slow" | null;
  dingtalk?: DingTalkScheduleSource;
}

export interface ScheduledRunRetry {
  runId: string;
  answer?: string;
  paths?: string[];
}

export interface ScheduledTaskRunRecord {
  replication?: {
    skillId: string;
    cron: string;
    prompt: string;
    question?: string;
    answers?: { question?: string; answer: string }[];
    paths?: string[];
    generated?: string[];
    files?: SessionDeliverableItem[];
  };
  id: string;
  taskId: string;
  projectId: string;
  providerId: ProviderId;
  status: "running" | "succeeded" | "failed" | "cancelled" | "partial";
  startedAt: string;
  scheduledAt: string | null;
  finishedAt: string | null;
  summary: string;
  output: string;
  blocks?: TimelineBlock[];
  error: string | null;
}

export interface ProjectContentSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  glob?: string;
  subdir?: string;
  contextLines?: number;
  filesOnly?: boolean;
  maxMatches?: number;
}

export interface ProjectContentSearchMatch {
  location?: SearchLocation;
  line: number;
  column: number;
  text: string;
  matchStart: number;
  matchEnd: number;
  isContext?: boolean;
}

export interface ProjectContentSearchFileGroup {
  filePath: string;
  relativePath: string;
  matches: ProjectContentSearchMatch[];
}

export interface ProjectContentSearchResult {
  query: string;
  files: ProjectContentSearchFileGroup[];
  totalMatches: number;
  truncated: boolean;
  engine: "rg" | "node";
}

export interface GitFileChange {
  path: string;
  relativePath: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  oldPath?: string;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  error?: string;
}

export interface GitDiffResult {
  relativePath: string;
  staged: boolean;
  isBinary: boolean;
  isUntracked: boolean;
  oldContent: string;
  newContent: string;
  patch: string;
}

export type TerminalEvent =
  { type: "data"; id: string; data: string } | { type: "exit"; id: string; exitCode: number };

export type HistoryPreviewEvent = {
  type: "history_preview";
  sessionId: string;
  sessionTitle?: string;
  projectName?: string;
  requestId: string;
  target: string;
  source: string;
  full: string;
  retryText?: string;
  summary: string;
  limit: number;
  current: string[];
  materials: { id: string; name: string; selectable: boolean }[];
};
export type StreamEvent =
  | HistoryPreviewEvent
  | { type: "turn_started"; sessionId: string; providerId: ProviderId; startedAt: number }
  | { type: "turn_stage"; sessionId: string; stage: TurnStage; label: string }
  | {
      type: "loom_recall";
      sessionId: string;
      hits: LoomRecallBlockItem[];
      linkedClues: LoomRecallClueItem[];
    }
  | { type: "text_delta"; sessionId: string; text: string }
  | { type: "thought_delta"; sessionId: string; text: string }
  | {
      type: "image_block";
      sessionId: string;
      mimeType: string;
      dataBase64?: string;
      url?: string;
      localPath?: string;
      relativePath?: string;
      byteSize?: number;
      storageScope?: import("./CoreTypes.js").ImageStorageScope;
      alt?: string;
    }
  | { type: "tool_call"; sessionId: string; tool: ToolCallItem }
  | {
      type: "tool_call_update";
      sessionId: string;
      toolCallId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      locations?: ToolCallLocationItem[];
      inputPreview?: string;
      outputPreview?: string;
      diffs?: ToolCallDiffPreview[];
      images?: ToolCallImagePreview[];
    }
  | {
      type: "plan_update";
      sessionId: string;
      planId: string;
      format: "items" | "markdown";
      entries?: PlanEntryItem[];
      markdown?: string;
      path?: string | null;
    }
  | { type: "plan_removed"; sessionId: string; planId: string }
  | { type: "notice"; sessionId: string; severity: string; title: string; description?: string }
  | {
      type: "compaction_update";
      sessionId: string;
      compactionId: string;
      status: string;
      summary?: string;
      summaryDelta?: string;
      error?: string;
    }
  | { type: "usage_update"; sessionId: string; usage: UsageInfo }
  | { type: "session_updated"; sessionId: string; session: SessionRecord }
  | { type: "commands_updated"; sessionId: string; providerId: ProviderId; commands: AvailableCommandItem[] }
  | { type: "permission_request"; sessionId: string; request: PermissionRequestPayload }
  | { type: "permission_resolved"; sessionId: string; requestId: string }
  | { type: "elicitation_request"; sessionId: string; request: ElicitationRequestPayload }
  | { type: "elicitation_resolved"; sessionId: string; requestId: string }
  | { type: "session_compacted"; sessionId: string }
  | { type: "config_updated"; sessionId: string; config: ProviderConfigState }
  | { type: "turn_completed"; sessionId: string; stopReason: string; message: MessageRecord }
  | {
      type: "turn_steer_committed";
      sessionId: string;
      assistantMessage?: MessageRecord;
      userMessage: MessageRecord;
      providerId: ProviderId;
      startedAt: number;
    }
  | { type: "turn_released"; sessionId: string; outcome?: "completed" | "cancelled" | "error" }
  | { type: "turn_error"; sessionId: string; error: string }
  | { type: "app_state_restored" }
  | { type: "approvals_cleared"; providerId?: string }
  | { type: "draft_proposed"; draft: CanvasDraftRecord }
  | { type: "draft_updated"; draft: CanvasDraftRecord }
  | {
      type: "workbench_focus";
      sessionId: string;
      projectRoot: string;
      view: "file" | "changes_drafts" | "changes_git";
      path?: string;
      relativePath?: string;
      draftId?: string;
      anchor?: string;
    }
  | { type: "file_changed"; filePath: string }
  | {
      type: "project_path_changed";
      projectRoot: string;
      changes: Array<{ from: string; to: string }>;
    }
  | {
      type: "project_file_deleted";
      projectRoot: string;
      path: string;
    }
  | {
      type: "browser_open_url";
      url: string;
      sessionId?: string;
      projectId?: string;
      source?: "bridge" | "webview";
    }
  | {
      type: "personal_skill_review_request";
      requestId: string;
      loomi?: boolean;
      draft: PersonalSkillReviewDraft;
    }
  | { type: "personal_skill_review_resolved"; requestId: string; loomi?: boolean; saved?: boolean }
  | {
      type: "browser_download_updated";
      id: string;
      fileName: string;
      savePath?: string;
      receivedBytes: number;
      totalBytes: number;
      state: "progressing" | "completed" | "cancelled" | "interrupted";
    }
  | { type: "schedule_run_updated"; taskId: string; run: ScheduledTaskRunRecord }
  | {
      type: "web_grounding";
      sessionId: string;
      grounding: import("./WebSearchTypes.js").WebSearchGroundingPayload;
    }
  | { type: "theme_changed"; resolvedTheme: "light" | "dark" }
  | {
      type: "workbench_preferences_changed";
      theme: import("./CoreTypes.js").ThemePreference;
      contentFontSize?: number;
      codeFontSize?: number;
      enterKeyMode?: import("./CoreTypes.js").EnterKeyMode;
      loomEnabled?: boolean;
    }
  | { type: "plugin_auth_changed"; result: PluginAuthProbeResult };
