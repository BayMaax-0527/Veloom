import { createHash } from "node:crypto";
import {
  LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD,
  LOOM_MAX_DOC_CHARS,
  type LoomSectionAnchor,
} from "../../shared/src/LoomTypes.js";

export interface ParsedMarkdownSection {
  anchorId: string;
  sectionHeading: string;
  headingLine: string; // "" for preamble, otherwise "## Heading"
  content: string; // section body without heading line
  paragraphHash: string;
  excerpt: string;
}

export interface ParsedMarkdownDoc {
  titleHeading: string;
  sections: ParsedMarkdownSection[];
  cleanBody: string;
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

export function stripFrontmatter(raw: string): string {
  return raw.replace(FRONTMATTER_RE, "").replace(/^\uFEFF/, "");
}

export function normalizeTextHash(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function computeBodyHash(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export function slugifyHeading(heading: string): string {
  const cleaned = heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "section";
}

export function sanitizeDocSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || `doc-${Date.now().toString(36)}`;
}

function makeExcerpt(content: string): string {
  return content
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/**
 * Parse a pure Markdown Loom document into deterministic section anchors.
 * Zero YAML frontmatter or machine metadata is permitted in the clean body.
 */
export function parseMarkdownSections(docId: string, rawBody: string, fallbackTitle?: string): ParsedMarkdownDoc {
  const cleanBody = stripFrontmatter(rawBody).replace(/\r\n/g, "\n").trim();
  const lines = cleanBody ? cleanBody.split("\n") : [];

  let titleHeading = fallbackTitle ? `# ${fallbackTitle.trim()}` : "";
  let startIdx = 0;
  if (lines.length > 0 && /^#\s+/.test(lines[0])) {
    titleHeading = lines[0].trim();
    startIdx = 1;
  }

  const rawBlocks: Array<{ heading: string; headingLine: string; bodyLines: string[] }> = [];
  let current: { heading: string; headingLine: string; bodyLines: string[] } | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (current) rawBlocks.push(current);
      current = { heading: h2[1].trim(), headingLine: `## ${h2[1].trim()}`, bodyLines: [] };
      continue;
    }
    if (!current) {
      if (!line.trim()) continue;
      current = { heading: "概览", headingLine: "", bodyLines: [line] };
    } else {
      current.bodyLines.push(line);
    }
  }
  if (current) rawBlocks.push(current);

  if (rawBlocks.length === 0 && cleanBody) {
    rawBlocks.push({ heading: "概览", headingLine: "", bodyLines: lines.slice(startIdx) });
  }

  const seenIds = new Map<string, number>();
  const sections: ParsedMarkdownSection[] = rawBlocks.map((block) => {
    const baseKey = slugifyHeading(block.heading);
    const count = (seenIds.get(baseKey) ?? 0) + 1;
    seenIds.set(baseKey, count);
    const anchorId = count === 1 ? `${docId}::${baseKey}` : `${docId}::${baseKey}-${count}`;
    const content = block.bodyLines.join("\n").trim();
    return {
      anchorId,
      sectionHeading: block.heading,
      headingLine: block.headingLine,
      content,
      paragraphHash: normalizeTextHash(content),
      excerpt: makeExcerpt(content),
    };
  });

  const normalizedDoc = renderSectionsToMarkdown(titleHeading, sections);
  return { titleHeading, sections, cleanBody: normalizedDoc };
}

export function renderSectionsToMarkdown(titleHeading: string, sections: ParsedMarkdownSection[]): string {
  const parts: string[] = [];
  if (titleHeading.trim()) parts.push(titleHeading.trim());
  for (const sec of sections) {
    if (sec.headingLine) {
      parts.push(sec.content ? `${sec.headingLine}\n${sec.content}` : sec.headingLine);
    } else if (sec.content) {
      parts.push(sec.content);
    }
  }
  return parts.join("\n\n").trim() + "\n";
}

export interface SectionDiffSummary {
  unchanged: string[];
  modified: string[];
  added: string[];
  deleted: string[];
}

export function diffSectionAnchors(
  prevAnchors: LoomSectionAnchor[],
  nextSections: ParsedMarkdownSection[]
): SectionDiffSummary {
  const prevById = new Map(prevAnchors.map((a) => [a.anchorId, a]));
  const nextById = new Map(nextSections.map((s) => [s.anchorId, s]));

  const unchanged: string[] = [];
  const modified: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];

