import { createHash } from "node:crypto";
import { isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import { connectorReadGrantSchema } from "@veloom/shared/ConnectorReadTypes.js";
import type { CompiledOutputContract } from "@veloom/shared/JsonSchemaTargets.js";
import type {
  CoreProgress,
  CoreRevision,
  CoreSelection,
  CoreStage,
  LoomDomain,
  SourceCoverage,
  SourceKind,
} from "@veloom/shared/LoomCoreTypes.js";
import { eventBatchLimits } from "@veloom/shared/LoomCoreTypes.js";
import { z } from "zod";

const id = z.string().trim().min(1).max(256);
const text = z.string().trim().min(1).max(200);
export const selectionSchema = z.strictObject({
  blockOutbound: z.boolean().optional(),
  name: z.string().trim().max(80),
  role: z.string().trim().max(180),
  rules: z.string().trim().max(2000),
  automation: z
    .strictObject({
      cadence: z.enum(["manual", "daily", "weekly"]),
      events: z.boolean(),
      eventBatchLimit: z.literal(eventBatchLimits).optional(),
      allowQuietOverride: z.boolean().optional(),
      crossDomain: z.boolean().optional(),
      publicResearch: z.boolean().optional(),
      independent: z.boolean(),
      notifications: z.boolean(),
      digestTime: z
        .string()
        .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
    })
    .optional(),
  projectIds: z.array(id).max(20),
  personalProjectIds: z.array(id).max(20).optional(),
  mailIds: z.array(id).max(10),
  calendarIds: z.array(id).max(20).optional(),
  busyCalendarIds: z.array(id).max(20).optional(),
  officeProjectIds: z.array(id).max(20).optional(),
  connectors: z.array(connectorReadGrantSchema).max(32).optional(),
  autoProjectChats: z.boolean().optional(),
  chatIds: z.array(id).max(40).optional(),
  personalChatIds: z.array(id).max(40).optional(),
  paused: z.array(id).max(160).optional(),
  readers: z
    .array(z.strictObject({ source: id, provider: id, model: id, thoughtLevel: id.optional() }))
    .max(160)
    .optional(),
  captures: z.boolean(),
  captureAttachments: z.enum(["local", "vision"]).optional(),
});
export const emptySelection: CoreSelection = {
  name: "",
  role: "",
  rules: "",
  projectIds: [],
  mailIds: [],
  captures: false,
};
const change = { requestId: id, id, revision: z.number().int().positive() };
export const editSchema = z.strictObject({
  ...change,
  title: text,
  body: z.string().max(120000),
  resolutionBase: change.revision.optional(),
});
export const decideSchema = z.strictObject({
  ...change,
  proposal: id,
  choice: z.number().int().min(0).max(7),
});
export const previewSchema = z.strictObject({ ...change, proposal: id, body: z.string().max(30000) });

/** Host-minted binding. Paths/passwords/API keys do not belong to these records. */
export interface Binding {
  source: string;
  category: SourceKind;
  label: string;
  account: string;
  domain: LoomDomain;
  fingerprint: string;
  /** Opaque physical source identity for erasure only. Never use it to grant access or resume a read. */
  clearScope?: string;
  localOnly?: boolean;
  resource?: string;
  signals?: boolean;
}
export interface Authorization {
  selection: CoreSelection;
  revision: number;
  engine: string;
  /** Effective per-stage non-secret identity. 'engine' still fences the entire active run. */
  models?: { primary: string; readers: Record<string, string> };
  automaticEngine?: string;
  bindings: Binding[];
}
export interface Original {
  object: string;
  version: string;
  origin: string;
  when: string;
  title: string;
  locator: string;
  text: string;
  actor: string;
  stamp?: string;
  taskState?: { updated?: string; deadline?: string; assignee?: string };
  calendar?: { start: string; end: string; cancelled: boolean; allDay?: boolean; tentative?: boolean };
  /** Read-only hints from the selected listing. They never authorize a reply. */
  audience?: { thread?: string; direct?: boolean; sentBySelf?: boolean; actorId?: string; email?: string };
  captureRole?: "owner_note" | "external_clip";
  /** Navigation hint for the explicitly captured document. Not a workspace read grant. */
  captureDocument?: { projectId: string; relativePath: string };
  mail?: {
    message: string;
    replyTo: string;
    replyAddresses?: string[];
    headerCc?: string[];
    senderName?: string;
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
}
/** Version hints and optional titles for an overlapping listing. Never accept a hint without rechecking membership. */
export type ReadIndex = Array<{
  id: string;
  object: string;
  version: string;
  stamp?: string;
  title?: string;
}> & {
  /** Passed with the first pull by structured clone, never a model input. */
  capture?: { cleared: number; through: number };
};
export interface ReadPage {
  source: string;
  fingerprint: string;
  from: string;
  until: string;
  items: Original[];
  /** S0 host-side LLM calls (e.g. autonomous CLI planning or capture vision) attributed to this page. */
  calls?: import("../../../shared/src/LoomCoreTypes.js").CoreCall[];
  /** Supplementary capture listing only. The primary window always remains 30 days. */
  captureThrough?: number;
  captureIncomplete?: boolean;
  unchanged?: string[];
  /** Verified original IDs matched on this page, for ordering only. */
  priority?: string[];
  gaps: string[];
  cursor: string;
  next: string;
  /** Only an actual closed range listing can retire missing originals. */
  complete: boolean;
}
export interface StoredOriginal extends Original {
  id: string;
  source: string;
  domain: LoomDomain;
  account: string;
  category: SourceKind;
  collected: string;
}
export interface Block {
  id: string;
  evidence: StoredOriginal;
  offset: number;
  content: string;
}
export interface RunOptions {
  recheck?: import("../../../shared/src/LoomCoreTypes.js").MatterRecheck;
  trigger?: import("../../../shared/src/LoomCoreTypes.js").RunTrigger;
  /** A targeted run never refreshes or signs off on a different source. */
  focus?: string[];
  readers?: Record<
    string,
    { provider: string; model: string; lane?: string; thoughtLevel?: string; maxConcurrency?: number }
  >;
  provider?: string;
  thoughtLevel?: string;
  maxConcurrency?: number;
}
export interface Grant extends RunOptions {
  pulseCursor?: number;
  priority?: Record<string, string[]>;
  runId: string;
  generation: number;
  revision: number;
  asOf: string;
  model: string;
  expires: number;
}
export interface Request {
  source?: string;
  stage: Exclude<CoreStage, "S0">;
  system: string;
  input: string;
  hash: string;
  outputContract?: CompiledOutputContract;
}
export interface ModelResponse {
  text: string;
  reported: string;
  rejected?: string;
  selectedModel?: string;
  selectedProvider?: string;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  thoughtTokens?: number;
}
export interface Services {
  lookback?(
    binding: Binding,
    target: LookbackTarget,
    until: string,
    signal: AbortSignal
  ): Promise<LookbackReply>;
  read(
    binding: Binding,
    options: { cursor: string; until: string; signal: AbortSignal; known: ReadIndex; priority?: string[] }
  ): AsyncIterable<ReadPage>;
  infer(request: Request, signal: AbortSignal): Promise<ModelResponse>;
  check(signal: AbortSignal): Promise<void>;
  progress(progress: CoreProgress): void;
}
export interface IndexSnapshot {
  auth: Authorization;
  progress?: CoreProgress;
  coverage: SourceCoverage[];
}
export interface Section {
  id: string;
  text: string;
  human: boolean;
  refs: string[];
}
export interface StoredRevision extends CoreRevision {
  sections: Section[];
  sources: string[];
  authorities: string[];
  decision?: {
    proposal: string;
    text: string;
    basis: string[];
    request: string;
    owner: string;
    memory?: import("../../../shared/src/LoomCoreTypes.js").DocumentReference;
  };
}
/** A label or source name alone cannot re-authorize a different user, space or binding. */
export function authorityMap(bindings: Binding[]) {
  return new Map(
    bindings.map((b) => [b.source, key(b.source, b.category, b.domain, b.account, b.fingerprint)])
  );
}

export function authorizedRevision(v: StoredRevision, allowed: ReadonlyMap<string, string>) {
  return (
    !!v.sources.length &&
    v.authorities?.length === v.sources.length &&
    v.sources.every((s, i) => !!allowed.get(s) && allowed.get(s) === v.authorities[i])
  );
}

// SQLite JSON and structured clone need not preserve the host's insertion order.
// Arrays remain ordered (e.g. choices and evidence references are positional).
function canonical(_field: string, value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, (value as Record<string, unknown>)[k]])
  );
}
export const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts, canonical)).digest("hex");
export const captureFingerprint = (
  account: string,
  domain: LoomDomain,
  mode?: CoreSelection["captureAttachments"]
) => (mode ? hash(account, domain, "attachments", mode) : hash(account, domain));
export const key = (...parts: unknown[]) => hash(...parts).slice(0, 32);
/** Attachment consent is orthogonal to an owner's typed capture. */
export function liteOriginalId(b: Binding, object: string, version: string) {
  const fingerprint =
    b.category === "capture" && !object.startsWith("asset:")
      ? captureFingerprint(b.account, b.domain)
      : b.fingerprint;
  return key(b.source, fingerprint, object, version);
}
export function clearIdentity(b: Binding) {
  const kind = b.category === "sent" ? "mail" : b.category;
  const fallback = kind === "cli" || kind === "mcp" ? key(b.source, b.account) : key(b.account);
  return key("clear-v1", kind, b.clearScope ?? fallback);
}
// The host is the only issuer of origin IDs. Equal prose from different objects is never a shared origin.
export const originalKey = (o: StoredOriginal) =>
  key(
    o.domain,
    o.origin,
    o.version,
    o.when,
    o.title,
    o.text,
    o.mail ? [o.account, o.category, o.actor, o.mail] : null,
    ...(o.dispatch ? [o.dispatch] : [])
  );
