import type { LoomDocRole } from "../../shared/src/LoomTypes.js";
import type { LoomKernel } from "./Kernel.js";
import { DOC_LINK_KIND_LABEL } from "./KernelDocLinks.js";

const ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物/组织",
  matter: "事项/项目",
  domain: "领域知识",
  case: "案例复盘",
  playbook: "方法套路",
};

const STOP_TOKENS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when", "how", "why",
  "please", "help", "code", "json", "http", "https", "hello", "thanks", "thank",
  "帮我", "请问", "一下", "一个", "这个", "那个", "什么", "怎么", "如何", "为什么",
  "可以", "需要", "想要", "麻烦", "你好", "谢谢", "知道", "看看", "分析", "总结",
  "整理", "起草", "修改", "优化", "生成", "输出", "今天", "明天", "最近", "目前",
]);

function extractQueryTerms(raw: string): string[] {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length < 2) return [];
  const terms = new Set<string>();

  // Latin / numeric words (length >= 3)
  for (const m of cleaned.matchAll(/[a-z0-9][a-z0-9._-]{2,}/g)) {
    const w = m[0];
    if (!STOP_TOKENS.has(w)) terms.add(w);
  }

  // CJK contiguous runs -> whole run (up to 8 chars) + 2-char / 3-char sliding chunks
  for (const m of cleaned.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const run = m[0];
    if (run.length <= 8 && !STOP_TOKENS.has(run)) terms.add(run);
    if (run.length >= 2) {
      for (let i = 0; i <= run.length - 2; i++) {
        const bi = run.slice(i, i + 2);
        if (!STOP_TOKENS.has(bi)) terms.add(bi);
      }
    }
    if (run.length >= 3) {
      for (let i = 0; i <= run.length - 3; i++) {
        const tri = run.slice(i, i + 3);
        if (!STOP_TOKENS.has(tri)) terms.add(tri);
      }
    }
  }

  return [...terms].slice(0, 28);
}

export interface GatedLoomRecallHit {
  docId: string;
  title: string;
  role: LoomDocRole;
  score: number;
  confidential: boolean;
  summary: string;
  linkHints: string[];
}

export interface GatedLoomRecallResult {
  hits: GatedLoomRecallHit[];
  promptBlock: string;
}

/**
 * High-threshold local relevance-gated recall for interactive Chat when the per-session
 * "脉络" switch (`loomReferenceEnabled`) is ON.
 * - Zero LLM token overhead; pure SQLite + FTS5 + 1-hop `loom_doc_links` expansion.
 * - Returns `null` when query relevance falls below `minScore` (0 chars injected for chitchat/unrelated code).
 */
