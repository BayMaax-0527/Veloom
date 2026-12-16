import { markPastRoles } from "./LibraryAppointments.js";
import { writeUnits, type WriteUnit } from "./LibraryWriteUnits.js";
import { reserveLibrary } from "./LibraryRetention.js";
import { libraryReadings } from "./LibraryReadings.js";
import { homes } from "./LibraryAffinity.js";
import { recoveryHomes, verifyLibraryRestore } from "./LibraryBackup.js";
import type { SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { formatUserFacingLoomIssue } from "../../../shared/src/LoomIssueFormatter.js";
import {
  authorityMap,
  type Binding,
  check,
  clearIdentity,
  date,
  type Grant,
  hash,
  iso,
  key,
  readableError,
  requireItem,
  type StoredOriginal,
  unique,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { groupObservations, observations, type Observation, type Claim } from "./Evidence.js";
import type { Journal } from "./Journal.js";
import { normal, refKey } from "./LibraryClaims.js";
import type {
  LibraryContext,
  LibraryCoverage,
  LibraryDraft,
  LibraryHistory,
  LibrarySource,
} from "./LibraryDraft.js";
import { composeLibrary, libraryRetirements } from "./LibraryEditorial.js";
import { invalidateContexts, invalidatedBy } from "./LibraryLinks.js";
import { halfYearStart } from "./LibraryPatterns.js";
import {
  type Content,
  type CatalogHeader,
  type Entry,
  readableHeads,
  bindClaim,
  content,
  documentId,
  headers,
  libraryScopeProof,
  limits,
  loadParts,
  manifest,
  paragraphText,
  signature,
  suppression,
  type StoredClaim,
  writeVersion,
} from "./LibraryStorage.js";
import { selectedForRun } from "./ReadPlan.js";
import { type Author, completeParagraphs } from "./LibraryMeaning.js";
import { routeToExisting } from "./LibraryRouting.js";
import { dayMs, historicalCapture } from "./WindowAging.js";

/** S1 excerpts have a source and verbatim labels, no dependency on any conclusion or action. */
function materials(scope: string, facts: Observation[]) {
  const sources = new Map<string, LibrarySource>();
  for (const {
    view,
    original,
    claim: { group, topic, period },
  } of facts) {
    const id = key("excerpt", scope, original.id, group, topic, period);
    let item = sources.get(id);
    if (!item) {
      item = {
        scope,
        record: { id, domain: original.domain, group, topic, period, evidence: [] },
        originals: new Map([[original.id, original]]),
      };
      sources.set(id, item);
    }
    item.record.evidence.push({ ...view, positions: [view.locator] });
  }
  return [...sources.values()];
}

type Interval = [number, number];
function coverage(journal: Journal, scope: string, grant: Grant, read: SourceCoverage, write = false) {
  const { db } = journal;
  const now = date(grant.asOf);
  const saved = db.get<Interval[]>("SELECT data FROM library_coverage WHERE scope=?", scope) ?? [];
  const spans = saved.filter(([, end]) => end >= halfYearStart(now));
  const complete =
    journal.verifiedSources().has(read.source) &&
    read.until === grant.asOf &&
    read.status === "complete" &&
    !read.next &&
    !read.gaps.length &&
    read.blocks === read.processed &&
    !db.sql
      .prepare(`SELECT 1 FROM blocks b JOIN originals o ON o.id=b.parent WHERE o.source=? AND o.seen=?
      AND o.active=1 AND (b.result IS NULL OR json_extract(b.result,'$.status')='unclear') LIMIT 1`)
      .get(read.source, grant.generation);
  if (complete) spans.push([date(read.from), date(read.until)]);
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Interval[] = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && last[1] + 1 >= start) last[1] = Math.max(end, last[1]);
    else merged.push([start, end]);
  }
  if (write && hash(merged) !== hash(saved))
    db.run("INSERT OR REPLACE INTO library_coverage VALUES(?,?)", scope, JSON.stringify(merged));
  const result: LibraryCoverage[] = merged.map(([from, until]) => ({
    scope,
    from: iso(from),
    until: iso(until),
    complete: true,
  }));
  if (!complete) result.push({ scope, from: grant.asOf, until: grant.asOf, complete: false });
  return result;
}

