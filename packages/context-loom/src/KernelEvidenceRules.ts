import { randomUUID } from "node:crypto";
import {
  LOOM_FEW_SHOT_WINDOW,
  LOOM_MAX_DOCS,
  type LoomEvidenceRecord,
  type LoomFeedbackEntry,
  type LoomIngestCursor,
  type LoomProposeRuleInput,
  type LoomSelfAnchor,
  type LoomSelfAnchorPatch,
  type LoomSenseDeltaItem,
  type LoomUserRule,
} from "../../shared/src/LoomTypes.js";
import {
  assertEvidenceRequired,
  assertHumanRuleImmutable,
  computeMirrorFingerprint,
  sha256Hex,
} from "./Guardrails.js";
import {
  type KernelDbContext,
  countDocs,
  getRule,
  listRules,
  mapEvidenceRow,
  mapFeedbackRow,
  parseJson,
} from "./KernelContext.js";
import { commitChatRevisions } from "./ChatRevisions.js";
import { runImmediateTx } from "./Schema.js";

// ---------------------------------------------------------------------------
// Singleton Self Anchor & Shared Cursors
// ---------------------------------------------------------------------------

export function getSelfAnchor(ctx: KernelDbContext): LoomSelfAnchor | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_self_anchor WHERE project_id = ?`)
    .get(ctx.projectId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    projectId: String(row.project_id),
    ownerPrincipal: String(row.owner_principal),
    ownerName: String(row.owner_name),
    ownerAliases: parseJson<string[]>(row.owner_aliases_json, []),
    role: String(row.role ?? ""),
    goal: String(row.goal ?? ""),
    bias: String(row.bias ?? ""),
    updatedAt: String(row.updated_at),
  };
}

export function setSelfAnchor(
  ctx: KernelDbContext,
  input: LoomSelfAnchorPatch
): LoomSelfAnchor {
  return runImmediateTx(ctx.db, () => {
    const current = getSelfAnchor(ctx);
    const record: LoomSelfAnchor = {
      projectId: ctx.projectId,
      ownerPrincipal: input.ownerPrincipal?.trim() || current?.ownerPrincipal || "owner",
      ownerName: input.ownerName?.trim() || current?.ownerName || "我",
      ownerAliases: input.ownerAliases
        ? [...new Set(input.ownerAliases.map((a) => a.trim()).filter(Boolean))]
        : current?.ownerAliases ?? [],
      role: input.role?.trim() ?? current?.role ?? "",
      goal: input.goal?.trim() ?? current?.goal ?? "",
      bias: input.bias?.trim() ?? current?.bias ?? "",
      updatedAt: new Date().toISOString(),
    };
    ctx.db
      .prepare(
        `INSERT INTO loom_self_anchor (project_id, owner_principal, owner_name, owner_aliases_json, role, goal, bias, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           owner_principal = excluded.owner_principal,
           owner_name = excluded.owner_name,
           owner_aliases_json = excluded.owner_aliases_json,
           role = excluded.role,
           goal = excluded.goal,
           bias = excluded.bias,
           updated_at = excluded.updated_at`
      )
      .run(
        ctx.projectId,
        record.ownerPrincipal,
        record.ownerName,
        JSON.stringify(record.ownerAliases),
        record.role,
        record.goal,
        record.bias,
        record.updatedAt
      );
    return record;
  });
}

const GENERIC_ALIAS_BLOCKLIST = new Set([
  "我", "本人", "自己", "管理员", "系统", "群主", "同事", "老板", "用户", "助手", "机器人",
  "me", "self", "owner", "user", "admin", "system", "bot", "assistant", "default",
]);
const MAX_OWNER_ALIASES = 16;

export function learnOwnerAlias(
  ctx: KernelDbContext,
  rawAlias: string,
  _evidenceSummary?: string
): { added: boolean; alias: string; aliases: string[]; reason?: string } {
  const clean = rawAlias.replace(/[\r\n\t]+/g, " ").trim();
  if (clean.length < 2 || clean.length > 40) {
    return { added: false, alias: clean, aliases: getSelfAnchor(ctx)?.ownerAliases ?? [], reason: "别名长度需在 2-40 字符之间" };
  }
  const lower = clean.toLowerCase();
  if (GENERIC_ALIAS_BLOCKLIST.has(lower)) {
    return { added: false, alias: clean, aliases: getSelfAnchor(ctx)?.ownerAliases ?? [], reason: "忽略泛化称谓" };
  }
  const current = getSelfAnchor(ctx);
  if (!current) {
    const created = setSelfAnchor(ctx, { ownerAliases: [clean] });
    return { added: true, alias: clean, aliases: created.ownerAliases };
  }
  const known = new Set(
    [current.ownerPrincipal, current.ownerName, ...current.ownerAliases].map((v) => v.trim().toLowerCase()).filter(Boolean)
  );
  if (known.has(lower)) {
    return { added: false, alias: clean, aliases: current.ownerAliases, reason: "已存在相同身份标识" };
  }
  if (current.ownerAliases.length >= MAX_OWNER_ALIASES) {
    return { added: false, alias: clean, aliases: current.ownerAliases, reason: "别名数量已达上限" };
  }
  const updated = setSelfAnchor(ctx, { ownerAliases: [...current.ownerAliases, clean] });
  return { added: true, alias: clean, aliases: updated.ownerAliases };
}

export function getIngestCursor(ctx: KernelDbContext, sourceKey: string): LoomIngestCursor | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_ingest_cursors WHERE project_id = ? AND source_key = ?`)
    .get(ctx.projectId, sourceKey) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    projectId: String(row.project_id),
    sourceKey: String(row.source_key),
    cursorValue: String(row.cursor_value),
    contentHash: row.content_hash ? String(row.content_hash) : null,
    updatedAt: String(row.updated_at),
  };
}

