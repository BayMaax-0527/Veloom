import type {
  LoomSelfAnchor,
  LoomSenseDeltaItem,
  LoomSourceCheckpoint,
} from "../../shared/src/LoomTypes.js";
import { matchesOwnerPrincipal, sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";

/**
 * Unified chunk ceiling aligned with Stage 1's 18K modern context budget.
 * Replaces legacy 4,400 / 5,500-char fragmentation across all external transports.
 */
export const UNIFIED_SENSE_CHUNK_CHARS = 16_000;

const MACHINE_NOISE_SUBJECT_RE =
  /(验证码|动态码|安全码|登录提醒|异地登录|一次性密码|退订|广告|推广|促销|优惠券|账单通知|自动回复|外出自动回复|verification code|one-time password|otp\b|security alert|unsubscribe|newsletter|auto-?reply|out of office|delivery status notification|mailer-daemon|no-?reply)/i;

const MACHINE_NOISE_BODY_RE =
  /(您的验证码|验证码为|切勿泄露给他人|退订此邮件|取消订阅|此邮件由系统自动发送，请勿直接回复|do not reply to this automated|click here to unsubscribe|your verification code is)/i;

const EMPTY_ACK_RE =
  /^(?:收到|好的|好哒|ok|okay|roger|got it|thx|thanks|谢谢|感谢|辛苦了|知道了|明白|1|\+1|👍|👌)[\s!！。.~～]*$/i;

/**
 * Resolve whether an inbound event's actor matches the owner's unified self identity
 * (`selfAnchor` name / principal / aliases + optional transport identifiers like user emails/handles).
 */
export function resolveUnifiedIsOwnerAction(params: {
  selfAnchor: LoomSelfAnchor | null;
  actorPrincipal?: string | null;
  explicitIsOwner?: boolean;
  ownerIdentifiers?: readonly string[];
}): boolean {
  if (params.explicitIsOwner === true) return true;
  const raw = (params.actorPrincipal ?? "").trim();
  if (!raw) return false;
  if (matchesOwnerPrincipal(params.selfAnchor, raw)) return true;

  const lower = raw.toLowerCase();
  // Match embedded email address inside RFC 5322 headers like "Lin <lin@corp.com>"
  const emailMatch = lower.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  const actorEmail = emailMatch?.[0] ?? null;

  for (const id of params.ownerIdentifiers ?? []) {
    const norm = id.trim().toLowerCase();
    if (norm.length < 2) continue;
    if (lower === norm || (actorEmail && actorEmail === norm)) return true;
    // Match exact display name before angle bracket or parentheses
    const displayPart = lower.replace(/<[^>]+>/g, "").replace(/["']/g, "").trim();
    if (displayPart && displayPart === norm) return true;
  }
  return false;
}

/**
 * Deterministic zero-token pre-filter that drops pure machine noise (OTPs, marketing blasts,
 * delivery bounces, out-of-office auto-replies, single-word acks) across ALL inbound sources.
 */
export function isLowSignalNoiseSlice(params: {
  title?: string;
  actorPrincipal?: string | null;
  body: string;
}): { noisy: boolean; reason?: string } {
  const title = (params.title ?? "").trim();
  const actor = (params.actorPrincipal ?? "").trim().toLowerCase();
  const body = params.body.trim();

  if (!body && !title) return { noisy: true, reason: "空内容" };
  if (EMPTY_ACK_RE.test(body) && !title) return { noisy: true, reason: "单字确认寒暄" };

  if (title && MACHINE_NOISE_SUBJECT_RE.test(title)) {
    return { noisy: true, reason: "系统/营销/验证码主题" };
  }
  if (
    /(no-?reply|noreply|mailer-daemon|postmaster|notifications?@|newsletter@|marketing@)/i.test(actor) &&
    (body.length < 600 || MACHINE_NOISE_BODY_RE.test(body.slice(0, 1200)))
  ) {
    return { noisy: true, reason: "系统自动发信通知" };
  }
  if (body.length < 900 && MACHINE_NOISE_BODY_RE.test(body)) {
    return { noisy: true, reason: "验证码/退订/系统通知正文" };
  }
  return { noisy: false };
}

/**
 * Normalize & chunk ANY inbound sense envelope into Stage-1-ready slices:
 * - Resolves `isOwnerAction` uniformly against owner selfAnchor + ownerIdentifiers
 * - Splits only when exceeding `maxChunkChars` (default 16,000), keeping line boundaries & UTF-16 pairs intact
 * - Attaches authoritative `sourceCheckpoints` to the final chunk for crash-safe atomic ack
 */
export function appendUnifiedSenseChunks(
  out: LoomSenseDeltaItem[],
  item: LoomSenseDeltaItem,
  checkpoints: LoomSourceCheckpoint[],
  options?: {
    kernel?: LoomKernel;
    ownerIdentifiers?: readonly string[];
    maxChunkChars?: number;
  }
): void {
  const maxChunk = Math.max(2_000, options?.maxChunkChars ?? UNIFIED_SENSE_CHUNK_CHARS);
  const selfAnchor = options?.kernel?.getSelfAnchor() ?? null;
  const resolvedOwner = resolveUnifiedIsOwnerAction({
    selfAnchor,
    actorPrincipal: item.actorPrincipal,
    explicitIsOwner: item.isOwnerAction,
    ownerIdentifiers: options?.ownerIdentifiers,
  });

  const baseRevision =
    typeof item.metadata?.contentRevision === "string" && item.metadata.contentRevision
      ? item.metadata.contentRevision
      : sha256Hex(JSON.stringify([item.sourceKey, checkpoints.map((cp) => cp.contentHash ?? cp.cursorValue), item.excerpt.slice(0, 512)]));

  const chunks: string[] = [];
  for (let start = 0; start < item.excerpt.length; ) {
    let end = Math.min(start + maxChunk, item.excerpt.length);
    if (end < item.excerpt.length) {
      const lineEnd = item.excerpt.lastIndexOf("\n", end - 1);
      if (lineEnd >= start + Math.floor(maxChunk * 0.5)) end = lineEnd + 1;
      else if (/[\uD800-\uDBFF]/.test(item.excerpt[end - 1]!)) end--;
    }
    chunks.push(item.excerpt.slice(start, end));
    start = end;
  }
  if (chunks.length === 0) return;

  for (let index = 0; index < chunks.length; index++) {
    out.push({
      ...item,
      isOwnerAction: resolvedOwner,
      sourceKey: chunks.length === 1 ? item.sourceKey : `${item.sourceKey}:part:${index + 1}`,
      excerpt: chunks.length === 1 ? chunks[index]! : `[${index + 1}/${chunks.length}]\n${chunks[index]}`,
      metadata: {
        ...item.metadata,
        contentRevision: chunks.length === 1 ? baseRevision : `${baseRevision}:${index}`,
      },
      sourceCheckpoints: index === chunks.length - 1 ? checkpoints : undefined,
    });
  }
}

/**
 * Aggregate multiple small inbound slices sharing the same `(channelId, threadKey)` within a
 * single sense cycle into ONE coherent threaded slice, preserving all checkpoints and `isOwnerAction`.
 * Eliminates repetitive single-message LLM calls across email threads, chat groups, and issue comments.
 */
export function aggregateThreadedSenseSlices(
  items: LoomSenseDeltaItem[],
  maxMergedChars = UNIFIED_SENSE_CHUNK_CHARS
): LoomSenseDeltaItem[] {
  const result: LoomSenseDeltaItem[] = [];
  const grouped = new Map<string, LoomSenseDeltaItem[]>();

  for (const item of items) {
    const tk = item.threadKey?.trim();
    if (!tk) {
      result.push(item);
      continue;
    }
    const key = `${item.channelId}::${tk}`;
    const list = grouped.get(key) ?? [];
    list.push(item);
    grouped.set(key, list);
  }

  for (const list of grouped.values()) {
    if (list.length === 1) {
      result.push(list[0]!);
      continue;
    }
    list.sort((a, b) => a.eventAt.localeCompare(b.eventAt));

    let currentBatch: LoomSenseDeltaItem[] = [];
    let currentLen = 0;

    const flushBatch = (batch: LoomSenseDeltaItem[]) => {
      if (batch.length === 1) {
        result.push(batch[0]!);
        return;
      }
      const first = batch[0]!;
      const last = batch[batch.length - 1]!;
      const mergedCheckpoints: LoomSourceCheckpoint[] = [];
      for (const b of batch) {
        if (b.sourceCheckpoints) mergedCheckpoints.push(...b.sourceCheckpoints);
      }
      const excerpt = [
        `[同主题/同会话聚合 · 共 ${batch.length} 条 · ${first.eventAt.slice(0, 16)} ～ ${last.eventAt.slice(0, 16)}]`,
        ...batch.map((b, idx) => `--- 第 ${idx + 1} 条 (${b.actorPrincipal || "未知"} · ${b.eventAt.slice(0, 16)}) ---\n${b.excerpt}`),
      ].join("\n\n");

      result.push({
        sourceKey: `${first.sourceKey}:thread:${batch.length}`,
        sourceKind: first.sourceKind,
        sourceLocator: first.sourceLocator,
        channelId: first.channelId,
        isolationKey: `${first.channelId}:thread:${first.threadKey}`,
        eventAt: last.eventAt,
        actorPrincipal: last.actorPrincipal,
        isOwnerAction: batch.some((b) => b.isOwnerAction === true),
        threadKey: first.threadKey,
        excerpt,
        metadata: {
          ...last.metadata,
          aggregatedCount: batch.length,
          contentRevision: sha256Hex(batch.map((b) => String(b.metadata?.contentRevision ?? b.sourceKey)).join("|")),
        },
        sourceCheckpoints: mergedCheckpoints.length > 0 ? mergedCheckpoints : undefined,
      });
    };

    for (const item of list) {
      if (currentBatch.length > 0 && currentLen + item.excerpt.length + 120 > maxMergedChars) {
        flushBatch(currentBatch);
        currentBatch = [];
        currentLen = 0;
      }
      currentBatch.push(item);
      currentLen += item.excerpt.length + 120;
    }
    if (currentBatch.length > 0) flushBatch(currentBatch);
  }

  return result;
}