function history(scope: string, items: StoredClaim[], now: number, live: ReadonlySet<string>, grant: Grant) {
  const records = new Map<string, LibraryHistory>();
  for (const { label, evidence } of items) {
    // Do not let an explicitly replaced file within the live window become a second event.
    if (
      date(evidence.when) >= now - 30 * dayMs &&
      !live.has(evidence.id) &&
      selectedForRun(grant, evidence.source)
    )
      continue;
    const entry = records.get(label.id) ?? {
      scope,
      record: { ...label, evidence: [] as (typeof evidence)[] },
    };
    entry.record.evidence.push(evidence);
    records.set(label.id, entry);
  }
  return [...records.values()];
}

function header(v: CatalogHeader): CatalogHeader {
  const { id, title, topic, group, domain, role } = v;
  return { id, title, topic, group, domain, role };
}
interface Volume {
  head: Entry;
  meta: CatalogHeader;
  parts: Content[];
}
function loadVolume(db: CoreDatabase, head: Entry): Volume {
  const v = manifest(db, head);
  return { head, meta: header(v), parts: loadParts(db, v).map(content) };
}
function newVolume(
  b: Binding,
  scope: string,
  draft: LibraryDraft,
  label: StoredClaim["label"],
  volume: number
): Volume {
  const id = documentId(scope, draft.slot, volume);
  const suffix = volume > 1 ? " · 续篇 " + volume : "";
  const title = draft.title.slice(0, 200 - suffix.length) + suffix;
  return {
    head: {
      id,
      volume,
      scope,
      slot: draft.slot,
      source: b.source,
      physical: clearIdentity(b),
      priority: draft.priority,
      revision: 0,
      chars: 0,
      updated: 0,
      state: "current",
      held: 0,
    },
    meta: { id, title, topic: label.topic, group: label.group, domain: label.domain, role: draft.role },
    parts: [],
  };
}

function save(journal: Journal, volume: Volume, now: number) {
  const { db } = journal;
  const { head, meta, parts } = volume;
  if (!head.revision && !parts.length) return;
  if (!parts.length) {
    if (!manifest(db, head).parts.length) return;
    db.run("UPDATE library_heads SET state='history' WHERE id=?", head.id);
    invalidateContexts(
      journal,
      invalidatedBy(db, head.id, new Set(manifest(db, head).parts.map((p) => p.id)))
    );
    return;
  }
  reserveLibrary(db, head, paragraphText(parts).length, now);
  const { changes } = writeVersion(
    db,
    head,
    meta,
    parts,
    "model",
    now,
    head.revision ? "依据已更新" : "归纳原始记录"
  );
  invalidateContexts(journal, invalidatedBy(db, head.id, changes));
}

// When a distribution subsumes the same set of raw events the reader needs one
// supported paragraph, not a list of individual receipts and a second copy of them.
function simplify(parts: Content[], historical: ReadonlyMap<string, StoredClaim>) {
  const aggregate = new Set(parts.flatMap((p) => (p.pattern ? p.refs : [])));
  const dense = paragraphText(parts).length >= limits.simplify;
  const seen = new Map<string, Content>();
  return parts.filter((p) => {
    if (p.human || p.pattern) return true;
    const facts = p.refs.map((ref) => historical.get(ref)?.evidence);
    if (
      facts.length &&
      p.refs.every((ref) => aggregate.has(ref)) &&
      facts.every(
        (f) => f && ["fact", "result"].includes(f.type) && !/原因|导致|例外|更正|撤回|但是|反例/.test(f.quote)
      )
    )
      return false;
    if (!dense) return true;
    const digest = hash(normal(p.text), p.topic, p.period);
    const prior = seen.get(digest);
    if (!prior) {
      seen.set(digest, p);
      return true;
    }
    prior.refs = unique([...prior.refs, ...p.refs]).sort();
    return false;
  });
}