export const date = (s: string) => {
  const value = Date.parse(s);
  if (!Number.isFinite(value)) throw new Error("时间缺少可核实的时点");
  return value;
};
export const iso = (n: number) => new Date(n).toISOString();
export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
export const requireItem = <T>(item: T | undefined | null, error = "对象已变化，请刷新") => {
  check(item != null, error);
  return item;
};
export const unique = <T>(list: T[]) => [...new Set(list)];

const MODEL_DOWNGRADE_TOKEN_RE =
  /(?:^|[-_.:@/])(?:mini|nano|micro|lite|light|flash|haiku|small|tiny|air|fast|turbo|instant|distill|free)(?:$|[-_.:@/\d])/i;
const OPAQUE_ROUTING_ID_RE =
  /^(?:ep-(?:20\d{6}|m-[a-z0-9]+|[a-z0-9]{6,})[-a-z0-9_]*|(?:deployment|endpoint|route|alias)[:_-][a-z0-9._-]+)$/i;
const REVERSE_SNAPSHOT_SUFFIX_RE =
  /^(?:-(?:20\d{2}-?\d{2}-?\d{2}|\d{4,8}|v\d+(?:-\d+)*|latest)|[:@][a-z0-9._-]{1,48})+$/i;
const INVALID_REPORTED_MODEL_RE = /^(?:unknown|none|null|undefined|error|unavailable)$/i;

