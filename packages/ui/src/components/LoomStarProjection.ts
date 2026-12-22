import { t } from "@veloom/shared/I18n.js";
import type {
  CoreDocument,
  DocumentReference,
  EvidenceView,
  LibraryDocument,
  LibraryObservation,
} from "../../../shared/src/LoomCoreTypes.js";
import type { LoomStarMapEdge, LoomStarMapNode } from "../../../shared/src/LoomTypes.js";
import { observationsByParagraph } from "./LoomObservationLinks.js";
import { privateText as sensitive, paragraphTarget } from "../../../shared/src/LibraryAccess.js";
import { memoryExcerpt } from "./CoreOverview.js";
import { isOutput, statusLabel, targetFor, type Adoption, type LoomCatalog } from "./LoomCatalog.js";

export interface StarNode extends LoomStarMapNode {
  kind: "document" | "paragraph" | "evidence" | "matter" | "task" | "draft" | "plan" | "observation";
  openId: string;
  anchor?: string;
  focusId?: string;
  masked: boolean;
}

const limit = 80;
const styles = {
  document: ["doc", "doc", "planet", "lc.document"],
  paragraph: ["doc_anchor", "experience", "planet", "lc.star.kind.paragraph"],
  evidence: ["evidence", "evidence", "satellite", "lc.original"],
  matter: ["inference", "inference", "star", "lc.matter"],
  task: ["action", "decision", "core", "nav.todo"],
  draft: ["action", "output", "star", "lc.draft"],
  plan: ["action", "plan", "star", "lc.plan"],
  observation: ["inference", "conflict", "star", "lc.star.kind.riskClue"],
} as const;

type Star = Pick<StarNode, "kind" | "id" | "openId" | "anchor" | "masked" | "label" | "status"> &
  Partial<Pick<StarNode, "entityId" | "summary" | "docId" | "docTemperature" | "docRole">>;
type EdgeKind = NonNullable<LoomStarMapEdge["edgeKind"]>;
type Use = { part: Part; relation: string; edgeKind: EdgeKind };
/** An original is drawn once, but a different paragraph can cite another range in it. */
type StarEdge = LoomStarMapEdge & { passages?: string[] };
type Part = { id: string; entry: Adoption; proofs: Map<string, EvidenceView[]> };
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const key = (...parts: string[]) => JSON.stringify(parts);

function star(data: Star): StarNode {
  const [entityKind, group, effectiveTier, kindNameKey] = styles[data.kind];
  const kindName = t(kindNameKey);
  const label = data.masked ? t("lc.star.maskedLabel", { kind: kindName }) : data.label.trim() || kindName;
  return {
    ...data,
    entityId: data.entityId ?? data.id,
    focusId: data.id,
    group,
    effectiveTier,
    entityKind,
    label,
    shortLabel: memoryExcerpt(label, 14),
    summary: data.masked ? t("lc.star.maskedSummary") : memoryExcerpt(data.summary ?? "", 140),
  };
}

function index<K, T>(map: Map<K, T[]>, k: K, value: T) {
  const items = map.get(k) ?? [];
  items.push(value);
  map.set(k, items);
}

/** The catalog has already applied source visibility and rejected ambiguous document IDs.
 * Keep all navigation handles local and opaque. Original paths and text are not graph data. */