// A cold volume is never an input to extraction. A verified, new event in the
// same business slot can resume the latest volume or the exact affected volume.
// Replaying its own citations, a trend from history or a similar title is insufficient.
function resume(
  db: CoreDatabase,
  grant: Grant,
  scope: string,
  draft: LibraryDraft,
  heads: Entry[],
  live: ReadonlySet<string>,
  proof: Map<string, StoredClaim>
) {
  const slot = heads.filter((h) => h.slot === draft.slot && h.scope === scope);
  const active = slot.filter((h) => h.state === "current");
  const cold = slot.filter((h) => h.state === "history" && !h.held).sort((a, b) => b.volume - a.volume);
  if (!cold.length) return active;
  const known = new Set(slot.flatMap((h) => loadParts(db, manifest(db, h)).flatMap((p) => p.refs)));
  for (const h of cold) {
    const parts = loadParts(db, manifest(db, h));
    const recent = draft.parts.filter(
      (p) =>
        !p.pattern &&
        p.refs.some((r) => {
          const e = proof.get(r.ref)?.evidence;
          return (
            e &&
            live.has(r.ref) &&
            !known.has(r.ref) &&
            date(e.when) > h.updated &&
            date(e.when) <= date(grant.asOf)
          );
        })
    );
    if (!recent.length || !parts.length) continue;
    const same = recent.some(
      (p) =>
        parts.some((old) => old.id === p.key) &&
        !active.some((other) => manifest(db, other).parts.some((old) => old.id === p.key))
    );
    if (!same && (active.length || h.chars + 2 + recent[0].text.length > limits.volume)) continue;
    active.push({ ...h, state: "current" });
    // Only the touched volume should resume. A later write uses the regular
    // capacity reservation and atomic version update.
    break;
  }
  return active;
}

