import { z } from "zod";
import type { DeliveryReceipt, DeliveryReview, DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import {
  applyTolerantTextHunks,
  formatTextHunksPreview,
  type TextPatchHunk,
} from "@veloom/shared/TolerantTextPatch.js";
import { check, date, hash, iso, requireItem, unique, type Authorization } from "./Contracts.js";
import { dayMs } from "./WindowAging.js";

export { applyTolerantTextHunks, formatTextHunksPreview, type TextPatchHunk };

export const receiptCutoff = (now: number) => iso(now - 31 * dayMs);

export type DeliveryOutcome = "accepted" | "verified" | "unknown" | "rejected";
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
  | { op: "list" | "invalidate" };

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

const opaque = z.string().regex(/^[a-f0-9]{32}$/);
export const deliverySelection = z.strictObject({
  id: opaque,
  revision: z.number().int().positive(),
  proposal: opaque,
});
export const ticketId = z.uuid();
export const timeWindow = z.strictObject({
  onlyIfPending: z.literal(true).optional(),
  notBefore: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type WindowSpec = z.infer<typeof timeWindow>;
export const deliveryIssue = timeWindow.partial().extend({ reviewId: ticketId }).strict();
export const deliveryBatch = timeWindow
  .partial()
  .extend({
    reviewIds: z
      .array(ticketId)
      .min(1)
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export const maxWindow = dayMs;

const DELIVERABLE_SUPPORT_SOURCES = new Set([
  "workspace",
  "mail",
  "sent",
  "capture",
  "calendar",
  "chat",
  "cli",
  "mcp",
]);

export function checkDeliveryAccess(auth: Authorization, sources: string[]) {
  const selection: Authorization["selection"] & { paused?: string[] } = auth.selection;
  for (const source of unique(sources)) {
    const b = requireItem(
      auth.bindings.find((b) => b.source === source),
      "相关来源已撤权"
    );
    check(!selection.paused?.includes(source), "相关来源已暂停，请核实来源权限");
    check(DELIVERABLE_SUPPORT_SOURCES.has(b.category), "相关来源尚不支持执行前独立核验");
  }
}

export function checkWindow(window: WindowSpec, now: number) {
  const end = date(window.expiresAt),
    start = date(window.notBefore);
  check(!window.onlyIfPending || start > now, "条件签发须明确指定稍后的核验时段");
  check(
    end > now && end <= now + maxWindow && start < end && start >= now - 5 * 60000,
    "请核对执行时段，授权最长 24 小时"
  );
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
};

export function mailbox(value: string) {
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

export function safeLine(value: string) {
  return (
    !!value.trim() &&
    value.trim() === value &&
    !hiddenDeliveryChars.test(value) &&
    !/[\r\n\t\u2028\u2029]/.test(value)
  );
}

export function fileTarget(body: string, allowContentUpdate = false) {
  const parts = body.split("\n+ ");
  check(body.startsWith("− ") && parts.length === 2, "修改对比不明确，不能提交");
  const before = parts[0].slice(2),
    after = parts[1];
  if (allowContentUpdate) {
    check(
      before !== after &&
        before.trim().length > 0 &&
        after.trim().length > 0 &&
        before.length <= 4000 &&
        after.length <= 4000,
      "内容修改范围不明确或超出限制"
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
    "只支持不改变文字的精确格式修改"
  );
  return { before, after };
}

export function applyPatch(text: string, patch: FileTarget) {
  const pos = text.indexOf(patch.before);
  check(pos >= 0 && text.lastIndexOf(patch.before) === pos, "未找到唯一匹配的原文");
  const following = pos + patch.before.length;
  if ([patch.before, patch.after].some((s) => /^ {0,3}#{1,6}[\t ]+/m.test(s))) {
    check(
      (!pos || text[pos - 1] === "\n") && (following === text.length || /[\r\n]/.test(text[following])),
      "标题修改须包含唯一完整的原行"
    );
  }
  const edges = [patch.before, patch.after];
  check(
    !(/[\d.]/.test(text[pos - 1] || "") && edges.some((s) => /^\s*[\d.*_]/.test(s))) &&
      !(/[\d.]/.test(text[following] || "") && edges.some((s) => /[\d.*_]\s*$/.test(s))),
    "修改边界涉及数量或运算，不能按格式提交"
  );
  const next = text.slice(0, pos) + patch.after + text.slice(pos + patch.before.length);
  check(Buffer.byteLength(next) <= 256000, "修改后的文件超出可核验范围");
  return next;
}

export function applyHunksPatch(text: string, hunks: readonly TextPatchHunk[]): string {
  return applyTolerantTextHunks(text, hunks, {
    maxHunks: 8,
    maxHunkLength: 4000,
    maxOutputBytes: 256000,
  });
}

export function mailOutput(
  from: string,
  to: string,
  subject: string,
  thread: string,
  body: string,
  cc?: readonly string[]
) {
  if (cc?.length) {
    return hash("mail-result-cc", from, to, [...cc], subject, thread, body);
  }
  return hash("mail-result", from, to, subject, thread, body);
}

/**
 * Shared canonical Cc normalizer & validator used across edit, actionMaterial, and SMTP dispatch.
 * Enforces max 10 recipients, valid RFC mailbox syntax, case-insensitive deduplication, and
 * rejects collisions with `from` or any `to` recipient.
 */
export function normalizeAndValidateCc(
  rawCc: readonly string[],
  opts?: { from?: string; to?: readonly string[]; normalize?: (addr: string) => string }
): string[] {
  const fromLower = opts?.from?.trim().toLowerCase() ?? "";
  const toLowers = new Set((opts?.to ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of rawCc) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    check(safeLine(trimmed) && mailbox(trimmed), `抄送邮箱格式无效：${trimmed}`);
    const normalized = opts?.normalize ? opts.normalize(trimmed) : trimmed;
    const lower = normalized.toLowerCase();
    check(!fromLower || lower !== fromLower, "抄送地址不能与发件账号相同。");
    check(!toLowers.has(lower), "抄送地址不能与主收件人重复。");
    if (!seen.has(lower)) {
      seen.add(lower);
      clean.push(normalized);
    }
  }
  check(clean.length <= 10, "抄送人数最多 10 人。");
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
