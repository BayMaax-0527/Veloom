import { z } from "zod";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, date, hash, iso, key, requireItem, unique } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import {
  ensureSyncSqliteDriver,
  type NodeDatabaseSyncLike,
  type SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import type {
  DeliveryAuthorization,
  DeliveryAutomationConfig,
  DeliveryBinding,
  DeliveryOriginalMetadata,
  DeliveryOriginalRef,
  DeliverySqliteInput,
  FileTarget,
  WindowSpec,
} from "./DeliveryTypes.js";
import {
  applyTolerantTextHunks,
  formatTextHunksPreview,
  type ResolvedTextHunk,
  resolveTolerantTextHunks,
  type TextPatchHunk,
  type TolerantTextPatchOptions,
} from "./TolerantTextPatch.js";

export * from "./DeliveryTypes.js";
export {
  applyTolerantTextHunks,
  formatTextHunksPreview,
  type ResolvedTextHunk,
  resolveTolerantTextHunks,
  type TextPatchHunk,
  type TolerantTextPatchOptions,
};

export const DELIVERY_DAY_MS = 86_400_000;
export const maxWindow = DELIVERY_DAY_MS;
export const receiptCutoff = (now: number): string => iso(now - 31 * DELIVERY_DAY_MS);

export const MAIL_ATTACHMENT_MAX_FILES = 4;
export const MAIL_ATTACHMENT_MAX_BYTES = 512 * 1024;
export const MAIL_CC_MAX_COUNT = 10;

const opaque = z.string().regex(/^[a-f0-9]{32}$/);
export const deliverySelection = z.strictObject({
  id: opaque,
  revision: z.number().int().positive(),
  proposal: opaque,
});
export const ticketId = z.uuid();
export const timeWindow: z.ZodType<WindowSpec> = z.strictObject({
  onlyIfPending: z.literal(true).optional(),
  notBefore: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
const timeWindowSchema = z.strictObject({
  onlyIfPending: z.literal(true).optional(),
  notBefore: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const deliveryIssue = timeWindowSchema.partial().extend({ reviewId: ticketId }).strict();
export const deliveryBatch = timeWindowSchema
  .partial()
  .extend({
    reviewIds: z
      .array(ticketId)
      .min(1)
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();

export const DELIVERABLE_SUPPORT_SOURCES: ReadonlySet<string> = new Set([
  "workspace",
  "mail",
  "sent",
  "capture",
  "calendar",
  "chat",
  "cli",
  "mcp",
]);

const PRIMITIVE_ERRORS: Record<
  LocaleCode,
  {
    sourceRevoked: string;
    sourcePaused: string;
    sourceUnsupported: string;
    conditionalWindow: string;
    windowRange: string;
    diffAmbiguous: string;
    contentRangeInvalid: string;
    formatOnlyPatch: string;
    uniqueNotFound: string;
    headingBoundary: string;
    numericBoundary: string;
    patchedTooLarge: string;
    ccInvalid: (addr: string) => string;
    ccSameAsFrom: string;
    ccSameAsTo: string;
    ccLimit: string;
    originalEventInvalid: string;
  }
> = {
  en: {
    sourceRevoked: "Referenced source authorization has been revoked",
    sourcePaused: "Referenced source is paused; verify source permissions",
    sourceUnsupported: "Referenced source does not support pre-execution verification",
    conditionalWindow: "Conditional issue requires a future verification window",
    windowRange: "Invalid execution window; authorization cannot exceed 24 hours",
    diffAmbiguous: "Patch diff is ambiguous and cannot be submitted",
    contentRangeInvalid: "Content modification range is ambiguous or exceeds limits",
    formatOnlyPatch: "Only exact formatting edits that preserve text are allowed",
    uniqueNotFound: "Could not locate a unique match for the original text",
    headingBoundary: "Heading edits must span a complete, unique original line",
    numericBoundary: "Edit boundary touches numeric or arithmetic tokens and cannot be applied",
    patchedTooLarge: "Patched file exceeds verifiable size limit",
    ccInvalid: (addr) => `Invalid Cc email address: ${addr}`,
    ccSameAsFrom: "Cc address cannot match the sender account.",
    ccSameAsTo: "Cc address cannot duplicate a primary recipient.",
    ccLimit: "At most 10 Cc recipients are allowed.",
    originalEventInvalid: "Referenced trigger original is no longer active",
  },
  "zh-CN": {
    sourceRevoked: "相关来源已撤权",
    sourcePaused: "相关来源已暂停，请核实来源权限",
    sourceUnsupported: "相关来源尚不支持执行前独立核验",
    conditionalWindow: "条件签发须明确指定稍后的核验时段",
    windowRange: "请核对执行时段，授权最长 24 小时",
    diffAmbiguous: "修改对比不明确，不能提交",
    contentRangeInvalid: "内容修改范围不明确或超出限制",
    formatOnlyPatch: "只支持不改变文字的精确格式修改",
    uniqueNotFound: "未找到唯一匹配的原文",
    headingBoundary: "标题修改须包含唯一完整的原行",
    numericBoundary: "修改边界涉及数量或运算，不能按格式提交",
    patchedTooLarge: "修改后的文件超出可核验范围",
    ccInvalid: (addr) => `抄送邮箱格式无效：${addr}`,
    ccSameAsFrom: "抄送地址不能与发件账号相同。",
    ccSameAsTo: "抄送地址不能与主收件人重复。",
    ccLimit: "抄送人数最多 10 人。",
    originalEventInvalid: "事件原件已失效",
  },
};

export interface DeliveryCheckOptions {
  locale?: LocaleCode;
  extraSupportedCategories?: ReadonlySet<string> | readonly string[];
}

export function checkDeliveryAccess(
  auth: DeliveryAuthorization,
  sources: readonly string[],
  options?: DeliveryCheckOptions
): void {
  const msgs = PRIMITIVE_ERRORS[options?.locale ?? DEFAULT_LOCALE];
  const extra = options?.extraSupportedCategories
    ? options.extraSupportedCategories instanceof Set
      ? options.extraSupportedCategories
      : new Set(options.extraSupportedCategories)
    : undefined;
  const selection = auth.selection;
  for (const source of unique(sources)) {
    const b = requireItem(
      auth.bindings.find((binding) => binding.source === source),
      msgs.sourceRevoked
    );
    check(!selection.paused?.includes(source), msgs.sourcePaused);
    check(
      DELIVERABLE_SUPPORT_SOURCES.has(b.category) || Boolean(extra?.has(b.category)),
      msgs.sourceUnsupported
    );
  }
}

export function checkWindow(window: WindowSpec, now: number, locale: LocaleCode = DEFAULT_LOCALE): void {
  const msgs = PRIMITIVE_ERRORS[locale];
  const end = date(window.expiresAt);
  const start = date(window.notBefore);
  check(!window.onlyIfPending || start > now, msgs.conditionalWindow);
  check(end > now && end <= now + maxWindow && start < end && start >= now - 5 * 60000, msgs.windowRange);
}

export function mailbox(value: string): boolean {
  const [local, domain, extra] = value.split("@");
  return (
    value.length <= 254 &&
    extra === undefined &&
    !!local &&
    local.length <= 64 &&
    /^[a-z0-9!#$%&'*+/=?^_{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{|}~-]+)*$/i.test(local) &&
    !!domain &&
    domain.includes(".") &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export const hiddenDeliveryChars =
  /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/u;

export function safeLine(value: string): boolean {
  return (
    !!value.trim() &&
    value.trim() === value &&
    !hiddenDeliveryChars.test(value) &&
    !/[\r\n\t\u2028\u2029]/.test(value)
  );
}

export function fileTarget(
  body: string,
  allowContentUpdate = false,
  locale: LocaleCode = DEFAULT_LOCALE
): FileTarget {
  const msgs = PRIMITIVE_ERRORS[locale];
  const parts = body.split("\n+ ");
  check(body.startsWith("− ") && parts.length === 2, msgs.diffAmbiguous);
  const before = parts[0]!.slice(2);
  const after = parts[1]!;
  if (allowContentUpdate) {
    check(
      before !== after &&
        before.trim().length > 0 &&
        after.trim().length > 0 &&
        before.length <= 4000 &&
        after.length <= 4000,
      msgs.contentRangeInvalid
    );
    return { before, after };
  }
  const plain = (s: string) =>
    s
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^( {0,3})#{1,6}[\t ]+/, "$1")
          .replace(/^( {0,3})>[\t ]+(?!\d)/, "$1")
          .replace(/^( {0,3})[-*+][\t ]+(?!\d)/, "$1")
          .replace(/(\*\*|__)([^\s*_](?:.*?[^\s*_])?)\1/g, "$2")
          .replace(/(?<![\dA-Za-z_*])(\*|_)([^\s*_](?:.*?[^\s*_])?)\1(?![\dA-Za-z_*])/g, "$2")
          .replace(/`([^`\r\n]+)`/g, "$1")
          .replace(/[\t ]+/g, " ")
      )
      .join("\n")
      .trim();
  check(
    before !== after &&
      before.length <= 4000 &&
      after.length <= 4000 &&
      plain(before) &&
      plain(before) === plain(after),
    msgs.formatOnlyPatch
  );
  return { before, after };
}

export function applyPatch(text: string, patch: FileTarget, locale: LocaleCode = DEFAULT_LOCALE): string {
  const msgs = PRIMITIVE_ERRORS[locale];
  const pos = text.indexOf(patch.before);
  check(pos >= 0 && text.lastIndexOf(patch.before) === pos, msgs.uniqueNotFound);
  const following = pos + patch.before.length;
  if ([patch.before, patch.after].some((s) => /^ {0,3}#{1,6}[\t ]+/m.test(s))) {
    check(
      (!pos || text[pos - 1] === "\n") && (following === text.length || /[\r\n]/.test(text[following] ?? "")),
      msgs.headingBoundary
    );
  }
  const edges = [patch.before, patch.after];
  check(
    !(/[\d.]/.test(text[pos - 1] || "") && edges.some((s) => /^\s*[\d.*_]/.test(s))) &&
      !(/[\d.]/.test(text[following] || "") && edges.some((s) => /[\d.*_]\s*$/.test(s))),
    msgs.numericBoundary
  );
  const next = text.slice(0, pos) + patch.after + text.slice(pos + patch.before.length);
  check(Buffer.byteLength(next) <= 256000, msgs.patchedTooLarge);
  return next;
}

export function applyHunksPatch(
  text: string,
  hunks: readonly TextPatchHunk[],
  locale: LocaleCode = DEFAULT_LOCALE
): string {
  return applyTolerantTextHunks(text, hunks, {
    maxHunks: 8,
    maxHunkLength: 4000,
    maxOutputBytes: 256000,
    locale,
  });
}

export function mailOutput(
  from: string,
  to: string,
  subject: string,
  thread: string,
  body: string,
  cc?: readonly string[]
): string {
  if (cc?.length) {
    return hash("mail-result-cc", from, to, [...cc], subject, thread, body);
  }
  return hash("mail-result", from, to, subject, thread, body);
}

/**
 * Shared canonical Cc normalizer & validator used across draft editing, material sealing, and dispatch.
 * Enforces max 10 recipients, valid RFC mailbox syntax, case-insensitive deduplication, and
 * rejects collisions with `from` or any `to` recipient.
 */
export function normalizeAndValidateCc(
  rawCc: readonly string[],
  opts?: {
    from?: string;
    to?: readonly string[];
    normalize?: (addr: string) => string;
    locale?: LocaleCode;
  }
): string[] {
  const msgs = PRIMITIVE_ERRORS[opts?.locale ?? DEFAULT_LOCALE];
  const fromLower = opts?.from?.trim().toLowerCase() ?? "";
  const toLowers = new Set((opts?.to ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of rawCc) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    check(safeLine(trimmed) && mailbox(trimmed), msgs.ccInvalid(trimmed));
    const normalized = opts?.normalize ? opts.normalize(trimmed) : trimmed;
    const lower = normalized.toLowerCase();
    check(!fromLower || lower !== fromLower, msgs.ccSameAsFrom);
    check(!toLowers.has(lower), msgs.ccSameAsTo);
    if (!seen.has(lower)) {
      seen.add(lower);
      clean.push(normalized);
    }
  }
  check(clean.length <= MAIL_CC_MAX_COUNT, msgs.ccLimit);
  return clean;
}

export function canonicalCalendarTimezone(tz?: string): string {
  const trimmed = tz?.trim() ?? "";
  if (!trimmed) return "";
  const upper = trimmed.toUpperCase();
  if (upper === "UTC" || upper === "ETC/UTC" || upper === "GMT" || upper === "ETC/GMT" || upper === "Z") {
    return "UTC";
  }
  return trimmed;
}

function calendarDateYmd(isoOrDate: string, timeZone?: string): string {
  const trimmed = isoOrDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return trimmed;
  const tz = canonicalCalendarTimezone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      ...(tz ? { timeZone: tz } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ms));
    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
  } catch {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
}

function isMidnightInZone(ms: number, timeZone?: string): boolean {
  const tz = canonicalCalendarTimezone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      ...(tz ? { timeZone: tz } : {}),
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const h = pick("hour");
    return (h === "00" || h === "24") && pick("minute") === "00" && pick("second") === "00";
  } catch {
    const d = new Date(ms);
    return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  }
}

export function calendarEventOutputHash(
  source: string,
  title: string,
  startIso: string,
  endIso: string,
  allDay: boolean,
  timezone: string,
  location: string
): string {
  const canonTz = canonicalCalendarTimezone(timezone);
  if (allDay) {
    const startYmd = calendarDateYmd(startIso, canonTz);
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    const inclusiveEndIso =
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      endMs > startMs &&
      isMidnightInZone(endMs, canonTz)
        ? new Date(endMs - 1).toISOString()
        : endIso;
    const endYmd = calendarDateYmd(inclusiveEndIso, canonTz);
    return hash("calendar-event", source, title, startYmd, endYmd, true, canonTz, location);
  }
  return hash("calendar-event", source, title, startIso, endIso, false, canonTz, location);
}

export function ensureDeliverySqliteDriver(db: DeliverySqliteInput): SyncSqliteDriver {
  return ensureSyncSqliteDriver(db as SyncSqliteDriver | NodeDatabaseSyncLike);
}

/**
 * Resolve the earliest observation timestamp for an active original across re-listed occurrences.
 * Standalone replacement for history-layer event queries inside `@loomer/core/delivery`.
 */
export function deliveryOriginalEvent(
  db: DeliverySqliteInput,
  id: string,
  locale: LocaleCode = DEFAULT_LOCALE
): { id: string; observedAt: number } {
  const driver = ensureDeliverySqliteDriver(db);
  const first = driver
    .prepare(
      `SELECT prior.original_id, prior.observed_at FROM originals o
      JOIN originals prior ON prior.source_id=o.source_id AND prior.external_object=o.external_object
        AND prior.version_stamp=o.version_stamp AND prior.occurred_at=o.occurred_at
      WHERE o.original_id=? AND o.active=1 AND o.external_object<>''
      ORDER BY prior.observed_at, prior.rowid LIMIT 1`
    )
    .get<{ original_id: unknown; observed_at: unknown }>(id);
  check(first, PRIMITIVE_ERRORS[locale].originalEventInvalid);
  return { id: String(first.original_id), observedAt: Number(first.observed_at) };
}

export function deliveryCaptureFingerprint(account: string, namespace: Namespace, mode?: string): string {
  return mode ? hash(account, namespace, "attachments", mode) : hash(account, namespace);
}

export function deliveryOriginalId(b: DeliveryBinding, object: string, version: string): string {
  const fingerprint =
    b.category === "capture" && !object.startsWith("asset:")
      ? deliveryCaptureFingerprint(b.account, b.domain)
      : b.fingerprint;
  return key(b.source, fingerprint, object, version);
}

export function validDeliveryOriginalId(b: DeliveryBinding, row: Record<string, unknown>): boolean {
  const base = deliveryOriginalId(b, String(row.external_object), String(row.version_stamp));
  if (row.original_id === base) return true;
  const occurrenceNonce =
    "occurrenceNonce" in row
      ? row.occurrenceNonce
      : (JSON.parse(String(row.metadata_json || "{}")) as { occurrenceNonce?: unknown }).occurrenceNonce;
  return (
    typeof occurrenceNonce === "string" &&
    /^[a-f0-9]{32}$/.test(occurrenceNonce) &&
    row.original_id ===
      key("lite-occurrence-v1", base, Number(row.occurred_at), Number(row.observed_at), occurrenceNonce)
  );
}

function localStamp(t: number): string {
  const offset = -new Date(t).getTimezoneOffset();
  const hm = (v: number) => String(Math.floor(v)).padStart(2, "0");
  return (
    new Date(t + offset * 60000).toISOString().slice(0, -1) +
    (offset < 0 ? "-" : "+") +
    hm(Math.abs(offset) / 60) +
    ":" +
    hm(Math.abs(offset) % 60)
  );
}

const CHANNEL_LABELS: Record<LocaleCode, Record<DeliveryOriginalRef["channel_kind"], string>> = {
  en: {
    human: "human_message",
    system_notice: "system_notice",
    bulk_marketing: "bulk_marketing",
  },
  "zh-CN": {
    human: "普通消息",
    system_notice: "系统通知",
    bulk_marketing: "营销群发标记",
  },
};

export function deliveryInputOriginal(
  o: DeliveryOriginalRef,
  id: string,
  max = 4800,
  locale: LocaleCode = DEFAULT_LOCALE
) {
  const meta = JSON.parse(o.metadata_json || "{}") as DeliveryOriginalMetadata;
  return {
    object: key(o.source_id, o.external_object),
    version: key(o.version_stamp),
    active: Boolean(o.active),
    change: o.active ? undefined : (meta.retiredReason ?? "unavailable"),
    changedAt: meta.retiredAt ? localStamp(meta.retiredAt) : undefined,
    observedAt: localStamp(o.observed_at),
    length: o.raw_text.length,
    id,
    kind: o.category,
    origin: o.origin_class,
    channel: CHANNEL_LABELS[locale][o.channel_kind],
    title: o.title,
    actor: o.actor_name || o.actor_id,
    recipient: o.recipient_scope,
    thread: o.thread_key ? key(o.thread_key) : undefined,
    at: localStamp(o.occurred_at),
    text: o.raw_text.slice(0, max),
    truncated: o.raw_text.length > max,
  };
}

export function deliveryAutomationConfigured(a?: DeliveryAutomationConfig): boolean {
  return !!a && (a.events || a.cadence !== "manual" || a.notifications || !!a.digestTime);
}

export function deliveryBackgroundAllowed(auth: DeliveryAuthorization, localClock = false): boolean {
  const a = auth.selection.automation;
  return (
    !!auth.automaticEngine &&
    auth.engine === auth.automaticEngine &&
    deliveryAutomationConfigured(a) &&
    (localClock || auth.bindings.some((b) => !auth.selection.paused?.includes(b.source)))
  );
}
