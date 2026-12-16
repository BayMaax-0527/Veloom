import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { key, originalKey, type StoredOriginal } from "./Contracts.js";

export interface AnchoredSpan {
  start: number;
  end: number;
  quote: string;
}

function collapseWhitespaceWithMap(text: string): { compact: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    chars.push(ch.toLowerCase());
    map.push(i);
  }
  return { compact: chars.join(""), map };
}

function bigrams(s: string): Set<string> {
  const clean = s.replace(/\s+/g, "").toLowerCase();
  const out = new Set<string>();
  if (clean.length < 2) {
    if (clean) out.add(clean);
    return out;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    out.add(clean.slice(i, i + 2));
  }
  return out;
}

function firstMeaningfulSpan(text: string): AnchoredSpan {
  if (!text.length) return { start: 0, end: 0, quote: "" };
  const lines: Array<{ start: number; end: number; raw: string }> = [];
  let cursor = 0;
  for (const part of text.split("\n")) {
    const start = cursor;
    const end = cursor + part.length;
    cursor = end + 1;
    if (part.trim().length > 0) {
      lines.push({ start, end, raw: part });
    }
  }
  const preferred = lines.find((line) => !line.raw.trimStart().startsWith("#")) ?? lines[0];
  if (!preferred) {
    const end = Math.min(text.length, 160);
    return { start: 0, end, quote: text.slice(0, end) };
  }
  const leading = preferred.raw.length - preferred.raw.trimStart().length;
  const start = preferred.start + leading;
  const maxEnd = Math.min(preferred.end, start + 180);
  const end = maxEnd > start ? maxEnd : Math.min(text.length, start + 1);
  return { start, end, quote: text.slice(start, end) };
}

/**
 * Anchor an optional model-supplied quote onto an exact verbatim `[start, end]` slice
 * inside `text`. Always guarantees `text.slice(start, end) === quote` when `text` is non-empty,
 * and never rejects a paragraph just because the model paraphrased a sentence.
 */
export function anchorQuote(text: string, candidate?: string, windowOffset = 0): AnchoredSpan {
  if (!text.length) return { start: 0, end: 0, quote: "" };
  const cleaned = candidate?.trim() ?? "";
  if (cleaned.length > 0) {
    const exact = text.indexOf(cleaned);
    if (exact >= 0) {
      const start = windowOffset + exact;
      const end = start + cleaned.length;
      return { start, end, quote: text.slice(exact, exact + cleaned.length) };
    }
    const { compact: normText, map } = collapseWhitespaceWithMap(text);
    const { compact: normCandidate } = collapseWhitespaceWithMap(cleaned);
    if (normCandidate.length >= 2) {
      const idx = normText.indexOf(normCandidate);
      if (idx >= 0) {
        const localStart = map[idx]!;
        const localEnd = map[idx + normCandidate.length - 1]! + 1;
        return {
          start: windowOffset + localStart,
          end: windowOffset + localEnd,
          quote: text.slice(localStart, localEnd),
        };
      }
    }
    const targetGrams = bigrams(cleaned);
    if (targetGrams.size > 0) {
      let bestScore = 0;
      let bestSpan: { start: number; end: number } | null = null;
      let cursor = 0;
      for (const line of text.split("\n")) {
        const lineStart = cursor;
        const lineEnd = cursor + line.length;
        cursor = lineEnd + 1;
        const trimmed = line.trim();
        if (!trimmed) continue;
        const grams = bigrams(trimmed);
        let hit = 0;
        for (const g of targetGrams) {
          if (grams.has(g)) hit += 1;
        }
        const score = (2 * hit) / (targetGrams.size + grams.size);
        if (score > bestScore) {
          bestScore = score;
          const lead = line.length - line.trimStart().length;
          const s = lineStart + lead;
          const e = Math.min(lineEnd, s + 240);
          bestSpan = { start: s, end: e };
        }
      }
      if (bestSpan && bestScore >= 0.25 && bestSpan.end > bestSpan.start) {
        return {
          start: windowOffset + bestSpan.start,
          end: windowOffset + bestSpan.end,
          quote: text.slice(bestSpan.start, bestSpan.end),
        };
      }
    }
  }
  const fallback = firstMeaningfulSpan(text);
  return {
    start: windowOffset + fallback.start,
    end: windowOffset + fallback.end,
    quote: fallback.quote,
  };
}

/**
 * Format structured local mind-map files (`.vmap`) as a clean outline for LLM readability,
 * while keeping raw `original.text` intact for exact source-span anchoring.
 */
export function renderOriginalForPrompt(locator: string, sliceText: string): string {
  if (!locator.toLowerCase().endsWith(".vmap")) return sliceText;
  try {
    const parsed = JSON.parse(sliceText) as {
      title?: unknown;
      rootId?: unknown;
      nodes?: Record<string, { label?: unknown; note?: unknown; children?: unknown[] }>;
    };
    if (!parsed || typeof parsed !== "object" || !parsed.nodes || typeof parsed.nodes !== "object") {
      return sliceText;
    }
    const lines: string[] = [];
    if (typeof parsed.title === "string" && parsed.title.trim()) {
      lines.push(`# 思维导图：${parsed.title.trim()}`);
    }
    const visited = new Set<string>();
    const walk = (nodeId: string, depth: number) => {
      if (visited.has(nodeId) || depth > 8) return;
      visited.add(nodeId);
      const node = parsed.nodes?.[nodeId];
      if (!node) return;
      const label = typeof node.label === "string" ? node.label.trim() : "";
      const note = typeof node.note === "string" ? node.note.trim() : "";
      if (label || note) {
        const prefix = "  ".repeat(depth) + "- ";
        lines.push(prefix + label + (note ? `（${note}）` : ""));
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          if (typeof child === "string") walk(child, depth + 1);
        }
      }
    };
    const rootId = typeof parsed.rootId === "string" ? parsed.rootId : Object.keys(parsed.nodes)[0];
    if (rootId) walk(rootId, 0);
    for (const id of Object.keys(parsed.nodes)) {
      if (!visited.has(id)) walk(id, 0);
    }
    return lines.length > 0 ? lines.join("\n") : sliceText;
  } catch {
    return sliceText;
  }
}

export function buildEvidenceView(
  original: StoredOriginal,
  span: AnchoredSpan,
  meta?: {
    kind?: string;
    subject?: string;
    attribute?: string;
    value?: string;
    effective?: string;
  }
): EvidenceView {
  const type = meta?.kind?.trim() || "fact";
  const subject = (meta?.subject ?? "").trim().slice(0, 100);
  const attribute = (meta?.attribute ?? "").trim().slice(0, 100);
  const value = (meta?.value ?? span.quote).trim().slice(0, 260) || span.quote.slice(0, 260);
  const effective = (meta?.effective ?? "").trim().slice(0, 100);
  const id = key(originalKey(original), span.start, span.end, subject, value, attribute);
  return {
    id,
    source: original.source,
    locator: original.locator,
    version: original.version,
    origin: original.id,
    when: original.when,
    actor: original.actor,
    title: original.title,
    quote: span.quote,
    start: span.start,
    end: span.end,
    positions: [original.locator],
    type,
    subject,
    attribute,
    value,
    effective,
  };
}
