import {
  LOOM_MAX_DOCS,
  type LoomDocCadence,
  type LoomDocRhythm,
  type LoomDocRole,
  type LoomDocSummaryCard,
  type LoomLifecycle,
  type LoomSectionAnchor,
  type LoomTemperature,
} from "../../shared/src/LoomTypes.js";
import {
  type KernelDbContext,
  getDocIdsReferencedByOpenActions,
  parseJson,
} from "./KernelContext.js";
import { runImmediateTx } from "./Schema.js";

const STOP_TOKENS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "how", "why",
  "please", "help", "code", "json", "http", "https", "hello", "thanks", "thank", "about",
  "帮我", "请问", "一下", "一个", "这个", "那个", "什么", "怎么", "如何", "为什么",
  "可以", "需要", "想要", "麻烦", "你好", "谢谢", "知道", "看看", "分析", "总结",
  "整理", "起草", "修改", "优化", "生成", "输出", "今天", "明天", "最近", "目前",
  "一下", "我们", "你们", "他们", "已经", "没有", "不是", "还是", "进行", "相关",
]);

/**
 * Extract CJK-friendly & Latin search terms from raw user queries or delta text.
 * Preserves full words/phrases alongside 2-char and 3-char CJK windows so Chinese
 * substrings (e.g. "盘点", "人才盘点", "王明") match accurately without external NLP deps.
 */
export function extractSearchTerms(raw: string, maxTerms = 36): string[] {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length < 2) return [];
  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (target: string[], term: string) => {
    if (!term || STOP_TOKENS.has(term) || seen.has(term)) return;
    seen.add(term);
    target.push(term);
  };

  // Explicit space/punctuation delimited segments first (e.g. "王明 盘点", "Q4 OKR")
  for (const seg of cleaned.split(/[\s,，。！？；：、/|()（）[\]【】《》「」"'`]+/)) {
    const s = seg.trim();
    if (s.length >= 2 && s.length <= 16) {
      pushUnique(primary, s);
    }
  }

  // Latin / numeric words (length >= 2, prioritizing >= 3)
  for (const m of cleaned.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const w = m[0];
    if (w.length >= 3 || /^(q[1-4]|h[12]|hr|vp|ok|pr|ai|oa)$/i.test(w)) {
      pushUnique(primary, w);
    }
  }

  // CJK contiguous runs -> whole run (up to 10 chars) + 3-char & 2-char sliding windows
  for (const m of cleaned.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const run = m[0];
    if (run.length <= 10) pushUnique(primary, run);
    if (run.length >= 3) {
      for (let i = 0; i <= run.length - 3; i++) {
        pushUnique(secondary, run.slice(i, i + 3));
      }
    }
    if (run.length >= 2) {
      for (let i = 0; i <= run.length - 2; i++) {
        pushUnique(secondary, run.slice(i, i + 2));
      }
    }
  }

  return [...primary, ...secondary].slice(0, maxTerms);
}

interface SearchDocRow {
  doc_id: string;
  slug: string;
  title: string;
  role: LoomDocRole;
  lifecycle: LoomLifecycle;
  temperature: LoomTemperature;
  cadence: LoomDocCadence | null;
  rhythm_json: string | null;
  entity_keys_json: string;
  tags_json: string;
  keywords_text: string;
  event_at: string;
  body_char_count: number;
  semantic_stale: number;
  salience_score: number;
  updated_at: string;
  semantic_summary: string;
  sensitivity: LoomDocSummaryCard["sensitivity"] | null;
  section_anchors_json: string;
}

export interface ScoredDocHit {
  doc: LoomDocSummaryCard;
  score: number;
  entityKeys: string[];
  matchedSignals: string[];
  bodyPreview: string;
}

function mapRowToSummaryCard(row: SearchDocRow): LoomDocSummaryCard {
  return {
    docId: String(row.doc_id),
    slug: String(row.slug),
    title: String(row.title),
    role: row.role,
    lifecycle: row.lifecycle,
    temperature: row.temperature,
    cadence: (row.cadence ?? (row.role === "matter" ? "one_off" : "evergreen")) as LoomDocCadence,
    rhythm: parseJson<LoomDocRhythm | null>(row.rhythm_json, null),
    sensitivity: row.sensitivity ?? "internal",
    semanticSummary: String(row.semantic_summary ?? ""),
    eventAt: String(row.event_at),
    bodyCharCount: Number(row.body_char_count),
    semanticStale: Number(row.semantic_stale) === 1,
    salienceScore: Number(row.salience_score),
    tags: parseJson<string[]>(row.tags_json, []),
    updatedAt: String(row.updated_at),
  };
}

function buildBodyPreviewFromAnchors(sectionAnchorsJson: string): string {
  const anchors = parseJson<LoomSectionAnchor[]>(sectionAnchorsJson, []);
  if (!anchors.length) return "";
  return anchors
    .map((a) => `${a.sectionHeading ?? ""} ${a.excerpt ?? ""}`.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 1800);
}

function queryTrigramFtsHits(ctx: KernelDbContext, terms: string[]): Set<string> {
  const ftsHitIds = new Set<string>();
  const trigramTerms = terms
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 3)
    .slice(0, 14);
  if (trigramTerms.length === 0) return ftsHitIds;
  try {
    const expr = trigramTerms.map((t) => `"${t}"`).join(" OR ");
    const hits = ctx.db
      .prepare(`SELECT doc_id FROM loom_doc_fts WHERE project_id = ? AND loom_doc_fts MATCH ? LIMIT ?`)
      .all(ctx.projectId, expr, LOOM_MAX_DOCS) as Array<{ doc_id: string }>;
    for (const h of hits) ftsHitIds.add(String(h.doc_id));
  } catch {
    // fallback cleanly to JS multi-field scorer below
  }
  return ftsHitIds;
}

