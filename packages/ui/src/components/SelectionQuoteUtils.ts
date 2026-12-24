import { t } from "@veloom/shared/I18n.js";
import {
  MAX_SELECTION_QUOTE_CHARS,
  normalizeQuoteSourceText,
  isValidQuoteSelectionText,
  type SelectionQuotePayload,
  type SelectionQuoteSourceKind,
} from "@veloom/shared/SelectionQuote.js";

export interface SelectionRect {
  top: number;
  left: number;
  width: number;
  height: number;
  bottom: number;
}

export type SelectionInspectResult =
  | { kind: "none" }
  | { kind: "ready"; quotes: SelectionQuotePayload[]; rect: SelectionRect }
  | { kind: "unreliable"; reason: string; rect: SelectionRect };

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "PRE",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "TR",
  "SECTION",
  "ARTICLE",
]);

function isEditableOrIgnoredTarget(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(
      "input, textarea, select, [contenteditable='true'], .cm-editor, .mdxeditor, [role='dialog'], [data-selection-popover='true'], [data-veloom-surface], [data-surface-preview]"
    )
  );
}

function serializeFragmentStructured(root: Node): string {
  const parts: string[] = [];

  function walk(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.nodeValue ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (
        tag === "SCRIPT" ||
        tag === "STYLE" ||
        el.getAttribute("aria-hidden") === "true" ||
        el.hasAttribute("data-veloom-surface") ||
        el.hasAttribute("data-surface-preview")
      ) {
        return;
      }
      if (tag === "BR") {
        parts.push("\n");
        return;
      }
      if (tag === "TD" || tag === "TH") {
        const prev = parts.at(-1);
        if (prev && !prev.endsWith("\n") && !prev.endsWith("\t")) {
          parts.push("\t");
        }
        for (const child of Array.from(el.childNodes)) walk(child);
        return;
      }
      if (BLOCK_TAGS.has(tag)) {
        const prev = parts.at(-1);
        if (prev && !prev.endsWith("\n")) {
          parts.push("\n");
        }
        for (const child of Array.from(el.childNodes)) walk(child);
        const after = parts.at(-1);
        if (after && !after.endsWith("\n")) {
          parts.push("\n");
        }
        return;
      }
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
    }
  }

  walk(root);
  return parts
    .join("")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractStructuredRangeText(range: Range): string {
  const cloned = range.cloneContents();
  const structured = serializeFragmentStructured(cloned);
  if (structured) return structured;
  return range.toString().replace(/\r\n?/g, "\n").trim();
}

function clampRangeToElement(range: Range, container: HTMLElement): Range | null {
  try {
    const sub = document.createRange();
    sub.selectNodeContents(container);
    if (range.compareBoundaryPoints(Range.START_TO_START, sub) > 0) {
      sub.setStart(range.startContainer, range.startOffset);
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, sub) < 0) {
      sub.setEnd(range.endContainer, range.endOffset);
    }
    if (sub.collapsed) return null;
    return sub;
  } catch {
    return null;
  }
}

// The visible Markdown text can omit source delimiters and collapsed blocks.
// Keep the normalized source in memory only while its message element is mounted.
const quoteSources = new WeakMap<HTMLElement, string>();
export function registerQuoteSource(node: HTMLElement, source: string) {
  quoteSources.set(node, normalizeQuoteSourceText(source));
  return () => {
    quoteSources.delete(node);
  };
}

function computeRangeOffsetsInContainer(container: HTMLElement, subRange: Range, raw: string, text: string) {
  let startOffset = 0;
  try {
    // Serializing a prefix ending just before the selection trims any spaces
    // immediately preceding it. Include the full range, then subtract the raw
    // selected length, including any part beyond the outgoing character cap.
    const through = document.createRange();
    through.selectNodeContents(container);
    through.setEnd(subRange.endContainer, subRange.endOffset);
    const prefix = serializeFragmentStructured(through.cloneContents());
    startOffset = Math.max(0, prefix.length - raw.length);
  } catch {
    startOffset = Math.max(0, serializeFragmentStructured(container).indexOf(raw));
  }
  const source = quoteSources.get(container);
  if (source && !source.startsWith(raw, startOffset)) {
    const pos = source.indexOf(raw);
    if (pos >= 0 && pos === source.lastIndexOf(raw)) startOffset = pos;
  }
  return { startOffset, endOffset: startOffset + text.length };
}

