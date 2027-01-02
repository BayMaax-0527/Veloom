export type LiteDomain = "work" | "personal";
export type LiteState = "open" | "acknowledged" | "in_progress" | "done" | "cancelled";
export type LiteCellScalar = string | number | boolean | null;
export interface LitePublicEvidenceView {
  url: string;
  quote: string;
  title?: string;
  readAt?: string;
  published?: string | null;
  scope?: string;
  relation?: "supports" | "contradicts" | "context";
}
export interface LiteSupplementCandidate {
  id: string;
  code?: string;
  projectId: string;
  projectName?: string;
  relativePath: string;
  fileIdentity?: string;
  label: string;
  purpose: string;
  until?: string;
  cardId?: string;
  domain?: LiteDomain;
}
export interface LiteFilePlan {
  id: string;
  revision: number;
  fileRef: string;
  title?: string;
  optionId?: string;
  intent:
    | { op: "move_detail"; rowRef: string; destinationSheet: string }
    | { op: "replace_text"; before: string; after: string }
    | { op: "replace_hunks"; hunks: { before: string; after: string }[] }
    | {
        op: "update_cells";
        sheet: string;
        rowRef: string;
        edits: {
          columnHeader: string;
          beforeValue: LiteCellScalar;
          afterValue: LiteCellScalar;
        }[];
      }
    | {
        op: "append_detail_row";
        sheet: string;
        values: LiteCellScalar[];
      };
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
  /** Optional reply expectation for post-delivery natural follow-up tracking (VEL-DEEP-02). */
  followUpExpectation?: {
    expectsReply: boolean;
    expectedByMs?: number;
    counterpartyName?: string;
    topic?: string;
  };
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
  projectId?: string;
  sourceCategory?: string;
  audioSeconds?: number;
  captureDocumentPath?: string;
  publicEvidence?: LitePublicEvidenceView[];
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
  styleCategory?: "tone" | "salutation" | "structure" | "reporting";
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
export interface LiteAdviceOption {
  id: string;
  title: string;
  pros?: string;
  risk?: string;
  recommended?: boolean;
}
export interface LiteAdvice {
  summary?: string;
  options?: LiteAdviceOption[];
  steps?: string[];
  unknowns?: string[];
  evidence?: LiteCitation[];
}
export interface LiteFacets {
  execution?: { projectId?: string; workspace?: string; scope?: string; previousCardId?: string };
  chosenOptionId?: string;
  advice?: LiteAdvice;
  filePlans?: LiteFilePlan[];
  replyDrafts?: LiteReplyDraft[];
  tables?: LiteTableView[];
  events?: LiteEventProposal[];
  artifacts?: LiteArtifactView[];
  confirm?: LiteConfirmProposal;
  memoryInspect?: string[];
  publicEvidence?: LitePublicEvidenceView[];
  supplementCandidates?: LiteSupplementCandidate[];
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
  publicEvidence?: LitePublicEvidenceView[];
  supplementCandidates?: LiteSupplementCandidate[];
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
export type LoomiReplicationScope = Pick<
  Extract<LiteRequest, { op: "chat" }>,
  "projectId" | "domain" | "focusedCardId" | "focusedCardIds" | "workId" | "focusedTurnId" | "productId"
>;
export type LoomiReplicationModelOverride = {
  providerId?: string;
  modelId?: string;
  modeId?: string;
};
export type LoomiReplicationAction =
  | "pause"
  | "resume"
  | "clear"
  | ({ action: "resume" } & LoomiReplicationModelOverride)
  | (import("./AgentRuntimeTypes.js").UserQuestionSubmitInput & LoomiReplicationModelOverride)
  | ({
      text: string;
      attachments?: import("./CoreTypes.js").PromptAttachment[];
      privacyProtected?: boolean;
    } & LoomiReplicationModelOverride);
export interface LoomiReplicationState {
  sessionId: string;
  goal: import("./AgentPhase4Types.js").SessionGoalState | null;
  pendingQuestion: import("./AgentRuntimeTypes.js").UserQuestionRequest | null;
}
export interface LiteExecution {
  sessionId?: string;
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
export interface LiteAliasGroupView {
  canonical: string;
  members: string[];
  factIds: string[];
}
export interface LiteUnboundAliasView {
  factId: string;
  left: string;
  right: string;
  createdAt: number;
}
export interface LiteMutedWorkView {
  workId: string;
  revision: number;
  title: string;
  kind: "owner_todo" | "awaiting_other" | "standing_watch";
  counterpartyName?: string;
  updatedAt: number;
}
export interface LiteMemoryDrawerView {
  domain: LiteDomain;
  generatedAt: number;
  rulesAndPreferences: LiteFactView[];
  keyFacts: LiteFactView[];
  aliases: LiteAliasGroupView[];
  unboundAliases: LiteUnboundAliasView[];
  mutedWorks: LiteMutedWorkView[];
  downgradedTopics: LiteFactView[];
}
export interface LiteUpcomingMeetingSummary {
  originalId: string;
  domain?: LiteDomain;
  title: string;
  startAt: number;
  endAt: number;
  allDay?: boolean;
  location?: string;
  organizer?: string;
  attendees: string[];
}
export interface LitePreMeetingBriefView {
  domain: LiteDomain;
  generatedAt: number;
  query: string;
  meeting?: LiteUpcomingMeetingSummary;
  matchedEntities: string[];
  ambiguousAliases: string[];
  openTodos: LiteWorkView[];
  awaitingOthers: LiteWorkView[];
  ownCommitments: LiteFactView[];
  recentOriginals: LiteCitation[];
  applicableConstraints: LiteFactView[];
  coverageNote?: string;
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
  supplementCandidates?: LiteSupplementCandidate[];
  memoryDrawer?: LiteMemoryDrawerView;
  preMeetingBrief?: LitePreMeetingBriefView;
  publishedBriefTurnId?: string;
  upcomingMeetings?: LiteUpcomingMeetingSummary[];
}
export interface LiteApproveSupplementRequest {
  op: "approve_supplement";
  id?: string;
  code?: string;
  candidateId?: string;
  fileIdentity?: string;
  cardId?: string;
  projectId?: string;
  relativePath?: string;
  purpose?: string;
  until?: string;
  domain?: LiteDomain;
  retain?: boolean;
  decline?: boolean;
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
      selectedSkillId?: string;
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
      privacyProtected?: boolean;
      access?: import("./TaskAccess.js").TaskAccess;
      webSearch?: import("./WebSearchTypes.js").WebSearchTurnRequest;
    }
  | { op: "choose"; cardId: string; optionId: string }
  | { op: "dismiss"; cardId: string; muteTopic?: boolean }
  | { op: "correct"; factId: string; text: string; validFrom?: number }
  | { op: "undo"; factId: string }
  | { op: "stopPreference"; factId: string }
  | { op: "memoryDrawer"; domain?: LiteDomain }
  | { op: "withdrawFact"; factId: string; domain?: LiteDomain }
  | { op: "unbindAlias"; domain?: LiteDomain; left: string; right: string }
  | { op: "rebindAlias"; factId: string; domain?: LiteDomain }
  | { op: "upcomingMeetings"; domain?: LiteDomain }
  | { op: "preMeetingBrief"; domain?: LiteDomain; meetingOriginalId?: string; personQuery?: string }
  | { op: "publishPreMeetingBrief"; domain?: LiteDomain; meetingOriginalId?: string; personQuery?: string }
  | {
      op: "addStyleRule";
      domain?: LiteDomain;
      scopeTarget?: string;
      styleCategory?: "tone" | "salutation" | "structure" | "reporting";
      text: string;
    }
  | { op: "recordDraftAdopted"; cardId: string; productId: string; revision: number }
  | LiteApproveSupplementRequest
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