function normalizeModelIdentifier(value: string): string {
  return value
    .replace(/^(?:[a-z0-9._-]+\/)+/i, "")
    .replace(/^(?:(?:us|eu|ap|global)\.)?(?:amazon|meta|mistral|cohere|deepseek|google|openai)\./i, "")
    .replace(/(\d)\.(\d)/g, "$1-$2");
}

function canonicalizeModelIdentity(value: string): string {
  if (/^deepseek-v3(?:-\d+)*(?=$|[-_.:@/])/i.test(value)) {
    return value.replace(/^deepseek-v3(?:-\d+)*/i, "deepseek-chat");
  }
  if (/^deepseek-r1(?:-\d+)*(?=$|[-_.:@/])/i.test(value) && !MODEL_DOWNGRADE_TOKEN_RE.test(value)) {
    return value.replace(/^deepseek-r1(?:-\d+)*/i, "deepseek-reasoner");
  }
  return value;
}

function isUsableReportedModel(repRaw: string): boolean {
  return !INVALID_REPORTED_MODEL_RE.test(repRaw) && !/(?:^|[:/])unreported$/i.test(repRaw);
}

/**
 * Verifies that the model name reported by an inference gateway legitimately matches
 * the requested model (allowing ACP `"default"`, opaque gateway deployment IDs like `ep-*`,
 * canonical family aliases like `deepseek-v3` <-> `deepseek-chat`, and arbitrary non-downgrade
 * release/quantization suffixes, while strictly rejecting blocked Claude/Anthropic models and
 * silent model downgrade substitutions such as `gpt-4o-mini` for `gpt-4o`).
 */