function writeDraft(
  journal: Journal,
  b: Binding,
  scope: string,
  draft: LibraryDraft,
  prior: Entry[],
  proof: Map<string, StoredClaim>,
  retire: Set<string>,
  now: number,
  facts: Observation[]
) {
  const { db } = journal;
  const volumes = prior
    .filter((h) => h.slot === draft.slot)
    .sort((a, b) => a.volume - b.volume)
    .map((h) => loadVolume(db, h));
  const hidden = new Map<string, string>();
  const omitted = new Set<string>();
  for (const vol of volumes)
    for (const item of db.sql
      .prepare("SELECT anchor,signature FROM library_hidden WHERE document=?")
      .all(vol.head.id))
      hidden.set(String(item.anchor), String(item.signature));
  const owners = new Map<string, Volume>();
  const fresh = new Set(draft.parts.map((p) => p.key));
  for (const vol of volumes) {
    vol.parts = vol.parts.filter((p) => p.human || fresh.has(p.id) || (!retire.has(p.id) && !p.pattern));
    for (const p of vol.parts) owners.set(p.id, vol);
  }
  // A partial reauthorization may have produced a page from just one source.
  // Reunite duplicate machine paragraphs when the original page returns. Human
  // additions and edits stay in the volume in which they were written.
  const seen = new Set<string>();
  for (const v of volumes) {
    v.parts = v.parts.filter((p) => {
      if (p.human) return true;
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      if (!owners.get(p.id)?.parts.some((other) => other.id === p.id && other.human)) owners.set(p.id, v);
      return true;
    });
  }
  let last =
    volumes.filter((v) => v.head.state === "current" && v.parts.length).at(-1) ??
    volumes.find((v) => v.head.state === "current");
  for (const source of draft.parts) {
    const claims = source.refs.map((r) => {
      const claim = requireItem(proof.get(r.ref), "缺少段落依据");
      check(claim.label.id === r.record && claim.label.domain === b.domain, "段落来源不一致");
      return claim;
    });
    const label = requireItem(claims[0], "没有依据的归纳").label;
    const next: Content = content({
      id: source.key,
      human: false,
      text: source.text,
      refs: source.refs.map((r) => r.ref),
      topic: source.topic,
      period: source.period,
      pattern: source.pattern,
      members: source.members,
    });
    check(
      !source.needsSynthesis &&
        next.text.trim() &&
        next.text.length <= limits.volume &&
        !next.text.includes("\n\n"),
      "归纳段落格式错误"
    );
    let owner = owners.get(next.id);
    const current = owner?.parts.find((p) => p.id === next.id);
    // A surviving hand edit can move to a new source scope on clear.
    // Its exact claims must not create a second machine paragraph.
    if (
      !current &&
      !next.pattern &&
      volumes.some((v) =>
        v.parts.some(
          (p) =>
            p.human && p.refs.length === next.refs.length && next.refs.every((ref) => p.refs.includes(ref))
        )
      )
    )
      continue;
    const fullSignature = signature(next);
    // Keep dates on the first paragraph of a period and on every explicit
    // change of terms. Repeated metadata is available on each paragraph pin.
    const period = next.period;
    const previous = last?.parts.at(-1);
    if (
      period &&
      !next.pattern &&
      next.text.startsWith(period + "，") &&
      (current
        ? !current.human && !current.text.startsWith(period + "，")
        : previous && !previous.human && previous.period === period && !previous.pattern)
    ) {
      next.text = next.text.slice(period.length + 1);
    }
    const suppressed = hidden.get(next.id);
    if (
      next.refs.every((ref) => hidden.get(key("removed", ref)) === hash(ref)) ||
      (suppressed &&
        (suppressed === suppression(next) ||
          suppressed === signature(next) ||
          suppressed === fullSignature ||
          (period &&
            next.text.startsWith(period + "，") &&
            suppressed === signature({ ...next, text: next.text.slice(period.length + 1) }))))
    ) {
      for (const ref of next.refs) omitted.add(ref);
      continue;
    }
    if (current?.human) {
      if (next.refs.every((x) => current.refs.includes(x))) continue;
      // Keep human wording in its own stable slot. Show a truly new input separately.
      next.id = key(next.id, "continuation", next.refs);
      owner = owners.get(next.id);
    }
    if (owner) {
      const i = owner.parts.findIndex((p) => p.id === next.id);
      if (!owner.parts[i].human) owner.parts[i] = next;
      continue;
    }
    if (
      !last ||
      last.head.state === "history" ||
      paragraphText([...last.parts, next]).length > limits.volume
    ) {
      // Sealed versions reserve their identities even when only one member of a
      // joint page is readable. Never let a partial page shadow a recovery.
      let number =
        Math.max(
          last?.head.volume ?? 0,
          0,
          ...headers(db)
            .filter((h) => h.scope === scope && h.slot === draft.slot)
            .map((h) => h.volume)
        ) + 1;
      while (
        db.sql.prepare("SELECT 1 FROM library_recovery WHERE id=?").get(documentId(scope, draft.slot, number))
      )
        number++;
      last = newVolume(b, scope, draft, label, number);
      if (!volumes.length) last.meta.title = draft.title;
      volumes.push(last);
    }
    last.parts.push(next);
    owners.set(next.id, last);
  }
  for (const vol of volumes) {
    vol.parts = simplify(vol.parts, proof);
    markPastRoles(vol.parts, facts, iso(now));
    vol.head.priority = Math.max(vol.head.priority, draft.priority);
    save(journal, vol, now);
  }
  return omitted;
}

// Validate the persisted paragraph and its reverse link before releasing this
// savepoint. An owner's explicit deletion is the only intentional omission.
function checkSavedFacts(
  db: CoreDatabase,
  scope: string,
  grant: Grant,
  unit: WriteUnit,
  omitted: Set<string>
) {
  const required = unit.facts.map((f) => f.view.id).filter((id) => !omitted.has(id));
  if (!required.length) return;
  const ids = readableHeads(db, undefined, true, grant.generation)
    .filter((h) => h.scope === scope && h.state === "current" && unit.slots.has(h.slot))
    .map((h) => h.id);
  const indexed = db.sql
    .prepare(`SELECT DISTINCT i.ref FROM library_index i
    JOIN library_current c ON c.document=i.document AND c.anchor=i.anchor
    JOIN library_nodes n ON n.document=c.document AND n.anchor=c.anchor AND n.revision=c.revision AND n.digest=c.digest
    WHERE i.scope=? AND i.document IN (SELECT value FROM json_each(?)) AND i.ref IN (SELECT value FROM json_each(?))
    AND i.ref IN (SELECT value FROM json_each(n.data,'$.refs'))`)
    .all(scope, JSON.stringify(ids), JSON.stringify(required));
  check(indexed.length === new Set(required).size, "文档段落与引文索引不一致，请稍后继续");
}

