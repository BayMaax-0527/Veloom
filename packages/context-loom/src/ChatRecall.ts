import type { LoomDocRole } from "../../shared/src/LoomTypes.js";
import type { LoomKernel } from "./Kernel.js";
import { DOC_LINK_KIND_LABEL } from "./KernelDocLinks.js";
import { DOC_LINK_TENSION_WEIGHT } from "./KernelGraph.js";

const ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物/组织",
  matter: "事项/项目",
  domain: "领域知识",
  case: "案例复盘",
  playbook: "方法套路",
};

const FOLLOWUP_ANAPHORA_RE =
  /(他|她|他们|她们|这位|那位|这个|那个|这事|那事|这件事|那件事|上次|去年|之前|刚才|继续|展开|补充|顺便|还有|那怎么|怎么看|要不要|they|them|this|that|earlier|previous|follow.?up)/i;

export interface GatedLoomRecallHit {
  docId: string;
  title: string;
  role: LoomDocRole;
  score: number;
  confidential: boolean;
  summary: string;
  linkHints: string[];
}

export interface GatedLoomLinkedClue {
  docId: string;
  title: string;
  role: LoomDocRole;
  viaDocTitle: string;
  linkLabel: string;
  activation: number;
  confidential: boolean;
  summary: string;
}

export interface GatedLoomRecallResult {
  hits: GatedLoomRecallHit[];
  linkedClues: GatedLoomLinkedClue[];
  promptBlock: string;
}

/**
 * High-threshold local relevance-gated recall for interactive Chat when the per-session
 * "脉络" switch (`loomReferenceEnabled`) is ON.
 * - Uses the unified CJK-safe trigram + multi-field relevance scorer (`findRelevantDocsForText`).
 * - Supports lightweight multi-turn context (`recentUserTurns`) for pronoun/follow-up resolution
 *   without bleeding across unrelated topic shifts.
 * - Automatically surfaces 1-2 highest-tension 1-hop clue neighbors (pitfalls, constraints, playbooks)
 *   so AI proactively brings hidden context the user didn't explicitly mention.
 * - Zero LLM token overhead; returns `null` when query relevance falls below `minScore`.
 */
export function buildGatedLoomChatRecall(
  kernel: LoomKernel,
  queryText: string,
  options?: {
    recentUserTurns?: string[];
    maxDocs?: number;
    maxLinkedClues?: number;
    maxChars?: number;
    minScore?: number;
  }
): GatedLoomRecallResult | null {
  const trimmed = queryText.trim();
  if (trimmed.length < 2) return null;

  const maxDocs = options?.maxDocs ?? 4;
  const maxLinkedClues = options?.maxLinkedClues ?? 2;
  const maxChars = options?.maxChars ?? 1_200;
  const minScore = options?.minScore ?? 4.5;

  // Guard secondary multi-turn context: only carry prior turns when the current turn either has
  // follow-up anaphora cues or directly hits a doc (prevents HRD memory bleeding into unrelated coding turns!).
  const recentCombined = (options?.recentUserTurns ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(-2)
    .join(" ")
    .slice(0, 320);
  const allowSecondaryBridge = Boolean(recentCombined) && FOLLOWUP_ANAPHORA_RE.test(trimmed);

  // First pass on current turn alone to detect direct hits
  const primaryOnlyHits = kernel.findRelevantDocsForText(trimmed, {
    includeCold: true,
    excludeSuperseded: true,
    minScore: 1.5,
    limit: maxDocs * 3,
  });

  const directHitIdSet = new Set(primaryOnlyHits.map((h) => h.doc.docId));

  // Combined scoring pass (uses secondary context when follow-up anaphora is present OR to boost direct hits)
  const combinedCandidates = recentCombined
    ? kernel.findRelevantDocsForText(trimmed, {
        secondaryText: recentCombined,
        includeCold: true,
        excludeSuperseded: true,
        minScore,
        limit: maxDocs * 2,
      })
    : primaryOnlyHits.filter((h) => h.score >= minScore);

  const qualifying = combinedCandidates
    .filter((hit) => allowSecondaryBridge || directHitIdSet.has(hit.doc.docId))
    .slice(0, maxDocs);

  if (qualifying.length === 0) return null;

  const allDocs = kernel.listAllDocs();
  const docById = new Map(allDocs.map((d) => [d.docId, d]));
  const topIds = qualifying.map((t) => t.doc.docId);
  const topIdSet = new Set(topIds);
  const links = kernel.listDocLinks({ docIds: topIds });

  const hits: GatedLoomRecallHit[] = qualifying.map(({ doc, score }) => {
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

  // 1-hop high-tension clue expansion: pull up to `maxLinkedClues` non-hit linked docs (e.g. pitfalls / constraints / playbooks)
  const linkedClues: GatedLoomLinkedClue[] = [];
  if (maxLinkedClues > 0) {
    const spread = kernel.spreadDocActivation(topIds, {
      hops: 1,
      maxDocs: maxLinkedClues + 4,
      minActivation: 0.72,
    });
    for (const node of spread.activatedDocs) {
      if (linkedClues.length >= maxLinkedClues) break;
      if (topIdSet.has(node.docId)) continue;
      const neighborDoc = docById.get(node.docId);
      const step = node.path[0];
      if (!neighborDoc || !step || neighborDoc.lifecycle === "superseded") continue;
      const tension = DOC_LINK_TENSION_WEIGHT[step.linkKind] ?? 1.0;
      // Only auto-pull high-value clues (high tension OR strong explicit edge >= 0.78)
      if (tension < 1.1 && step.strength < 0.78) continue;
      const viaDoc = docById.get(step.fromDocId);
      linkedClues.push({
        docId: neighborDoc.docId,
        title: neighborDoc.title,
        role: neighborDoc.role,
        viaDocTitle: viaDoc?.title ?? step.fromDocId,
        linkLabel: step.label,
        activation: node.activation,
        confidential: neighborDoc.sensitivity === "confidential",
        summary: neighborDoc.semanticSummary.slice(0, 96),
      });
    }
  }

  const lines: string[] = [
    "<veloom_loom_recall>",
    "当前会话已开启「脉络」，以下为本地相关性检索与 1 跳强线索扩散命中的长期记忆（仅作按需背景参考；如需全文请调用 loom_read_doc；标有 [高敏] 的内容仅限内部理解，严禁直接带入对外邮件/消息措辞）：",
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

  for (const clue of linkedClues) {
    const sensTag = clue.confidential ? "[高敏·禁外泄]" : "";
    const line = `  ↳ 关联线索（经《${clue.viaDocTitle}》· ${clue.linkLabel}）→ [${ROLE_LABEL[clue.role]}${sensTag}] 《${clue.title}》(docId=${clue.docId}): ${clue.summary}`;
    if (used + line.length + 24 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }

  lines.push("</veloom_loom_recall>");

  return {
    hits,
    linkedClues,
    promptBlock: lines.join("\n"),
  };
}
