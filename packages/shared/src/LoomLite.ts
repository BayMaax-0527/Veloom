export type LiteDomain = "work" | "personal";
export type LiteState = "open" | "acknowledged" | "in_progress" | "done" | "cancelled";
export interface LiteFilePlan {
  id: string;
  revision: number;
  fileRef: string;
  title?: string;
  optionId?: string;
  intent:
    | { op: "move_detail"; rowRef: string; destinationSheet: string }
    | { op: "replace_text"; before: string; after: string };
  preview?: string;
  /** Bounded display data from the host's independently verified XLSX result. */
  workbook?: {
    source: string;
    row: number;
    destination: string;
    cells: { label: string; value: string }[];
    totals: { label: string; before: number; remaining: number; moved: number }[];
  };
  verified?: boolean;
  seal?: string;
  error?: string;
  edited?: boolean;
  dependencies?: LiteCitation[];
}
export interface LiteReplyDraft {
  deliveryAvailable?: boolean;
  id: string;
  revision: number;
  sourceRef: string;
  bodyText: string;
  subject: string;
  channel: "email" | "plugin";
  recipient?: string;
  /** Explicitly user-added Cc email addresses only (legacy drafts omit / empty; Bcc forbidden). */
  cc?: string[];
  attachmentRefs?: string[];
  /** Plugin dispatch action name when channel === "plugin" (e.g. "send_group_message" / "create_task"). */
  pluginActionName?: string;
  /** Editable task metadata for structured plugin task creation (e.g. Feishu create_task). */
  taskMeta?: { assignee?: string; dueAt?: string; tasklist?: string };
  edited?: boolean;
  dependencies?: LiteCitation[];
}
export interface LiteCitation {
  originalId: string;
  quote?: string;
  title?: string;
  text?: string;
  at?: number;
  locator?: string;
  factId?: string;
}
export interface LiteFactView {
  id: string;
  text: string;
  validFrom: number;
  invalidAt?: number;
  createdAt: number;
  recordedUntil?: number;
  ownerCorrection?: boolean;
  basisKind?: "evidence" | "owner" | "inferred";
  factKind?: "constraint" | "decision" | "preference" | "event" | "hypothesis";
  scopeTarget?: string;
  preferenceEvidenceCount?: number;
  preferenceStopped?: boolean;
  citations: LiteCitation[];
}
export interface LiteTableColumn {
  key: string;
  label: string;
  align?: "left" | "right";
}
export interface LiteTableView {
  revision?: number;
  edited?: boolean;
  id: string;
  title: string;
  columns: LiteTableColumn[];
  rows: Array<Record<string, string | number>>;
  totalRows?: number;
  summary?: string;
  sourceLabel?: string;
}
export interface LiteEventProposal {
  revision?: number;
  id: string;
  title: string;
  startAt: number;
  endAt: number;
  allDay?: boolean;
  timezone?: string;
  location?: string;
  notes?: string;
  organizer?: string;
  attendees?: string[];
  /** Explicitly user-selected valid attendee emails only (never inferred from names). */
  attendeeEmails?: string[];
  /** Authorized writable macOS calendar feed ID when prepared for direct EventKit write (B2-04). */
  targetCalendarId?: string;
  sourceLabel?: string;
  conflict?: {
    title: string;
    startAt: number;
    endAt: number;
    overlapMinutes?: number;
    suggestedSlot?: { startAt: number; endAt: number; note?: string };
  };
}
export interface LiteArtifactView {
  revision?: number;
  edited?: boolean;
  projectId?: string;
  digest?: string;
  id: string;
  kind: "document" | "mindmap" | "html";
  title: string;
  summary?: string;
  filePath?: string;
  content?: string;
  meta?: string;
  branches?: Array<{ title: string; count?: number }>;
}
export interface LiteConfirmProposal {
  id: string;
  title: string;
  subtitle?: string;
  impacts: Array<{ label: string; value: string }>;
  confirmLabel?: string;
  declineLabel?: string;
  status?: "pending" | "confirmed" | "declined";
}
export interface LiteFacets {
  execution?: { projectId?: string; workspace?: string; scope?: string; previousCardId?: string };
  chosenOptionId?: string;
  advice?: {
    summary?: string;
    options?: Array<{ id: string; title: string }>;
    steps?: string[];
    evidence?: LiteCitation[];
  };
  filePlans?: LiteFilePlan[];
  replyDrafts?: LiteReplyDraft[];
  tables?: LiteTableView[];
  events?: LiteEventProposal[];
  artifacts?: LiteArtifactView[];
  confirm?: LiteConfirmProposal;
  memoryInspect?: string[];
  sensitive?: string;
}
export interface LiteCardView {
  id: string;
  workId?: string;
  turnId?: string;
  title: string;
  statusBadge: string;
  dueLabel?: string;
  preparedSummary: string;
  facets: LiteFacets;
  citations: LiteCitation[];
  facts: LiteFactView[];
  state: "open" | "prepared" | "superseded" | "handled" | "dismissed";
  updatedAt: number;
  domain: LiteDomain;
}
export interface LiteWorkView {
  id: string;
  revision: number;
  kind: "owner_todo" | "awaiting_other" | "standing_watch";
  domain: LiteDomain;
  title: string;
  progress: LiteState;
  note: string;
  muted: boolean;
  dueAt?: number;
  dueLabel?: string;
  paths: string[];
  citations: LiteCitation[];
  sensitive?: string;
  waitingOnWorkId?: string;
  waitingLabel?: string;
  waitingCondition?: string;
  updatedAt: number;
}
export interface LiteTurn {
  requestId?: string;
  attachments?: { id: string; name: string }[];
  id: string;
  role: "assistant_proactive" | "user" | "assistant_reply";
  text: string;
  createdAt: number;
  domain: LiteDomain;
  unread: boolean;
}
export interface LiteExecution {
  requestId: string;
  label: string;
  origin: "main" | "popup";
  startedAt: number;
  sequence: number;
  waitingForInput?: boolean;
}
export type LiteProductPreview =
  | { kind: "sheet"; data: import("./WorkspaceTypes.js").SpreadsheetPreviewData }
  | { kind: "office"; data: import("./WorkspaceTypes.js").OfficePreviewData }
  | { kind: "text" | "mindmap"; text: string };