function readings(catalog: LoomCatalog) {
  const documents = [...catalog.library.values()].filter(
    (doc) => positive(doc.revision) && ["current", "history", "pending"].includes(doc.status)
  );
  const privateDocs = catalog.privateDocs;
  const parts = new Map<string, Part>();
  const byDoc = new Map<string, Part[]>();
  const byProof = new Map<string, Part[]>();
  for (const doc of documents) {
    const facts = new Map<string, EvidenceView | undefined>();
    for (const e of doc.evidence) {
      facts.set(e.id, facts.has(e.id) || !e.source || !e.id || !e.version ? undefined : e);
    }
    const origins = new Map<string, string>();
    for (const p of doc.paragraphs) {
      const id = targetFor(doc.id, p);
      const entry = catalog.paragraphs.get(id);
      if (
        !entry ||
        entry.doc !== doc ||
        entry.paragraph !== p ||
        !positive(p.revision) ||
        !/^[a-f0-9]{32}$/.test(p.id) ||
        !/^[a-f0-9]{64}$/.test(p.digest) ||
        !p.text.trim() ||
        (!p.human && !p.refs.length) ||
        p.refs.some((r) => !facts.get(r))
      )
        continue;
      const proofs = new Map<string, EvidenceView[]>();
      for (const ref of p.refs) {
        const e = facts.get(ref)!;
        // One original, possibly quoted by several paragraphs. A paragraph's jump still
        // opens the exact passage it cites, not another passage from that original.
        const origin = key(e.source, e.origin || e.id, e.version);
        const proof = origins.get(origin) ?? key("evidence", doc.id, e.id);
        origins.set(origin, proof);
        const passages = proofs.get(proof) ?? [];
        if (!passages.some((p) => p.start === e.start && p.end === e.end && p.quote === e.quote))
          passages.push(e);
        proofs.set(proof, passages);
      }
      const part = { id, entry, proofs };
      parts.set(id, part);
      index(byDoc, doc.id, part);
      for (const proof of proofs.keys()) index(byProof, proof, part);
    }
  }
  // A missing dependency invalidates the link as a whole. No partial display of a
  // conclusion after losing its counterexample, changing domain or editing an anchor.
  function resolve(refs: DocumentReference[] | undefined, domain: CoreDocument["domain"], history = false) {
    const result = new Set<Part>();
    for (const ref of refs ?? []) {
      const part = parts.get(paragraphTarget(ref));
      if (
        !part ||
        part.entry !== catalog.lookup(ref, domain) ||
        (!ref.refs.length && !part.entry.paragraph.human) ||
        (part.entry.doc.status !== "current" && !(history && part.entry.doc.status === "history"))
      )
        return;
      result.add(part);
    }
    return [...result];
  }
  return { documents, privateDocs, parts, byDoc, byProof, resolve };
}

type Readings = ReturnType<typeof readings>;