function rangeIntersectsElement(range: Range, el: HTMLElement): boolean {
  if (typeof range.intersectsNode === "function") {
    try {
      return range.intersectsNode(el);
    } catch {
      // Fallback below
    }
  }
  return el.contains(range.startContainer) || el.contains(range.endContainer);
}

function getSafeSelectionRect(range: Range): SelectionRect {
  const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  if (rect && (rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.left > 0)) {
    return {
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
      bottom: rect.bottom,
    };
  }
  const el =
    range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const fallback = el?.getBoundingClientRect?.();
  if (fallback) {
    return {
      top: fallback.top,
      left: fallback.left,
      width: fallback.width,
      height: fallback.height,
      bottom: fallback.bottom,
    };
  }
  return { top: 80, left: 120, width: 100, height: 20, bottom: 100 };
}

function readSourceFromElement(el: HTMLElement, subRange: Range): SelectionQuotePayload | null {
  const sourceKind = el.dataset.quotableSource as SelectionQuoteSourceKind | undefined;
  const sourceId = el.dataset.quoteId?.trim();
  const versionDigest = el.dataset.quoteVersion?.trim();
  if ((sourceKind !== "chat_message" && sourceKind !== "loomi_turn") || !sourceId || !versionDigest) {
    return null;
  }
  if (el.dataset.quotableStreaming === "true") return null;

  const rawText = extractStructuredRangeText(subRange);
  if (!rawText) return null;
  const truncated = rawText.length > MAX_SELECTION_QUOTE_CHARS;
  const text = truncated ? rawText.slice(0, MAX_SELECTION_QUOTE_CHARS) : rawText;
  if (!isValidQuoteSelectionText(text)) return null;

  const { startOffset, endOffset } = computeRangeOffsetsInContainer(el, subRange, rawText, text);
  const rawDomain = el.dataset.quoteDomain;
  const domain = rawDomain === "work" || rawDomain === "personal" ? rawDomain : undefined;

  return {
    sourceKind,
    sourceId,
    ...(el.dataset.quoteSession ? { sessionId: el.dataset.quoteSession } : {}),
    ...(domain ? { domain } : {}),
    ...(el.dataset.quoteTitle ? { sourceTitle: el.dataset.quoteTitle } : {}),
    startOffset,
    endOffset,
    text,
    versionDigest,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function inspectDomSelection(
  selection: Selection | null,
  root: HTMLElement | null
): SelectionInspectResult {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed || !root) {
    return { kind: "none" };
  }
  const range = selection.getRangeAt(0);
  if (
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    isEditableOrIgnoredTarget(range.startContainer) ||
    isEditableOrIgnoredTarget(range.endContainer)
  ) {
    return { kind: "none" };
  }

  const rawSelectedText = extractStructuredRangeText(range);
  if (!isValidQuoteSelectionText(rawSelectedText)) {
    return { kind: "none" };
  }

  const allSources = Array.from(root.querySelectorAll<HTMLElement>("[data-quotable-source]"));
  const intersecting = allSources.filter((el) => rangeIntersectsElement(range, el));
  if (intersecting.length === 0) {
    return { kind: "none" };
  }
  if (intersecting.some((el) => el.dataset.quotableStreaming === "true")) {
    return { kind: "none" };
  }

  const rect = getSafeSelectionRect(range);
  const quotes: SelectionQuotePayload[] = [];
  let unreliable = false;

  for (const el of intersecting) {
    const sub =
      intersecting.length === 1 ? (clampRangeToElement(range, el) ?? range) : clampRangeToElement(range, el);
    if (!sub) {
      if (intersecting.length > 1) unreliable = true;
      continue;
    }
    const subRaw = extractStructuredRangeText(sub);
    if (!subRaw) continue;
    const built = readSourceFromElement(el, sub);
    if (!built) {
      unreliable = true;
      continue;
    }
    quotes.push(built);
  }

  if (intersecting.length > 1 && (unreliable || quotes.length === 0)) {
    return {
      kind: "unreliable",
      reason: t("cm.quote.unreliableRange"),
      rect,
    };
  }
  if (quotes.length === 0) {
    return { kind: "none" };
  }
  return { kind: "ready", quotes, rect };
}
