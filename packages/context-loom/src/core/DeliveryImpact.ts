import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryImpact, DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import {
  hash,
  key,
  originalKey,
  requireItem,
  unique,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import { deliverySelection, ticketId, type DeliveryMaterial } from "./DeliveryMaterial.js";
import { percentageResult } from "../../../shared/src/DeliveryComputation.js";
import { followupReceipt } from "./DeliveryAmendment.js";
import { uncertain } from "./FactStatus.js";
import type { Journal } from "./Journal.js";
import { readableRevision } from "./RevisionAccess.js";
import { checkedSource } from "./SourceVerification.js";
import { windowState } from "./WindowAging.js";

type Use = {
  ref: string;
  origin: string;
  object: string;
  field: string;
  value: string;
  explicit: boolean;
  rate?: string;
  derivedOnly?: true;
};
type Index = {
  refs: string[];
  known: string[];
  uses: Use[];
  version: string;
  sent?: string;
  at?: number;
  attachment?: true;
};
export type DeliveryBasis = { index: Index; digest: string };
type Attempt = Pick<DeliveryReceipt, "ticket" | "item" | "status" | "kind" | "proof"> &
  Pick<DeliveryMaterial, "output" | "seal" | "source" | "origin" | "destination" | "action"> & {
    route: string;
    nonce?: string;
    submitted?: boolean;
    basis?: DeliveryBasis;
  };

const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/\s+/g, "");
const metric = (e: EvidenceView) =>
  normalize(e.attribute).replace(
    /^(?:原有|原先|原|目前|当前|最新|结算时|(?:更正|修正|调整|变动|变化|变更|纠正)[前后])/,
    ""
  );
const field = (e: EvidenceView) => key(normalize(e.subject), metric(e));
const object = (e: EvidenceView, name: string) => key(e.source, e.locator, name);
const digest = (e: Attempt, index: Index) =>
  hash(
    "delivery-basis-1",
    e.ticket,
    e.nonce,
    e.item,
    e.kind,
    e.output,
    e.seal,
    e.source,
    e.origin,
    e.destination,
    e.action,
    e.route,
    index
  );

