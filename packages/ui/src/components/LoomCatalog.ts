import { t } from "@veloom/shared/I18n.js";
import { reportInputs } from "../../../shared/src/LoomPlanWork.js";
import type {
  CoreDocument,
  CoreProposal,
  CoreState,
  DocumentReference,
  LibraryDocument,
  TrackedMatter,
} from "../../../shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../../shared/src/LoomTypes.js";
import { isSensitiveMatter, memoryExcerpt, visibleLibrary } from "./CoreOverview.js";
import { isOpenStatus } from "./TodoReviewHubHelpers.js";
import {
  accessibleLibrary,
  chatContexts,
  privateText as sensitive,
  sensitiveDocuments,
  paragraphTarget,
} from "../../../shared/src/LibraryAccess.js";

export { paragraphTarget };

export type OpenLoomItem = (id: string, anchor?: string) => void;
export type Paragraph = LibraryDocument["paragraphs"][number];
export type Task = {
  item: LoomActionItem;
  context: CoreDocument;
  primary: CoreProposal;
  proposals: CoreProposal[];
};
export interface Adoption {
  doc: LibraryDocument;
  paragraph: Paragraph;
  number: number;
  masked?: boolean;
  matters: TrackedMatter[];
  tasks: Map<string, { task: Task; proposals: CoreProposal[] }>;
  contexts: CoreDocument[];
}

export const statusLabel = {
  get exploring() {
    return t("lt.catalog.statusExploring");
  },
  get active() {
    return t("lt.catalog.statusActive");
  },
  get waiting() {
    return t("lt.catalog.statusWaiting");
  },
  get paused() {
    return t("lt.catalog.statusPaused");
  },
  get done() {
    return t("lt.catalog.statusDone");
  },
  get ended() {
    return t("lt.catalog.statusEnded");
  },
  get dormant() {
    return t("lt.catalog.statusDormant");
  },
  get archived() {
    return t("lt.catalog.statusArchived");
  },
} satisfies Record<TrackedMatter["status"], string>;

export function isOutput(p: CoreProposal) {
  return p.kind === "draft" || p.kind === "document" || p.kind === "plan" || p.kind === "patch";
}

