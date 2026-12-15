import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { key } from "./Contracts.js";
import type { LibraryContext, LibraryHistory, LibraryReference, LibrarySource } from "./LibraryDraft.js";

export type LibraryClaim = {
  source: LibraryHistory;
  e: EvidenceView;
  ref: LibraryReference;
  time: number;
};

const kinds = new Set([
  "fact",
  "request",
  "decision",
  "open",
  "idea",
  "change",
  "correction",
  "result",
  "appointment",
]);

export const line = (text: string) =>
  text
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export const normal = (text: string) => line(text.normalize("NFKC")).toLowerCase();
const identity = (text: string) => normal(text).replace(/\s+/g, "");
// An original may itself contain a task list, embedded image, code or link.
// The library presents its content as text without turning it into active Markdown.
export function inline(text: string) {
  return line(text)
    .replace(/[\\[\]*_~\x60|<>{}#]/g, "\\$&")
    .replace(/^(?:[-+>!]|\d+[.)])(?= )/, "\\$&")
    .replace(/&(?=[#a-zA-Z\d]+;)/g, "&amp;");
}

export function scopeKey(source: LibraryHistory) {
  return key(source.scope, source.record.domain, identity(source.record.group));
}

export function topic(source: LibraryHistory) {
  // S1 normally separates the cycle. An exact prefix sometimes survives, e.g.
  // “2026年一季度 · 名册”. Never strip a number from the business name alone.
  const title = line(source.record.topic);
  const period = line(source.record.period);
  if (!period || !title.startsWith(period)) return title;
  const rest = title.slice(period.length).replace(/^[·\s，,、:\-：/]+/, "");
  return rest.length >= 2 ? rest : title;
}

export function topicSlot(source: LibraryHistory) {
  return key("library-topic", scopeKey(source), identity(topic(source)));
}

export const reference = (record: string, ref: string): LibraryReference => ({ record, ref });
export const refKey = (r: LibraryReference) => key(r.record, r.ref);
export const byId = (a: LibraryReference, b: LibraryReference) =>
  a.record.localeCompare(b.record) || a.ref.localeCompare(b.ref);
export function references(refs: readonly LibraryReference[]) {
  const result = new Map<string, LibraryReference>();
  for (const ref of refs) result.set(refKey(ref), ref);
  return [...result.values()].sort(byId);
}

function literal(source: LibraryHistory, e: EvidenceView, now: number) {
  const { record, scope } = source;
  return !!(
    scope.trim() &&
    record.id &&
    line(record.topic) &&
    e.id &&
    e.origin &&
    e.source &&
    e.version &&
    kinds.has(e.type) &&
    e.value.trim() &&
    e.quote.trim() &&
    e.attribute.trim() &&
    e.quote.length <= 800 &&
    Number.isSafeInteger(e.start) &&
    e.start >= 0 &&
    e.end === e.start + e.quote.length &&
    [e.subject, e.value, e.effective].every((field) => e.quote.includes(field)) &&
    Date.parse(e.when) <= now
  );
}

/** S1 verified these offsets in a particular original. A stale or mismatched
 * identity must not even affect grouping, conflict handling or retention. */
export function verifiedSources(sources: readonly LibrarySource[], now: number): LibrarySource[] {
  const result: LibrarySource[] = [];
  const normalized = new Map<string, string>();
  for (const source of sources) {
    const { record } = source;
    const evidence = record.evidence.filter((e) => {
      if (!literal(source, e, now)) return false;
      const o = source.originals.get(e.origin);
      if (
        !(
          o &&
          o.id === e.origin &&
          o.domain === record.domain &&
          o.when === e.when &&
          o.version === e.version &&
          o.source === e.source &&
          o.actor === e.actor &&
          o.locator === e.locator &&
          o.title === e.title &&
          Date.parse(o.collected) <= now &&
          o.text.slice(e.start, e.end) === e.quote
        )
      )
        return false;
      return [record.topic, record.group, record.period].every((value) => {
        if (o.text.includes(value) || o.title.includes(value)) return true;
        // S1 groups equivalent spellings after per-block literal verification.
        // The group's display form can come from a different original.
        const id = key(o.source, o.id, o.version);
        if (!normalized.has(id)) normalized.set(id, identity(o.text) + "\n" + identity(o.title));
        return normalized.get(id)!.includes(identity(value));
      });
    });
    if (evidence.length) result.push({ ...source, record: { ...record, evidence } });
  }
  return result;
}

export function libraryClaims(sources: readonly LibraryHistory[], now: number) {
  const claims = new Map<string, LibraryClaim>();
  for (const source of sources)
    for (const e of source.record.evidence) {
      if (!literal(source, e, now)) continue;
      const ref = reference(source.record.id, e.id);
      claims.set(key(scopeKey(source), ref), { source, e, ref, time: Date.parse(e.when) });
    }
  return [...claims.values()].sort((a, b) => a.time - b.time || byId(a.ref, b.ref));
}

/** The host supplies only readable, original evidence from earlier paragraphs.
 * It may also include a row read again in this pass. Current proof wins. */
export function withHistory(sources: readonly LibrarySource[], ctx: LibraryContext) {
  return libraryClaims([...(ctx.history ?? []), ...sources], ctx.now);
}