/**
 * Unified CJK-safe relevance scoring engine over <=300 Loom documents.
 * Combines SQLite FTS5 trigram hits (including body_preview) with multi-field
 * exact title/alias/tag/heading/summary/body scoring.
 */
export function findRelevantDocsForText(
  ctx: KernelDbContext,
  queryText: string,
  options?: {
    secondaryText?: string;
    role?: LoomDocRole;
    lifecycle?: LoomLifecycle;
    includeCold?: boolean;
    excludeSuperseded?: boolean;
    minScore?: number;
    limit?: number;
  }
): ScoredDocHit[] {
  const trimmed = queryText.trim();
  const secondary = (options?.secondaryText ?? "").trim();
  if (trimmed.length < 2 && secondary.length < 2) return [];

  const where: string[] = ["i.project_id = ?"];
  const args: Array<string | number> = [ctx.projectId];
  if (!options?.includeCold) where.push("i.temperature != 'cold'");
  if (options?.role) {
    where.push("i.role = ?");
    args.push(options.role);
  }
  if (options?.lifecycle) {
    where.push("i.lifecycle = ?");
    args.push(options.lifecycle);
  }
  if (options?.excludeSuperseded) {
    where.push("i.lifecycle != 'superseded'");
  }

  const rows = ctx.db
    .prepare(
      `SELECT i.doc_id, i.slug, i.title, i.role, i.lifecycle, i.temperature, i.cadence, i.rhythm_json,
              i.entity_keys_json, i.tags_json, i.keywords_text, i.event_at, i.body_char_count,
              i.semantic_stale, i.salience_score, i.updated_at,
              s.semantic_summary, s.sensitivity, s.section_anchors_json
       FROM loom_doc_index i
       JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id
       WHERE ${where.join(" AND ")}`
    )
    .all(...args) as unknown as SearchDocRow[];

  if (rows.length === 0) return [];

  const lowerPrimary = trimmed.toLowerCase();
  const lowerSecondary = secondary.toLowerCase();
  const primaryTerms = extractSearchTerms(trimmed, 30);
  const secondaryTerms = secondary ? extractSearchTerms(secondary, 16) : [];
  if (primaryTerms.length === 0 && secondaryTerms.length === 0) return [];

  const ftsPrimaryHits = queryTrigramFtsHits(ctx, primaryTerms);
  const ftsSecondaryHits = secondaryTerms.length > 0 ? queryTrigramFtsHits(ctx, secondaryTerms) : new Set<string>();
  const minScore = options?.minScore ?? 1.5;
  const limit = Math.max(1, Math.min(options?.limit ?? 20, LOOM_MAX_DOCS));

  const scored: ScoredDocHit[] = [];

  for (const row of rows) {
    const doc = mapRowToSummaryCard(row);
    const entityKeys = parseJson<string[]>(row.entity_keys_json, []).map((v) => v.trim()).filter(Boolean);
    const bodyPreview = buildBodyPreviewFromAnchors(row.section_anchors_json);
    const titleLower = doc.title.toLowerCase();
    const summaryLower = doc.semanticSummary.toLowerCase();
    const keywordsLower = String(row.keywords_text ?? "").toLowerCase();
    const bodyLower = bodyPreview.toLowerCase();

    const matchedSignals: string[] = [];
    let primaryScore = 0;

    // 1. Exact full title contained in query (or query contained in title for short targeted searches)
    if (titleLower.length >= 2 && lowerPrimary.includes(titleLower)) {
      primaryScore += 6.5;
      matchedSignals.push("标题直命");
    } else if (lowerPrimary.length >= 2 && lowerPrimary.length <= 24 && titleLower.includes(lowerPrimary)) {
      primaryScore += 5.5;
      matchedSignals.push("标题包含");
    }

    // 2. Entity alias / nickname exact hit (strongest person/org anchor)
    for (const alias of entityKeys) {
      const a = alias.toLowerCase();
      if (a.length >= 2 && lowerPrimary.includes(a)) {
        primaryScore += 6.5;
        matchedSignals.push(`别名:${alias}`);
        break;
      }
    }

    // 3. Exact tag hit
    let tagHits = 0;
    for (const tag of doc.tags) {
      const t = tag.toLowerCase().trim();
      if (t.length >= 2 && lowerPrimary.includes(t)) tagHits++;
    }
    if (tagHits > 0) {
      primaryScore += Math.min(tagHits, 2) * 2.5;
      matchedSignals.push("标签命中");
    }

    // 4. Multi-term weighted overlap across title, headings/keywords, summary, and body preview
    let titleTermHits = 0;
    let headingTermHits = 0;
    let summaryTermHits = 0;
    let bodyTermHits = 0;
    const hitTerms = new Set<string>();
    for (const term of primaryTerms) {
      if (titleLower.includes(term)) {
        titleTermHits++;
        hitTerms.add(term);
      } else if (keywordsLower.includes(term)) {
        headingTermHits++;
        hitTerms.add(term);
      } else if (summaryLower.includes(term)) {
        summaryTermHits++;
        hitTerms.add(term);
      } else if (bodyLower.includes(term)) {
        bodyTermHits++;
        hitTerms.add(term);
      }
    }
    primaryScore += Math.min(titleTermHits, 3) * 2.1;
    primaryScore += Math.min(headingTermHits, 3) * 1.4;
    primaryScore += Math.min(summaryTermHits, 3) * 1.15;
    primaryScore += Math.min(bodyTermHits, 3) * 0.85;
    if (hitTerms.size >= 2) {
      // Multi-concept co-hit bonus (e.g. "王明 盘点" hitting both words)
      primaryScore += Math.min(hitTerms.size - 1, 3) * 0.8;
    }

    // 5. Trigram FTS5 boost (covers full body_preview reliably for >=3-char Chinese/English phrases)
    if (ftsPrimaryHits.has(doc.docId)) {
      primaryScore += 2.2;
      matchedSignals.push("全文索引");
    }

    // 6. Optional secondary context (e.g. previous 1-2 user turns in ChatRecall for pronoun resolution)
    // Weighted at 0.38x so recent context resolves "他/上次那件事" without hijacking brand-new unrelated topics.
    let secondaryScore = 0;
    if (lowerSecondary) {
      if (titleLower.length >= 2 && lowerSecondary.includes(titleLower)) secondaryScore += 5.5;
      for (const alias of entityKeys) {
        const a = alias.toLowerCase();
        if (a.length >= 2 && lowerSecondary.includes(a)) {
          secondaryScore += 5.5;
          break;
        }
      }
      let secHits = 0;
      for (const term of secondaryTerms) {
        if (titleLower.includes(term) || summaryLower.includes(term) || keywordsLower.includes(term)) {
          secHits++;
        }
      }
      secondaryScore += Math.min(secHits, 3) * 1.3;
      if (ftsSecondaryHits.has(doc.docId)) secondaryScore += 1.6;
    }

    // Combine: allow secondary context to boost or bridge when primary has at least faint relevance OR strong follow-up cue
    let totalScore = primaryScore + secondaryScore * 0.38;
    if (totalScore > 0) {
      if (doc.temperature === "hot") totalScore += 0.5;
      else if (doc.temperature === "warm") totalScore += 0.25;
      totalScore += Math.min(0.4, doc.salienceScore * 0.4);
    }

    if (totalScore >= minScore) {
      scored.push({
        doc,
        score: Number(totalScore.toFixed(3)),
        entityKeys,
        matchedSignals: [...new Set(matchedSignals)],
        bodyPreview,
      });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.doc.salienceScore - a.doc.salienceScore ||
      b.doc.eventAt.localeCompare(a.doc.eventAt)
  );
  return scored.slice(0, limit);
}

/**
 * Level-2 Index Search (`loom_search_docs`).
 * - With `query`: ranks strictly by CJK-safe multi-field relevance + FTS5 trigram hits.
 * - Without `query`: lists active docs ordered by temperature, dynamic salience, and event recency.
 */
export function searchDocs(
  ctx: KernelDbContext,
  params: {
    query?: string;
    role?: LoomDocRole;
    lifecycle?: LoomLifecycle;
    includeCold?: boolean;
    limit?: number;
  } = {}
): LoomDocSummaryCard[] {
  const limit = Math.max(1, Math.min(params.limit ?? 20, LOOM_MAX_DOCS));
  const q = (params.query ?? "").trim();

  if (q) {
    return findRelevantDocsForText(ctx, q, {
      role: params.role,
      lifecycle: params.lifecycle,
      includeCold: params.includeCold,
      minScore: 1.0,
      limit,
    }).map((hit) => hit.doc);
  }

  const where: string[] = ["i.project_id = ?"];
  const args: Array<string | number> = [ctx.projectId];
  if (!params.includeCold) where.push("i.temperature != 'cold'");
  if (params.role) {
    where.push("i.role = ?");
    args.push(params.role);
  }
  if (params.lifecycle) {
    where.push("i.lifecycle = ?");
    args.push(params.lifecycle);
  }

  const rows = ctx.db
    .prepare(
      `SELECT i.doc_id, i.slug, i.title, i.role, i.lifecycle, i.temperature, i.cadence, i.rhythm_json,
              i.entity_keys_json, i.tags_json, i.keywords_text, i.event_at, i.body_char_count,
              i.semantic_stale, i.salience_score, i.updated_at,
              s.semantic_summary, s.sensitivity, s.section_anchors_json
       FROM loom_doc_index i
       JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id
       WHERE ${where.join(" AND ")}
       ORDER BY
         CASE i.temperature WHEN 'hot' THEN 0 WHEN 'warm' THEN 1 ELSE 2 END,
         i.salience_score DESC,
         i.event_at DESC
       LIMIT ?`
    )
    .all(...args, limit) as unknown as SearchDocRow[];

  return rows.map(mapRowToSummaryCard);
}

/**
 * Recompute objective dynamic `salience_score` (0.15..1.0) from verifiable usage signals:
 * - Evidence accumulation density
 * - Clue graph centrality (link degree & strength)
 * - Recency + cadence stability (`evergreen`/`cyclic` keep higher floor)
 * - Active action adoption & human edit signals
 */
export function recomputeDocSalience(
  ctx: KernelDbContext,
  targetDocIds?: string[],
  nowIso = new Date().toISOString()
): number {
  const nowMs = Date.parse(nowIso) || Date.now();
  const openActionDocIds = getDocIdsReferencedByOpenActions(ctx);

  const linkStats = new Map<string, { degree: number; strengthSum: number }>();
  const linkRows = ctx.db
    .prepare(`SELECT source_doc_id, target_doc_id, strength FROM loom_doc_links WHERE project_id = ?`)
    .all(ctx.projectId) as Array<{ source_doc_id: string; target_doc_id: string; strength: number }>;
  for (const l of linkRows) {
    const s = Number(l.strength ?? 0.7);
    for (const id of [String(l.source_doc_id), String(l.target_doc_id)]) {
      const cur = linkStats.get(id) ?? { degree: 0, strengthSum: 0 };
      cur.degree++;
      cur.strengthSum += s;
      linkStats.set(id, cur);
    }
  }

  const filterSet = targetDocIds && targetDocIds.length > 0 ? new Set(targetDocIds) : null;
  const rows = ctx.db
    .prepare(
      `SELECT doc_id, role, cadence, temperature, event_at, last_human_edit_at, evidence_ids_json
       FROM loom_doc_index
       WHERE project_id = ?`
    )
    .all(ctx.projectId) as Array<{
    doc_id: string;
    role: LoomDocRole;
    cadence: LoomDocCadence | null;
    temperature: LoomTemperature;
    event_at: string;
    last_human_edit_at: string | null;
    evidence_ids_json: string;
  }>;

  let updated = 0;
  runImmediateTx(ctx.db, () => {
    const stmt = ctx.db.prepare(
      `UPDATE loom_doc_index SET salience_score = ? WHERE project_id = ? AND doc_id = ?`
    );
    for (const r of rows) {
      if (filterSet && !filterSet.has(r.doc_id)) continue;
      const evidenceCount = parseJson<string[]>(r.evidence_ids_json, []).length;
      const lstat = linkStats.get(r.doc_id);
      const degree = lstat?.degree ?? 0;
      const avgStrength = degree > 0 ? (lstat!.strengthSum / degree) : 0;

      const latestActivityMs = Math.max(
        Date.parse(r.event_at) || 0,
        r.last_human_edit_at ? Date.parse(r.last_human_edit_at) || 0 : 0
      );
      const ageDays = Math.max(0, (nowMs - latestActivityMs) / (24 * 60 * 60 * 1000));
      const cadence: LoomDocCadence = r.cadence ?? (r.role === "matter" ? "one_off" : "evergreen");

      // Recency component decays more gently for evergreen/cyclic knowledge than one_off matters
      const halfLifeDays = cadence === "evergreen" ? 120 : cadence === "cyclic" ? 90 : 30;
      const recencyFactor = Math.exp(-Math.LN2 * (ageDays / halfLifeDays));

      let score = 0.28;
      score += Math.min(0.24, Math.log1p(evidenceCount) * 0.11); // Evidence accumulation
      score += Math.min(0.22, Math.log1p(degree) * 0.1 + avgStrength * 0.06); // Clue graph centrality
      score += recencyFactor * 0.18; // Recency
      if (cadence === "evergreen" || cadence === "cyclic") score += 0.05;
      if (openActionDocIds.has(r.doc_id)) score += 0.12;
      if (r.last_human_edit_at) score += 0.08;
      if (r.temperature === "cold") score *= 0.65;

      const clamped = Number(Math.max(0.15, Math.min(1.0, score)).toFixed(3));
      stmt.run(clamped, ctx.projectId, r.doc_id);
      updated++;
    }
  });

  return updated;
}