// Even a reference-only policy has a summary and a reason for taking no
// action. Offer a separate destination only when it adds something to read.
export function analysisLabel(doc: CoreDocument) {
  if (doc.status !== "current") return;
  if (doc.decisions.some((value) => value.trim())) return t("lt.catalog.analysisDecision");
  if (doc.verifiedActions?.length) return t("lt.catalog.analysisVerified");
  if (doc.proposals.some((p) => p.state !== "changed")) return t("lt.catalog.analysisJudgment");
  if (doc.unknowns.some((value) => value.trim()) || /(?:^|\n\n)## 核算\n\S/.test(doc.body))
    return t("lt.catalog.analysisAnalysis");
  const facts = new Set(doc.evidence.map((e) => e.id));
  if (
    doc.links.some(
      (link) =>
        ["conflict", "revision", "correction", "dependency"].includes(link.relation) &&
        link.why.trim() &&
        link.left !== link.right &&
        facts.has(link.left) &&
        facts.has(link.right)
    )
  )
    return t("lt.catalog.analysisAnalysis");
  if (
    !doc.pendingStage &&
    (doc.insights?.some((i) => i.note.trim() && i.refs.length && i.refs.every((id) => facts.has(id))) ||
      (doc.lookback && facts.has(doc.lookback.request)))
  )
    return t("lt.catalog.analysisAnalysis");
}

export function targetFor(id: string, p: Paragraph) {
  return paragraphTarget({ id, anchor: p.id, revision: p.revision, digest: p.digest });
}

export function selectedParagraph(doc: LibraryDocument, target?: string | null) {
  if (!target) return;
  const match = doc.paragraphs.find((p) => targetFor(doc.id, p) === target);
  return match && !doc.paragraphs.some((p) => p !== match && p.id === match.id) ? match : undefined;
}

function unique<T>(items: T[], identify: (item: T) => string) {
  const seen = new Set<string>();
  const valid = new Map<string, T>();
  for (const item of items) {
    const id = identify(item);
    if (seen.has(id)) valid.delete(id);
    else if (id) valid.set(id, item);
    seen.add(id);
  }
  return valid;
}

function add<K, V>(index: Map<K, V[]>, key: K, value: V) {
  const rows = index.get(key);
  if (rows) rows.push(value);
  else index.set(key, [value]);
}

/** Index only the current authorized projection. Never infer a duty from a related
 * paragraph or show another period's proposal because its text is similar. */
export function buildLoomCatalog(state: CoreState) {
  const enabled = state.options.enabled;
  const legacy = state.library === undefined && state.matters === undefined;
  const contexts = unique(enabled ? state.documents : [], (d) => d.id);
  const visible = visibleLibrary(state);
  const library = new Map(visible.library.map((d) => [d.id, d]));
  const matters = new Map(visible.matters.map((m) => [m.id, m]));
  const paragraphs = new Map<string, Adoption>();
  const tasks = new Map<string, Task>();
  const relatedTasks = new Map<string, Task[]>();
  const relatedMatters = new Map<string, TrackedMatter[]>();
  const privateDocs = sensitiveDocuments(visible.library);
  for (const [id, doc] of contexts) {
    if (doc.status === "restricted" || /^(doc|track):/.test(id) || library.has(id) || matters.has(id))
      contexts.delete(id);
  }
  for (const [id, doc] of library) {
    if (doc.paragraphs.map((p) => p.text).join("\n\n") !== doc.body) continue;
    const available = unique(doc.paragraphs, (p) => p.id);
    doc.paragraphs.forEach((paragraph, i) => {
      if (available.has(paragraph.id) && paragraph.digest && paragraph.revision > 0) {
        paragraphs.set(targetFor(id, paragraph), {
          doc,
          paragraph,
          number: i + 1,
          masked: privateDocs.has(id),
          matters: [],
          tasks: new Map(),
          contexts: [],
        });
      }
    });
  }
  function privateContext(context: CoreDocument) {
    return (
      context.domain === "personal" ||
      isSensitiveMatter(context) ||
      sensitive(
        [context.group, context.title, context.topic, ...(context.insights ?? []).map((v) => v.note)].join(
          "\n"
        )
      ) ||
      context.documentRefs?.some((r) => privateDocs.has(r.id)) ||
      context.proposals.some(
        (p) => p.documentRefs?.some((r) => privateDocs.has(r.id)) || sensitive(p.title + "\n" + p.body)
      )
    );
  }
  function privateTask({ item, context }: Task) {
    return privateContext(context) || !!item.reasoningView?.risks?.length || sensitive(item.title);
  }
  function lookup(ref: DocumentReference, domain: CoreDocument["domain"]) {
    const match = paragraphs.get(paragraphTarget(ref));
    return match?.doc.domain === domain && ref.refs.every((id) => match.paragraph.refs.includes(id))
      ? match
      : undefined;
  }
  function citations(refs: DocumentReference[] | undefined, domain: CoreDocument["domain"]) {
    const matched = new Set<Adoption>();
    for (const ref of refs ?? []) {
      const entry = lookup(ref, domain);
      if (entry) matched.add(entry);
    }
    return [...matched];
  }
  function linkedContexts(matter: TrackedMatter) {
    return [...new Set(matter.contextIds)].flatMap((id) => {
      const context = contexts.get(id);
      return context?.domain === matter.domain ? [context] : [];
    });
  }
  for (const matter of matters.values()) {
    for (const context of linkedContexts(matter)) add(relatedMatters, context.id, matter);
    for (const entry of citations(matter.documentRefs, matter.domain)) entry.matters.push(matter);
  }
  for (const context of contexts.values()) {
    for (const entry of citations(context.documentRefs, context.domain)) entry.contexts.push(context);
  }
  for (const item of unique(state.actions, (a) => a.actionId).values()) {
    if (!item.threadKey || item.origin !== "ai" || !isOpenStatus(item.status) || item.staleNeedsRefresh)
      continue;
    const context = contexts.get(item.threadKey);
    if (!context || context.domain !== item.domainScope || context.status !== "current") continue;
    const available = unique(context.proposals, (p) => p.id);
    const primary = available.get(item.actionId);
    if (!primary || primary.state === "changed") continue;
    const proposals = [...available.values()].filter(
      (p) => (p.taskId || p.request || p.id) === (primary.taskId || primary.request || primary.id)
    );
    const task = { item, context, primary, proposals };
    tasks.set(item.actionId, task);
    add(relatedTasks, context.id, task);
    for (const p of proposals) {
      if (p.state === "changed") continue;
      for (const entry of citations(p.documentRefs, context.domain)) {
        let use = entry.tasks.get(item.actionId);
        if (!use) {
          use = { task, proposals: [] };
          entry.tasks.set(item.actionId, use);
        }
        if (isOutput(p)) use.proposals.push(p);
      }
    }
  }
  // Only other current duties already visible to this user qualify for a joint
  // review. Never infer recipients from related documents, periods or a title.
  function companionDeliveries(task: Task) {
    if (task.context !== contexts.get(task.context.id) || tasks.get(task.item.actionId) !== task) return [];
    return (relatedTasks.get(task.context.id) ?? [])
      .filter((t) => t !== task)
      .flatMap((t) => t.proposals.filter((p) => p.kind === "draft" || p.kind === "patch").map((p) => p.id));
  }
  function matterTasks(matter: TrackedMatter) {
    return linkedContexts(matter).flatMap((c) => relatedTasks.get(c.id) ?? []);
  }
  function privateMatter(matter: TrackedMatter) {
    return (
      !!matter.risk ||
      matter.domain === "personal" ||
      sensitive([matter.title, matter.summary, matter.group].join("\n")) ||
      linkedContexts(matter).some(privateContext) ||
      matter.documentRefs.some((r) => privateDocs.has(r.id))
    );
  }
  const forChat = accessibleLibrary(state);
  const currentLibrary = new Map(forChat.map((d) => [d.id, d]));
  function canMakeReport(doc: CoreDocument, p: CoreProposal) {
    return p.kind === "plan" && typeof reportInputs(doc, p, state.options, currentLibrary) !== "string";
  }
  const chatDocuments = new Set(
    [
      ...forChat.filter((d) => library.has(d.id)),
      ...chatContexts(state, forChat).filter((d) => contexts.has(d.id)),
    ].map((doc) => doc.id)
  );
  return {
    legacy,
    scopeRevision: state.options.revision,
    chatDocuments,
    privateDocs,
    contexts,
    library,
    matters,
    tasks,
    paragraphs,
    lookup,
    citations,
    relatedTasks,
    relatedMatters,
    linkedContexts,
    canMakeReport,
    companionDeliveries,
    matterTasks,
    privateMatter,
    privateTask,
    privateContext,
  };
}

export type LoomCatalog = ReturnType<typeof buildLoomCatalog>;

export function findDocuments(catalog: LoomCatalog, search: string) {
  const q = search.trim().toLowerCase();
  return [...catalog.library.values()].flatMap((doc) => {
    if (q && !doc.title.toLowerCase().includes(q) && !doc.body.toLowerCase().includes(q)) return [];
    const match = q && doc.paragraphs.find((p) => p.text.toLowerCase().includes(q));
    const visible = match && catalog.paragraphs.get(targetFor(doc.id, match));
    const body = visible ? visible.paragraph.text : doc.body;
    const start = q ? Math.max(0, body.toLowerCase().indexOf(q) - 24) : 0;
    const masked = catalog.privateDocs.has(doc.id);
    const snippet = masked ? "" : (start ? "…" : "") + memoryExcerpt(body.slice(start), 140);
    return [{ doc, masked, snippet, anchor: visible ? targetFor(doc.id, visible.paragraph) : undefined }];
  });
}

export function findMatters(catalog: LoomCatalog, search: string) {
  const q = search.trim().toLowerCase();
  return [...catalog.matters.values()].filter(
    (m) =>
      !q ||
      [
        m.title,
        m.summary,
        m.group,
        m.topic,
        ...m.participants,
        ...m.timeline.map((t) => t.text),
        ...catalog.linkedContexts(m).flatMap((c) => [...c.decisions, ...c.unknowns]),
      ].some((value) => value.toLowerCase().includes(q))
  );
}
