export interface TargetedEditHunk {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export type TextEditOutcome =
  | {
      ok: true;
      nextContent: string;
      replacements: number;
      tier: "exact" | "eol" | "trim_end" | "indent" | "collapsed";
    }
  | {
      ok: false;
      error: string;
    };

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function restoreEol(text: string, eol: "\r\n" | "\n"): string {
  return eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

function getLeadingIndent(line: string): string {
  const match = /^[\t ]*/.exec(line);
  return match ? match[0] : "";
}

function computeCommonIndent(lines: readonly string[]): string {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return "";
  let prefix = getLeadingIndent(nonEmpty[0]!);
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const indent = getLeadingIndent(nonEmpty[i]!);
    let len = 0;
    while (len < prefix.length && len < indent.length && prefix[len] === indent[len]) {
      len += 1;
    }
    prefix = prefix.slice(0, len);
    if (!prefix) break;
  }
  return prefix;
}

function reindentBlock(lines: readonly string[], fromIndent: string, toIndent: string): string[] {
  return lines.map((line) => {
    if (line.trim().length === 0) return "";
    if (!fromIndent) return `${toIndent}${line}`;
    if (line.startsWith(fromIndent)) {
      return `${toIndent}${line.slice(fromIndent.length)}`;
    }
    return `${toIndent}${line.trimStart()}`;
  });
}

function findClosestSnippet(content: string, needle: string): string {
  const contentLines = normalizeEol(content).split("\n");
  const needleLines = normalizeEol(needle)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (contentLines.length === 0 || needleLines.length === 0) return "";
  const needleTokens = new Set(
    needleLines
      .join(" ")
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((t) => t.length >= 2)
  );
  if (needleTokens.size === 0) return "";

  const winSize = Math.max(1, Math.min(needleLines.length + 2, 12));
  let bestScore = 0;
  let bestStart = 0;
  for (let i = 0; i < contentLines.length; i += 1) {
    const end = Math.min(contentLines.length, i + winSize);
    const slice = contentLines.slice(i, end).join(" ").toLowerCase();
    let hits = 0;
    for (const token of needleTokens) {
      if (slice.includes(token)) hits += 1;
    }
    if (hits > bestScore) {
      bestScore = hits;
      bestStart = i;
    }
  }
  if (bestScore === 0) return "";
  const end = Math.min(contentLines.length, bestStart + winSize);
  const preview = contentLines
    .slice(bestStart, end)
    .map((line, idx) => `${bestStart + idx + 1} | ${line.slice(0, 160)}`)
    .join("\n");
  return `\nClosest snippet (lines ${bestStart + 1}..${end}):\n${preview}`;
}

function matchByLineTransform(
  srcLines: readonly string[],
  oldLines: readonly string[],
  transform: (line: string) => string
): number[] {
  if (oldLines.length === 0 || oldLines.length > srcLines.length) return [];
  const normOld = oldLines.map(transform);
  const matches: number[] = [];
  for (let i = 0; i <= srcLines.length - oldLines.length; i += 1) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j += 1) {
      if (transform(srcLines[i + j]!) !== normOld[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
      i += Math.max(0, oldLines.length - 1);
    }
  }
  return matches;
}

/**
 * 5-tier tolerant targeted text replacement:
 * 1. Exact literal match
 * 2. CRLF/LF normalized match (preserving file's original EOL)
 * 3. Per-line trailing-whitespace trimmed match
 * 4. Common-indent normalized match (re-indents `newText` to matched block's indent)
 * 5. Strictly unique whitespace-collapsed line-block match
 */
export function applyTolerantTextEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll = false
): TextEditOutcome {
  if (!oldText) {
    return { ok: false, error: "oldText must not be empty." };
  }

  // Tier 1: Exact literal match
  const exactParts = content.split(oldText);
  if (exactParts.length > 1) {
    const count = exactParts.length - 1;
    if (!replaceAll && count > 1) {
      return {
        ok: false,
        error: `oldText matched ${count} times. Provide more surrounding context or set replaceAll=true.`,
      };
    }
    return {
      ok: true,
      nextContent: replaceAll ? exactParts.join(newText) : content.replace(oldText, () => newText),
      replacements: replaceAll ? count : 1,
      tier: "exact",
    };
  }

  const originalEol = detectEol(content);
  const normContent = normalizeEol(content);
  const normOld = normalizeEol(oldText);
  const normNew = normalizeEol(newText);

  // Tier 2: EOL-normalized match
  const eolParts = normContent.split(normOld);
  if (eolParts.length > 1) {
    const count = eolParts.length - 1;
    if (!replaceAll && count > 1) {
      return {
        ok: false,
        error: `oldText matched ${count} times (after line-ending normalization). Provide more context or set replaceAll=true.`,
      };
    }
    const updated = replaceAll ? eolParts.join(normNew) : normContent.replace(normOld, () => normNew);
    return {
      ok: true,
      nextContent: restoreEol(updated, originalEol),
      replacements: replaceAll ? count : 1,
      tier: "eol",
    };
  }

  const srcLines = normContent.split("\n");
  const oldLines = normOld.split("\n");
  const newLines = normNew.split("\n");

  // Tier 3: Per-line trailing-whitespace trimmed match
  const trimMatches = matchByLineTransform(srcLines, oldLines, (l) => l.trimEnd());
  if (trimMatches.length > 0) {
    if (!replaceAll && trimMatches.length > 1) {
      return {
        ok: false,
        error: `oldText matched ${trimMatches.length} times (ignoring trailing spaces). Provide more context or set replaceAll=true.`,
      };
    }
    const targets = replaceAll ? [...trimMatches].reverse() : [trimMatches[0]!];
    const nextLines = [...srcLines];
    for (const start of targets) {
      nextLines.splice(start, oldLines.length, ...newLines);
    }
    return {
      ok: true,
      nextContent: restoreEol(nextLines.join("\n"), originalEol),
      replacements: targets.length,
      tier: "trim_end",
    };
  }

  // Tier 4: Common-indent normalized match (re-indenting newText to actual block indent)
  const oldCommon = computeCommonIndent(oldLines);
  const stripOldCommon = (lines: readonly string[]) =>
    lines.map((l) =>
      l.trim().length === 0 ? "" : l.startsWith(oldCommon) ? l.slice(oldCommon.length).trimEnd() : l.trimEnd()
    );
  const targetRel = stripOldCommon(oldLines);
  const indentMatches: Array<{ start: number; actualIndent: string }> = [];
  if (oldLines.length <= srcLines.length && targetRel.some((l) => l.length > 0)) {
    for (let i = 0; i <= srcLines.length - oldLines.length; i += 1) {
      const slice = srcLines.slice(i, i + oldLines.length);
      const actualCommon = computeCommonIndent(slice);
      const sliceRel = slice.map((l) =>
        l.trim().length === 0
          ? ""
          : l.startsWith(actualCommon)
            ? l.slice(actualCommon.length).trimEnd()
            : l.trimEnd()
      );
      if (sliceRel.every((line, idx) => line === targetRel[idx])) {
        indentMatches.push({ start: i, actualIndent: actualCommon });
        i += Math.max(0, oldLines.length - 1);
      }
    }
  }
  if (indentMatches.length > 0) {
    if (!replaceAll && indentMatches.length > 1) {
      return {
        ok: false,
        error: `oldText matched ${indentMatches.length} times (ignoring base indentation). Provide more context or set replaceAll=true.`,
      };
    }
    const targets = replaceAll ? [...indentMatches].reverse() : [indentMatches[0]!];
    const nextLines = [...srcLines];
    for (const m of targets) {
      const reindented = reindentBlock(newLines, oldCommon, m.actualIndent);
      nextLines.splice(m.start, oldLines.length, ...reindented);
    }
    return {
      ok: true,
      nextContent: restoreEol(nextLines.join("\n"), originalEol),
      replacements: targets.length,
      tier: "indent",
    };
  }

  // Tier 5: Strictly unique whitespace-collapsed line-block match (never ambiguous)
  const collapse = (l: string) => l.trim().replace(/\s+/g, " ");
  if (oldLines.some((l) => collapse(l).length > 0)) {
    const collapsedMatches = matchByLineTransform(srcLines, oldLines, collapse);
    if (collapsedMatches.length === 1) {
      const start = collapsedMatches[0]!;
      const actualCommon = computeCommonIndent(srcLines.slice(start, start + oldLines.length));
      const reindented = reindentBlock(newLines, oldCommon, actualCommon);
      const nextLines = [...srcLines];
      nextLines.splice(start, oldLines.length, ...reindented);
      return {
        ok: true,
        nextContent: restoreEol(nextLines.join("\n"), originalEol),
        replacements: 1,
        tier: "collapsed",
      };
    }
    if (collapsedMatches.length > 1) {
      return {
        ok: false,
        error: `oldText matched ${collapsedMatches.length} ambiguous whitespace-normalized regions. Provide exact surrounding lines.`,
      };
    }
  }

  return {
    ok: false,
    error: `oldText was not found in the file. Check exact spelling and context.${findClosestSnippet(content, oldText)}`,
  };
}

export function applyMultiHunkTextEdits(
  content: string,
  edits: readonly TargetedEditHunk[]
):
  | {
      ok: true;
      nextContent: string;
      replacements: number;
      tiers: string[];
    }
  | {
      ok: false;
      error: string;
      failedIndex: number;
    } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: "edits array must contain at least one edit.", failedIndex: 0 };
  }
  let working = content;
  let totalReplacements = 0;
  const tiers: string[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const hunk = edits[i]!;
    if (typeof hunk.oldText !== "string" || !hunk.oldText || typeof hunk.newText !== "string") {
      return {
        ok: false,
        error: `Edit #${i + 1} requires non-empty string oldText and string newText.`,
        failedIndex: i,
      };
    }
    const res = applyTolerantTextEdit(working, hunk.oldText, hunk.newText, Boolean(hunk.replaceAll));
    if (!res.ok) {
      return {
        ok: false,
        error: `Edit #${i + 1} failed (no changes written to disk): ${res.error}`,
        failedIndex: i,
      };
    }
    working = res.nextContent;
    totalReplacements += res.replacements;
    tiers.push(res.tier);
  }
  return { ok: true, nextContent: working, replacements: totalReplacements, tiers };
}