export function matchesReportedModel(requested: string, reported: string): boolean {
  const reqRaw = requested.trim().toLowerCase();
  const repRaw = reported.trim().toLowerCase();
  if (!reqRaw || !repRaw) return false;
  if (isBlockedModelId(reqRaw) || isBlockedModelId(repRaw)) return false;
  if (reqRaw === "default" || reqRaw === "auto") {
    return isUsableReportedModel(repRaw);
  }
  if (reqRaw === repRaw) return true;
  if (!isUsableReportedModel(repRaw)) return false;
  const req = normalizeModelIdentifier(reqRaw);
  const rep = normalizeModelIdentifier(repRaw);
  if (!req || !rep) return false;
  if (req === rep) return true;
  if (OPAQUE_ROUTING_ID_RE.test(reqRaw) || OPAQUE_ROUTING_ID_RE.test(req)) {
    return true;
  }
  const reqCanon = canonicalizeModelIdentity(req);
  const repCanon = canonicalizeModelIdentity(rep);
  if (reqCanon === repCanon) return true;
  if (repCanon.startsWith(reqCanon)) {
    const suffix = repCanon.slice(reqCanon.length);
    if (/^[-_.:@/]/.test(suffix) && !MODEL_DOWNGRADE_TOKEN_RE.test(suffix)) {
      return true;
    }
  }
  if (reqCanon.startsWith(repCanon)) {
    const reqSuffix = reqCanon.slice(repCanon.length);
    if (REVERSE_SNAPSHOT_SUFFIX_RE.test(reqSuffix)) {
      return true;
    }
  }
  return false;
}

export const readableError = (e: unknown) =>
  e instanceof z.ZodError
    ? "返回结构不完整 · " +
      e.issues
        .slice(0, 4)
        .map((i) => i.path.join(".") + " " + i.code)
        .join(", ")
    : (e instanceof Error ? e.message : "脉络处理失败").slice(0, 300);

export const FORMAT = "veloom.matter-store.1";
export const PIPELINE_MAX_CALLS = 40;
export const blockSize = 2800;
export const lookupLimit = 3;

const HIGH_THOUGHT_LEVEL_RE = /^(?:high|max|xhigh|extra[_-]?high|very[_-]?high|extended)$/i;

export function isHighThoughtLevel(level?: string | null): boolean {
  if (!level) return false;
  return HIGH_THOUGHT_LEVEL_RE.test(level.trim());
}

export const recheckSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  revision: z.number().int().positive(),
  scope: z.number().int().positive(),
  readAt: z.iso.datetime(),
});

const lookbackDigest = z.string().regex(/^[0-9a-f]{64}$/);
const lookbackOpaque = z.string().regex(/^[0-9a-f]{32}$/);
const lookbackField = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}]+$/u);

export const lookbackTarget = z
  .strictObject({
    source: lookbackField,
    object: lookbackField,
    version: lookbackDigest,
    origin: lookbackOpaque,
    when: z.iso.datetime(),
    stamp: lookbackField.optional(),
    detailId: lookbackField.optional(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive().max(256000),
    digest: lookbackDigest,
    fullDigest: lookbackDigest.optional(),
  })
  .refine((p) => p.end > p.start && (p.fullDigest !== undefined || p.end - p.start <= 420));

export type LookbackTarget = z.infer<typeof lookbackTarget>;
export type LookbackReply = { origin: string; quote: string } | null;

const WORKSPACE_TEXT_LOOKBACK_RE = /\.(?:md|mdx|txt|csv|tsv|rst|json|vmap)$/i;
const WORKSPACE_OFFICE_LOOKBACK_RE = /\.(?:docx|xlsx|pptx|pdf)$/i;

export function validTarget(b: Binding, t: LookbackTarget, options?: { allowOffice?: boolean }) {
  return (
    t.source === b.source &&
    t.origin === key(b.source, b.fingerprint, t.object, t.version) &&
    (b.category === "workspace"
      ? WORKSPACE_TEXT_LOOKBACK_RE.test(t.object) ||
        (options?.allowOffice !== false && WORKSPACE_OFFICE_LOOKBACK_RE.test(t.object))
      : b.category === "mail" || b.category === "sent"
        ? !!t.stamp && /^(?:[a-f0-9]{32}\/)?\d+\/\d+$/.test(t.object)
        : !!t.detailId &&
          t.object === key(b.source, t.detailId) &&
          !!t.stamp &&
          /^[\da-f]{64}\.[\da-f]{64}$/.test(t.stamp))
  );
}
