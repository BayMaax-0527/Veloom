import type { LoomDeliveryBridge } from "./LoomDelivery.js";
import type { ConnectorReadGrant, ConnectorReadOption } from "./ConnectorReadTypes.js";

/** Renderer commands identify existing objects. The host alone can supply originals or model results. */
export type LoomDomain = "work" | "personal";
export type CoreStage = "S0" | "S1" | "S2" | "S3" | "S4";
export type SourceKind = "workspace" | "mail" | "sent" | "capture" | "calendar" | "cli" | "mcp" | "chat";
export type RunTrigger = "manual" | "retry" | "periodic" | "event" | "capture" | "chat";
export interface ReadingEngine {
  source: string;
  provider: string;
  model: string;
  thoughtLevel?: string;
}
export interface SourceOption {
  source: string;
  label: string;
  category: SourceKind;
  account: string;
  domain: LoomDomain;
  selectionId?: string;
  tool?: string;
  canSignal?: boolean;
  unavailable?: string;
  paused?: boolean;
  localOnly?: boolean;
}
export interface SourceRun {
  source: string;
  enqueuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  status: "queued" | "running" | "complete" | "partial" | "failed" | "cancelled" | "paused";
  pages: number;
  model?: string;
  provider?: string;
}
export const eventBatchLimits = [8, 24, 48] as const;
export type EventBatchLimit = (typeof eventBatchLimits)[number];
export const defaultEventBatchLimit: EventBatchLimit = 24;
export const eventBatchNames = { 8: "节省", 24: "均衡", 48: "积极" } as const;
export interface EventQuota {
  limit: EventBatchLimit;
  remaining: number;
  nextAvailableAt?: string;
}
export interface SourceEvent {
  source: string;
  kind: "due" | "failed" | "recovered";
  at: string;
}
export interface CoreAutomation {
  eventBatchLimit?: EventBatchLimit;
  allowQuietOverride?: boolean;
  crossDomain?: boolean;
  publicResearch?: boolean;
  cadence: "manual" | "daily" | "weekly";
  events: boolean;
  independent: boolean;
  notifications: boolean;
  /** Optional local HH:mm. Only proactive reports are batched. */
  digestTime?: string;
}