function relationships(catalog: LoomCatalog, source: Readings) {
  const { privateDocs, documents, resolve } = source;
  const nodes = new Map<string, StarNode>();
  const uses = new Map<string, Use[]>();
  const owners = new Map<string, string>();
  const outputs = new Map<string, string[]>();
  const lanes = new Map<string, string[]>();
  const duties = new Map<string, string[]>();
  const contexts = new Map<string, string[]>();
  const contextParts = new Map<string, Part[]>();
  const aliases = new Map<string, string | null>();
  const weights = new Map<string, number>();
  const confidential = (parts: Part[]) => parts.some((p) => privateDocs.has(p.entry.doc.id));
  const taskIds = new Map<string, string>();
  const privateContexts = new Set<string>();

  function alias(token: string | undefined, id: string) {
    if (token) aliases.set(token, aliases.has(token) && aliases.get(token) !== id ? null : id);
  }
  function add(data: Star, rank: number) {
    nodes.set(data.id, star(data));
    weights.set(data.id, rank);
  }
  function cite(id: string, parts: Part[], relation: string, edgeKind: EdgeKind = "informs") {
    for (const part of parts) index(uses, id, { part, relation, edgeKind });
  }

  for (const doc of documents) {
    const archived = doc.status === "history";
    const masked = privateDocs.has(doc.id);
    add(
      {
        kind: "document",
        id: doc.id,
        openId: doc.id,
        docId: doc.id,
        masked,
        label: doc.title,
        summary: masked ? "" : doc.body,
        docRole: doc.role,
        status: archived
          ? t("lc.history")
          : doc.status === "pending"
            ? t("lc.star.pendingCheck")
            : t("lc.star.docVersion", { revision: doc.revision }),
        docTemperature: archived ? "cold" : "warm",
      },
      archived ? 9 : 6
    );
  }
  for (const context of catalog.contexts.values()) {
    const basis = resolve(context.documentRefs, context.domain, true);
    if (!basis || confidential(basis) || catalog.privateContext(context)) {
      privateContexts.add(context.id);
    }
  }
  const priority = { critical: 0, high: 1, normal: 3 };
  const outputLabel: Record<string, string> = {
    draft: t("lc.star.out.draft"),
    document: t("lc.star.out.document"),
    patch: t("lc.star.out.patch"),
    plan: t("lc.plan"),
  };
  for (const task of catalog.tasks.values()) {
    const { item, primary, context } = task;
    const associated = resolve(context.documentRefs, context.domain);
    const basis = resolve(primary.documentRefs, context.domain);
    if (!associated || !basis || context.status !== "current" || !positive(context.revision)) continue;
    const prepared = task.proposals.flatMap((p) => {
      if (!isOutput(p) || p.state !== "preview" || !p.body.trim()) return [];
      const refs = resolve(p.documentRefs, context.domain);
      return refs ? [{ p, refs }] : [];
    });
    if (!basis.length && !prepared.some((row) => row.refs.length)) continue;
    const masked =
      privateContexts.has(context.id) ||
      catalog.privateTask(task) ||
      confidential(basis) ||
      prepared.some(({ refs }) => confidential(refs));
    const id = key("task", context.id, item.actionId);
    const rank = priority[primary.priority];
    add(
      {
        kind: "task",
        id,
        entityId: item.actionId,
        openId: context.id,
        anchor: primary.id,
        masked,
        label: item.title,
        status:
          primary.kind === "decision"
            ? t("lc.star.status.decision")
            : ([t("lc.star.status.urgentTodo"), t("lc.star.status.highTodo")][rank] ?? t("nav.todo")),
      },
      rank
    );
    taskIds.set(item.actionId, id);
    alias(item.actionId, id);
    alias(primary.taskId, id);
    index(contexts, context.id, id);
    cite(id, basis, t("lc.star.rel.adopted"));
    for (const { p, refs } of prepared) {
      const own = key("output", context.id, p.id);
      const status = outputLabel[p.kind];
      add(
        {
          id: own,
          entityId: p.id,
          kind: p.kind === "plan" ? "plan" : "draft",
          openId: context.id,
          anchor: p.id,
          masked,
          status,
          label: p.title === item.title ? status + " · " + p.title : p.title,
        },
        rank + 2
      );
      owners.set(own, id);
      index(outputs, id, own);
      if (p.id !== primary.id) alias(p.id, own);
      cite(own, refs, t("lc.star.rel.draftAdopted"));
    }
  }

  for (const matter of catalog.matters.values()) {
    const basis = resolve(matter.documentRefs, matter.domain, true);
    if (
      !positive(matter.revision) ||
      !basis?.length ||
      !resolve(
        matter.timeline.map((t) => t.ref),
        matter.domain,
        true
      )
    )
      continue;
    const archived = ["done", "ended", "dormant", "archived"].includes(matter.status);
    const tasks = archived
      ? []
      : catalog.matterTasks(matter).flatMap((t) => taskIds.get(t.item.actionId) ?? []);
    if (!archived && basis.every((p) => p.entry.doc.status === "history")) continue;
    const masked =
      catalog.privateMatter(matter) ||
      confidential(basis) ||
      tasks.some((t) => nodes.get(t)?.masked) ||
      matter.contextIds.some((id) => privateContexts.has(id));
    add(
      {
        kind: "matter",
        id: matter.id,
        openId: matter.id,
        masked,
        status: statusLabel[matter.status],
        label: matter.title,
        summary: matter.summary,
      },
      archived ? 8 : 2
    );
    cite(matter.id, basis, archived ? t("lc.star.rel.history") : t("lc.star.rel.progress"));
    for (const task of tasks) {
      index(lanes, task, matter.id);
      index(duties, matter.id, task);
    }
  }
  for (const context of catalog.contexts.values()) {
    if (context.status !== "current") continue;
    const basis = resolve(context.documentRefs, context.domain);
    if (!basis?.length) continue;
    contextParts.set(context.id, basis);
    if (!contexts.has(context.id)) contexts.set(context.id, [basis[0].entry.doc.id]);
  }

  for (const { observation, host, refs, counter } of observations(catalog, documents, resolve)) {
    const id = key("observation", observation.id);
    const masked =
      !!observation.risk ||
      confidential(refs) ||
      confidential(counter) ||
      sensitive(observation.note + "\n" + observation.limit);
    const reduced = observation.status === "reduced";
    add(
      {
        kind: "observation",
        id,
        entityId: observation.id,
        openId: host.entry.doc.id,
        anchor: host.id,
        masked,
        status: reduced ? t("lc.star.status.riskReduced") : t("lc.star.kind.riskClue"),
        label: observation.note,
        summary: observation.limit,
      },
      reduced ? 5 : 1
    );
    alias(observation.id, id);
    cite(id, refs, t("lc.star.rel.riskBasis"));
    cite(id, counter, t("lc.star.rel.counter"), "contradicts");
  }
  return { nodes, weights, uses, owners, outputs, lanes, duties, contexts, contextParts, aliases };
}

