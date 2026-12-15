import { key } from "./Contracts.js";
import type {
  LibraryContext,
  LibraryDraft,
  LibraryHistory,
  LibraryPart,
  LibraryReference,
  LibrarySource,
} from "./LibraryDraft.js";
import {
  inline,
  libraryClaims,
  line,
  normal,
  references,
  refKey,
  scopeKey,
  topic,
  topicSlot,
  verifiedSources,
  withHistory,
  type LibraryClaim,
} from "./LibraryClaims.js";
import { knowledgeReading, knowledgeRetirements } from "./LibraryKnowledge.js";
import { lessonDrafts, lessonRetirements } from "./LibraryLessons.js";
import { libraryPatterns, recordNumber } from "./LibraryPatterns.js";
import { combinedRequirements, pendingSummary, requiredItem, summarize } from "./LibrarySummary.js";

type Batch = { sources: LibrarySource[]; history: LibraryHistory[] };
type Unit = { claim: LibraryClaim; copies: LibraryReference[] };
type Entry = { draft: LibraryDraft; parts: Map<string, LibraryPart> };
type Lane = { slot: string; title: string; priority: number; role: LibraryDraft["role"] };

function batches(sources: readonly LibrarySource[], ctx: LibraryContext) {
  const map = new Map<string, Batch>();
  function batch(source: LibraryHistory) {
    const scope = scopeKey(source);
    if (!map.has(scope)) map.set(scope, { sources: [], history: [] });
    return map.get(scope)!;
  }
  for (const source of verifiedSources(sources, ctx.now)) batch(source).sources.push(source);
  for (const source of ctx.history ?? []) batch(source).history.push(source);
  return [...map.values()];
}

function titleOf(source: LibraryHistory) {
  const group = line(source.record.group);
  const name = topic(source);
  const heading = group && !name.includes(group) ? group + " · " + name : name;
  return heading.length <= 200 ? heading : name;
}

function lane(source: LibraryHistory, priority = 62): Lane {
  return { slot: topicSlot(source), title: titleOf(source), role: "domain", priority };
}

function attributes(claims: LibraryClaim[]): Pick<LibraryPart, "period" | "topic"> {
  const periods = new Set(claims.map((c) => line(c.source.record.period)));
  const topics = new Set(claims.map((c) => topic(c.source)));
  const period = periods.size === 1 && [...periods][0];
  const subject = topics.size === 1 && [...topics][0];
  return { ...(period && { period }), ...(subject && { topic: subject }) };
}

function twins(item: LibraryClaim) {
  const { e, source } = item;
  const pair = e.type === "correction" || e.type === "change";
  return key(
    topicSlot(source),
    normal(source.record.period),
    e.type,
    e.subject,
    pair ? "" : e.value,
    e.effective,
    line(e.quote)
  );
}

function segmentId(item: LibraryClaim) {
  const { e, source } = item;
  return key(source.record.id, e.origin, e.start, e.end, e.version);
}

const notConfirmed =
  /尚|未(?:获|经|核实|决定|确认|确定|通过|生效)|待(?:定|核|审|批|确认)|草稿|草案|示例|例如|听说|可能|或许|拟|设想|假如|是否|[?？]/;

// Record the complete source list for the store, while giving the reader a
// single account of each event. Repeated inference, messages and alternate
// views of the same quotation never create another independent assertion.
function locations(claims: LibraryClaim[]) {
  const copies = new Map<string, Unit>();
  const siblings = new Map<string, LibraryClaim[]>();
  for (const claim of claims) {
    const id = twins(claim);
    const unit = copies.get(id) ?? { claim, copies: [] };
    unit.copies.push(claim.ref);
    copies.set(id, unit);
    const segment = segmentId(claim);
    const list = siblings.get(segment) ?? [];
    list.push(claim);
    siblings.set(segment, list);
  }
  return { copies, siblings };
}

function section(item: LibraryClaim, originals: LibrarySource["originals"]) {
  const { e, source } = item;
  const code = recordNumber(e);
  const original = originals.get(e.origin)!;
  if (e.type === "change" || e.type === "correction")
    return key(
      "amended",
      topicSlot(source),
      normal(source.record.period),
      e.type,
      code || key(original.source, original.object),
      normal(e.subject)
    );
  // A general fact can be revised across editions. Distinct incoming requests
  // should not collapse merely because the speaker and the question coincide.
  const identity =
    code ??
    (["request", "decision", "open", "idea"].includes(e.type)
      ? key(original.source, original.object)
      : normal(e.subject));
  return key(
    "paragraph",
    topicSlot(source),
    normal(source.record.period),
    e.type,
    identity,
    normal(e.attribute),
    code ? normal(e.subject) : ""
  );
}