export interface BackgroundStatus {
  eventQuota?: EventQuota;
  running: boolean;
  independent: boolean;
  waiting: number;
  pausedUntil?: string;
  /** Only a user hold on automatic organization leaves delivery running. */
  userPaused?: boolean;
  nextUpdate?: string;
  lastScan?: string;
  issue?: string;
}
export interface CoreSelection {
  blockOutbound?: boolean;
  automation?: CoreAutomation;
  name: string;
  role: string;
  projectIds: string[];
  personalProjectIds?: string[];
  mailIds: string[];
  calendarIds?: string[];
  busyCalendarIds?: string[];
  officeProjectIds?: string[];
  connectors?: ConnectorReadGrant[];
  autoProjectChats?: boolean;
  chatIds?: string[];
  personalChatIds?: string[];
  paused?: string[];
  readers?: ReadingEngine[];
  captures: boolean;
  /** Absent retains the original text-only permission. */
  captureAttachments?: "local" | "vision";
  rules: string;
}
export interface CoreOptions {
  enabled: boolean;
  selection: CoreSelection;
  revision: number;
  projects: Array<{ id: string; name: string; path: string }>;
  mail: Array<{ id: string; name: string; email: string; domain?: LoomDomain; unavailable?: string }>;
  sources?: SourceOption[];
  chats?: Array<{ id: string; name: string; projectId: string }>;
  calendars?: Array<{ id: string; name: string; kind: string; domain: LoomDomain }>;
  connectors?: ConnectorReadOption[];
  engines?: Array<{
    id: string;
    label: string;
    models: string[];
    modes?: import("./CoreTypes.js").SelectOption[];
    currentModeId?: string | null;
  }>;
  thoughtLevel?: string | null;
  lightThoughtLevel?: string | null;
  lightModel?: string;
  lightProvider?: string;
  /** Configured reader for a newly added source, even when no active source uses it yet. */
  defaultReader?: { provider: string; model: string };
  provider: string;
  model: string;
  unavailable?: string;
  scopeIssue?: string;
  /** Effective model plan awaiting explicit re-approval for unattended runs. */
  automationReview?: string;
  /** Best-effort read-only owner identity discovered from configured plugins or mail accounts. */
  suggestedIdentity?: { name: string; role?: string; email?: string; source: string };
  /** Ephemeral, opaque connection IDs for explicitly queued chat references. */
  chatInstances?: Record<string, string>;
}
export interface SourceCoverage {
  source: string;
  category: SourceKind;
  label: string;
  status: "pending" | "complete" | "partial" | "failed" | "disabled";
  from: string;
  until: string;
  received: number;
  blocks: number;
  processed: number;
  gaps: string[];
  paused?: boolean;
  retained?: boolean;
  fingerprint?: string;
  next?: string;
  clearedAt?: string;
  clearedSkipped?: number;
}
export interface EvidenceView {
  id: string;
  source: string;
  locator: string;
  version: string;
  origin: string;
  when: string;
  actor: string;
  title: string;
  quote: string;
  start: number;
  end: number;
  positions: string[];
  type: string;
  subject: string;
  attribute: string;
  value: string;
  effective: string;
}
export interface CoreLink {
  left: string;
  right: string;
  relation: "support" | "detail" | "conflict" | "revision" | "correction" | "dependency" | "sequence";
  why: string;
}
export interface CoreChoice {
  text: string;
  impact: string;
}
export interface CoreProposalUpdate {
  at: string;
  note: string;
  source?: string;
}
export interface CoreDraftRevision {
  body: string;
  reason: string;
  at: string;
  hash: string;
}
export interface CoreProposal {
  id: string;
  /** A duty survives the preparation or withdrawal of an individual deliverable. */
  taskId?: string;
  artifact?: { purpose: "催交" | "澄清" | "周报" | "月报" | "通知" | "方案"; focus: string; proof: string };
  documentRefs?: DocumentReference[];
  kind: "decision" | "draft" | "document" | "plan" | "todo" | "patch";
  title: string;
  why: string;
  due: string;
  priority: "critical" | "high" | "normal";
  refs: string[];
  options: CoreChoice[];
  target: string;
  risk: string;
  body: string;
  edited: boolean;
  replacement?: string;
  /** Only shown alongside the checked replacement of the same plan. */
  planReasons?: Array<{ section: string; why: string }>;
  previousRevision?: number;
  /** Append-only factual progress updates recorded after initial proposal creation. */
  updates?: CoreProposalUpdate[];
  /** Non-destructive completion/cancellation hint when new evidence suggests this viewed/locked action is closed. */
  closeHint?: string;
  /** Non-destructive candidate revision for a viewed or edited draft/plan/document/patch. */
  draftRevision?: CoreDraftRevision;
  /** Projected timestamp when the user first viewed this proposal detail. */
  viewedAt?: string;
  /** True when user explicitly pinned, edited, or adopted a revision for this proposal. */
  locked?: boolean;
  /** An advisory view never contains authorization or outbound arguments. */
  state: "pending" | "preview" | "changed";
  targetRef?: string;
  request: string;
}
export interface CoreRevision {
  id: string;
  revision: number;
  title: string;
  body: string;
  author: "model" | "human" | "decision";
  createdAt: string;
  note: string;
  /** Only returned for an authorized history entry. Never stored on revision content. */
  unresolvedDelivery?: true;
  editedPreview?: { id: string; title: string; target: string; body: string; before?: string };
}
/** Context-only observations. They never grant work, create tasks or claim delivery. */
export interface CoreInsight {
  kind: "risk" | "opportunity" | "problem" | "goal";
  note: string;
  refs: string[];
}
export interface CoreLookback {
  status: "matched" | "unavailable";
  source: string;
  checkedAt: string;
  when: string;
  quote?: string;
  risk?: string;
  request: string;
}
/** Bound to a specific saved head, grant and original reading. No refresh of the source. */
export interface MatterRecheck {
  id: string;
  revision: number;
  scope: number;
  readAt: string;
}
/** A dependency pins a paragraph version, independent of title, position or other paragraphs. */
export interface DocumentReference {
  id: string;
  anchor: string;
  revision: number;
  digest: string;
  refs: string[];
}
export interface CoreDocument extends CoreRevision {
  /** Stored judgments are contexts for decisions and preparation. They are not tracked matters. */
  documentRefs?: DocumentReference[];
  recheck?: MatterRecheck;
  insights?: CoreInsight[];
  lookback?: CoreLookback;
  /** Read-only status of exact, verified outputs. It does not close the matter. */
  verifiedActions?: ("draft" | "patch")[];
  memory?: import("./LoomMemoryTypes.js").MemoryView[];
  /** Derived from current evidence and text, independent of open tasks. */
  risk?: string;
  pendingStage?: "S3" | "S4";
  domain: LoomDomain;
  period: string;
  group: string;
  topic: string;
  status: "current" | "pending" | "restricted" | "history";
  trackStatus?: TrackedMatter["status"];
  participants?: string[];
  evidence: EvidenceView[];
  links: CoreLink[];
  conclusion: string;
  unknowns: string[];
  reasons: string[];
  decisions: string[];
  proposals: CoreProposal[];
}
/** A retractable inference linked to the exact supporting paragraphs. Never evidence or a task. */
export interface LibraryObservation {
  id: string;
  status: "risk" | "reduced";
  note: string;
  limit: string;
  refs: DocumentReference[];
  counter: DocumentReference[];
  risk?: string;
}
/** Explicit memory. A document has no actionable proposals or authority to send anything. */
export interface LibraryDocument extends CoreDocument {
  archivedAt?: string;
  role: import("./LoomTypes.js").LoomDocRole;
  paragraphs: Array<{
    id: string;
    revision: number;
    digest: string;
    text: string;
    human: boolean;
    refs: string[];
    period?: string;
    topic?: string;
    pattern?: boolean;
    members?: string[];
  }>;
  matterIds: string[];
  /** Judgment IDs with active links to these paragraphs, including work with no tracked matter. */
  contextIds: string[];
  compactReview?: boolean;
  /** The host retained a suspended source in the version lineage. Local reading only. */
  localReadingOnly?: boolean;
  /** Source IDs retained for a user-cleared page, without attaching any removed quotations. */
  retainedSources?: string[];
  observations?: LibraryObservation[];
}
/** A persistent, longitudinal account. No obligation, approval or edit capability is implied. */
export interface TrackedMatter {
  id: string;
  title: string;
  revision: number;
  domain: LoomDomain;
  topic: string;
  group: string;
  summary: string;
  status: "exploring" | "active" | "waiting" | "paused" | "done" | "ended" | "dormant" | "archived";
  updatedAt: string;
  contextIds: string[];
  documentRefs: DocumentReference[];
  participants: string[];
  timeline: Array<{ when: string; text: string; kind: string; ref: DocumentReference }>;
  risk?: string;
}
export interface CoreCall {
  source?: string;
  provider?: string;
  stage: CoreStage;
  inputHash: string;
  model: string;
  reported: string;
  attempt: number;
  elapsedMs: number;
  tokens?: number;
  error?: string;
}
export interface CoreActiveCall {
  id: string;
  stage: CoreStage;
  model: string;
  startedAt: string;
  attempt: number;
  source?: string;
}
export interface CoreProgress {
  trigger?: RunTrigger;
  sources?: SourceRun[];
  runId: string;
  scopeRevision?: number;
  stage: CoreStage;
  status: "running" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  issues: string[];
  /** Retained diagnostic reasons from the immediately preceding same-scope run when a retry was cancelled before calling the model. */
  previousIssues?: string[];
  /** Currently in-flight model calls for live progress feedback while waiting on long reasoning turns. */
  activeCalls?: CoreActiveCall[];
  calls: CoreCall[];
}
export interface CoreState {
  brief?: import("./LoomBrief.js").CoreBrief;
  options: CoreOptions;
  background?: BackgroundStatus;
  actions: import("./LoomTypes.js").LoomActionItem[];
  /** Judgment and preparation views for reviewing work, including one-off obligations. */
  documents: CoreDocument[];
  /** Independently versioned, visible long-term memory, available even with no actions. */
  library?: LibraryDocument[];
  matters?: TrackedMatter[];
  coverage: SourceCoverage[];
  progress?: CoreProgress;
}
export interface CoreChange {
  requestId: string;
  id: string;
  revision: number;
}
/** During conflict resolution revision is the reviewed head, resolutionBase the original edit baseline. */
export type CoreEdit = CoreChange & { title: string; body: string; resolutionBase?: number };
export type CoreDecision = CoreChange & { proposal: string; choice: number };
export type CorePreviewEdit = CoreChange & { proposal: string } & (
    | { body: string }
    | { reprepare: true; accept?: number[] }
    | { adjustPlan: true }
    | { acceptDraftRevision: true }
    | { rejectDraftRevision: true }
  );
