import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from "react";
import type { CoreDocument, CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { accessibleLibrary, chatContexts, validLibraryPin } from "../../../shared/src/LibraryAccess.js";
import {
  briefSignalKey,
  matterSelectionKey,
  type MatterTurnTarget,
} from "../../../shared/src/MatterAttachment.js";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import { addReference, syncMatterReferences, type QuickSourceItem } from "./AppTypes.js";
import type { UseChatActionsParams } from "./UseChatActions.js";

type Selection = { id: string; index: number; grant: symbol } & Pick<PromptAttachment, "brief" | "library">;
type MatterSelection = { items: Selection[]; suggestion?: string };
type Draft<T> = { ordinary: T[]; selections: Map<string, MatterSelection> };
export type SetChatAttachments = (change: SetStateAction<PromptAttachment[]>, suggestion?: string) => void;
type Projection<T> = {
  isMatter: (item: T) => boolean;
  reference: (item: T) => PromptAttachment | undefined;
  display: (item: PromptAttachment) => T;
};
const attachment: Projection<PromptAttachment> = {
  isMatter: (item) => item.kind === "loom_note",
  reference: (item) => item,
  display: (item) => item,
};
const quickSource: Projection<QuickSourceItem> = {
  isMatter: (item) => item.kind === "loom" || item.reference?.kind === "loom_note",
  reference: (item) => item.reference,
  // No cached source text in quickPrompt(). The desktop resolves the user's selection at send time.
  display: (reference) => ({ kind: "loom", label: reference.name, text: "", reference }),
};

export type MatterAccess = {
  revision?: number;
  instances?: CoreState["options"]["chatInstances"];
  grants: ReadonlyMap<string, symbol>;
  signals: ReadonlyMap<string, string>;
  revisions?: ReadonlyMap<string, number>;
  allows(items: readonly PromptAttachment[]): boolean;
};

/** An ID can disappear and return while a send is pending. Preserve its token only while
 * continuously authorized. The token and revision are independent of titles and document text. */
const pinKey = (pin: NonNullable<PromptAttachment["brief"]>) =>
  [pin.scope, pin.signal, pin.revision].join("/");
function useMatterAccess(
  documents: readonly CoreDocument[],
  revision?: number,
  instances?: MatterAccess["instances"],
  brief?: CoreState["brief"]
): MatterAccess {
  const latest = useRef<MatterAccess | undefined>(undefined);
  const access = useMemo(() => {
    const before = latest.current;
    const grants = new Map<string, symbol>();
    const revisions = new Map<string, number>();
    const signals = new Map(
      brief?.items.map((i) => [
        briefSignalKey("loom2:" + i.matter, i.id),
        [brief.scope, i.id, i.revision].join("/"),
      ])
    );
    for (const doc of documents) {
      if (doc.status !== "current") continue;
      const id = "loom2:" + doc.id;
      if (doc.id.startsWith("doc:")) revisions.set(id, doc.revision);
      const valid =
        before?.revision === revision && before?.revisions?.get(id) === revisions.get(id)
          ? before?.grants.get(id)
          : undefined;
      grants.set(id, valid ?? Symbol());
    }
    return {
      revision,
      grants,
      instances,
      signals,
      revisions,
      allows: (items: readonly PromptAttachment[]) =>
        items.every(
          (item) =>
            item.kind !== "loom_note" ||
            (grants.has(item.id) &&
              grants.get(item.id) === latest.current?.grants.get(item.id) &&
              (revisions.has(item.id)
                ? !item.brief &&
                  validLibraryPin(item.library) &&
                  item.library.revision === revisions.get(item.id)
                : !item.library) &&
              (!item.brief ||
                (signals.get(matterSelectionKey(item)) === pinKey(item.brief) &&
                  latest.current?.signals.get(matterSelectionKey(item)) === pinKey(item.brief))))
        ),
    };
  }, [documents, revision, instances, brief]);
  useLayoutEffect(() => {
    latest.current = access;
  }, [access]);
  return access;
}

function authorizedSelection(items: Selection[], access: MatterAccess) {
  const active = (item: Selection) =>
    access.grants.get(item.id) === item.grant &&
    (!item.brief || access.signals.get(matterSelectionKey(item)) === pinKey(item.brief));
  // Retain only valid pins at their frozen positions. Any stale instruction is cleared below.
  return items.filter(active);
}

function materialize<T>(
  draft: Draft<T>,
  scope: string,
  documents: readonly CoreDocument[],
  projection: Projection<T>,
  access: MatterAccess
) {
  const selected = draft.selections.get(scope)?.items;
  if (!selected?.length) return draft.ordinary;
  const items = [...draft.ordinary];
  for (const { id, index, brief, library } of authorizedSelection(selected, access)) {
    const [reference] = syncMatterReferences([{ kind: "loom_note", id, name: "", library }], documents);
    if (reference)
      items.splice(
        index,
        0,
        projection.display(
          brief ? { ...reference, brief, name: "第" + brief.position + "项 · " + reference.name } : reference
        )
      );
  }
  return items;
}

/** Ordinary files keep their existing project cache. Matter drafts live only in memory as ordered
 * IDs with optional generic instructions, separately for each project/session pair. */
function useScopedDraft<T>(
  scope: string,
  documents: readonly CoreDocument[],
  projection: Projection<T>,
  access: MatterAccess
) {
  const [draft, setDraft] = useState<Draft<T>>(() => ({ ordinary: [], selections: new Map() }));
  const visible = useMemo(
    () => materialize(draft, scope, documents, projection, access),
    [draft, scope, documents, projection, access]
  );
  const active = useRef({ scope, documents, draft, visible });
  useLayoutEffect(() => {
    active.current = { scope, documents, draft, visible };
  }, [scope, documents, draft, visible]);

  useLayoutEffect(() => {
    // Revocation also forgets the selection in inactive drafts. Reauthorizing cannot resurrect it.
    setDraft((prev) => {
      let selections = prev.selections;
      for (const [owner, selection] of prev.selections) {
        const valid = authorizedSelection(selection.items, access);
        if (valid.length === selection.items.length) continue;
        if (selections === prev.selections) selections = new Map(selections);
        if (valid.length)
          selections.set(owner, {
            items: valid,
            suggestion: selection.items.some((i) => i.brief) ? undefined : selection.suggestion,
          });
        else selections.delete(owner);
      }
      return selections === prev.selections ? prev : { ...prev, selections };
    });
  }, [access]);

  const update = useCallback(
    (change: SetStateAction<T[]>, suggestion?: string) => {
      const context = active.current;
      if (context.scope !== scope) return;
      setDraft((prev) => {
        const previous =
          context.draft === prev
            ? context.visible
            : materialize(prev, scope, context.documents, projection, access);
        const next = typeof change === "function" ? change(previous) : change;
        if (next === previous) return prev;
        const ordinary: T[] = [];
        const selected: Selection[] = [];
        const ids = new Set<string>();
        next.forEach((item) => {
          if (!projection.isMatter(item)) {
            ordinary.push(item);
            return;
          }
          const ref = projection.reference(item);
          const grant = ref && access.grants.get(ref.id);
          if (
            ref?.kind === "loom_note" &&
            grant &&
            !ids.has(matterSelectionKey(ref)) &&
            access.allows([ref])
          ) {
            ids.add(matterSelectionKey(ref));
            selected.push({
              id: ref.id,
              index: ordinary.length + selected.length,
              grant,
              brief: ref.brief,
              library: ref.library,
            });
          }
        });
        const selections = new Map(prev.selections);
        selections.delete(scope);
        if (selected.length) {
          // Extending a selection must not refill a suggestion that the user already cleared.
          const prior = prev.selections.get(scope);
          const retained =
            prior?.items.some((item) => ids.has(matterSelectionKey(item))) &&
            (!prior.items.some((item) => item.brief) || selected.some((item) => item.brief));
          selections.set(scope, { items: selected, suggestion: retained ? prior?.suggestion : suggestion });
        }
        // Match the existing text draft limit. Never persist selections in localStorage.
        if (selections.size > 40) selections.delete(selections.keys().next().value!);
        return { ordinary, selections };
      });
    },
    [scope, projection, access]
  );
  const suggestion = visible.some(projection.isMatter) ? draft.selections.get(scope)?.suggestion : undefined;
  const dismiss = useCallback(() => {
    if (active.current.scope !== scope) return;
    setDraft((prev) => {
      const selection = prev.selections.get(scope);
      if (!selection?.suggestion) return prev;
      const selections = new Map(prev.selections);
      selections.set(scope, { items: selection.items });
      return { ...prev, selections };
    });
  }, [scope]);
  return [visible, update, suggestion, dismiss] as const;
}

const empty: CoreDocument[] = [];
export function useMatterDrafts(
  projectId: string | null,
  sessionId: string | null,
  snapshot: CoreState | null
) {
  const scope = JSON.stringify([projectId, sessionId]);
  const revision =
    snapshot?.options.enabled &&
    Number.isSafeInteger(snapshot.options.revision) &&
    snapshot.options.revision >= 0
      ? snapshot.options.revision
      : undefined;
  const documents = useMemo(() => {
    if (!snapshot || revision === undefined) return empty;
    const library = accessibleLibrary(snapshot);
    return [...chatContexts(snapshot, library), ...library];
  }, [snapshot, revision]);
  const access = useMatterAccess(documents, revision, snapshot?.options.chatInstances, snapshot?.brief);
  const [attachments, setAttachments, suggestion, dismiss] = useScopedDraft(
    scope,
    documents,
    attachment,
    access
  );
  const [quickAttachments, setQuickAttachments, quickSuggestion, dismissQuick] = useScopedDraft(
    scope,
    documents,
    attachment,
    access
  );
  const [quickSources, setQuickSources] = useScopedDraft(scope, documents, quickSource, access);
  return {
    access,
    attachments,
    setAttachments,
    suggestion,
    dismiss,
    quickAttachments,
    setQuickAttachments,
    quickSuggestion,
    dismissQuick,
    quickSources,
    setQuickSources,
  };
}

type RejectedDraft = {
  access: MatterAccess;
  expected?: MatterTurnTarget;
  projectId: string | null;
  sessionId: string | null;
  inline: boolean;
  text: string;
  suggestion?: string;
  attachments: PromptAttachment[];
  sources: QuickSourceItem[];
};

/** A fast IPC rejection can arrive before React has committed the optimistic message or its new
 * session. Wait for that commit and draft hydration, then restore only to the sending owner. */
export function useRejectedChatDraft(params: UseChatActionsParams) {
  const [pending, setPending] = useState<RejectedDraft[]>([]);
  const {
    activeProjectId,
    activeSessionId,
    setAttachments,
    setQuickAttachments,
    setQuickSources,
    restoreText,
    restoreQuickText,
    retainUnsent,
    matterSuggestion,
    attachments,
    quickAttachments,
    quickSources,
  } = params;
  useEffect(() => {
    if (!pending.length) return;
    setPending((prev) => prev.slice(pending.length));
    for (const failed of pending) {
      const same = failed.projectId === activeProjectId && failed.sessionId === activeSessionId;
      const occupied = failed.inline
        ? quickAttachments.length || quickSources.length
        : attachments.length || matterSuggestion;
      const restore = failed.inline ? restoreQuickText : restoreText;
      const files = failed.attachments.filter((a) => a.kind !== "loom_note");
      const { expected } = failed;
      if ((same && occupied) || !restore(failed, failed.text)) {
        retainUnsent(failed, failed.text, files, Boolean(expected));
        continue;
      }
      if (!same) continue;
      const refs = failed.sources.flatMap((src) => (src.reference ? [src.reference] : []));
      const valid =
        !expected ||
        (failed.access.allows([...failed.attachments, ...refs]) &&
          expected.providerId === params.currentProviderId &&
          expected.modelId === params.visibleModelId &&
          expected.instanceId === params.access.instances?.[expected.providerId]);
      const changeAttachments = failed.inline ? setQuickAttachments : setAttachments;
      changeAttachments(
        (previous) => (valid ? failed.attachments : files).reduce(addReference, previous),
        valid ? failed.suggestion : undefined
      );
      if (failed.inline) setQuickSources(failed.sources.filter((src) => valid || !quickSource.isMatter(src)));
    }
  }, [
    pending,
    activeProjectId,
    activeSessionId,
    setAttachments,
    setQuickAttachments,
    setQuickSources,
    restoreText,
    restoreQuickText,
    retainUnsent,
    matterSuggestion,
    attachments,
    quickAttachments,
    quickSources,
    params.access,
    params.currentProviderId,
    params.visibleModelId,
  ]);
  return (failed: RejectedDraft) => setPending((prev) => [...prev, failed]);
}
