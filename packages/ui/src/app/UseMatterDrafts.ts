import type { PromptAttachment } from "@veloom/shared";
import { t, type VeloomLocale } from "@veloom/shared/I18n.js";
import { accessibleLibrary, chatContexts, validLibraryPin } from "@veloom/shared/LibraryAccess.js";
import type { CoreDocument, CoreState } from "@veloom/shared/LoomCoreTypes.js";
import {
  briefSignalKey,
  type MatterTurnTarget,
  matterSelectionKey,
} from "@veloom/shared/MatterAttachment.js";
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { insertWelcomePrompt } from "../components/ChatWelcomeLaunchpadModel.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { addReference, type QuickSourceItem, syncMatterReferences } from "./AppTypes.js";
import {
  movedAttachment,
  movedPrompt,
  type ProjectPathChange,
  useProjectPathChange,
} from "./ProjectPathChanges.js";
import type { UseChatActionsParams } from "./UseChatActions.js";
import { useT } from "./UseLocale.js";
import { clearProjectSessionDrafts } from "./WorkspaceSessionStorage.js";

type Selection = { id: string; index: number; grant: symbol } & Pick<PromptAttachment, "brief" | "library">;
type Draft<T> = { ordinary: T[]; items: Selection[]; suggestion?: string };
type OnDraftMoved = (scope: string, change: ProjectPathChange) => void;
export type SetChatAttachments = (change: SetStateAction<PromptAttachment[]>, suggestion?: string) => void;
type Projection<T> = {
  isMatter: (item: T) => boolean;
  reference: (item: T) => PromptAttachment | undefined;
  display: (item: PromptAttachment) => T;
  replace: (item: T, reference: PromptAttachment, change?: ProjectPathChange) => T;
};
const attachment: Projection<PromptAttachment> = {
  isMatter: (item) => item.kind === "loom_note",
  reference: (item) => item,
  display: (item) => item,
  replace: (_, reference) => reference,
};
const quickSource: Projection<QuickSourceItem> = {
  isMatter: (item) => item.kind === "loom" || item.reference?.kind === "loom_note",
  reference: (item) => item.reference,
  replace: (item, reference, change) => ({
    ...item,
    reference,
    text: change ? movedPrompt(item.text, change) : item.text,
    label:
      item.label === item.reference?.relativePath
        ? (reference.relativePath ?? item.label)
        : item.label === item.reference?.name
          ? reference.name
          : item.label,
  }),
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
  draft: Draft<T> | undefined,
  documents: readonly CoreDocument[],
  projection: Projection<T>,
  access: MatterAccess,
  locale?: VeloomLocale
) {
  if (!draft) return [];
  const selected = draft.items;
  if (!selected?.length) return draft.ordinary;
  const items = [...draft.ordinary];
  for (const { id, index, brief, library } of authorizedSelection(selected, access)) {
    const [reference] = syncMatterReferences([{ kind: "loom_note", id, name: "", library }], documents);
    if (reference)
      items.splice(
        index,
        0,
        projection.display(
          brief
            ? {
                ...reference,
                brief,
                name: t(
                  "ah.drafts.briefItemName",
                  { position: brief.position, name: reference.name },
                  locale
                ),
              }
            : reference
        )
      );
  }
  return items;
}