/** The same observation may be attached to multiple reading surfaces. An ID collision
 * cannot choose a winner, and a withdrawn source cannot leave a one-sided risk. */
function observations(catalog: LoomCatalog, documents: LibraryDocument[], resolve: Readings["resolve"]) {
  const unique = new Map<string, LibraryObservation>();
  for (const doc of documents) {
    for (const notes of observationsByParagraph(doc, catalog).values()) {
      for (const { item } of notes) unique.set(item.id, item);
    }
  }
  return [...unique.values()].flatMap((observation) => {
    const refs = resolve(observation.refs, "work");
    const counter = resolve(observation.counter, "work");
    if (!refs?.length || !counter) return [];
    return [{ observation, host: refs[0], refs, counter }];
  });
}

type Relations = ReturnType<typeof relationships>;

/** Focus follows typed ownership and exact citations for one selection only.
 * A neighboring draft using another paragraph does not adopt this one. */
function select(source: Readings, graph: Relations, focused?: string | null, full = false) {
  const { nodes, uses, outputs, duties, lanes, owners } = graph;
  const objects = new Set<string>();
  const parts = new Set<Part>();
  const context = focused ? graph.contexts.get(focused) : undefined;
  const direct = focused && (nodes.has(focused) || source.parts.has(focused) || source.byProof.has(focused));
  const focusId = focused
    ? direct
      ? focused
      : (graph.aliases.get(focused) ?? (context ? context[0] : null))
    : null;
  const include = (ids?: string[]) => ids?.forEach((id) => objects.add(id));
  const addTask = (id: string) => {
    objects.add(id);
    include(outputs.get(id));
  };

  if (!focused) {
    for (const id of nodes.keys()) objects.add(id);
    // Let an independent policy or note show its provenance even before it
    // generates any work. A full paragraph-by-paragraph view belongs to focus.
    const linked = new Set([...uses.values()].flat().map((u) => u.part.entry.doc.id));
    for (const [doc, entries] of source.byDoc) {
      if (full) {
        entries.forEach((part) => parts.add(part));
        continue;
      }
      if (linked.has(doc)) continue;
      const count = source.documents.length === 1 ? 3 : 1;
      for (const part of entries.slice(0, count)) parts.add(part);
    }
  } else if (focusId) {
    const node = nodes.get(focusId);
    const linked =
      !direct && focused && !graph.aliases.has(focused) ? graph.contextParts.get(focused) : undefined;
    linked?.forEach((p) => parts.add(p));
    if (node?.kind === "document" || !node) {
      const part = source.parts.get(focusId);
      if (node) objects.add(node.id);
      const selected =
        linked ?? (part ? [part] : (source.byProof.get(focusId) ?? source.byDoc.get(focusId) ?? []));
      selected.forEach((p) => parts.add(p));
      for (const [id, citations] of uses) {
        if (!citations.some((c) => parts.has(c.part))) continue;
        objects.add(id);
        const task = owners.get(id);
        if (task) objects.add(task);
      }
    } else {
      objects.add(node.id);
      if (node.kind === "matter") {
        for (const id of duties.get(node.id) ?? []) addTask(id);
      } else if (node.kind === "task") {
        for (const id of context || [node.id]) {
          addTask(id);
          include(lanes.get(id));
        }
      }
      const owner = owners.get(node.id);
      if (owner) objects.add(owner);
      for (const id of objects) {
        if (id === owner || (node.kind === "task" && nodes.get(id)?.kind === "matter")) continue;
        for (const c of uses.get(id) ?? []) parts.add(c.part);
      }
    }
  }
  for (const p of parts) objects.add(p.entry.doc.id);
  return { objects, parts, focusId };
}

/** Keep a short, connected route to the most important work when a large projection
 * has to be clipped. The full catalog remains untouched, including omitted focuses. */