export function setIngestCursor(
  ctx: KernelDbContext,
  sourceKey: string,
  cursorValue: string,
  contentHash?: string | null
): LoomIngestCursor {
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    cursorValue = commitChatRevisions(ctx, sourceKey, cursorValue);
    ctx.db
      .prepare(
        `INSERT INTO loom_ingest_cursors (project_id, source_key, cursor_value, content_hash, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, source_key) DO UPDATE SET
           cursor_value = excluded.cursor_value,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`
      )
      .run(ctx.projectId, sourceKey, cursorValue, contentHash ?? null, now);
  });
  return {
    projectId: ctx.projectId,
    sourceKey,
    cursorValue,
    contentHash: contentHash ?? null,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Primitive #1: loom_sense_delta
// ---------------------------------------------------------------------------

export function senseDelta(
  ctx: KernelDbContext,
  candidates: LoomSenseDeltaItem[] = []
): {
  hasChanges: boolean;
  unseenItems: LoomSenseDeltaItem[];
  docCount: number;
  maxDocs: number;
  staleDocIds: string[];
  pendingActionCount: number;
} {
  const unseenItems: LoomSenseDeltaItem[] = [];
  for (const item of candidates) {
    const mirrorFp = computeMirrorFingerprint(item);
    const existing = ctx.db
      .prepare(`SELECT version_id FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint = ?`)
      .get(ctx.projectId, mirrorFp);
    if (!existing) unseenItems.push(item);
  }
  const docCount = countDocs(ctx);
  const staleRows = ctx.db
    .prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND semantic_stale = 1`)
    .all(ctx.projectId) as Array<{ doc_id: string }>;
  const pendingRow = ctx.db
    .prepare(`SELECT COUNT(*) AS cnt FROM loom_actions WHERE project_id = ? AND status IN ('pending', 'draft_saved')`)
    .get(ctx.projectId) as { cnt: number };

  return {
    hasChanges: unseenItems.length > 0 || staleRows.length > 0,
    unseenItems,
    docCount,
    maxDocs: LOOM_MAX_DOCS,
    staleDocIds: staleRows.map((r) => r.doc_id),
    pendingActionCount: Number(pendingRow.cnt ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Primitive #6: loom_get_user_context (Self + Human Rules > AI Rules + Few-Shot)
// ---------------------------------------------------------------------------

export function getUserContext(
  ctx: KernelDbContext,
  params: {
    audience?: string;
    channel?: string;
    docKind?: string;
  } = {}
): {
  selfAnchor: LoomSelfAnchor | null;
  humanRules: LoomUserRule[];
  aiRules: LoomUserRule[];
  recentFewShot: LoomFeedbackEntry[];
} {
  const selfAnchor = getSelfAnchor(ctx);
  const allRules = listRules(ctx, { includeDisabled: false, includeSuppressed: false });
  const matchBucket = (ruleValue: string, queryValue?: string) => {
    if (!queryValue || !queryValue.trim()) return true;
    const rv = ruleValue.trim().toLowerCase();
    const qv = queryValue.trim().toLowerCase();
    return rv === "*" || rv === "all" || rv === "通用" || rv === qv || qv.includes(rv) || rv.includes(qv);
  };

  const matched = allRules.filter(
    (r) =>
      matchBucket(r.audience, params.audience) &&
      matchBucket(r.channel, params.channel) &&
      matchBucket(r.docKind, params.docKind)
  );
  const humanRules = matched.filter((r) => r.origin === "human_authored");
  const aiRules = matched.filter((r) => r.origin === "ai_learned");

  // Recent ~20 non-fact-only feedback samples as immediate Few-Shot
  const fbRows = ctx.db
    .prepare(
      `SELECT * FROM loom_feedback_ledger
       WHERE project_id = ? AND fact_only = 0
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(ctx.projectId, LOOM_FEW_SHOT_WINDOW) as Array<Record<string, unknown>>;

  const recentFewShot = fbRows
    .map((r) => mapFeedbackRow(r))
    .filter(
      (fb) =>
        matchBucket(fb.audience, params.audience) &&
        matchBucket(fb.channel, params.channel) &&
        matchBucket(fb.docKind, params.docKind)
    );

  return { selfAnchor, humanRules, aiRules, recentFewShot };
}

// ---------------------------------------------------------------------------
// Primitive #7 & #8: loom_read_evidence / loom_record_evidence
// ---------------------------------------------------------------------------

export function readEvidence(ctx: KernelDbContext, versionIds: string[]): LoomEvidenceRecord[] {
  if (versionIds.length === 0) return [];
  const results: LoomEvidenceRecord[] = [];
  const stmt = ctx.db.prepare(`SELECT * FROM loom_evidence WHERE project_id = ? AND version_id = ?`);
  for (const id of new Set(versionIds)) {
    const row = stmt.get(ctx.projectId, id) as Record<string, unknown> | undefined;
    if (row) results.push(mapEvidenceRow(row));
  }
  return results;
}

export function recordEvidence(
  ctx: KernelDbContext,
  input: {
    sourceKind: LoomEvidenceRecord["sourceKind"];
    sourceLocator: string;
    channelId: string;
    isolationKey: string;
    eventAt: string;
    actorPrincipal?: string | null;
    isOwnerAction?: boolean;
    excerpt: string;
    metadata?: Record<string, unknown>;
  }
): { record: LoomEvidenceRecord; deduplicated: boolean } {
  const mirrorFp = computeMirrorFingerprint(input);

  const existingRow = ctx.db
    .prepare(`SELECT * FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint = ?`)
    .get(ctx.projectId, mirrorFp) as Record<string, unknown> | undefined;
  if (existingRow) {
    return { record: mapEvidenceRow(existingRow), deduplicated: true };
  }

  const now = new Date().toISOString();
  const versionId = `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const contentHash = sha256Hex(input.excerpt);

  const record: LoomEvidenceRecord = {
    versionId,
    projectId: ctx.projectId,
    sourceKind: input.sourceKind,
    sourceLocator: input.sourceLocator,
    channelId: input.channelId,
    isolationKey: input.isolationKey,
    mirrorFingerprint: mirrorFp,
    eventAt: input.eventAt,
    capturedAt: now,
    actorPrincipal: input.actorPrincipal ?? null,
    isOwnerAction: Boolean(input.isOwnerAction),
    excerpt: input.excerpt,
    contentHash,
    metadata: input.metadata ?? {},
  };

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_evidence (
          project_id, version_id, source_kind, source_locator, channel_id, isolation_key,
          mirror_fingerprint, event_at, captured_at, actor_principal, is_owner_action,
          excerpt, content_hash, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ctx.projectId,
        record.versionId,
        record.sourceKind,
        record.sourceLocator,
        record.channelId,
        record.isolationKey,
        record.mirrorFingerprint,
        record.eventAt,
        record.capturedAt,
        record.actorPrincipal,
        record.isOwnerAction ? 1 : 0,
        record.excerpt,
        record.contentHash,
        JSON.stringify(record.metadata)
      );
  });

  return { record, deduplicated: false };
}

// ---------------------------------------------------------------------------
// Primitive #11: loom_propose_user_rule & Human Rule CRUD (ONLY immutable truth!)
// ---------------------------------------------------------------------------

export function proposeUserRule(
  ctx: KernelDbContext,
  input: LoomProposeRuleInput
): {
  rule: LoomUserRule | null;
  abstained?: boolean;
  suppressed?: boolean;
  reason?: string;
} {
  if (input.factOnly) {
    return {
      rule: null,
      abstained: true,
      reason: "纯数字/日期/具体事实纠偏强制弃权，不泛化为通用规则",
    };
  }
  assertEvidenceRequired(input.evidenceVersionIds, `规则提议「${input.statement}」`);

  const bucketNorm = (s: string) => s.trim().toLowerCase();
  const existingRules = listRules(ctx, { includeDisabled: true, includeSuppressed: true });
  const match = existingRules.find(
    (r) =>
      bucketNorm(r.audience) === bucketNorm(input.audience) &&
      bucketNorm(r.channel) === bucketNorm(input.channel) &&
      bucketNorm(r.docKind) === bucketNorm(input.docKind) &&
      bucketNorm(r.statement) === bucketNorm(input.statement)
  );

  if (match) {
    // Guardrail #5: human_authored rules are physically immutable by AI!
    assertHumanRuleImmutable(match);
    if (match.suppressed) {
      return { rule: match, suppressed: true, reason: "该规则已被用户抑制，永不复燃" };
    }
    const now = new Date().toISOString();
    const mergedEv = [...new Set([...match.evidenceVersionIds, ...input.evidenceVersionIds])];
    const nextObs = match.observationCount + 1;
    runImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(
          `UPDATE loom_user_rules
           SET observation_count = ?, evidence_version_ids_json = ?, updated_at = ?
           WHERE project_id = ? AND rule_id = ?`
        )
        .run(nextObs, JSON.stringify(mergedEv), now, ctx.projectId, match.ruleId);
    });
    return { rule: getRule(ctx, match.ruleId)! };
  }

  const now = new Date().toISOString();
  const ruleId = `rule_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  // Hard rules proposed by AI start disabled awaiting explicit human confirmation; soft rules start enabled
  const enabled = input.strength === "soft";

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_user_rules (
          project_id, rule_id, origin, strength, audience, channel, doc_kind, statement,
          source_doc_id, source_anchor_id, enabled, suppressed, observation_count,
          evidence_version_ids_json, created_at, updated_at
        ) VALUES (?, ?, 'ai_learned', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
      )
      .run(
        ctx.projectId,
        ruleId,
        input.strength,
        input.audience.trim() || "通用",
        input.channel.trim() || "all",
        input.docKind.trim() || "all",
        input.statement.trim(),
        input.sourceDocId ?? null,
        input.sourceAnchorId ?? null,
        enabled ? 1 : 0,
        JSON.stringify([...new Set(input.evidenceVersionIds)]),
        now,
        now
      );
  });

  return { rule: getRule(ctx, ruleId)! };
}