export function buildGatedLoomChatRecall(
  kernel: LoomKernel,
  queryText: string,
  options?: { maxDocs?: number; maxChars?: number; minScore?: number }
): GatedLoomRecallResult | null {
  const trimmed = queryText.trim();
  if (trimmed.length < 2) return null;
  const maxDocs = options?.maxDocs ?? 4;
  const maxChars = options?.maxChars ?? 900;
  const minScore = options?.minScore ?? 4.5;

  const docs = kernel.listAllDocs();
  if (docs.length === 0) return null;

  const lowerQuery = trimmed.toLowerCase();
  const terms = extractQueryTerms(trimmed);
  if (terms.length === 0) return null;

  // Gather FTS5 hit set (fast indexed lookup)
  const ftsHitIds = new Set<string>();
  const ftsTerms = terms.filter((t) => t.length >= 2).slice(0, 10);
  if (ftsTerms.length > 0) {
    try {
      const expr = ftsTerms.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
      const rows = kernel.db
        .prepare(`SELECT doc_id FROM loom_doc_fts WHERE project_id = ? AND loom_doc_fts MATCH ? LIMIT 40`)
        .all(kernel.projectId, expr) as Array<{ doc_id: string }>;
      for (const r of rows) ftsHitIds.add(String(r.doc_id));
    } catch {
      // ignore FTS syntax edge cases
    }
  }

  // Load entity_keys in one pass for exact person/org/nickname matching
  const entityKeyMap = new Map<string, string[]>();
  const idxRows = kernel.db
    .prepare(`SELECT doc_id, entity_keys_json FROM loom_doc_index WHERE project_id = ?`)
    .all(kernel.projectId) as Array<{ doc_id: string; entity_keys_json: string }>;
  for (const r of idxRows) {
    try {
      const parsed = JSON.parse(r.entity_keys_json);
      if (Array.isArray(parsed)) entityKeyMap.set(String(r.doc_id), parsed.map((v) => String(v).trim()).filter(Boolean));
    } catch {
      // ignore
    }
  }

  const scored: Array<{ doc: (typeof docs)[number]; score: number }> = [];
  for (const doc of docs) {
    if (doc.lifecycle === "superseded") continue;
    let score = 0;
    const titleLower = doc.title.toLowerCase();

    // 1. Exact full title contained in user query (strongest signal)
    if (titleLower.length >= 2 && lowerQuery.includes(titleLower)) {
      score += 6.5;
    }

    // 2. Exact entity alias / nickname hit inside user query
    const entityKeys = entityKeyMap.get(doc.docId) ?? [];
    for (const alias of entityKeys) {
      const a = alias.toLowerCase();
      if (a.length >= 2 && lowerQuery.includes(a)) {
        score += 6.5;
        break;
      }
    }

    // 3. Tag exact hit
    let tagHits = 0;
    for (const tag of doc.tags) {
      const t = tag.toLowerCase().trim();
      if (t.length >= 2 && lowerQuery.includes(t)) {
        tagHits++;
      }
    }
    score += Math.min(tagHits, 2) * 2.5;

    // 4. Token overlap against title and semanticSummary
    const summaryLower = doc.semanticSummary.toLowerCase();
    let titleTokenHits = 0;
    let summaryTokenHits = 0;
    for (const term of terms) {
      if (titleLower.includes(term)) titleTokenHits++;
      else if (summaryLower.includes(term)) summaryTokenHits++;
    }
    score += Math.min(titleTokenHits, 3) * 2.0;
    score += Math.min(summaryTokenHits, 3) * 1.1;

    // 5. FTS5 boost
    if (ftsHitIds.has(doc.docId)) score += 2.0;

    // 6. Active temperature tie-breaker (never enough on its own to cross minScore)
    if (score > 0) {
      if (doc.temperature === "hot") score += 0.6;
      else if (doc.temperature === "warm") score += 0.3;
    }

    if (score >= minScore) {
      scored.push({ doc, score });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score || b.doc.salienceScore - a.doc.salienceScore);
  const top = scored.slice(0, maxDocs);

  // Pull 1-hop clue links touching top hits
  const docById = new Map(docs.map((d) => [d.docId, d]));
  const topIds = top.map((t) => t.doc.docId);
  const links = kernel.listDocLinks({ docIds: topIds });

  const hits: GatedLoomRecallHit[] = top.map(({ doc, score }) => {
    const linkHints: string[] = [];
    for (const link of links) {
      if (linkHints.length >= 2) break;
      if (link.sourceDocId === doc.docId) {
        const other = docById.get(link.targetDocId);
        if (other) linkHints.push(`${link.label || DOC_LINK_KIND_LABEL[link.linkKind]}「${other.title}」`);
      } else if (link.targetDocId === doc.docId) {
        const other = docById.get(link.sourceDocId);
        if (other) linkHints.push(`被「${other.title}」${link.label || DOC_LINK_KIND_LABEL[link.linkKind]}`);
      }
    }
    return {
      docId: doc.docId,
      title: doc.title,
      role: doc.role,
      score: Number(score.toFixed(2)),
      confidential: doc.sensitivity === "confidential",
      summary: doc.semanticSummary.slice(0, 120),
      linkHints,
    };
  });

  const lines: string[] = [
    "<veloom_loom_recall>",
    "当前会话已开启「脉络」，以下为本地相关性检索命中的高相关长期记忆（仅作按需背景参考；如需全文请调用 loom_read_doc；标有 [高敏] 的内容仅限内部理解，严禁直接带入对外邮件/消息措辞）：",
  ];
  let used = lines.join("\n").length;
  for (const hit of hits) {
    const sensTag = hit.confidential ? "[高敏·禁外泄]" : "";
    const linksStr = hit.linkHints.length > 0 ? ` | 线索：${hit.linkHints.join("；")}` : "";
    const line = `- [${ROLE_LABEL[hit.role]}${sensTag}] 《${hit.title}》(docId=${hit.docId}): ${hit.summary}${linksStr}`;
    if (used + line.length + 24 > maxChars && lines.length > 2) break;
    lines.push(line);
    used += line.length + 1;
  }
  lines.push("</veloom_loom_recall>");

  return {
    hits,
    promptBlock: lines.join("\n"),
  };
}