export function projectLoomStars(
  catalog: LoomCatalog,
  focused?: string | null,
  full = false,
  translateFn: typeof t = t
): {
  nodes: StarNode[];
  edges: StarEdge[];
  focusId: string | null;
  omitted: number;
} {
  const source = readings(catalog);
  const graph = relationships(catalog, source);
  const { objects, parts, focusId } = select(source, graph, focused, full);
  const { nodes, uses, owners, lanes, weights } = graph;
  const visible = new Map<string, StarNode>();
  const links = new Map<string, StarEdge>();
  const previews = new Map<string, string>();
  if (focusId) {
    for (const { entry } of parts) {
      if (!previews.has(entry.doc.id) && !source.privateDocs.has(entry.doc.id)) {
        previews.set(entry.doc.id, memoryExcerpt(entry.paragraph.text, 140));
      }
    }
  }
  const order = new Set<string>();
  const extraProofs = new Set<string>();
  const edge = (from: string, to: string, relation: string, edgeKind: EdgeKind, passages?: string[]) => {
    if (from === to) return;
    links.set(key(from, to, edgeKind), {
      source: from,
      target: to,
      edgeKind,
      relation,
      ...(passages && { passages }),
    });
  };
  if (focusId) order.add(focusId);
  const includePart = (part: Part) => {
    if (visible.has(part.id)) return;
    const { doc, paragraph: p, number } = part.entry;
    const masked = source.privateDocs.has(doc.id);
    const heading = translateFn("lc.star.paraHeading", { n: number });
    visible.set(
      part.id,
      star({
        kind: "paragraph",
        id: part.id,
        entityId: p.id,
        openId: doc.id,
        docId: doc.id,
        anchor: part.id,
        masked,
        label: masked ? heading : heading + " · " + memoryExcerpt(p.text, 30),
        status: p.human ? translateFn("lc.star.status.humanEdit") : translateFn("lc.star.status.docPara"),
        summary: p.text,
      })
    );
    edge(doc.id, part.id, translateFn("lc.star.rel.includes"), "parent_of");
    order.add(doc.id);
    order.add(part.id);
    let first = true;
    for (const [id, excerpts] of part.proofs) {
      const e = excerpts[0];
      if (focusId && source.byProof.has(focusId) && focusId !== id) continue;
      if (!visible.has(id))
        visible.set(
          id,
          star({
            kind: "evidence",
            id,
            entityId: e.id,
            openId: doc.id,
            docId: doc.id,
            anchor: e.id,
            masked,
            label: e.title,
            status: translateFn("lc.original"),
          })
        );
      edge(
        id,
        part.id,
        translateFn("lc.star.rel.evidencedBy"),
        "evidenced_by",
        excerpts.map((p) => p.id)
      );
      if (first) order.add(id);
      else extraProofs.add(id);
      first = false;
      if (!focusId && !full) break;
    }
  };
  const ordered = [...objects].sort((a, b) => weights.get(a)! - weights.get(b)!);
  for (const id of ordered) {
    const node = nodes.get(id)!;
    // A task, paragraph or legacy context is narrower than the whole document.
    // Even the popover preview must stay within that selection's actual citations.
    visible.set(
      id,
      focusId && node.kind === "document" && !node.masked && id !== focused
        ? { ...node, summary: previews.get(id) ?? "" }
        : node
    );
    const owner = owners.get(id);
    if (owner && objects.has(owner)) {
      order.add(owner);
      edge(
        owner,
        id,
        node.kind === "plan" ? translateFn("lc.star.rel.linkedPlan") : translateFn("lc.star.rel.linkedDraft"),
        "drives"
      );
    }
    order.add(id);
    for (const lane of lanes.get(id) ?? []) {
      if (objects.has(lane)) edge(lane, id, translateFn("lc.star.rel.linkedTodo"), "involves");
    }
    for (const { part, relation, edgeKind } of uses.get(id) ?? []) {
      if (focusId || full) {
        if (!parts.has(part)) continue;
        includePart(part);
        edge(part.id, id, relation, edgeKind);
      } else {
        const doc = part.entry.doc.id;
        order.add(doc);
        edge(doc, id, relation, edgeKind);
      }
    }
  }
  for (const part of parts) includePart(part);
  for (const id of extraProofs) order.add(id);
  const kept = full ? order : new Set([...order].slice(0, limit));
  const result = [...kept].map((id) => {
    const node = visible.get(id)!;
    if (!focusId) return node;
    if (id === focusId) return { ...node, effectiveTier: "core" as const };
    return node.effectiveTier === "core" ? { ...node, effectiveTier: "star" as const } : node;
  });
  const edges = [...links.values()].filter((e) => kept.has(e.source) && kept.has(e.target));
  return { nodes: result, edges, focusId, omitted: visible.size - result.length };
}