// The copy may have been edited by the user. Neither the source's presence in the
// prompt nor a matching number elsewhere in the text establishes use of the fact.
function adoption(f: EvidenceView, clauses: string[]) {
  if (["request", "open", "idea"].includes(f.type)) return;
  const value = normalize(f.value),
    name = metric(f);
  if (value.length < 2 || name.length < 2) return;
  let possible = false;
  for (const part of clauses) {
    // An explicit correction adopts its right-hand value. The superseded
    // number on the left has never been evidence of a mistaken second send.
    if (
      f.type === "correction" &&
      normalize(f.quote).includes(name) &&
      (!f.subject || part.includes(normalize(f.subject)))
    ) {
      const split = part.split(/(?:应)?(?:更正|修正|纠正)为/);
      const lhs = split[0].replace(/-?\d+(?:\.\d+)?[万亿千]?元$/, "");
      if (split.length === 2 && split[1] === value && lhs.replace(/^(?:本次|本期|原|原先)/, "") === name)
        return true;
    }
    const pos = part.indexOf(value);
    if (pos < 0 || /(?:并非|不是|有误|错误|误报|不采用|不按|不再|作废|应改为|更正为|纠正为)/.test(part))
      continue;
    const left = part.slice(0, pos),
      right = part.slice(pos + value.length);
    if ((/^\d/.test(value) && /[\d.+-]$/.test(left)) || (/\d$/.test(value) && /^[\d.]/.test(right))) continue;
    const label = left
      .slice(-name.length - 24)
      .replace(/(?:实际|合计|总计|确认为|按照|本期|为|是|共|计|按|约|:|=)+$/, "");
    const named = label.endsWith(name) && normalize(f.quote).includes(name);
    const context = label.slice(0, -name.length);
    const bare =
      /^(?:按|合计|确认|共|本次|本批|本期|为|是|回复|同意|上报|:)*$/.test(left) &&
      /^(?:上报|提交|计算|办理|确认|计入)*$/.test(right);
    if (!named && !bare) continue;
    if (
      named &&
      (!f.subject || part.includes(normalize(f.subject))) &&
      (/^(?:本次|本批|本期|确认|结算|按|[#*_])*$/.test(context) || normalize(f.quote).includes(label)) &&
      !/原值|原来|原先|原本|此前|之前|当时|上期|历史|可能|待核|待定|预计|如果|是否|草案|上季度|去年|吗|\?/.test(
        part
      ) &&
      !/^(?:次|\/|每)/.test(right) &&
      !/\d/.test(right) &&
      pos === part.lastIndexOf(value)
    )
      return true;
    possible = true;
  }
  return possible ? false : undefined;
}

// Search only judgments with an existing dependency on the exact signed
// original. Reusing the same number, project title or file name is insufficient.
function linkedDocuments(journal: Journal, owner: CoreDocument, uses: Use[]) {
  if (!owner.group || !owner.period || !uses.length) return [];
  const ids = unique(uses.map((u) => u.origin));
  return journal.db
    .items<CoreDocument>(
      `SELECT m.data FROM matters m WHERE m.id!=? AND m.state='current'
    AND m.basis!='' AND m.id IN (SELECT matter FROM dependencies WHERE origin IN (SELECT value FROM json_each(?)))
    AND json_valid(m.data) AND json_extract(m.data,'$.id')=m.id AND json_extract(m.data,'$.revision')=m.revision
    ORDER BY m.id LIMIT 64`,
      owner.id,
      JSON.stringify(ids)
    )
    .filter(
      (d) =>
        d.domain === owner.domain &&
        d.period === owner.period &&
        d.group === owner.group &&
        d.status === "current" &&
        !d.pendingStage &&
        d.evidence.some((f) => uses.some((u) => u.ref === f.id && u.origin === f.origin))
    );
}

function derivedUse(f: EvidenceView, facts: EvidenceView[], clauses: string[]) {
  if (["request", "open", "idea"].includes(f.type)) return;
  const candidates = facts.flatMap((rate) => {
    const derived = percentageResult(f, rate);
    if (!derived || (rate.subject && f.subject && rate.subject !== f.subject)) return [];
    return [{ rate, derived }];
  });
  if (candidates.length !== 1) return;
  const [{ rate, derived }] = candidates;
  return adoption({ ...rate, value: derived.value, attribute: derived.label }, clauses) === true
    ? rate.id
    : undefined;
}

/** Called immediately after the seal check in the permit transaction. Fact IDs bind
 * source identity, version, offsets and value. Do not retain text or extend original
 * lifetimes. Only the replacement span of a formatting operation was actually signed. */
export function captureDeliveryBasis(
  journal: Journal,
  e: Attempt,
  m: DeliveryMaterial
): DeliveryBasis | undefined {
  const { db } = journal;
  const { id, revision, proposal } = m.item;
  // The writer has just matched the current proposal to the original approval seal.
  // Keep the receipt at the signed revision even if another draft has since changed.
  const doc = requireItem(
    db.get<CoreDocument>(
      "SELECT data FROM matters WHERE id=? AND revision>=? AND state='current'",
      id,
      revision
    )
  );
  const refs = unique(requireItem(doc.proposals.find((p) => p.id === proposal)).refs);
  if (refs.length > 102 || refs.some((ref) => !/^[a-f0-9]{32}$/.test(ref))) return;
  const selected = new Set(refs);
  const clauses = normalize((m.patch?.after ?? m.body).replace(/[\n\r]/g, ";")).split(/[,。;、!]|(?<=\?)/);
  const facts = doc.evidence.filter((f) => selected.has(f.id));
  const uses: Use[] = facts.flatMap((f) => {
    const explicit = adoption(f, clauses);
    const rate = derivedUse(f, facts, clauses);
    const target = m.refs.find(
      (r) => r.source === f.source && r.locator === f.locator && r.version === f.version
    );
    return !target || (explicit === undefined && !rate)
      ? []
      : [
          {
            ref: f.id,
            origin: f.origin,
            object: object(f, target.object),
            field: field(f),
            value: key(normalize(f.value)),
            explicit: !!rate || !!explicit,
            ...(rate ? { rate, ...(explicit !== true ? { derivedOnly: true as const } : {}) } : {}),
          },
        ];
  });
  // Prevent a later note or a reordered analysis from announcing a transition
  // that was already known at signing. A large, ambiguous scope has no diagnosis.
  const fields = new Set(uses.map((u) => u.field));
  const linked = linkedDocuments(journal, doc, uses);
  const known = fields.size
    ? unique(
        [doc, ...linked].flatMap((d) => d.evidence.filter((f) => fields.has(field(f))).map((f) => f.origin))
      )
    : [];
  if (known.length > 128 || known.some((id) => !/^[a-f0-9]{32}$/.test(id))) return;
  const version = requireItem(
    db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", id, revision)
  );
  const index: Index = {
    refs,
    known,
    uses,
    version: hash(version),
    sent: m.mail && key(m.mail.sentSource),
    at: journal.now(),
  };
  // The current transport seals text only. A mention in a reply never proves
  // that an attachment existed, let alone which version was delivered.
  if (m.mail && /(?:详见|查看|查收|见|随附).{0,8}附件|附件.{0,8}(?:为准|已附|含有|可查)/.test(m.body))
    index.attachment = true;
  return { index, digest: digest(e, index) };
}

/** One cache per read transaction, never across policy changes. No model, network,
 * workspace lookup, journal write or delivery retry is reachable from this projection. */
export function deliveryImpacts(journal: Journal, receipts: Attempt[] = []) {
  const { db } = journal;
  const auth = db.auth;
  const bindings = new Map(auth.bindings.map((b) => [b.source, b]));
  const readable = readableRevision(db);
  const reads = new Map<string, ReturnType<typeof checkedSource>>();
  const version = db.sql.prepare(
    "SELECT data FROM revisions WHERE matter=? AND revision=? AND json_valid(data)"
  );
  const revision = (id: string, n: number) => {
    const row = version.get(id, n);
    if (!row) return;
    const v: StoredRevision = JSON.parse(String(row.data));
    if (
      v.id === id &&
      v.revision === n &&
      Array.isArray(v.sources) &&
      Array.isArray(v.authorities) &&
      readable(v) &&
      !v.sources.some((s) => auth.selection.paused?.includes(s))
    )
      return v;
  };
  const head = db.sql.prepare(
    "SELECT data,revision FROM matters WHERE id=? AND revision>=? AND state='current' " +
      "AND json_valid(data) AND basis!=''"
  );
  const source = db.sql.prepare(
    "SELECT o.data,o.identity,o.object FROM originals o JOIN dependencies d ON d.origin=o.id " +
      "WHERE d.matter=? AND o.id=? AND o.source=? AND o.version=? AND o.active=1 AND o.seen=? AND json_valid(o.data)"
  );
  function verified(
    doc: CoreDocument,
    v: StoredRevision,
    f: EvidenceView,
    expectedObject?: string,
    patch?: Attempt
  ) {
    const b = bindings.get(f.source);
    if (!b || b.localOnly || b.domain !== doc.domain || !v.sources.includes(f.source)) return false;
    if (!reads.has(f.source)) reads.set(f.source, checkedSource(journal, auth.revision, b));
    const read = reads.get(f.source);
    if (!read || !(read.from <= Date.parse(f.when) && Date.parse(f.when) <= read.until)) return false;
    const row = source.get(doc.id, f.origin, f.source, f.version, read.generation);
    if (!row) return false;
    const o: StoredOriginal = JSON.parse(String(row.data));
    if (expectedObject && object(f, o.object) !== expectedObject) return false;
    if (
      patch &&
      hash(o.source, o.object) === patch.destination &&
      hash("file-result", o.text) === patch.output
    )
      return false;
    return (
      o.id === f.origin &&
      o.source === f.source &&
      o.category === b.category &&
      o.account === b.account &&
      o.domain === doc.domain &&
      o.object === row.object &&
      o.version === f.version &&
      o.locator === f.locator &&
      o.id === key(b.source, b.fingerprint, o.object, o.version) &&
      originalKey(o) === row.identity &&
      f.id === key(row.identity, f.start, f.end, f.subject, f.value, f.attribute) &&
      o.when === f.when &&
      o.title === f.title &&
      o.actor === f.actor &&
      f.quote &&
      f.quote.includes(f.value) &&
      o.text.slice(f.start, f.end) === f.quote
    );
  }
  const later = new Map<string, Attempt[]>();
  for (const r of receipts) {
    const list = later.get(r.destination) ?? [];
    list.push(r);
    later.set(r.destination, list);
  }
  function verifiedFollowup(item: Attempt) {
    const basis = item.basis;
    if (
      !basis?.index.uses.length ||
      !ticketId.safeParse(item.ticket).success ||
      !ticketId.safeParse(item.nonce).success ||
      !deliverySelection.safeParse(item.item).success ||
      basis.digest !== digest(item, basis.index)
    )
      return false;
    const signed = revision(item.item.id, item.item.revision);
    return (
      !!signed &&
      signed.sources.includes(item.source) &&
      hash(signed) === basis.index.version &&
      (item.status !== "verified" || item.proof === hash("checked", item.ticket, item.output, item.route))
    );
  }
  return (e: Attempt): DeliveryImpact | undefined => {
    if (
      !e.basis?.index?.uses?.length ||
      !e.submitted ||
      !ticketId.safeParse(e.ticket).success ||
      !ticketId.safeParse(e.nonce).success ||
      !deliverySelection.safeParse(e.item).success ||
      !(
        (e.status === "accepted" && e.kind === "draft") ||
        (e.status === "verified" && e.proof === hash("checked", e.ticket, e.output, e.route))
      )
    )
      return;
    const { id, revision: n } = e.item;
    const row = head.get(id, n);
    if (!row) return;
    const doc: CoreDocument = JSON.parse(String(row.data));
    if (
      doc.id !== id ||
      doc.revision !== row.revision ||
      doc.status !== "current" ||
      doc.pendingStage ||
      windowState(doc, journal.now()) !== "current"
    )
      return;
    const { index } = e.basis;
    if (e.basis.digest !== digest(e, index)) return;
    const signed = revision(id, n),
      current = revision(id, doc.revision);
    if (!signed || !current || !signed.sources.includes(e.source) || hash(signed) !== index.version) return;
    const sender = bindings.get(e.source);
    if (!sender || sender.domain !== doc.domain) return;
    if (
      e.kind === "draft" &&
      !auth.bindings.some(
        (b) =>
          b.category === "sent" &&
          b.domain === sender.domain &&
          b.fingerprint === sender.fingerprint &&
          b.account === sender.account &&
          key(b.source) === index.sent &&
          !auth.selection.paused?.includes(b.source)
      )
    )
      return;
    const patch = e.kind === "patch" ? e : undefined;
    const known = new Set(index.known);
    const items: DeliveryImpact["items"] = [];
    const facts = new Map(doc.evidence.map((f) => [f.id, f]));
    const uses = new Map(index.uses.filter((u) => index.refs.includes(u.ref)).map((u) => [u.ref, u]));
    const contexts = index.at ? [doc, ...linkedDocuments(journal, doc, index.uses)] : [doc];
    for (const target of contexts) {
      if ((target === doc && n === doc.revision) || windowState(target, journal.now()) !== "current")
        continue;
      const v = target === doc ? current : revision(target.id, target.revision);
      if (!v) continue;
      const transitions = target.links.filter((l) =>
        ["correction", "revision", "conflict"].includes(l.relation)
      );
      for (const link of transitions) {
        const { relation } = link;
        const use = uses.get(link.left);
        const a = facts.get(link.left),
          b = target.evidence.find((f) => f.id === link.right);
        const anchor = target.evidence.find((f) => f.id === link.left);
        if (
          !use ||
          !a ||
          !anchor ||
          !b ||
          known.has(b.origin) ||
          use.origin !== a.origin ||
          !signed.sources.includes(a.source) ||
          field(a) !== use.field ||
          field(b) !== use.field ||
          use.value !== key(normalize(a.value)) ||
          use.value === key(normalize(b.value)) ||
          !verified(doc, current, a, use.object) ||
          !verified(target, v, anchor, use.object) ||
          !verified(target, v, b, undefined, patch)
        )
          continue;
        if (items.some((i) => i.before === a.id && i.after === b.id)) continue;
        const rate = use.rate && facts.get(use.rate);
        const supported =
          rate &&
          index.refs.includes(rate.id) &&
          signed.sources.includes(rate.source) &&
          verified(doc, current, rate) &&
          percentageResult(a, rate) &&
          percentageResult(b, rate);
        if (use.derivedOnly && !supported) continue;
        const disputed = transitions.some(
          (other) =>
            other !== link &&
            (other.left === a.id ||
              (other.relation === "conflict" &&
                [a.id, b.id].some((id) => other.left === id || other.right === id)))
        );
        const confirmed =
          use.explicit &&
          !disputed &&
          !b.effective &&
          !uncertain.test(b.quote) &&
          ((relation === "correction" &&
            b.type === "correction" &&
            /更正|纠正|有误|重复统计|漏报|误报/.test(b.quote)) ||
            (relation === "revision" && b.type === "change"));
        const remedy =
          confirmed && relation === "correction"
            ? followupReceipt(
                e,
                later.get(e.destination) ?? [],
                b.id,
                use.rate,
                !use.derivedOnly,
                verifiedFollowup
              )
            : undefined;
        items.push({
          before: a.id,
          after: b.id,
          relation: confirmed ? relation : "uncertain",
          ...(target === doc ? {} : { context: { id: target.id, revision: target.revision } }),
          ...(supported ? { rate: use.rate, ...(use.derivedOnly ? { derivedOnly: true } : {}) } : {}),
          ...(remedy ? { remedy } : {}),
        });
      }
    }
    for (const item of items) {
      if (items.some((other) => other.before === item.before && other.after !== item.after)) {
        item.relation = "uncertain";
        delete item.remedy;
      }
    }
    // An in-place replacement may have retired the old original. The same authorized
    // object and precise field are a reason to compare, never proof of an old error.
    for (const use of uses.values()) {
      if (facts.has(use.ref)) continue;
      const next = doc.evidence.filter(
        (f) => !known.has(f.origin) && field(f) === use.field && verified(doc, current, f, use.object, patch)
      );
      if (next.length !== 1) continue;
      const [f] = next;
      if (key(normalize(f.value)) === use.value || items.some((i) => i.after === f.id)) continue;
      items.push({ after: f.id, relation: "uncertain" });
    }
    if (items.length)
      return { revision: doc.revision, items, ...(index.attachment ? { attachment: "unverified" } : {}) };
  };
}