export interface LoomCoreBridge extends LoomDeliveryBridge {
  lite(request: import("./LoomLite.js").LiteRequest): Promise<import("./LoomLite.js").LiteView>;
  planWork(
    input: import("./LoomPlanWork.js").PlanWorkRequest
  ): Promise<import("./LoomPlanWork.js").PlanWorkReview>;
  exportDocuments(
    input: import("./LoomExport.js").ExportRequest
  ): Promise<import("./LoomExport.js").ExportResult>;
  arrange(input: import("./LoomBrief.js").BriefCommand): Promise<import("./LoomBrief.js").BriefReply>;
  clearSource(source: string, revision: number): Promise<{ cleared: boolean; matters: number }>;
  resetSourceClear(source: string, revision: number): Promise<{ reset: boolean }>;
  remember(input: import("./LoomMemoryTypes.js").MemoryInput): Promise<void>;
  overview(): Promise<CoreState>;
  setEnabled(enabled: boolean): Promise<void>;
  configure(input: CoreSelection, revision: number, approvedPlan?: string): Promise<void>;
  run(): Promise<CoreProgress>;
  retry(sources: string[]): Promise<CoreProgress>;
  recheck(item: MatterRecheck): Promise<CoreProgress>;
  inspectConnector(instance: string): Promise<ConnectorReadOption[]>;
  cancel(): Promise<void>;
  controlBackground(action: "pause" | "resume"): Promise<void>;
  history(id: string): Promise<CoreRevision[]>;
  edit(input: CoreEdit): Promise<CoreRevision>;
  decide(input: CoreDecision): Promise<CoreRevision>;
  editPreview(input: CorePreviewEdit): Promise<CoreRevision>;
  inspect(id: string, ref: string): Promise<{ content: string; start: number; end: number; label: string }>;
  checkPreview(id: string, revision: number, proposal: string): Promise<{ valid: boolean; message: string }>;
  saveQuote(
    input: import("./SelectionQuote.js").SelectionQuoteSaveRequest
  ): Promise<import("./SelectionQuote.js").SelectionQuoteSaveResult>;
  previewBriefExport(
    input: import("./LoomBriefExportTypes.js").LoomBriefExportPreviewRequest
  ): Promise<import("./LoomBriefExportTypes.js").LoomBriefExportPreview>;
  exportBrief(
    input: import("./LoomBriefExportTypes.js").LoomBriefExportRequest
  ): Promise<import("./LoomBriefExportTypes.js").LoomBriefExportResult>;
}