export interface LiteGrant {
  id: string;
  domain: LiteDomain;
  kind: "temporary" | "delegation";
  title: string;
  detail: string;
  until: number;
}
export interface LiteSearchCursor {
  createdAt: number;
  id: string;
}
export interface LiteSearchIndexStatus {
  complete: boolean;
  indexedTurns: number;
  totalTurns: number;
  indexedCards: number;
  totalCards: number;
  pendingDirty: number;
}
export interface LiteSearchHit {
  id: string;
  kind: "turn" | "card" | "fact";
  targetId: string;
  domain: LiteDomain;
  createdAt: number;
  title: string;
  subtitle: string;
  snippet?: string;
  turnId?: string;
  cardId?: string;
  workId?: string;
  productId?: string;
  productKind?: "table" | "artifact" | "event" | "reply_draft" | "file_plan" | "advice" | "confirm";
  productTitle?: string;
  hasDeliverables: boolean;
  statusBadge?: string;
  cardState?: LiteCardView["state"];
}
export interface LiteSearchResult {
  hits: LiteSearchHit[];
  nextCursor?: LiteSearchCursor;
  indexing: LiteSearchIndexStatus;
}
export interface LiteWindowState {
  mode: "latest" | "around";
  anchorTurnId?: string;
  anchorFound?: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
  newerCount?: number;
}
export interface LiteView {
  grants?: LiteGrant[];
  preview?: LiteProductPreview;
  executions?: LiteExecution[];
  models?: {
    providerId: string;
    modelId?: string;
    label: string;
    modes?: import("./CoreTypes.js").SelectOption[];
    currentModeId?: string | null;
  }[];
  turns: LiteTurn[];
  cards: LiteCardView[];
  work: LiteWorkView[];
  gaps: string[];
  more?: boolean;
  search?: LiteSearchResult;
  window?: LiteWindowState;
}
export type LiteRequest =
  | {
      op: "previewProduct";
      cardId: string;
      productId: string;
      revision: number;
      target?: import("./CoreTypes.js").SpreadsheetSearchLocation;
    }
  | { op: "openProduct"; cardId: string; productId: string; revision: number }
  | { op: "saveProduct"; cardId: string; productId: string; revision: number }
  | { op: "stop"; requestId: string }
  | ({ op: "revokeGrant" } & Pick<LiteGrant, "kind" | "id" | "domain">)
  | { op: "view"; limit?: number; aroundTurnId?: string; before?: number; after?: number }
  | {
      op: "search";
      query?: string;
      domain?: LiteDomain | "all";
      date?: string;
      deliverablesOnly?: boolean;
      limit?: number;
      cursor?: LiteSearchCursor;
    }
  | { op: "read"; turnIds: string[] }
  | { op: "create"; requestId: string; title: string; paths?: string[]; dueAt?: number; domain?: LiteDomain }
  | {
      op: "update";
      workId: string;
      revision: number;
      progress?: LiteState;
      muted?: boolean;
      title?: string;
      dueAt?: number | null;
      waitingOnWorkId?: string | null;
      waitingCondition?: string | null;
    }
  | {
      op: "chat";
      requestId?: string;
      attachments?: import("./CoreTypes.js").PromptAttachment[];
      projectId?: string;
      productId?: string;
      productRevision?: number;
      providerId?: string;
      modelId?: string;
      text: string;
      focusedCardId?: string;
      focusedTurnId?: string;
      focusedCardIds?: string[];
      workId?: string;
      domain?: LiteDomain;
      modeId?: string;
      access?: import("./TaskAccess.js").TaskAccess;
      webSearch?: import("./WebSearchTypes.js").WebSearchTurnRequest;
    }
  | { op: "choose"; cardId: string; optionId: string }
  | { op: "dismiss"; cardId: string }
  | { op: "correct"; factId: string; text: string; validFrom?: number }
  | { op: "undo"; factId: string }
  | { op: "stopPreference"; factId: string }
  | {
      op: "edit";
      cardId: string;
      productId: string;
      revision: number;
      bodyText: string;
      subject?: string;
      cc?: string[];
      attachmentRefs?: string[];
      targetCalendarId?: string;
      taskMeta?: { assignee?: string; dueAt?: string; tasklist?: string };
    };