/** Keep the composer together by project/session. Only ephemeral IDs are retained for matters. */
function useScopedDraft<T>(
  scope: string,
  documents: readonly CoreDocument[],
  projection: Projection<T>,
  access: MatterAccess,
  projectRoot?: string,
  onDraftMoved?: OnDraftMoved
) {
  const { locale } = useT();
  const [drafts, setDrafts] = useState(() => new Map<string, Draft<T>>());
  const draft = drafts.get(scope);
  const visible = useMemo(
    () => materialize(draft, documents, projection, access, locale),
    [draft, documents, projection, access, locale]
  );
  const active = useRef({ scope, documents, draft, visible });
  useLayoutEffect(() => {
    active.current = { scope, documents, draft, visible };
  }, [scope, documents, draft, visible]);

  useLayoutEffect(() => {
    // Revocation also forgets the selection in inactive drafts. Reauthorizing cannot resurrect it.
    setDrafts((prev) => {
      let next = prev;
      for (const [owner, stored] of prev) {
        const valid = authorizedSelection(stored.items, access);
        if (valid.length === stored.items.length) continue;
        if (next === prev) next = new Map(prev);
        if (!valid.length && !stored.ordinary.length) next.delete(owner);
        else
          next.set(owner, {
            ...stored,
            items: valid,
            suggestion: !valid.length || stored.items.some((i) => i.brief) ? undefined : stored.suggestion,
          });
      }
      return next;
    });
  }, [access]);

  useProjectPathChange((change) => {
    if (!sameWorkspacePath(projectRoot, change.root)) return;
    const affected = (entry: Draft<T>) =>
      entry.ordinary.some((item) => {
        const ref = projection.reference(item);
        return ref && movedAttachment(ref, change) !== ref;
      });
    if (onDraftMoved)
      for (const [owner, stored] of drafts) {
        if (affected(stored)) onDraftMoved(owner, change);
      }
    setDrafts((prev) => {
      const next = new Map(prev);
      for (const [owner, stored] of prev) {
        if (!affected(stored)) continue;
        const ordinary = stored.ordinary.map((item) => {
          const ref = projection.reference(item);
          if (!ref) return item;
          const moved = movedAttachment(ref, change);
          return moved === ref ? item : projection.replace(item, moved, change);
        });
        next.set(owner, { ...stored, ordinary });
      }
      return next;
    });
  });

  const inspecting = useRef(new WeakSet<PromptAttachment>());
  // Bind an attachment once. A late response can only update that exact draft item, even
  // if the user switches sessions, removes the file or explicitly selects it again.
  useLayoutEffect(() => {
    if (!projectRoot || !draft) return;
    for (const item of draft.ordinary) {
      const ref = projection.reference(item);
      if (!ref?.path || ref.fileIdentity !== "pending" || inspecting.current.has(ref)) continue;
      inspecting.current.add(ref);
      void getVeloomClient()
        .files.inspectProjectFile(ref.path, projectRoot)
        .catch(() => "missing")
        .then((fileIdentity) => {
          inspecting.current.delete(ref);
          setDrafts((prev) => {
            const stored = prev.get(scope);
            if (!stored?.ordinary.includes(item)) return prev;
            const ordinary = stored.ordinary.map((old) =>
              old === item ? projection.replace(old, { ...ref, fileIdentity }) : old
            );
            return new Map(prev).set(scope, { ...stored, ordinary });
          });
        });
    }
  }, [draft, projectRoot, projection, scope]);

  const forget = useCallback((projectId: string) => {
    setDrafts((prev) => new Map([...prev].filter(([key]) => JSON.parse(key)[0] !== projectId)));
  }, []);

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const hasForScope = useCallback(
    (targetScope: string) => {
      const stored = draftsRef.current.get(targetScope);
      if (!stored) return false;
      if (stored.ordinary.length > 0) return true;
      return authorizedSelection(stored.items, access).length > 0;
    },
    [access]
  );

  const clearScope = useCallback((targetScope: string) => {
    setDrafts((prev) => {
      if (!prev.has(targetScope)) return prev;
      const next = new Map(prev);
      next.delete(targetScope);
      return next;
    });
  }, []);

  const update = useCallback(
    (change: SetStateAction<T[]>, suggestion?: string) => {
      const context = active.current;
      if (context.scope !== scope) return;
      setDrafts((drafts) => {
        const prev = drafts.get(scope);
        const previous =
          context.draft === prev ? context.visible : materialize(prev, context.documents, projection, access);
        const next = typeof change === "function" ? change(previous) : change;
        if (next === previous) return drafts;
        const ordinary: T[] = [];
        const selected: Selection[] = [];
        const ids = new Set<string>();
        next.forEach((item) => {
          if (!projection.isMatter(item)) {
            const ref = projection.reference(item);
            const pin =
              projectRoot &&
              ref?.kind === "file" &&
              !ref.isExternal &&
              isPathWithinRoot(ref.path, projectRoot) &&
              ref.fileIdentity === undefined;
            ordinary.push(pin ? projection.replace(item, { ...ref, fileIdentity: "pending" }) : item);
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
        const retained =
          prev?.items.some((item) => ids.has(matterSelectionKey(item))) &&
          (!prev.items.some((item) => item.brief) || selected.some((item) => item.brief));
        const result = new Map(drafts);
        result.delete(scope);
        if (ordinary.length || selected.length)
          result.set(scope, {
            ordinary,
            items: selected,
            suggestion: selected.length ? (retained ? prev?.suggestion : suggestion) : undefined,
          });
        if (result.size > 40) result.delete(result.keys().next().value!);
        return result;
      });
    },
    [scope, projection, access, projectRoot]
  );
  const suggestion = visible.some(projection.isMatter) ? draft?.suggestion : undefined;
  const dismiss = useCallback(() => {
    if (active.current.scope !== scope) return;
    setDrafts((prev) => {
      const selection = prev.get(scope);
      if (!selection?.suggestion) return prev;
      return new Map(prev).set(scope, { ...selection, suggestion: undefined });
    });
  }, [scope]);
  return [visible, update, suggestion, dismiss, forget, hasForScope, clearScope] as const;
}

const empty: CoreDocument[] = [];
export function useMatterDrafts(
  projectId: string | null,
  sessionId: string | null,
  snapshot: CoreState | null,
  projectRoot?: string,
  onDraftMoved?: OnDraftMoved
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
  const [
    attachments,
    setAttachments,
    suggestion,
    dismiss,
    forget,
    hasAttachmentsInScope,
    clearAttachmentsScope,
  ] = useScopedDraft(scope, documents, attachment, access, projectRoot, onDraftMoved);
  const [quickAttachments, setQuickAttachments, quickSuggestion, dismissQuick, forgetQuick] = useScopedDraft(
    scope,
    documents,
    attachment,
    access,
    projectRoot
  );
  const [quickSources, setQuickSources, , , forgetSources] = useScopedDraft(
    scope,
    documents,
    quickSource,
    access,
    projectRoot
  );
  const hasDraftAttachments = useCallback(
    (targetProjectId: string | null, targetSessionId: string | null) =>
      hasAttachmentsInScope(JSON.stringify([targetProjectId, targetSessionId])),
    [hasAttachmentsInScope]
  );
  const clearDraftAttachments = useCallback(
    (targetProjectId: string | null, targetSessionId: string | null) =>
      clearAttachmentsScope(JSON.stringify([targetProjectId, targetSessionId])),
    [clearAttachmentsScope]
  );
  return {
    forgetProjectDrafts(projectId: string) {
      forget(projectId);
      forgetQuick(projectId);
      forgetSources(projectId);
      clearProjectSessionDrafts(projectId);
    },
    hasDraftAttachments,
    clearDraftAttachments,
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

export function useChatInputBindings({
  input,
  setInput,
  setAttachments,
  activeSessionId,
  activeSessionRef,
  activeProjectId,
  displayedProjectId,
  suggestion,
  dismiss,
  matterSuggestion,
}: Pick<
  UseChatActionsParams,
  | "input"
  | "setInput"
  | "setAttachments"
  | "activeSessionId"
  | "activeSessionRef"
  | "activeProjectId"
  | "displayedProjectId"
  | "matterSuggestion"
> & { suggestion?: string; dismiss: () => void }) {
  const editInput = useCallback<typeof setInput>(
    (change) => {
      if (activeSessionRef.current !== activeSessionId || displayedProjectId.current !== activeProjectId)
        return;
      if (suggestion) dismiss();
      setInput((prev) => (typeof change === "function" ? change(prev || matterSuggestion || "") : change));
    },
    [
      activeSessionId,
      activeSessionRef,
      activeProjectId,
      displayedProjectId,
      matterSuggestion,
      suggestion,
      dismiss,
      setInput,
    ]
  );
  const insertChatPrompt = useCallback(
    (prompt: string, note?: PromptAttachment) => {
      if (note?.kind === "schedule_run") {
        setAttachments((prev) => addReference(prev, note));
        if (!input.trim()) editInput(prompt);
      } else if (note) setAttachments((prev) => addReference(prev, note), input ? undefined : prompt);
      else editInput(insertWelcomePrompt(input, prompt));
    },
    [input, editInput, setAttachments]
  );

  return { editInput, insertChatPrompt };
}

type RejectedDraft = {
  replay?: import("@veloom/shared/Replication.js").ReplaySelection;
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
      if (
        (!same && (files.length || failed.sources.some((source) => !quickSource.isMatter(source)))) ||
        (same && occupied) ||
        !restore(failed, failed.text)
      ) {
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