  for (const sec of nextSections) {
    const prev = prevById.get(sec.anchorId);
    if (!prev) {
      added.push(sec.anchorId);
    } else if (prev.paragraphHash === sec.paragraphHash) {
      unchanged.push(sec.anchorId);
    } else {
      modified.push(sec.anchorId);
    }
  }
  for (const prev of prevAnchors) {
    if (!nextById.has(prev.anchorId)) {
      deleted.push(prev.anchorId);
    }
  }
  return { unchanged, modified, added, deleted };
}

export interface HumanEditProtectionOutcome {
  mergedBody: string;
  mergedAnchors: LoomSectionAnchor[];
  sectionDiff: SectionDiffSummary;
  humanEditConflicts: Array<{
    anchorId: string;
    sectionHeading: string;
    conflictHitCount: number;
    overridden: boolean;
    note: string;
  }>;
}

/**
 * 3-way section-level merge enforcing the finalized human-edit soft-protection rule:
 * - Only human-authored `rules` are permanently immutable.
 * - Human-edited doc sections are soft-protected for up to 3 distinct newer conflicting evidence hits:
 *   - Hits 1..3: preserve the user's edited section text, record distinct conflict evidence IDs, and emit
 *     an explicit conflict note so AI reasoning states the clash honestly without spamming extra alerts.
 *   - Hit >3 (4th+ distinct newer conflicting evidence): lift soft protection and allow AI to rewrite
 *     the section while archiving the previous human wording in an evolution note.
 */