interface Failures {
  refs: Set<string>;
  contexts: Set<string>;
  sources: Set<string>;
}
function failed(
  journal: Journal,
  grant: Grant,
  failures: Failures,
  issues: string[],
  b: Binding,
  facts: Observation[],
  docs: Entry[],
  error: unknown
) {
  journal.assert(grant, "S2");
  issues.push(formatUserFacingLoomIssue("文档未写入 · " + b.label + " · " + readableError(error)));
  for (const f of facts) {
    failures.refs.add(f.view.id);
    failures.sources.add(f.original.source);
  }
  const { db } = journal;
  for (const row of db.sql
    .prepare(`SELECT DISTINCT context FROM library_uses
    WHERE document IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(docs.map((h) => h.id)))) {
    failures.contexts.add(String(row.context));
  }
}

async function writeScope(
  journal: Journal,
  grant: Grant,
  b: Binding,
  facts: Observation[],
  scope: string,
  author: Author,
  coverageBySource: ReadonlyMap<string, LibraryCoverage[]>,
  issues: string[],
  failures: Failures
) {
  const { db } = journal;
  const now = date(grant.asOf);
  const live = new Set(facts.map((f) => f.view.id));
  const auth = db.auth;
  const authorization = authorityMap(auth.bindings);
  const prior = readableHeads(db, undefined, true).filter((h) => h.scope === scope && h.state === "current");
  const historical = libraryScopeProof(db, scope);
  const sources = materials(scope, facts);
  const ctx: LibraryContext = {
    owner: auth.selection.name,
    now,
    history: history(scope, historical, now, live, grant),
    coverageBySource,
  };
  const proof = new Map(historical.map((c) => [c.evidence.id, c]));
  for (const {
    record: { evidence: batch, ...label },
  } of sources)
    for (const evidence of batch) {
      const binding = requireItem(auth.bindings.find((s) => s.source === evidence.source));
      const item = {
        label,
        evidence,
        authority: requireItem(authorization.get(evidence.source)),
        physical: clearIdentity(binding),
      };
      proof.set(evidence.id, item);
    }
  const unchanged = grant.focus
    ? new Set(
        historical
          .filter(
            (c) =>
              !selectedForRun(grant, c.evidence.source) &&
              authorization.get(c.evidence.source) === c.authority
          )
          .map((c) => c.evidence.id)
      )
    : undefined;
  const retire = new Set(libraryRetirements(sources, ctx));
  const drafts = routeToExisting(db, composeLibrary(sources, ctx), prior, proof);
  const originals = new Map(facts.map((f) => [f.original.id, f.original]));
  const prepared: WriteUnit[] = [];
  const composed = new Map<WriteUnit, string[]>();
  const unitRetryKey = (u: WriteUnit) => key("library-unit", scope, [...u.slots].sort());
  const retryGenerations = new Map(
    db.sql
      .prepare("SELECT subject,generation FROM work WHERE stage='library_retry'")
      .all()
      .map((row) => [String(row.subject), Number(row.generation)])
  );
  const orderedUnits = writeUnits(db, scope, drafts, facts, prior)
    .map((unit, index) => ({ unit, index, retryGen: retryGenerations.get(unitRetryKey(unit)) ?? 0 }))
    .sort((x, y) => x.retryGen - y.retryGen || x.index - y.index)
    .map((entry) => entry.unit);
  const fail = (u: WriteUnit, error: unknown, inOuterTx = false) => {
    failed(
      journal,
      grant,
      failures,
      issues,
      b,
      u.facts,
      prior.filter((h) => u.slots.has(h.slot)),
      error
    );
    const rKey = unitRetryKey(u);
    if (inOuterTx) {
      db.remember("library_retry", rKey, "", true);
    } else {
      db.tx(() => {
        journal.assert(grant, "S2");
        db.remember("library_retry", rKey, "", true);
      });
    }
  };
  for (const unit of orderedUnits) {
    if (
      !unit.drafts.length &&
      !unit.facts.length &&
      (grant.focus ||
        !prior.some(
          (h) =>
            unit.slots.has(h.slot) &&
            loadParts(db, manifest(db, h)).some((p) => !p.human && (p.pattern || retire.has(p.id)))
        ))
    )
      continue;
    const guard = () => {
      journal.assert(grant, "S2");
      unit.guard();
    };
    try {
      const names: string[] = [];
      composed.set(unit, names);
      const write: Author = (name, request, verify, assertCurrent) => {
        if (JSON.parse(request.input).composition) names.push(name);
        return author(name, request, verify, assertCurrent);
      };
      await completeParagraphs(unit.drafts, b, proof, auth.bindings, write, guard, originals, (slot) => {
        const pages = prior.filter((h) => h.slot === slot);
        const hidden = new Set(
          pages.flatMap((h) =>
            db.sql
              .prepare("SELECT anchor FROM library_hidden WHERE document=?")
              .all(h.id)
              .map((r) => String(r.anchor))
          )
        );
        return {
          paragraphs: pages.flatMap((h) => loadParts(db, manifest(db, h))),
          hidden,
          retire,
          unchanged,
        };
      });
      const represented = new Set(unit.drafts.flatMap((d) => d.parts.flatMap((p) => p.refs.map(refKey))));
      for (const { view } of unit.facts) {
        const stored = requireItem(proof.get(view.id));
        check(
          represented.has(refKey({ record: stored.label.id, ref: view.id })),
          "有记忆尚未完成归纳，请稍后继续"
        );
      }
      prepared.push(unit);
    } catch (error) {
      fail(unit, error);
    }
  }

  // No model or provider runs inside the writer lock. A sqlite error or a
  // concurrent edit rolls back the entire connected group including its proofs.
  if (!prepared.length) return;
  db.tx(() => {
    journal.assert(grant, "S2");
    for (const unit of prepared) {
      db.sql.exec("SAVEPOINT library_unit");
      try {
        unit.guard();
        const verified = new Map<string, StoredClaim>();
        for (const f of unit.facts) {
          const o = db.get<StoredOriginal>(
            "SELECT data FROM originals WHERE id=? AND source=? AND active=1 AND seen=?",
            f.view.origin,
            f.view.source,
            grant.generation
          );
          check(
            o && o.version === f.view.version && o.text.slice(f.view.start, f.view.end) === f.view.quote,
            "写入前原始依据已变化"
          );
          const claim = requireItem(proof.get(f.view.id));
          bindClaim(db, scope, claim);
          verified.set(f.view.id, claim);
        }
        if (verified.size) verifyLibraryRestore(journal, grant, b, scope, verified);
        const ready = readableHeads(db, undefined, true, grant.generation).filter(
          (h) => h.scope === scope && unit.slots.has(h.slot)
        );
        const slots = new Set(unit.drafts.map((d) => d.slot));
        const omitted = new Set<string>();
        for (const draft of unit.drafts) {
          const prior = resume(db, grant, scope, draft, ready, live, proof);
          for (const ref of writeDraft(journal, b, scope, draft, prior, proof, retire, now, unit.facts))
            omitted.add(ref);
        }
        for (const h of ready)
          if (h.state === "current" && !slots.has(h.slot)) {
            const volume = loadVolume(db, h);
            const filtered = volume.parts.filter((p) => p.human || (!retire.has(p.id) && !p.pattern));
            if (filtered.length !== volume.parts.length) save(journal, { ...volume, parts: filtered }, now);
          }
        checkSavedFacts(db, scope, grant, unit, omitted);
        // A saved paragraph is its own durable cache. Keep checkpoints only for unfinished writes.
        for (const name of composed.get(unit) ?? [])
          db.run("DELETE FROM work WHERE stage='author' AND subject=?", name);
        db.run("DELETE FROM work WHERE stage='library_retry' AND subject=?", unitRetryKey(unit));
        db.sql.exec("RELEASE library_unit");
      } catch (error) {
        db.sql.exec("ROLLBACK TO library_unit; RELEASE library_unit");
        fail(unit, error, true);
      }
    }
    journal.assert(grant, "S2");
  });
}

function resolve(
  db: CoreDatabase,
  scope: string,
  f: Observation,
  permitted: string
): Observation | undefined {
  const saved = db.get<StoredClaim>(
    `SELECT c.data FROM library_claims c JOIN library_index i ON
    i.scope=c.scope AND i.ref=c.ref JOIN library_heads h ON h.id=i.document
    WHERE h.id IN (SELECT value FROM json_each(?)) AND h.state='current' AND c.scope=? AND c.ref=? AND c.origin=? LIMIT 1`,
    permitted,
    scope,
    f.view.id,
    f.original.id
  );
  if (!saved) return;
  const { label, evidence: e } = saved;
  check(
    hash(e) === hash({ ...f.view, positions: [f.view.locator] }) &&
      label.domain === f.original.domain &&
      label.group === f.claim.group &&
      label.topic === f.claim.topic &&
      label.period === f.claim.period,
    "原始证据与已存文档不一致"
  );
  const { start, end, effective, attribute, value, subject, quote } = e;
  const { group, topic, period } = label;
  return {
    ...f,
    view: { ...e, positions: f.view.positions },
    claim: {
      topic,
      group,
      period,
      start,
      end,
      effective,
      attribute,
      value,
      subject,
      quote,
      kind: e.type as Claim["kind"],
    },
  };
}

/** Reconstruct each judgment from its committed paragraphs. Keep incomplete
 * inputs for a later retry, without treating them as an absent or finished job. */
export async function persistLibrary(journal: Journal, grant: Grant, issues: string[], author: Author) {
  const { db } = journal;
  const facts = observations(db, grant.asOf, grant.focus);
  const auth = db.auth;
  const allowed = authorityMap(auth.bindings);
  const readings = journal.coverage();
  const assignment = homes(db, auth, facts);
  recoveryHomes(journal, facts, assignment);
  const active = new Set(
    facts.filter((f) => selectedForRun(grant, f.original.source)).map((f) => assignment.get(f))
  );
  const failures: Failures = { refs: new Set(), contexts: new Set(), sources: new Set() };
  const windows = new Map<string, LibraryCoverage[]>();
  for (const read of readings) {
    const scope = allowed.get(read.source);
    if (scope && !read.paused) windows.set(read.source, coverage(journal, scope, grant, read));
  }
  for (const b of auth.bindings) {
    if (
      b.localOnly ||
      auth.selection.paused?.includes(b.source) ||
      (!selectedForRun(grant, b.source) && !active.has(b.source))
    )
      continue;
    const inputs = facts.filter(
      (f) => assignment.get(f) === b.source && selectedForRun(grant, f.original.source)
    );
    const scope = requireItem(allowed.get(b.source));
    try {
      journal.assert(grant, "S2");
      await writeScope(journal, grant, b, inputs, scope, author, windows, issues, failures);
    } catch (error) {
      failed(
        journal,
        grant,
        failures,
        issues,
        b,
        inputs,
        readableHeads(db, undefined, true).filter((h) => h.scope === scope),
        error
      );
    }
  }
  const permitted = JSON.stringify(
    readableHeads(db, undefined, true, grant.generation)
      .filter((h) => h.state === "current")
      .map((h) => h.id)
  );
  const ready = facts.flatMap((f) => {
    if (failures.refs.has(f.view.id) || historicalCapture(f.original, grant.asOf)) return [];
    try {
      const resolved = resolve(db, requireItem(allowed.get(assignment.get(f)!)), f, permitted);
      return resolved ? [resolved] : [];
    } catch (error) {
      failed(
        journal,
        grant,
        failures,
        issues,
        requireItem(auth.bindings.find((b) => b.source === f.original.source)),
        [f],
        [],
        error
      );
      return [];
    }
  });
  const pending = failures.contexts;
  if (failures.refs.size) {
    for (const m of groupObservations(facts))
      if (m.facts.some((f) => failures.refs.has(f.view.id))) pending.add(m.id);
  }
  db.tx(() => {
    journal.assert(grant, "S2");
    for (const read of readings) {
      const scope = allowed.get(read.source);
      if (scope && !read.paused && selectedForRun(grant, read.source) && !failures.sources.has(read.source))
        coverage(journal, scope, grant, read, true);
    }
    if (pending.size) invalidateContexts(journal, [...pending]);
  });
  const grouped = libraryReadings(db, ready, undefined, grant.generation).filter((m) => !pending.has(m.id));
  return { grouped, pending };
}