function priority(item: LibraryClaim) {
  if (["correction", "decision", "change"].includes(item.e.type)) return 85;
  if (item.e.type === "request") return 78;
  if (item.e.type === "open" || item.e.type === "idea") return 46;
  return 62;
}

function compile(batch: Batch, context: LibraryContext) {
  const { sources, history } = batch;
  const ctx = { ...context, history };
  const all = withHistory(sources, ctx);
  const current = libraryClaims(sources, ctx.now);
  const known = new Map(all.map((c) => [refKey(c.ref), c]));
  const originals = new Map(
    sources.flatMap((s) => s.record.evidence.map((e) => [e.origin, s.originals.get(e.origin)!] as const))
  );
  const { copies, siblings } = locations(current);
  const taken = new Set<string>();
  const catalog = new Map<string, Entry>();

  function add(to: Lane, part: LibraryPart, claim = true, expand = true) {
    let entry = catalog.get(to.slot);
    if (!entry) {
      const { slot, role, title, priority } = to;
      entry = { draft: { slot, role, title, priority, parts: [] }, parts: new Map() };
      catalog.set(to.slot, entry);
    }
    entry.draft.priority = Math.max(entry.draft.priority, to.priority);
    const support = part.refs.map((r) => known.get(refKey(r))!);
    const units = new Map(support.map((item) => [twins(item), item]));
    const refs = references(
      part.pattern || !expand ? part.refs : [...units].flatMap(([id, c]) => copies.get(id)?.copies ?? [c.ref])
    );
    // Preserve every attribution. The writer can combine the independent
    // batches, but no paragraph request receives an unbounded input array.
    if (refs.length > 5000) {
      for (let i = 0; i < refs.length; i += 5000) {
        const page = refs.slice(i, i + 5000);
        const cue = pendingSummary(known.get(refKey(page[0]))!);
        add(to, { ...cue, key: i ? key(part.key, i) : part.key, refs: page }, claim, false);
      }
      return;
    }
    if (claim) for (const r of refs) taken.add(refKey(r));
    const prior = entry.parts.get(part.key);
    const dest = prior && prior.text !== part.text ? key(part.key, part.text) : part.key;
    const existing = entry.parts.get(dest);
    if (existing) {
      existing.refs = references([...existing.refs, ...refs]);
      return;
    }
    const item = { ...(part.pattern ? {} : attributes(support)), ...part, refs, key: dest };
    entry.parts.set(dest, item);
    entry.draft.parts.push(item);
  }

  const knowledge = knowledgeReading(sources, ctx);
  type Requirement = { item: LibraryClaim; field: NonNullable<ReturnType<typeof requiredItem>> };
  const conditions = new Map<string, Requirement[]>();
  for (const item of current) {
    const field = requiredItem(item, originals.get(item.e.origin)!);
    if (!field) continue;
    const entries = conditions.get(field.id) ?? [];
    entries.push({ item, field });
    conditions.set(field.id, entries);
  }
  // Independent source clauses can jointly specify the contents of one
  // submission. A withdrawal, exclusivity or an unresolved incompatible
  // condition must never be smoothed over by an additive summary.
  for (const [id, entries] of conditions) {
    const members = new Set(entries.map((v) => refKey(v.item.ref)));
    if (
      entries.some(({ item }) =>
        knowledge.changes.get(refKey(item.ref))?.refs.some((r) => !members.has(refKey(r)))
      )
    )
      continue;
    const first = entries[0].item;
    const fields = entries.map((v) => v.field);
    if (new Set(fields.map((v) => v.object)).size > 12) continue;
    const summary = combinedRequirements(first, fields);
    add(lane(first.source, 74), { ...summary, key: id, refs: entries.map((v) => v.item.ref) });
  }
  for (const draft of knowledge.drafts)
    for (const part of draft.parts) {
      const first = known.get(refKey(part.refs[0]))!;
      if (taken.has(refKey(first.ref))) continue;
      // Keep the canonical identity of a role. For a policy use the same authority
      // and subject as other material on this topic, independent of issue date.
      const extra = knowledge.aliases.get(refKey(first.ref)) ?? [];
      const { extra: related = [], ...summary } = summarize(
        first,
        siblings.get(segmentId(first))!,
        originals.get(first.e.origin)!,
        part.text
      );
      add(draft.role === "entity" ? draft : lane(first.source, draft.priority), {
        ...part,
        ...summary,
        refs: [...part.refs, ...extra, ...related],
      });
    }
  for (const pattern of libraryPatterns(sources, ctx)) {
    const first = known.get(refKey(pattern.part.refs[0]))!;
    add(lane(first.source, 76), pattern.part, false);
    for (const r of pattern.part.refs) {
      const e = known.get(refKey(r))!.e;
      // An exception, a correction or a decision has independent meaning
      // beyond its contribution to the distribution.
      if (
        ["fact", "result"].includes(e.type) &&
        recordNumber(e) &&
        !notConfirmed.test(e.quote) &&
        !/由于|原因|导致|因而|为此|但是|反例|撤回|作废|更正|改为/.test(e.quote)
      )
        taken.add(refKey(r));
    }
  }
  for (const draft of lessonDrafts(sources, ctx)) {
    if (draft.role !== "case") {
      for (const [i, part] of draft.parts.entries()) {
        const fact = known.get(refKey(part.refs.at(-1)!))!;
        const step = draft.parts[1].text.replace(/^\*\*做法\*\* /, "");
        const summary =
          i === 0
            ? { text: "处理" + inline(topic(fact.source)) + "时，先确认对象和核验口径是否与以往一致。" }
            : i === 1
              ? { text: "如果条件相同，可以先" + step }
              : i === draft.parts.length - 1
                ? { text: "制度、对象或口径改变后，需要重新核实这种做法。" }
                : pendingSummary(fact);
        add(draft, { ...part, ...summary });
      }
      continue;
    }
    const first = known.get(refKey(draft.parts[0].refs[0]))!;
    const slot = key("casebook", topicSlot(first.source));
    const title = line(titleOf(first.source) + "复盘");
    const to = { ...draft, slot, title: title.length <= 200 ? title : topic(first.source) + "复盘" };
    for (const [i, part] of draft.parts.entries()) {
      const fact = known.get(refKey(part.refs[0]))!;
      const { extra = [], ...summary } =
        i < 2
          ? summarize(fact, siblings.get(segmentId(fact))!, originals.get(fact.e.origin)!)
          : pendingSummary(fact);
      add(to, { ...part, ...summary, refs: [...part.refs, ...extra] });
    }
  }

  const buckets = new Map<string, Unit[]>();
  for (const unit of copies.values()) {
    if (taken.has(refKey(unit.claim.ref))) continue;
    const id = section(unit.claim, originals);
    const group = buckets.get(id) ?? [];
    group.push(unit);
    buckets.set(id, group);
  }
  for (const [id, units] of buckets) {
    const first = units[0].claim;
    const collision =
      units.length > 1 &&
      first.e.type === "fact" &&
      first.e.subject &&
      new Set(units.map((u) => u.claim.e.value)).size > 1;
    const to = lane(first.source, priority(first));
    for (const [i, unit] of units.entries()) {
      const { claim } = unit;
      const change = knowledge.changes.get(refKey(claim.ref));
      const { extra = [], ...summary } = summarize(
        claim,
        siblings.get(segmentId(claim))!,
        originals.get(claim.e.origin)!,
        undefined,
        change?.label ?? (collision ? "记录存在差异" : undefined)
      );
      const part = i ? key(id, claim.e.source, originals.get(claim.e.origin)!.object, claim.e.value) : id;
      add(to, { key: part, ...summary, refs: [...unit.copies, ...extra, ...(change?.refs ?? [])] });
    }
  }
  return [...catalog.values()].map((v) => v.draft);
}

/** Pure S1 editing pass. Does not query, create or depend on a matter. */
export function composeLibrary(sources: LibrarySource[], ctx: LibraryContext): LibraryDraft[] {
  return batches(sources, ctx)
    .flatMap((batch) => compile(batch, ctx))
    .sort(
      (a, b) =>
        b.priority - a.priority || a.title.localeCompare(b.title, "zh") || a.slot.localeCompare(b.slot)
    );
}

/** Only withdraw machine text carrying one of these keys. The store keeps the
 * historical revision and the user's edits independently of this projection. */
export function libraryRetirements(sources: readonly LibrarySource[], ctx: LibraryContext): string[] {
  const ids = batches(sources, ctx).flatMap((batch) => {
    const local = { ...ctx, history: batch.history };
    return [...knowledgeRetirements(batch.sources, local), ...lessonRetirements(batch.sources, local)];
  });
  return [...new Set(ids)].sort();
}