export function mergeAiUpdateWithHumanProtection(params: {
  docId: string;
  title: string;
  existingBody: string;
  existingAnchors: LoomSectionAnchor[];
  proposedBody: string;
  newEvidenceVersionIds: string[];
  newEventAt: string;
}): HumanEditProtectionOutcome {
  const existingParsed = parseMarkdownSections(params.docId, params.existingBody, params.title);
  const proposedParsed = parseMarkdownSections(params.docId, params.proposedBody, params.title);

  const existingAnchorById = new Map(params.existingAnchors.map((a) => [a.anchorId, a]));
  const existingSecById = new Map(existingParsed.sections.map((s) => [s.anchorId, s]));
  const proposedIds = new Set(proposedParsed.sections.map((s) => s.anchorId));

  const finalSections: ParsedMarkdownSection[] = [];
  const finalAnchors: LoomSectionAnchor[] = [];
  const humanEditConflicts: HumanEditProtectionOutcome["humanEditConflicts"] = [];

  for (const prop of proposedParsed.sections) {
    const prevAnchor = existingAnchorById.get(prop.anchorId);
    const prevSec = existingSecById.get(prop.anchorId);

    if (!prevAnchor || !prevSec) {
      finalSections.push(prop);
      finalAnchors.push({
        anchorId: prop.anchorId,
        docId: params.docId,
        sectionHeading: prop.sectionHeading,
        paragraphHash: prop.paragraphHash,
        excerpt: prop.excerpt,
        evidenceVersionIds: [...new Set(params.newEvidenceVersionIds)],
        humanEditedAt: null,
        conflictHitCount: 0,
        conflictEvidenceIds: [],
      });
      continue;
    }

    // Unchanged section: keep existing metadata and add any newly supporting evidence IDs.
    if (prevAnchor.paragraphHash === prop.paragraphHash) {
      finalSections.push(prevSec);
      finalAnchors.push({
        ...prevAnchor,
        evidenceVersionIds: [...new Set([...prevAnchor.evidenceVersionIds, ...params.newEvidenceVersionIds])],
      });
      continue;
    }

    // Modified section: check soft protection from prior human edit.
    if (prevAnchor.humanEditedAt) {
      const newMs = Date.parse(params.newEventAt);
      const editedMs = Date.parse(prevAnchor.humanEditedAt);
      const isNewer =
        Number.isFinite(newMs) && Number.isFinite(editedMs)
          ? newMs > editedMs
          : params.newEventAt > prevAnchor.humanEditedAt;
      const existingConflictIds = new Set(prevAnchor.conflictEvidenceIds);
      const distinctNewConflictIds = isNewer
        ? params.newEvidenceVersionIds.filter((id) => !existingConflictIds.has(id))
        : [];
      const allConflictIds = [...existingConflictIds, ...distinctNewConflictIds];
      const nextHitCount = allConflictIds.length;

      if (nextHitCount <= LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD) {
        // Keep the user's edited paragraph intact; record conflict hit for transparent reasoning.
        finalSections.push(prevSec);
        finalAnchors.push({
          ...prevAnchor,
          conflictHitCount: nextHitCount,
          conflictEvidenceIds: allConflictIds,
        });
        humanEditConflicts.push({
          anchorId: prop.anchorId,
          sectionHeading: prop.sectionHeading,
          conflictHitCount: nextHitCount,
          overridden: false,
          note: `新证据与你此前手改的段落「${prop.sectionHeading}」存在冲突（第 ${nextHitCount}/${LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次独立冲突），暂保留你的原修订，推演将如实说明该冲突。`,
        });
        continue;
      }

      // Exceeded 3 distinct conflicting evidence hits (>3): allow AI rewrite while retaining prior wording trace.
      const prevTrace = prevSec.excerpt ? `\n> 历史修订留痕（已被 ${nextHitCount} 条新证据更新）：${prevSec.excerpt}` : "";
      const rewrittenContent = `${prop.content}${prevTrace}`.trim();
      const rewrittenSec: ParsedMarkdownSection = {
        ...prop,
        content: rewrittenContent,
        paragraphHash: normalizeTextHash(rewrittenContent),
        excerpt: makeExcerpt(rewrittenContent),
      };
      finalSections.push(rewrittenSec);
      finalAnchors.push({
        anchorId: prop.anchorId,
        docId: params.docId,
        sectionHeading: prop.sectionHeading,
        paragraphHash: rewrittenSec.paragraphHash,
        excerpt: rewrittenSec.excerpt,
        evidenceVersionIds: [...new Set([...prevAnchor.evidenceVersionIds, ...params.newEvidenceVersionIds])],
        humanEditedAt: null,
        conflictHitCount: 0,
        conflictEvidenceIds: [],
      });
      humanEditConflicts.push({
        anchorId: prop.anchorId,
        sectionHeading: prop.sectionHeading,
        conflictHitCount: nextHitCount,
        overridden: true,
        note: `段落「${prop.sectionHeading}」已被超过 ${LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次（共 ${nextHitCount} 次）独立新证据持续推翻，已按最新证据更新正文并保留旧修订留痕。`,
      });
      continue;
    }

    // Normal unlocked section update
    finalSections.push(prop);
    finalAnchors.push({
      anchorId: prop.anchorId,
      docId: params.docId,
      sectionHeading: prop.sectionHeading,
      paragraphHash: prop.paragraphHash,
      excerpt: prop.excerpt,
      evidenceVersionIds: [...new Set([...prevAnchor.evidenceVersionIds, ...params.newEvidenceVersionIds])],
      humanEditedAt: null,
      conflictHitCount: 0,
      conflictEvidenceIds: [],
    });
  }

  // Preserve any human-edited sections that AI omitted unless overridden (>3 hits).
  for (const prevSec of existingParsed.sections) {
    if (proposedIds.has(prevSec.anchorId)) continue;
    const prevAnchor = existingAnchorById.get(prevSec.anchorId);
    if (prevAnchor?.humanEditedAt && prevAnchor.conflictHitCount <= LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD) {
      finalSections.push(prevSec);
      finalAnchors.push(prevAnchor);
    }
  }

  const mergedBody = renderSectionsToMarkdown(proposedParsed.titleHeading || existingParsed.titleHeading, finalSections);
  if (mergedBody.length > LOOM_MAX_DOC_CHARS) {
    throw new Error(`单篇脉络文档超过 ${LOOM_MAX_DOC_CHARS} 字硬上限（当前 ${mergedBody.length} 字），请先精炼压缩或拆分后再写入`);
  }

  const sectionDiff = diffSectionAnchors(params.existingAnchors, finalSections);
  return {
    mergedBody,
    mergedAnchors: finalAnchors,
    sectionDiff,
    humanEditConflicts,
  };
}
