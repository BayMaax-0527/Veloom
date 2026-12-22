import { t } from "@veloom/shared/I18n.js";
import type { CoreDocument, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import type { LoomActionItem, PromptAttachment } from "../../../shared/src/Types.js";
import type { QuickSourceItem } from "../app/AppTypes.js";
import { currentSuggestions } from "./CoreOverview.js";

interface Owner {
  project: string | null;
  session: string | null;
  chatEnabled: boolean;
  tab: string;
  quick: boolean;
}

export type CorrectionTarget = {
  origin: "chat" | "todo";
  key: string;
  scope: string;
  id: string;
  revision: number;
  title: string;
  subject: string;
  proposal?: string;
};

export function correctionScope(state: CoreState | null, owner: Owner) {
  const options = state?.options;
  if (!options?.enabled || !Number.isSafeInteger(options.revision) || options.revision < 0) return;
  return JSON.stringify([
    options.revision,
    owner.project,
    owner.session,
    owner.chatEnabled,
    owner.tab,
    owner.quick,
  ]);
}

export function todoKey(item: LoomActionItem) {
  return JSON.stringify(["todo", item.threadKey, item.actionId, item.fingerprint, item.title]);
}
export function proposalKey(item: LoomActionItem, id: string) {
  return JSON.stringify([todoKey(item), id]);
}
export function referenceKey(item: PromptAttachment) {
  const pin = item.brief;
  return JSON.stringify([
    "chat",
    item.id,
    item.name,
    pin && [pin.signal, pin.scope, pin.revision, pin.position],
  ]);
}

/** Only active suggestions and the user's explicit, visible draft handles. No transcript or prompt input. */
export function correctionTargets(
  state: CoreState | null,
  owner: Owner,
  files: readonly PromptAttachment[],
  sources: readonly QuickSourceItem[] = []
) {
  const targets = new Map<string, CorrectionTarget>();
  const scope = correctionScope(state, owner);
  if (!scope || !state) return targets;
  const documents = new Map(state.documents.filter((d) => d.status === "current").map((d) => [d.id, d]));
  const add = (
    origin: CorrectionTarget["origin"],
    key: string,
    doc: CoreDocument,
    subject: string,
    proposal?: string
  ) => {
    targets.set(key, {
      origin,
      key,
      scope,
      id: doc.id,
      revision: doc.revision,
      title: doc.title,
      subject,
      ...(proposal && { proposal }),
    });
  };

  if (owner.tab === "todo") {
    for (const item of state.actions) {
      if (item.origin !== "ai" || !item.threadKey || item.status !== "pending" || item.staleNeedsRefresh)
        continue;
      const doc = documents.get(item.threadKey);
      if (!doc) continue;
      const active = currentSuggestions(doc);
      const primary = active.find((p) => p.id === item.actionId);
      if (!primary || doc.domain !== item.domainScope) continue;
      const group = active.filter(
        (p) => (p.taskId || p.request || p.id) === (primary.taskId || primary.request || primary.id)
      );
      // Multi-output duties may carry the exact request as their label, not the lead manuscript title.
      if (primary.title !== item.title) {
        if (!primary.artifact && group.length === 1) continue;
        const ids = new Set(group.flatMap((p) => p.refs));
        const labels = new Set(
          doc.evidence
            .filter((e) => e.type === "request" && ids.has(e.id) && e.quote.includes(e.value))
            .map((e) => e.value.trim())
        );
        if (labels.size !== 1 || !labels.has(item.title)) continue;
      }
      add("todo", todoKey(item), doc, item.title);
      for (const p of group) {
        add("todo", proposalKey(item, p.id), doc, p.title, p.id);
      }
    }
  }
  if (!owner.project || !owner.chatEnabled || (owner.tab !== "chat" && !owner.quick)) return targets;

  function include(item: PromptAttachment) {
    if (item.kind !== "loom_note" || !item.id.startsWith("loom2:")) return;
    const doc = documents.get(item.id.slice(6));
    if (!doc) return;
    const pin = item.brief;
    if (pin) {
      const brief = state?.brief;
      if (
        !brief ||
        pin.scope !== brief.scope ||
        pin.revision !== doc.revision ||
        !Number.isSafeInteger(pin.position) ||
        pin.position < 1 ||
        !brief.items.some((i) => i.id === pin.signal && i.matter === doc.id && i.revision === doc.revision)
      )
        return;
    }
    const name = pin ? t("ah.drafts.briefItemName", { position: pin.position, name: doc.title }) : doc.title;
    if (name === item.name) add("chat", referenceKey(item), doc, name);
  }
  files.forEach(include);
  if (owner.quick)
    for (const source of sources) {
      if (source.kind === "loom" && source.reference) include(source.reference);
    }
  return targets;
}

export function sameTarget(a: CorrectionTarget, b?: CorrectionTarget) {
  return (
    !!b &&
    a.scope === b.scope &&
    a.id === b.id &&
    a.revision === b.revision &&
    a.title === b.title &&
    a.key === b.key &&
    a.proposal === b.proposal &&
    a.subject === b.subject
  );
}

/** A duplicate write has no new revision. A later identical correction must never acquire this undo button. */
export function ownCorrection(doc: CoreDocument, text: string, entry?: string, proposal?: string) {
  const matches = doc.memory?.filter(
    (row) =>
      row.kind === "correction" &&
      row.canUndo &&
      !row.fromPeriod &&
      row.proposal === proposal &&
      row.text === text
  );
  if (entry !== undefined) return matches?.find((row) => row.id === entry);
  return matches?.find((row) => row.active) ?? matches?.find((row) => row.canReassert);
}
