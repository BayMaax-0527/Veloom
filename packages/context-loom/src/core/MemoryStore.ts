import { memoryEngine } from "./ModelScope.js";
import { z } from "zod";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import {
  authorityMap,
  check,
  date,
  hash,
  key,
  unique,
  type Authorization,
  type StoredRevision,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Matter } from "./Evidence.js";
import { readableRevision } from "./RevisionAccess.js";

export const day = 86400000;
export const entryPrefix = "memory:v1:entry:";
export const fadedPrefix = "memory:v1:faded:";
export const MAX_AUTOMATIC = 192;
export const MAX_PERSONAL = 384;
export const MAX_BYTES = 1024 * 1024;
const signature = z.string().regex(/^[a-f0-9]{32}$/);
export const noteKind = z.enum(["correction", "preference", "goal", "adopted", "sent", "success", "failure"]);
const schema = z.strictObject({
  id: signature,
  kind: z.union([noteKind, z.enum(["idea", "collaborator", "case"])]),
  text: z.string().min(1).max(240),
  matter: z.string().min(1).max(256),
  owner: signature,
  scene: signature,
  audience: signature,
  authorities: z.array(signature).min(1).max(160),
  activity: signature,
  engine: signature.optional(),
  period: z.string().max(100),
  shared: z.boolean(),
  sensitive: z.boolean(),
  createdAt: z.iso.datetime(),
  supportedAt: z.iso.datetime(),
  retiredAt: z.iso.datetime().optional(),
  // Never keep raw originals, paths or participant lists in this index.
  proposal: z.string().min(1).max(256).optional(),
  correctionPin: z
    .strictObject({
      document: z.string().regex(/^doc:[a-f0-9]{32}$/),
      anchor: signature,
      revision: z.number().int().positive(),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  slot: signature.optional(),
  proof: signature.optional(),
  content: signature.optional(),
  supporters: z.array(signature).max(8).optional(),
  sequence: z.number().int().positive(),
});

export type Entry = z.infer<typeof schema>;
type ScopeKeys = "matter" | "owner" | "scene" | "audience" | "authorities" | "activity" | "period" | "shared";
export type Scope = Pick<Entry, ScopeKeys>;
export type Scene = Scope & { facts: EvidenceView[]; newest: number; oldest: number };
type Target = Pick<CoreDocument, "id" | "domain" | "period" | "group" | "topic">;
export const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
export const ownerKey = ({ selection }: Authorization) => key(normalize(selection.name));
export const legacyOwnerKey = ({ selection }: Authorization) =>
  key(selection.name.trim(), selection.role.trim());
export function matchesOwnerKey(stored: string, auth: Authorization): boolean {
  return stored === ownerKey(auth) || stored === legacyOwnerKey(auth);
}
export const human = (item: Entry) =>
  item.kind !== "idea" && item.kind !== "collaborator" && item.kind !== "case";
export const entryKey = (v: Pick<Entry, "scene" | "id">) => entryPrefix + v.scene + ":" + v.id;

export function entries(db: CoreDatabase, scene = "") {
  const glob = entryPrefix + (scene ? scene + ":" : "") + "*";
  return db.sql
    .prepare("SELECT id,value FROM meta WHERE id GLOB ?")
    .all(glob)
    .flatMap((row) => {
      const parsed = schema.safeParse(JSON.parse(String(row.value)));
      // Corrupt local data cannot confer a capability or become model input.
      return parsed.success && row.id === entryKey(parsed.data) ? [parsed.data] : [];
    });
}

export function correctionCurrent(db: CoreDatabase, item: Entry) {
  const pin = item.correctionPin;
  return (
    !pin ||
    (pin.anchor === key("owner-correction", pin.document, item.id) &&
      !!db.sql
        .prepare(
          "SELECT 1 FROM library_current c JOIN library_heads h ON h.id=c.document WHERE h.state='current' " +
            "AND c.document=? AND c.anchor=? AND c.revision=? AND c.digest=?"
        )
        .get(pin.document, pin.anchor, pin.revision, pin.digest))
  );
}

export function writeEntry(db: CoreDatabase, item: Entry) {
  const checked = schema.parse(item);
  db.set(entryKey(checked), checked);
}

export function forgetEntry(db: CoreDatabase, item: Entry) {
  db.run("DELETE FROM meta WHERE id=?", entryKey(item));
}

export function storage(db: CoreDatabase) {
  const row = db.sql
    .prepare(
      "SELECT count(*) n,coalesce(sum(length(CAST(value AS BLOB))),0) bytes FROM meta " +
        "WHERE id GLOB 'memory:v1:*'"
    )
    .get()!;
  return { count: Number(row.n), bytes: Number(row.bytes) };
}

function activityKey(facts: EvidenceView[]) {
  const tasks = facts
    .filter((e) => e.type === "request")
    .flatMap((e) => {
      const parts: string[] = [];
      if (/回复|答复|回函|回邮/.test(e.quote)) parts.push("reply");
      if (/审阅|复核|审批|签发|审查/.test(e.quote)) parts.push("review");
      if (/调整|修订|修改|更改/.test(e.quote)) parts.push("edit");
      if (/提交|上报|上传|交付/.test(e.quote)) parts.push("submit");
      return parts.length ? parts : ["other"];
    });
  return key(unique(tasks).sort());
}

function describe(
  auth: Authorization,
  target: Target,
  facts: EvidenceView[],
  history: string[] = []
): Scene | undefined {
  if (!facts.length || !target.topic.trim()) return;
  const owner = ownerKey(auth);
  const allowed = authorityMap(auth.bindings);
  const sources = unique(facts.map((f) => f.source));
  const bindings = auth.bindings.filter((b) => sources.includes(b.source));
  if (bindings.length !== sources.length || bindings.some((b) => b.domain !== target.domain)) return;
  const authorities = unique([...history, ...sources.map((s) => allowed.get(s)!)]).sort();
  if (!authorities.length || authorities.length > 160) return;
  const scene = key(owner, target.domain, normalize(target.group), normalize(target.topic));
  const channels = new Map(bindings.map((b) => [b.source, b.category]));
  const actors = facts
    .filter((f) => !["workspace", "capture", "sent"].includes(channels.get(f.source)!))
    .map((f) => key(allowed.get(f.source), f.actor.trim().toLowerCase()));
  const audience = key(unique(actors).sort());
  // A sender-only record cannot establish the recipient of a different thread.
  const missingAudience =
    bindings.some(
      (b) =>
        b.category === "sent" &&
        !bindings.some((peer) => peer.category === "mail" && peer.account === b.account)
    ) || facts.some((f) => channels.get(f.source) === "mail" && !f.actor.trim());
  const shared =
    !!auth.selection.name.trim() &&
    !!target.period.trim() &&
    !!target.group.trim() &&
    normalize(target.topic).length >= 2 &&
    !missingAudience;
  const times = facts.map((f) => date(f.when));
  return {
    owner,
    scene,
    authorities,
    audience,
    activity: activityKey(facts),
    matter: target.id,
    period: target.period,
    facts,
    shared,
    newest: Math.max(...times),
    oldest: Math.min(...times),
  };
}

export function matterScene(db: CoreDatabase, matter: Matter, at: string) {
  const first = matter.facts[0]?.original;
  if (!first) return;
  const deadline = date(at);
  const auth = db.auth;
  const paused = (auth.selection as { paused?: string[] }).paused;
  if (
    !matter.facts.every(
      ({ original: o, view }) =>
        !paused?.includes(o.source) &&
        date(o.when) <= deadline &&
        date(o.collected) <= deadline &&
        view.source === o.source &&
        view.origin === o.id &&
        view.version === o.version &&
        view.when === o.when &&
        o.domain === first.domain &&
        auth.bindings.some(
          (b) =>
            b.source === o.source &&
            b.account === o.account &&
            b.category === o.category &&
            b.domain === o.domain &&
            !("localOnly" in b && b.localOnly)
        )
    )
  )
    return;
  return describe(
    auth,
    { ...matter, domain: first.domain },
    matter.facts.map((f) => f.view)
  );
}

export function headFor(db: CoreDatabase, id: string) {
  const row = db.sql
    .prepare(
      "SELECT m.state,m.data AS doc,v.data AS head FROM matters m JOIN revisions v ON " +
        "m.id=v.matter AND m.revision=v.revision WHERE m.id=? AND m.state!='restricted'"
    )
    .get(id);
  if (!row) return;
  const doc: CoreDocument = JSON.parse(String(row.doc));
  const head: StoredRevision = JSON.parse(String(row.head));
  if (head.id !== id || doc.id !== id || doc.revision !== head.revision || !readableRevision(db)(head))
    return;
  const scene = describe(db.auth, doc, doc.evidence, head.authorities);
  if (!scene) return;
  return { doc, head, scene, state: String(row.state) };
}

export function scopeOf({
  owner,
  scene,
  authorities,
  audience,
  matter,
  period,
  shared,
  activity,
}: Scene): Scope {
  return { owner, scene, authorities, audience, matter, period, shared, activity };
}

/** Stored history may never expand the source set of a subsequent inference. Every authority here is
 * already part of the new document's own facts, so existing revision withdrawal applies transitively. */
export function sameScope(item: Entry, target: Scene) {
  return (
    target.scene === item.scene &&
    target.owner === item.owner &&
    target.audience === item.audience &&
    item.authorities.every((a) => target.authorities.includes(a))
  );
}

function periodRange(period: string): [number, number] | undefined {
  const s = normalize(period);
  const match = s.match(/^(\d{4})(?:年|[-/])?(.*)$/);
  if (!match) return;
  const start = Number(match[1]) * 12;
  const tail = match[2].replace(/^第/, "");
  if (!tail || tail === "度") return [start, start + 11];
  const quarter = tail.match(/^(?:q([1-4])|([一二三四1-4])季度?)$/);
  if (quarter) {
    const q = quarter[1] ?? quarter[2];
    const n = Number(q) || "一二三四".indexOf(q) + 1;
    return [start + (n - 1) * 3, start + n * 3 - 1];
  }
  if (/^[上下]半年$/.test(tail)) return tail[0] === "上" ? [start, start + 5] : [start + 6, start + 11];
  const month = tail.match(/^(0?[1-9]|1[012])月?$/);
  if (month) return [start + Number(month[1]) - 1, start + Number(month[1]) - 1];
}

/** A period of uncertain ordering only inherits a method if its very first evidence came after
 * the earlier lesson. An older archive read today cannot learn from next quarter. */
export function precedes(item: Entry, target: Scene) {
  if (
    item.matter === target.matter ||
    !target.shared ||
    !item.shared ||
    item.authorities.length !== target.authorities.length ||
    normalize(item.period) === normalize(target.period)
  )
    return false;
  if (["preference", "success", "failure", "case"].includes(item.kind) && item.activity !== target.activity)
    return false;
  const from = periodRange(item.period),
    to = periodRange(target.period);
  return from && to ? from[1] < to[0] : date(item.supportedAt) < target.oldest;
}

export function allowedEntries(db: CoreDatabase, target: Scene, at: number) {
  const auth = db.auth;
  return entries(db, target.scene).filter(
    (item) =>
      (human(item) || item.engine === memoryEngine(auth, item.authorities)) &&
      sameScope(item, target) &&
      (!item.retiredAt || date(item.retiredAt) > at) &&
      date(item.createdAt) <= at &&
      date(item.supportedAt) <= at &&
      (item.matter === target.matter || precedes(item, target))
  );
}

export function compareLatest(a: Entry, b: Entry) {
  return date(b.supportedAt) - date(a.supportedAt) || b.sequence - a.sequence || a.id.localeCompare(b.id);
}

export function sameSources(a: Entry, b: Entry) {
  return (
    a.owner === b.owner &&
    a.audience === b.audience &&
    a.scene === b.scene &&
    hash(a.authorities) === hash(b.authorities)
  );
}

export function protectedIds(db: CoreDatabase) {
  return new Set(
    db.sql
      .prepare(
        "SELECT DISTINCT json_extract(value,'$.item.id') AS matter FROM meta " +
          "WHERE id GLOB 'delivery:*' OR id GLOB 'deliveryTrail:*'"
      )
      .all()
      .flatMap((r) => (typeof r.matter === "string" ? [r.matter] : []))
  );
}

export function assertCapacity(db: CoreDatabase) {
  check(
    storage(db).bytes <= MAX_BYTES && entries(db).filter(human).length <= MAX_PERSONAL,
    "脉络的长期记忆已满，请先撤销不再适用的记录。现有记录未改变"
  );
}
