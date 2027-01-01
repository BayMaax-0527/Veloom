import type { LocaleCode } from "../ldce/LocalePolicies.js";
import type { SignatureIO } from "../ldce/LoomSignature.js";
import type { ModelResponse, Request } from "../ldce/Primitives.js";
import type { Namespace, OriginalRow, Principal } from "../storage/MemoryPrimitives.js";
import type { NodeDatabaseSyncLike, SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import type { TextPatchHunk } from "./TolerantTextPatch.js";

/** The caller selects an existing preview identifier, never supplies an address, payload, or command directly. */
export interface DeliverySelection {
  id: string;
  revision: number;
  proposal: string;
}

export interface DeliveryIssue {
  onlyIfPending?: true;
  reviewId: string;
  /** Omit to submit immediately. A future window must end within 24 hours. */
  notBefore?: string;
  expiresAt?: string;
}

export type DeliveryBatch = Omit<DeliveryIssue, "reviewId"> & { reviewIds: string[] };

export interface DeliveryBatchResult {
  reviewId: string;
  receipt?: DeliveryReceipt;
  error?: string;
}

export type DeliveryChannelKind =
  "mail_reply" | "mail_standalone" | "plugin_cli" | "plugin_mcp" | "file_patch" | "calendar_write";

export interface DeliveryPluginTaskMeta {
  title: string;
  assignee?: string;
  dueAt?: string;
  listName?: string;
}

export interface DeliveryPluginTargetMeta {
  chatId?: string;
  groupName?: string;
  identityKind?: "user" | "bot" | "unknown";
  originSnippet?: string;
}

export interface DeliveryCalendarMeta {
  account: string;
  calendarTitle: string;
  startIso: string;
  endIso: string;
  allDay?: boolean;
  timezone?: string;
  location?: string;
  duplicateRisk?: string;
  syncNote?: string;
}

export interface DeliveryReview {
  attachmentNames?: string[];
  attachmentVersions?: string[];
  attachmentSizes?: number[];
  attachmentLimitBytes?: number;
  cc?: string[];
  pluginActionLabel?: string;
  pluginTaskMeta?: DeliveryPluginTaskMeta;
  pluginTargetMeta?: DeliveryPluginTargetMeta;
  calendarMeta?: DeliveryCalendarMeta;
  pendingSubject?: string;
  channel?: DeliveryChannelKind;
  reviewId: string;
  item: DeliverySelection;
  kind: "draft" | "patch";
  title: string;
  target: string;
  from: string;
  subject: string;
  thread?: string;
  body: string;
  risk: string;
  expiresAt: string;
}

export type DeliveryStatus =
  | "authorized"
  | "attempting"
  | "accepted"
  | "verified"
  | "unknown"
  | "rejected"
  | "expired"
  | "revoked"
  | "changed";

export interface DeliveryImpact {
  revision: number;
  items: Array<{
    before?: string;
    after: string;
    relation: "correction" | "revision" | "uncertain";
    context?: { id: string; revision: number };
    rate?: string;
    derivedOnly?: true;
    remedy?: { ticket: string; status: "verified" | "pending" };
  }>;
  attachment?: "unverified";
}

export interface DeliveryReceipt {
  pendingSubject?: string;
  ticket: string;
  item: DeliverySelection;
  kind: DeliveryReview["kind"];
  status: DeliveryStatus;
  namespace?: Namespace;
  notBefore: string;
  expiresAt: string;
  updatedAt: string;
  detail: string;
  proof?: string;
  readback?: "manual";
  matchingRevision?: number;
  impact?: DeliveryImpact;
  amendment?: { reviewRevision?: number };
}

export type DeliveryOutcome = "accepted" | "verified" | "unknown" | "rejected";

export type WindowSpec = {
  onlyIfPending?: true;
  notBefore: string;
  expiresAt: string;
};

export type DeliveryCommand =
  | { op: "review"; item: DeliverySelection }
  | { op: "authorize"; item: DeliverySelection; seal: string; route: string; window: WindowSpec }
  | { op: "claim"; ticket: string; seal: string; route: string }
  | { op: "permit"; ticket: string; nonce: string; seal: string; route: string }
  | {
      op: "finish";
      ticket: string;
      nonce: string;
      status: DeliveryOutcome;
      result?: string;
      calendarEventId?: string;
    }
  | { op: "verified"; ticket: string; route: string; result: string }
  | { op: "prepare"; ticket: string }
  | { op: "changed"; ticket: string }
  | { op: "revoke"; ticket: string }
  | { op: "verification"; ticket: string }
  | { op: "list"; revalidate?: boolean }
  | { op: "invalidate" };

export type Verification = {
  ticket: string;
  source: string;
  sources: string[];
  kind: DeliveryReceipt["kind"];
  route: string;
  output: string;
  locator?: string;
  calendar?: boolean;
  calendarIdentifier?: string;
  calendarEventId?: string;
  calendarTimezone?: string;
  calendarRange?: { startIso: string; endIso: string };
};

export interface DeliveryResult {
  material?: DeliveryMaterial;
  receipt?: DeliveryReceipt;
  list?: DeliveryReceipt[];
  verification?: Verification;
  nonce?: string;
  route?: string;
}

export interface DeliveryBinding {
  source: string;
  category: string;
  label: string;
  account: string;
  domain: Namespace;
  fingerprint: string;
  clearScope?: string;
  localOnly?: boolean;
  resource?: string;
  signals?: boolean;
}

export interface DeliveryAutomationConfig {
  cadence: "manual" | "daily" | "weekly";
  events: boolean;
  eventBatchLimit?: number;
  allowQuietOverride?: boolean;
  crossDomain?: boolean;
  publicResearch?: boolean;
  independent: boolean;
  notifications: boolean;
  digestTime?: string;
}

export interface DeliverySelectionPolicy {
  blockOutbound?: boolean;
  name: string;
  role: string;
  rules: string;
  /** Optional structured authoritative principal (multi-tenant / engineering / ops hosts). */
  principal?: Principal;
  automation?: DeliveryAutomationConfig;
  paused?: readonly string[];
}

export interface DeliveryAuthorization {
  selection: DeliverySelectionPolicy;
  revision: number;
  engine: string;
  models?: { primary: string; readers: Record<string, string> };
  automaticEngine?: string;
  bindings: readonly DeliveryBinding[];
}

export interface DeliveryCitation {
  originalId: string;
  quote?: string;
  title?: string;
  text?: string;
  at?: number;
  locator?: string;
  factId?: string;
}

export type DeliveryCellScalar = string | number | boolean | null;

export interface DeliveryFilePlan {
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
          beforeValue: DeliveryCellScalar;
          afterValue: DeliveryCellScalar;
        }[];
      }
    | {
        op: "append_detail_row";
        sheet: string;
        values: DeliveryCellScalar[];
      };
  preview?: string;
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
  dependencies?: DeliveryCitation[];
}

