import { diffChars, diffLines, diffWords, type Change } from "diff";
import { toString as mdastToString } from "mdast-util-to-string";
import { parseRichMarkdownAst } from "./richFormatting.js";

export interface ManualRevision {
  id: number;
  offset: number;
  draftOffset: number;
  original: string;
  replacement: string;
}

const zhSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : undefined;

/**
 * Computes line-grouped manual revisions between a review baseline and current draft body.
 */
export function computeManualRevisions(baseBody: string, currentBody: string): ManualRevision[] {
  if (baseBody === currentBody) return [];
  const changes: ManualRevision[] = [];
  let offset = 0;
  let draftOffset = 0;
  let pending: ManualRevision | undefined;

  const parts =
    diffLines(baseBody, currentBody, { timeout: 80 }) ??
    [
      { value: baseBody, removed: true, added: false },
      { value: currentBody, removed: false, added: true },
    ];

  for (const part of parts) {
    if (part.added || part.removed) {
      if (!pending) {
        pending = {
          id: changes.length,
          offset,
          draftOffset,
          original: "",
          replacement: "",
        };
        changes.push(pending);
      }
      if (part.removed) pending.original += part.value;
      else pending.replacement += part.value;
    } else {
      pending = undefined;
    }
    if (!part.added) offset += part.value.length;
    if (!part.removed) draftOffset += part.value.length;
  }

  return changes;
}

export function replaceRevisionText(
  text: string,
  offset: number,
  original: string,
  replacement: string
): string {
  return text.slice(0, offset) + replacement + text.slice(offset + original.length);
}

/**
 * Word-level Chinese-aware inline diff with character fallback.
 */
export function computeInlineWordDiff(original: string, replacement: string): Change[] {
  const words = diffWords(original, replacement, {
    intlSegmenter: zhSegmenter,
  });
  if (words.some((part) => part.added || part.removed)) return words;
  return diffChars(original, replacement);
}

/**
 * Detects whether a revision only changed Markdown formatting (bold/color/highlight/heading)
 * without altering the visible plain text.
 */
export function isFormatOnlyRevision(original: string, replacement: string): boolean {
  if (!original.trim() || !replacement.trim()) return false;
  if (original.trim() === replacement.trim()) return false;
  try {
    const a = mdastToString(parseRichMarkdownAst(original)).trim();
    const b = mdastToString(parseRichMarkdownAst(replacement)).trim();
    return Boolean(a) && a === b;
  } catch {
    return false;
  }
}

/**
 * Extracts the exact first inserted substring & body offset for locating a revision in the DOM.
 */
export function locateRevisionSnippet(change: ManualRevision): {
  offset: number;
  insertedText: string;
} {
  const parts = diffChars(change.original, change.replacement, { timeout: 50 }) ?? [];
  const first = parts.findIndex((p) => p.added || p.removed);
  if (first < 0) return { offset: change.draftOffset, insertedText: change.replacement };
  const prefixLen = parts
    .slice(0, first)
    .reduce((sum, p) => sum + p.value.length, 0);
  const adjoining = parts.slice(first, first + 2);
  const insertedText = adjoining[0]?.added
    ? adjoining[0].value
    : adjoining[1]?.added
      ? adjoining[1].value
      : "";
  return {
    offset: change.draftOffset + prefixLen,
    insertedText,
  };
}
