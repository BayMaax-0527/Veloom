import { createHash } from "node:crypto";
import {
  LOOM_MAX_ACTIONS_PER_CYCLE,
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  type LoomActionItem,
  type LoomClaim,
  type LoomDispatchAuditRecord,
  type LoomDocRole,
  type LoomEvidenceRecord,
  type LoomQuotaErrorDetails,
  type LoomSelfAnchor,
  type LoomTemperature,
  type LoomUserRule,
} from "../../shared/src/LoomTypes.js";

export class LoomGuardrailError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "LoomGuardrailError";
    this.code = code;
    this.details = details;
  }
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Canonical cross-channel mirror fingerprint (Guardrail #8: cross-channel mirror merge). */
export function computeMirrorFingerprint(params: {
  sourceKind: string;
  sourceLocator?: string;
  channelId?: string;
  metadata?: Record<string, unknown>;
  eventAt: string;
  actorPrincipal?: string | null;
  excerpt: string;
}): string {
  const revision = params.metadata?.contentRevision;
  if (typeof revision === "string" && revision) {
    return sha256Hex(JSON.stringify([params.sourceKind, params.channelId, params.sourceLocator, revision]));
  }
  const normalizedExcerpt = params.excerpt.replace(/\s+/g, " ").trim().toLowerCase();
  const normalizedDate = params.eventAt.slice(0, 16); // minute precision
  const actor = (params.actorPrincipal ?? "").trim().toLowerCase();
  return sha256Hex(`${params.sourceKind}|${normalizedDate}|${actor}|${normalizedExcerpt}`);
}

/** Deterministic approval hash binding preview target + payload + draft text (Guardrail #9). */
export function computeApprovalHash(params: {
  actionId: string;
  actionKind: string;
  draftText: string | null;
  dispatchPreview: unknown;
}): string {
  return sha256Hex(
    JSON.stringify({
      actionId: params.actionId,
      actionKind: params.actionKind,
      draftText: params.draftText ?? "",
      dispatchPreview: params.dispatchPreview ?? null,
    })
  );
}

// ---------------------------------------------------------------------------
// Guardrail #1: Evidence Required & Inference Hygiene (收到 ≠ 同意/参加)
// ---------------------------------------------------------------------------

const INVITE_REQUEST_RE = /(邀请|请确认|能否参加|是否参加|待确认|invite|invitation|rsvp|please confirm|requested you)/i;
const OWNER_CONFIRMED_ASSERTION_RE = /(已同意|已确认参加|已接受邀请|已完成参会|confirmed attendance|accepted invite|agreed to attend)/i;

export function assertEvidenceRequired(evidenceIds: string[], contextLabel: string): void {
  if (!Array.isArray(evidenceIds) || evidenceIds.filter((id) => id.trim()).length === 0) {
    throw new LoomGuardrailError(
      "EVIDENCE_REQUIRED",
      `铁律 #1 拦截：${contextLabel} 必须绑定至少一条真实原件切片（evidence_version_id）`
    );
  }
}

export function assertInferenceHygiene(
  statement: string,
  evidenceRows: LoomEvidenceRecord[]
): void {
  if (!OWNER_CONFIRMED_ASSERTION_RE.test(statement)) return;
  const hasOwnerConfirmation = evidenceRows.some((ev) => ev.isOwnerAction);
  const onlyIncomingInvite = evidenceRows.every(
    (ev) => !ev.isOwnerAction && INVITE_REQUEST_RE.test(ev.excerpt)
  );
  if (!hasOwnerConfirmation && onlyIncomingInvite) {
    throw new LoomGuardrailError(
      "INVITATION_NOT_CONFIRMATION",
      "铁律 #1 推理卫生拦截：收到邀请/请求不等于本人已同意或已参加，缺少本人侧确认原件证据"
    );
  }
}

// ---------------------------------------------------------------------------
// Guardrail #2: Real Event-Time Monotonicity (event_at, NOT captured_at)
// ---------------------------------------------------------------------------

export function assertEventTimeMonotonic(newEventAt: string, oldEventAt: string, contextLabel: string): void {
  const nextTs = Date.parse(newEventAt);
  const prevTs = Date.parse(oldEventAt);
  if (Number.isNaN(nextTs) || Number.isNaN(prevTs)) {
    throw new LoomGuardrailError(
      "INVALID_EVENT_TIME",
      `铁律 #2 拦截：${contextLabel} 缺少合法 ISO 事件时间（event_at）`
    );
  }
  if (nextTs < prevTs) {
    throw new LoomGuardrailError(
      "STALE_EVENT_OVERRIDE",
      `铁律 #2 拦截：旧事件（${newEventAt}）不得覆盖更新日期（${oldEventAt}）的生效结论`
    );
  }
}

// ---------------------------------------------------------------------------
// Guardrail #3: Owner Block Attribution & Single-Source Isolation
// ---------------------------------------------------------------------------

export function matchesOwnerPrincipal(selfAnchor: LoomSelfAnchor | null, candidate: string | null | undefined): boolean {
  if (!selfAnchor || !candidate) return false;
  const norm = candidate.trim().toLowerCase();
  if (!norm) return false;
  const known = new Set(
    [selfAnchor.ownerPrincipal, selfAnchor.ownerName, ...selfAnchor.ownerAliases, "self", "owner", "me", "我"]
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
  );
  return known.has(norm);
}

export function assertNotThirdPartyOwnerDoc(
  selfAnchor: LoomSelfAnchor | null,
  role: LoomDocRole,
  title: string,
  entityKeys: string[]
): void {
  if (role !== "entity" || !selfAnchor) return;
  if (matchesOwnerPrincipal(selfAnchor, title) || entityKeys.some((k) => matchesOwnerPrincipal(selfAnchor, k))) {
    throw new LoomGuardrailError(
      "OWNER_ENTITY_FORBIDDEN",
      "铁律 #3 拦截：严禁为主人本人创建第三方 entity 人物文档，主人信息统一维护在单空间唯一 self 锚点"
    );
  }
}

export function assertOwnerAccountableForAction(
  selfAnchor: LoomSelfAnchor | null,
  ownerPrincipal: string
): void {
  if (!selfAnchor) return;
  if (!matchesOwnerPrincipal(selfAnchor, ownerPrincipal)) {
    throw new LoomGuardrailError(
      "NOT_OWNER_ACCOUNTABLE",
      `铁律 #3 拦截：仅明确归属本人（${selfAnchor.ownerPrincipal}）的事项可推送至「待办」，当前归属为「${ownerPrincipal}」`
    );
  }
}

export function assertSingleSourceIsolation(
  evidenceRows: LoomEvidenceRecord[],
  expectedIsolationKey?: string
): void {
  if (!expectedIsolationKey) return;
  const foreign = evidenceRows.filter((ev) => ev.isolationKey !== expectedIsolationKey);
  if (foreign.length > 0) {
    throw new LoomGuardrailError(
      "SINGLE_SOURCE_ISOLATION_VIOLATION",
      `铁律 #3 单源隔离拦截：Stage 1 梳理批次（${expectedIsolationKey}）严禁混入其他来源原件（${foreign.map((f) => f.isolationKey).join(", ")}）`
    );
  }
}

// ---------------------------------------------------------------------------
// Guardrail #4: Claim-Level Conflict Detection & Precise Draft Blocking
// ---------------------------------------------------------------------------

export interface ClaimSlotConflict {
  slotKey: string;
  scopeDomain: string;
  existingClaim: LoomClaim;
  incomingClaim: LoomClaim;
}

export function detectClaimSlotConflicts(
  existingClaims: LoomClaim[],
  incomingClaims: LoomClaim[]
): ClaimSlotConflict[] {
  const conflicts: ClaimSlotConflict[] = [];
  for (const inc of incomingClaims) {
    if (!inc.slotKey.trim()) continue;
    for (const ex of existingClaims) {
      if (ex.lifecycle === "superseded") continue;
      if (ex.slotKey !== inc.slotKey || ex.scopeDomain !== inc.scopeDomain) continue;
      const exVal = ex.value.trim().toLowerCase();
      const incVal = inc.value.trim().toLowerCase();
      if (exVal !== incVal) {
        conflicts.push({
          slotKey: inc.slotKey,
          scopeDomain: inc.scopeDomain,
          existingClaim: ex,
          incomingClaim: inc,
        });
      }
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------------------
// Guardrail #5: Human-Authored Rules Immutability & Case Anti-Bloat
// ---------------------------------------------------------------------------

export function assertHumanRuleImmutable(existingRule: LoomUserRule | undefined): void {
  if (existingRule && existingRule.origin === "human_authored") {
    throw new LoomGuardrailError(
      "HUMAN_RULE_IMMUTABLE",
      `铁律 #5 拦截：用户亲定规则（${existingRule.ruleId}）物理不可被 AI 修改、降权或删除`
    );
  }
}

const ROUTINE_MEETING_RE = /(例会|周会纪要|站会记录|打卡同步|日常同步纪要|standup notes|weekly sync)/i;

export function assertValidCaseDocument(
  role: LoomDocRole,
  title: string,
  body: string,
  caseMeta?: { situation: string; tradeOff: string; outcome: string; takeaway: string }
): void {
  if (role !== "case") return;
  if (caseMeta) {
    const ok =
      caseMeta.situation.trim().length >= 6 &&
      caseMeta.tradeOff.trim().length >= 6 &&
      caseMeta.outcome.trim().length >= 6 &&
      caseMeta.takeaway.trim().length >= 6;
    if (!ok) {
      throw new LoomGuardrailError(
        "INVALID_CASE_STRUCTURE",
        "案例文档（case）必须包含清晰的触发情境、取舍权衡、实际后果与可迁移教训，禁止凑数"
      );
    }
    return;
  }
  // Heuristic check when caseMeta is omitted: reject routine meeting logs without lesson/trade-off structure
  const hasLessonSignal = /(复盘|教训|踩坑|权衡|取舍|后果|启示|post-?mortem|lesson|trade-?off|takeaway)/i.test(
    `${title}\n${body}`
  );
  if (ROUTINE_MEETING_RE.test(title) && !hasLessonSignal) {
    throw new LoomGuardrailError(
      "CASE_ANTI_BLOAT_REJECTED",
      "严禁把普通会议纪要凑数写成 case（案例与复盘）文档，请归入 matter 或仅在重大取舍/复盘时沉淀"
    );
  }
  if (!hasLessonSignal) {
    throw new LoomGuardrailError(
      "CASE_ANTI_BLOAT_REJECTED",
      "case（案例与复盘）文档缺少情境/取舍/后果/教训结构，请补全复盘要素或改用 matter/domain 角色"
    );
  }
}

const DELIVERABLE_PERIODIC_TITLE_RE =
  /(?:(?:^|[\s\-_（(])(?:(?:20\d{2}\s*年?\s*)?(?:第?\s*\d{1,2}\s*周|W\d{1,2}|第?\s*[1-4一二三四]\s*季度|Q[1-4]|H[12]|上半年度?|下半年度?|\d{1,2}\s*月份?)\s*(?:工作)?(?:周报|月报|季报|年报|总结汇报|汇报\s*PPT|汇报稿|复盘稿|盘点报告|盘点\s*PPT)|(?:周报|月报|季报|年报|汇报)\s*(?:W\d{1,2}|第?\d{1,2}周|\d{4}[-./]\d{1,2}|草稿|终稿|原文))|(?:完整)?逐字稿|录音转写原文)/i;
const DURABLE_COGNITIVE_FRAMING_RE =
  /(口径|模板|打法|框架|原则|方法论?|套路|指南|机制|规律|优化项?|踩坑|教训|复盘|洞察|偏好|画像|标准|清单|SOP|playbook|checklist|rubric|lesson|pattern)/i;

/**
 * Guardrail #5b: Context Loom vs Deliverable Artifact separation.
 * Periodic deliverables/outputs belong in Workspace / Evidence — ONLY distilled experience,
 * patterns, playbooks, preferences, or ongoing core matters may enter the Loom document corpus.
 */
export function assertNotDeliverableArtifact(role: LoomDocRole, title: string, body: string): void {
  const trimmedTitle = title.trim();
  if (!DELIVERABLE_PERIODIC_TITLE_RE.test(trimmedTitle)) return;
  if (role === "playbook" || role === "case") {
    if (DURABLE_COGNITIVE_FRAMING_RE.test(`${trimmedTitle}\n${body.slice(0, 600)}`)) return;
  } else if (DURABLE_COGNITIVE_FRAMING_RE.test(trimmedTitle)) {
    return;
  }
  throw new LoomGuardrailError(
    "DELIVERABLE_NOT_LOOM_DOC",
    `脉络与产出分离拦截：「${trimmedTitle}」属于单期产出或原始记录，禁止直接作为脉络文档入库；请只提炼其中的规律口径、优化项、经验复盘（playbook/case）、人物认知（entity）或持续推进事项（matter）写入脉络`
  );
}

// ---------------------------------------------------------------------------
// Guardrail #6: Bounded Distillation Capacity (<=300 docs, <=1,000,000 total chars, <=50,000 per doc)
// ---------------------------------------------------------------------------

export function assertDocCharLimit(body: string): void {
  if (body.length > LOOM_MAX_DOC_CHARS) {
    const details: LoomQuotaErrorDetails = {
      code: "DOC_CHAR_LIMIT_EXCEEDED",
      currentCount: body.length,
      maxCount: LOOM_MAX_DOC_CHARS,
    };
    throw new LoomGuardrailError(
      "DOC_CHAR_LIMIT_EXCEEDED",
      `铁律 #6 拦截：单篇脉络文档防爆上限 ${LOOM_MAX_DOC_CHARS.toLocaleString()} 字，当前 ${body.length.toLocaleString()} 字，请先精炼压缩或拆分`,
      details
    );
  }
}

export function assertTotalCharLimit(
  currentTotalChars: number,
  existingDocChars: number,
  nextDocChars: number,
  coldCandidates: Array<{ docId: string; title: string; temperature: LoomTemperature; salienceScore: number; updatedAt: string }>
): void {
  const projectedTotal = Math.max(0, currentTotalChars - existingDocChars) + nextDocChars;
  if (projectedTotal <= LOOM_MAX_TOTAL_CHARS) return;
  const details: LoomQuotaErrorDetails = {
    code: "TOTAL_CHAR_LIMIT_EXCEEDED",
    currentCount: projectedTotal,
    maxCount: LOOM_MAX_TOTAL_CHARS,
    coldCandidates,
  };
  throw new LoomGuardrailError(
    "TOTAL_CHAR_LIMIT_EXCEEDED",
    `铁律 #6 拦截：脉络总字数将达 ${projectedTotal.toLocaleString()} 字，超出 ${LOOM_MAX_TOTAL_CHARS.toLocaleString()} 字上限；请先精炼或归并冗余文档`,
    details
  );
}

export function assertDocCountLimit(
  currentCount: number,
  isNewDoc: boolean,
  coldCandidates: Array<{ docId: string; title: string; temperature: LoomTemperature; salienceScore: number; updatedAt: string }>
): void {
  if (!isNewDoc || currentCount < LOOM_MAX_DOCS) return;
  const details: LoomQuotaErrorDetails = {
    code: "DOC_LIMIT_REACHED",
    currentCount,
    maxCount: LOOM_MAX_DOCS,
    coldCandidates,
  };
  throw new LoomGuardrailError(
    "DOC_LIMIT_REACHED",
    `铁律 #6 拦截：脉络已达 ${LOOM_MAX_DOCS} 篇上限，拒绝新建碎片文档；请先合并或淘汰可归档的冷文档`,
    details
  );
}

// ---------------------------------------------------------------------------
// Guardrail #7: Already-Handled Gate, Sticky Dismissal & Cycle Limit
// ---------------------------------------------------------------------------

export function assertActionNotAlreadyHandled(params: {
  threadLastActorIsOwner?: boolean;
  stickyDismissalReason?: string | null;
  cycleActionCount: number;
}): void {
  if (params.threadLastActorIsOwner) {
    throw new LoomGuardrailError(
      "ALREADY_HANDLED",
      "铁律 #7 拦截：目标线程最后发声方已是本人，拒绝生成重复回复或催办行动卡"
    );
  }
  if (params.stickyDismissalReason) {
    throw new LoomGuardrailError(
      "STICKY_DISMISSED",
      `铁律 #7 拦截：该事项指纹已被标记（${params.stickyDismissalReason}），永不复扰`
    );
  }
  if (params.cycleActionCount >= LOOM_MAX_ACTIONS_PER_CYCLE) {
    throw new LoomGuardrailError(
      "CYCLE_ACTION_LIMIT_REACHED",
      `铁律 #7 拦截：单轮推演行动卡已达克制上限（${LOOM_MAX_ACTIONS_PER_CYCLE} 条），0 条或精简推送才是好结果`
    );
  }
}

// ---------------------------------------------------------------------------
// Guardrail #9: Approval Hash Binding & Unknown Lock Anti-Double-Send
// ---------------------------------------------------------------------------

export function assertDispatchAuthorized(params: {
  action: LoomActionItem;
  providedApprovalHash: string;
  activeUnknownAttempt: LoomDispatchAuditRecord | null;
}): void {
  if (params.action.staleNeedsRefresh) {
    throw new LoomGuardrailError(
      "ACTION_STALE_NEEDS_REFRESH",
      `铁律 #9 拦截：该行动卡依赖的脉络段落已发生变动（${params.action.staleReason ?? "脉络已更新"}），旧审批已作废，请刷新核对后再授权`
    );
  }
  if (params.activeUnknownAttempt) {
    throw new LoomGuardrailError(
      "DISPATCH_UNKNOWN_LOCKED",
      `铁律 #9 拦截：上次发送（${params.activeUnknownAttempt.attemptId}）结果未知（unknown），已锁定防盲目重发，请先 reconcile 核对或人工解锁`
    );
  }
  if (!params.action.approvalHash || params.action.approvalHash !== params.providedApprovalHash) {
    throw new LoomGuardrailError(
      "APPROVAL_HASH_MISMATCH",
      "铁律 #9 拦截：审批哈希不匹配（草稿或发送目标已变更），请重新预览确认后再授权"
    );
  }
}

// ---------------------------------------------------------------------------
// Dual-Track Draft-Diff Classifier (Style/Redline vs Fact-Only Abstention)
// ---------------------------------------------------------------------------

const FACT_TOKEN_RE = /(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}:\d{2}|周[一二三四五六日天]|星期[一二三四五六日天]|\d+(?:\.\d+)?(?:%|元|万|人|天|小时|个|份|美元|\$|¥)?)/g;

/**
 * Determine whether user's draft edit changed only numbers/dates/quantities (fact-only, MUST abstain
 * from generalizing into style rules) or changed wording/structure/redlines (feeds Few-Shot & rules).
 */
export function classifyDraftEdit(aiDraft: string, finalDraft: string): {
  changed: boolean;
  factOnly: boolean;
  summary: string;
} {
  const a = aiDraft.trim();
  const b = finalDraft.trim();
  if (a === b) {
    return { changed: false, factOnly: false, summary: "原样采纳 AI 预制草稿" };
  }

  const skeletonA = a.replace(FACT_TOKEN_RE, "<FACT>").replace(/\s+/g, " ").trim();
  const skeletonB = b.replace(FACT_TOKEN_RE, "<FACT>").replace(/\s+/g, " ").trim();
  if (skeletonA === skeletonB) {
    return {
      changed: true,
      factOnly: true,
      summary: "仅调整了日期/人数/数值类具体事实（按规则强制弃权，不泛化为风格偏好）",
    };
  }

  const lenDelta = b.length - a.length;
  const deltaHint = lenDelta < -15 ? "精简删减了部分内容" : lenDelta > 15 ? "补充细化了表达内容" : "调整了措辞与口径";
  return {
    changed: true,
    factOnly: false,
    summary: `用户微调终稿（${deltaHint}，长度 ${a.length} → ${b.length} 字）`,
  };
}