/** Human-authored rules: the ONLY physically AI-immutable rules in the entire system. */
export function setHumanRule(
  ctx: KernelDbContext,
  input: {
    ruleId?: string;
    strength: LoomUserRule["strength"];
    audience: string;
    channel: string;
    docKind: string;
    statement: string;
    sourceDocId?: string | null;
    sourceAnchorId?: string | null;
    enabled?: boolean;
  }
): LoomUserRule {
  const now = new Date().toISOString();
  const ruleId = input.ruleId?.trim() || `rule_h_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_user_rules (
          project_id, rule_id, origin, strength, audience, channel, doc_kind, statement,
          source_doc_id, source_anchor_id, enabled, suppressed, observation_count,
          evidence_version_ids_json, created_at, updated_at
        ) VALUES (?, ?, 'human_authored', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, '[]', ?, ?)
        ON CONFLICT(project_id, rule_id) DO UPDATE SET
          strength = excluded.strength,
          audience = excluded.audience,
          channel = excluded.channel,
          doc_kind = excluded.doc_kind,
          statement = excluded.statement,
          enabled = excluded.enabled,
          suppressed = 0,
          updated_at = excluded.updated_at`
      )
      .run(
        ctx.projectId,
        ruleId,
        input.strength,
        input.audience.trim() || "通用",
        input.channel.trim() || "all",
        input.docKind.trim() || "all",
        input.statement.trim(),
        input.sourceDocId ?? null,
        input.sourceAnchorId ?? null,
        input.enabled === false ? 0 : 1,
        now,
        now
      );
  });
  return getRule(ctx, ruleId)!;
}

export function toggleRule(ctx: KernelDbContext, ruleId: string, enabled: boolean): LoomUserRule | null {
  const existing = getRule(ctx, ruleId);
  if (!existing) return null;
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_user_rules SET enabled = ?, suppressed = 0, updated_at = ? WHERE project_id = ? AND rule_id = ?`)
      .run(enabled ? 1 : 0, now, ctx.projectId, ruleId);
  });
  return getRule(ctx, ruleId);
}

export function suppressRule(ctx: KernelDbContext, ruleId: string): LoomUserRule | null {
  const existing = getRule(ctx, ruleId);
  if (!existing) return null;
  const now = new Date().toISOString();
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE loom_user_rules SET enabled = 0, suppressed = 1, updated_at = ? WHERE project_id = ? AND rule_id = ?`)
      .run(now, ctx.projectId, ruleId);
  });
  return getRule(ctx, ruleId);
}
