import { key, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Packed } from "./LibraryBackup.js";
import { normal, topicSlot } from "./LibraryClaims.js";
import { documentId, type StoredClaim } from "./LibraryStorage.js";

type Pointer = Packed["versions"][number]["parts"][number];
const pin = (p: Pointer) => p.id + ":" + p.revision;
const normalized = (s: string) => normal(s).replace(/[\s\p{P}]/gu, "");

// The citation ledger follows an edited anchor. It does not tell us if the
// author pasted a second source into that anchor. Withhold recognizable
// excerpts that belong only to a departing source, including copied titles.
function copiedText(departing: string[], remaining: string[]) {
  const known = remaining.map(normalized).join("\n");
  const spans = new Set<string>();
  for (const line of departing) {
    const value = normalized(line);
    for (let i = 0; i <= Math.max(0, value.length - 8); i++) {
      const piece = value.slice(i, i + 8);
      if (piece.length >= 3 && !known.includes(piece)) spans.add(piece);
    }
  }
  const widths = unique([...spans].map((s) => s.length));
  return (text: string) => {
    const value = normalized(text);
    for (const width of widths)
      for (let i = 0; i <= value.length - width; i++) {
        if (spans.has(value.slice(i, i + width))) return true;
      }
    return false;
  };
}

// Rebuild from independently supported nodes, never by deleting strings from
// a mixed inference. Only an already-readable page can contribute a survivor.
export function survivingEdition(
  db: CoreDatabase,
  h: Packed,
  removed: ReadonlySet<string>,
  occupied: Set<string>
) {
  if (h.members.every((m) => removed.has(m.physical))) return;
  const all = db.items<StoredClaim>(
    "SELECT data FROM library_claims WHERE scope=? AND ref IN " + "(SELECT value FROM json_each(?))",
    h.scope,
    JSON.stringify(h.references.map((r) => r.ref))
  );
  const retained = new Map(
    all
      .filter(
        (c) =>
          !removed.has(c.physical) && (!c.archiveProof || !!c.archiveProof.source || h.members.length === 1)
      )
      .map((c) => [c.evidence.id, c])
  );
  const independent = (p: Packed["nodes"][number]) => p.refs.length && p.refs.every((r) => retained.has(r));
  const mixed = all.filter((c) => removed.has(c.physical));
  const texts = (c: StoredClaim) => [c.evidence.quote, c.evidence.title, c.evidence.value, c.evidence.actor];
  const copied = copiedText(
    [...mixed.flatMap(texts), ...h.nodes.filter((p) => !independent(p)).map((p) => p.text)],
    [
      ...Array.from(retained.values()).flatMap(texts),
      ...h.nodes.filter((p) => !p.human && independent(p)).map((p) => p.text),
    ]
  );
  const nodes = h.nodes.filter((p) => independent(p) && (!p.human || !copied(p.text)));
  if (!nodes.length) return;
  const included = new Set(nodes.map(pin));
  const refs = new Set(nodes.flatMap((p) => p.refs));
  const claims = Array.from(retained.values()).filter((c) => refs.has(c.evidence.id));
  const members = h.members.filter(
    (m) => !removed.has(m.physical) && claims.some((c) => c.authority === m.authority)
  );
  const primary = members.find((m) => m.authority === h.scope) ?? members[0];
  if (!primary) return;
  const { label } = claims[0];
  const { domain, group, topic } = label;
  const origin = h.versions.at(-1)!;
  const scope = h.archived ? h.scope : primary.authority;
  const slot =
    scope === h.scope
      ? h.slot
      : origin.role === "domain"
        ? topicSlot({ scope, record: { ...label, evidence: [] } })
        : key("rehome", scope, h.slot);
  let volume = h.volume;
  const nextId = () => documentId(scope, slot, volume);
  while (occupied.has(nextId())) volume++;
  const id = nextId();
  occupied.add(id);
  const title = [group, topic].filter(Boolean).join(" · ").slice(0, 200) || "记忆文档";
  const versions = h.versions
    .map((v) => ({
      ...v,
      id,
      domain,
      group,
      topic,
      title,
      note: "清除来源后保留的独立记录",
      parts: v.parts.filter((p) => included.has(pin(p))),
    }))
    .filter((v) => v.parts.length || v.revision === origin.revision);
  // A window open before Clear cannot apply an edit against the mixed body.
  const last = versions.at(-1)!;
  versions.forEach((v, i) => {
    v.revision = origin.revision + i + 1;
  });
  const anchors = new Set([...nodes.map((p) => p.id), ...Array.from(refs, (r) => key("removed", r))]);
  const item: Packed = {
    ...h,
    id,
    scope,
    slot,
    volume,
    source: h.archived ? h.source : primary.source,
    physical: primary.physical,
    members,
    versions,
    nodes,
    references: h.references.filter((r) => refs.has(r.ref)),
    suppressed: h.suppressed.filter((p) => anchors.has(p.anchor)),
  };
  const uses =
    id !== h.id
      ? []
      : db.sql
          .prepare("SELECT * FROM library_uses WHERE document=?")
          .all(h.id)
          .filter((u) =>
            last.parts.some((p) => p.id === u.anchor && p.revision === u.revision && p.digest === u.digest)
          );
  // A local clear rebuilds the page under the remaining source. Carry only
  // existing, exact local authorship pins. Backup imports never get these.
  const promises = h.archived
    ? []
    : db.sql
        .prepare("SELECT * FROM hand_commitments WHERE document=?")
        .all(h.id)
        .filter((row) =>
          last.parts.some(
            (p) => p.id === row.anchor && p.revision === row.revision && p.digest === row.digest
          )
        );
  return { item, claims, uses, promises };
}