export interface DeliveryReplyDraft {
  deliveryAvailable?: boolean;
  id: string;
  revision: number;
  sourceRef: string;
  bodyText: string;
  subject: string;
  channel: "email" | "plugin";
  recipient?: string;
  cc?: string[];
  attachmentRefs?: string[];
  pluginActionName?: string;
  taskMeta?: { assignee?: string; dueAt?: string; tasklist?: string };
  edited?: boolean;
  dependencies?: DeliveryCitation[];
}

export interface DeliveryEventProposal {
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
  attendeeEmails?: string[];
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

export interface DeliveryFacets {
  chosenOptionId?: string;
  advice?: {
    summary?: string;
    options?: Array<{ id: string; title: string; pros?: string; risk?: string; recommended?: boolean }>;
  };
  filePlans?: DeliveryFilePlan[];
  replyDrafts?: DeliveryReplyDraft[];
  events?: DeliveryEventProposal[];
  sensitive?: string;
}

/**
 * Neutral ingested original record for delivery & mandate evaluation.
 * Supports arbitrary multi-tenant `Namespace` (`domain`) and `Principal` (`origin_class: "owner"`).
 */
export interface DeliveryOriginalRef extends OriginalRow {
  category: string;
}

export interface DeliveryOriginalMetadata {
  stamp?: string;
  origin?: string;
  mail?: {
    message: string;
    replyTo: string;
    recipient: string;
    direct: boolean;
    sentBySelf: boolean;
    threadRoot?: string;
    autoSubmitted?: boolean;
    standalone?: boolean;
  };
  dispatch?: {
    pluginId: string;
    actionName: string;
    targetLabel?: string;
    groupName?: string;
    identityKind?: "user" | "bot" | "unknown";
    originSnippet?: string;
    params?: Record<string, string | number | boolean>;
  };
  retiredAt?: number;
  retiredReason?: string;
  occurrenceNonce?: string;
}

/**
 * Neutral I/O contract for mandate review & verification loops.
 * Supports arbitrary `Namespace` and `Principal` while remaining structurally compatible with
 * personal-assistant hosts using `"work" | "personal"` and `"owner"`.
 */
export interface DeliveryIO<TNamespace extends Namespace = Namespace> extends Omit<SignatureIO, "infer"> {
  principal?: string;
  namespace?: TNamespace;
  owner?: string;
  role?: string;
  rules?: string;
  locale?: LocaleCode;
  infer(request: Request): Promise<string | ModelResponse>;
  readFile?(id: string, offset?: number): Promise<unknown>;
  verifyPlan?(plan: DeliveryFilePlan): Promise<DeliveryFilePlan>;
  gaps?(namespace: TNamespace, source?: string): string[];
}

export type SourceCheck = {
  source: string;
  object: string;
  version: string;
  locator: string;
  stamp?: string;
  when: string;
};
export type MailTarget = { message: string; sentSource: string; knownReplies: string[]; cc?: string[] };
export type StandaloneMailTarget = { to: string[]; cc?: string[]; sentSource: string };
export type PluginDispatchTarget = {
  kind: "cli" | "mcp";
  pluginId: string;
  actionName: string;
  params: Record<string, string | number | boolean>;
  actionLabel?: string;
  taskMeta?: { title: string; assignee?: string; dueAt?: string; listName?: string };
  targetMeta?: {
    chatId?: string;
    groupName?: string;
    identityKind?: "user" | "bot" | "unknown";
    originSnippet?: string;
  };
};
export type CalendarWriteTarget = {
  feedId: string;
  calendarIdentifier: string;
  calendarTitle: string;
  sourceTitle: string;
  title: string;
  startIso: string;
  endIso: string;
  allDay?: boolean;
  timezone?: string;
  location?: string;
  notes?: string;
  duplicateRisk?: string;
};
export type FileTarget = { before: string; after: string };
export type GenericTransportTarget = {
  transportId: string;
  kind: string;
  operation: string;
  endpoint?: string;
  params?: Record<string, unknown>;
};

export type DeliveryMaterial = Omit<DeliveryReview, "reviewId" | "expiresAt"> & {
  source: string;
  origin: string;
  grant: number;
  action: string;
  seal: string;
  output: string;
  destination: string;
  refs: SourceCheck[];
  mail?: MailTarget;
  standaloneMail?: StandaloneMailTarget;
  pluginDispatch?: PluginDispatchTarget;
  calendarWrite?: CalendarWriteTarget;
  patch?: FileTarget;
  hunksPatch?: TextPatchHunk[];
  transportTarget?: GenericTransportTarget;
};

export interface DeliveryStatementLike {
  run(...params: never[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
  get(...params: never[]): unknown;
  all(...params: never[]): unknown[];
  iterate?: (...params: never[]) => IterableIterator<unknown>;
}

export interface DeliveryDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): DeliveryStatementLike;
  close(): void;
  readonly isOpen?: boolean;
  readonly isTransaction?: boolean;
}

export type DeliverySqliteInput = SyncSqliteDriver | NodeDatabaseSyncLike | DeliveryDatabaseLike;
