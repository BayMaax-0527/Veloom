import type { PromptAttachment, SessionRecord } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { hasBrief, type MatterTurnTarget, matterAttachmentHandle } from "@veloom/shared/MatterAttachment.js";
import { type ReplaySelection, replaySelection } from "@veloom/shared/Replication.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { QueuedFollowUpItem } from "../components/ComposerFollowUpQueue.js";
import { hasChatPayload } from "../components/ComposerHelpers.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { disposeImageAnnotateDrafts } from "../components/ImageAnnotateTypes.js";
import {
  chatScope,
  references,
  removeReferences,
  restoreReferences,
  withReferences,
} from "../components/surface/SurfaceReferences.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { movedAttachment, movedPrompt, useProjectPathChange } from "./ProjectPathChanges.js";
import type { MatterAccess, SetChatAttachments } from "./UseMatterDrafts.js";
import { type ChatDraftText, readSessionDraft, saveSessionDraft } from "./WorkspaceSessionStorage.js";

type Owner = { projectId: string | null; sessionId: string | null; replay?: ReplaySelection };
const scope = ({ projectId, sessionId }: Owner) => JSON.stringify([projectId, sessionId]);

/** Bind text edits to their owner at the time of the edit, including while the first IPC call
 * creates a session. Quick chat remains memory-only. No matter handles or suggestions enter here. */
export function useChatText(projectId: string | null, sessionId: string | null, inline = false) {
  const [drafts, setDrafts] = useState(() => new Map<string, ChatDraftText>());
  const latest = useRef(drafts);
  const key = scope({ projectId, sessionId });
  const active = useRef(key);
  useLayoutEffect(() => {
    active.current = key;
    return () => {
      const draft = latest.current.get(key);
      if (!inline && draft) saveSessionDraft(projectId, sessionId, draft.text, draft.replay);
    };
  }, [inline, key, projectId, sessionId]);
  const read = useCallback(
    (source: Map<string, ChatDraftText>, owner: Owner): ChatDraftText =>
      source.get(scope(owner)) ??
      (inline ? { text: "" } : readSessionDraft(owner.projectId, owner.sessionId)),
    [inline]
  );
  const { text: input, replay } = useMemo(
    () => read(drafts, { projectId, sessionId }),
    [read, drafts, projectId, sessionId]
  );

  const write = useCallback(
    (owner: Owner, text: string) => {
      const previous = read(latest.current, owner);
      const next = new Map(latest.current);
      next.delete(scope(owner));
      next.set(scope(owner), { text, replay: replaySelection(text, owner.replay ?? previous.replay) });
      if (next.size > 40) next.delete(next.keys().next().value!);
      latest.current = next;
      setDrafts(next);
    },
    [read]
  );

  const selectReplay = useCallback(
    (text: string, selection: ReplaySelection) => {
      if (active.current === key) write({ projectId, sessionId, replay: selection }, text);
    },
    [key, projectId, sessionId, write]
  );

  const edit = useCallback<React.Dispatch<React.SetStateAction<string>>>(
    (change) => {
      if (active.current !== key) return;
      const owner = { projectId, sessionId };
      const previous = read(latest.current, owner).text;
      const text = typeof change === "function" ? change(previous) : change;
      if (previous !== text) write(owner, text);
    },
    [key, projectId, sessionId, read, write]
  );

  useEffect(() => {
    if (inline || !drafts.has(key)) return;
    const timer = window.setTimeout(() => saveSessionDraft(projectId, sessionId, input, replay), 250);
    return () => window.clearTimeout(timer);
  }, [inline, input, key, projectId, sessionId, drafts, replay]);

  const readByScope = useCallback(
    (scopeKey: string): string => {
      try {
        const parsed = JSON.parse(scopeKey) as [string | null, string | null];
        return read(latest.current, { projectId: parsed[0] ?? null, sessionId: parsed[1] ?? null }).text;
      } catch {
        return latest.current.get(scopeKey)?.text ?? "";
      }
    },
    [read]
  );

  const writeByScope = useCallback(
    (scopeKey: string, text: string): void => {
      try {
        const parsed = JSON.parse(scopeKey) as [string | null, string | null];
        const owner = { projectId: parsed[0] ?? null, sessionId: parsed[1] ?? null };
        write(owner, text);
        if (!inline)
          saveSessionDraft(owner.projectId, owner.sessionId, text, latest.current.get(scope(owner))?.replay);
      } catch {
        // ignore malformed scopeKey
      }
    },
    [inline, write]
  );

  const restore = useCallback(
    (owner: Owner, text: string) => {
      if (read(latest.current, owner).text) return false;
      if (text) {
        write(owner, text);
        if (!inline)
          saveSessionDraft(owner.projectId, owner.sessionId, text, latest.current.get(scope(owner))?.replay);
      }
      return true;
    },
    [inline, read, write]
  );

  return { input, edit, replay, selectReplay, restore, scopeKey: key, readByScope, writeByScope };
}

type FollowUp = QueuedFollowUpItem & {
  projectId: string;
  expected?: MatterTurnTarget;
  configuredModel?: string | null;
  route?: string;
  task?: TaskAccess;
  privacyProtected?: boolean;
};
// A follow-up can only lose privileges while queued. A different conversation
// (even on the same connection) cannot supply its live selection.
function queuedAccess(saved: TaskAccess, live?: TaskAccess): TaskAccess {
  if (!live || live.providerId !== saved.providerId || live.modelId !== saved.modelId)
    return { ...saved, preset: "ask" };
  return {
    ...saved,
    preset:
      saved.preset === "ask" || live.preset === "ask"
        ? "ask"
        : saved.preset === "full" && live.preset === "full"
          ? "full"
          : "assist",
    readOnly: saved.readOnly || live.readOnly,
    noCommands: saved.noCommands || live.noCommands,
    noExtensions: saved.noExtensions || live.noExtensions,
    noDesktop: saved.noDesktop || live.noDesktop,
    noNetwork: saved.noNetwork || live.noNetwork,
  };
}

function sendQueued(sessionId: string, item: FollowUp) {
  const chat = getVeloomClient().chat;
  const turnFlags =
    item.replay || item.privacyProtected
      ? {
          ...(item.replay ? { replay: item.replay } : {}),
          ...(item.privacyProtected ? { privacyProtected: true } : {}),
        }
      : undefined;
  if (turnFlags)
    return chat.send(
      sessionId,
      item.text.trim(),
      item.attachments,
      item.expected,
      undefined,
      item.task,
      turnFlags
    );
  if (item.task)
    return chat.send(sessionId, item.text.trim(), item.attachments, item.expected, undefined, item.task);
  return item.expected
    ? chat.send(sessionId, item.text.trim(), item.attachments, item.expected)
    : chat.send(sessionId, item.text.trim(), item.attachments);
}
function pause(item: FollowUp): FollowUp {
  return {
    id: item.id,
    projectId: item.projectId,
    review: "reselect",
    panels: item.panels,
    text: item.suggested ? "" : item.text,
    replay: item.replay,
    attachments: item.attachments.filter((a) => a.kind !== "loom_note"),
  };
}

export interface UseChatSessionMemoryParams {
  selectReplay?: (text: string, selection: ReplaySelection) => void;
  choiceFor?: (projectId: string, id: string) => TaskAccess | undefined;
  task?: TaskAccess;
  activeProjectId: string | null;
  activeSessionId: string | null;
  activeSession: SessionRecord | null;
  visibleModelId: string | null;
  sessions: SessionRecord[];
  access: MatterAccess;
  input: string;
  matterSuggestion?: string;
  attachments: PromptAttachment[];
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setAttachments: SetChatAttachments;
}

const nextId = () => `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

export function useChatSessionMemory({
  selectReplay,
  task,
  choiceFor,
  activeProjectId,
  activeSessionId,
  activeSession,
  visibleModelId,
  sessions,
  access,
  input,
  matterSuggestion,
  attachments,
  setInput,
  setAttachments,
}: UseChatSessionMemoryParams) {
  const [queuedBySession, setQueuedBySession] = useState<Record<string, FollowUp[]>>({});
  const queuedRef = useRef(queuedBySession);
  const replaceQueue = useCallback((sessionId: string, items: FollowUp[]) => {
    const next = { ...queuedRef.current };
    if (items.length) next[sessionId] = items;
    else delete next[sessionId];
    queuedRef.current = next;
    setQueuedBySession(next);
  }, []);

  useProjectPathChange((change) => {
    for (const [id, items] of Object.entries(queuedRef.current)) {
      const next = items.map((item) => {
        const attachments = item.attachments.map((ref) => movedAttachment(ref, change));
        if (attachments.every((ref, index) => ref === item.attachments[index])) return item;
        return { ...item, attachments, text: movedPrompt(item.text, change) };
      });
      if (items.some((item, index) => item !== next[index])) replaceQueue(id, next);
    }
  });

  const key = scope({ projectId: activeProjectId, sessionId: activeSessionId });
  const current = useRef({ key, activeSession, task, choiceFor });
  useLayoutEffect(() => {
    current.current = { key, activeSession, task, choiceFor };
  }, [key, activeSession, task, choiceFor]);

  // A removed grant is final for this selection. A future release, even after reauthorization
  // with the same document ID, must not send either the old request or a stripped-down version.
  useLayoutEffect(() => {
    for (const [id, items] of Object.entries(queuedRef.current)) {
      const session = sessions.find((s) => s.id === id);
      const next = items.map((item) => {
        const { expected } = item;
        // Never pause queued follow-ups merely because `sessions` is filtered by search or another project.
        if (
          item.route &&
          session &&
          item.route !==
            JSON.stringify([
              session.projectId,
              session.providerId,
              session.modelId,
              access.instances?.[session.providerId],
            ])
        )
          return pause(item);
        if (item.task && id === activeSessionId && item.projectId === activeProjectId) {
          const limited = queuedAccess(item.task, task);
          if (JSON.stringify(limited) !== JSON.stringify(item.task)) item = { ...item, task: limited };
        }
        if (!expected) return item;
        if (
          expected.scopeRevision !== access.revision ||
          !access.allows(item.attachments) ||
          expected.instanceId !== access.instances?.[expected.providerId]
        )
          return pause(item);
        if (
          session &&
          (session.projectId !== item.projectId ||
            session.providerId !== expected.providerId ||
            session.modelId !== item.configuredModel)
        )
          return pause(item);
        if (
          id === activeSessionId &&
          item.projectId === activeProjectId &&
          expected.modelId !== visibleModelId
        )
          return pause(item);
        return item;
      });
      if (items.some((item, i) => item !== next[i])) replaceQueue(id, next);
    }
  }, [sessions, access, replaceQueue, activeSessionId, activeProjectId, visibleModelId, task]);

  // A turn can finish rendering before the main process releases the session.
  // Send only after release, using the queue owner's ID even if the user has navigated away.
  useEffect(() => {
    let mounted = true;
    const dispatches = new Map<string, { started: boolean; outcome?: "completed" | "cancelled" | "error" }>();

    const pausePendingQueue = (sessionId: string) => {
      const pendingItems = queuedRef.current[sessionId];
      if (!pendingItems?.some((entry) => !entry.review)) return false;
      const paused = pendingItems.map((entry) =>
        entry.review ? entry : entry.expected ? pause(entry) : { ...entry, review: "draft" as const }
      );
      replaceQueue(sessionId, paused);
      pushFloatingToast(t("ah.queue.pausedAfterFailure"));
      return true;
    };

    async function dispatch(sessionId: string) {
      if (dispatches.has(sessionId) || !queuedRef.current[sessionId]?.length) return;
      const attempt: { started: boolean; outcome?: "completed" | "cancelled" | "error" } = {
        started: false,
      };
      dispatches.set(sessionId, attempt);
      try {
        while (mounted) {
          const items = queuedRef.current[sessionId];
          const item = items?.find((candidate) => !candidate.review);
          if (!item) break;
          replaceQueue(
            sessionId,
            items.filter((entry) => entry !== item)
          );
          attempt.started = false;
          attempt.outcome = undefined;
          try {
            const text = item.panels?.length
              ? await withReferences(item.text.trim(), item.panels)
              : item.text;
            if (!mounted) break;
            const live = current.current;
            const sameOwner = live.key === scope({ projectId: item.projectId, sessionId });
            const outbound = {
              ...item,
              text,
              task: item.task
                ? queuedAccess(item.task, sameOwner ? live.task : live.choiceFor?.(item.projectId, sessionId))
                : undefined,
            };
            const result = await sendQueued(sessionId, outbound);
            if (!result.ok) throw new Error(result.error || t("ah.sendFailed"));
            if (attempt.outcome === "cancelled" || attempt.outcome === "error") {
              if (mounted) pausePendingQueue(sessionId);
              break;
            }
          } catch (error) {
            if (mounted) {
              // A started turn owns its message in history. A refused selection becomes edit-only.
              if (!attempt.started) {
                const failed = item.expected ? pause(item) : { ...item, review: "draft" as const };
                replaceQueue(sessionId, [failed, ...(queuedRef.current[sessionId] ?? [])]);
              }
              pushFloatingToast(
                t("ah.queue.sendFailedDetail", {
                  detail: error instanceof Error ? error.message : String(error),
                }),
                { tone: "error" }
              );
            }
            break;
          }
        }
      } finally {
        dispatches.delete(sessionId);
      }
    }

    const unsubscribe = getVeloomClient().chat.onEvent((event) => {
      if (event.type === "approvals_cleared" || event.type === "app_state_restored") {
        const provider = event.type === "approvals_cleared" ? event.providerId : undefined;
        for (const [id, items] of Object.entries(queuedRef.current))
          replaceQueue(
            id,
            items.map((item) =>
              item.task && (!provider || provider === item.task.providerId)
                ? { ...item, task: queuedAccess(item.task) }
                : item
            )
          );
      }
      if (event.type === "turn_released") {
        const activeAttempt = dispatches.get(event.sessionId);
        if (activeAttempt) {
          activeAttempt.outcome = event.outcome;
        }
        if (event.outcome === "cancelled" || event.outcome === "error") {
          pausePendingQueue(event.sessionId);
          return;
        }
        void dispatch(event.sessionId);
      }
      if (event.type === "turn_started") {
        const attempt = dispatches.get(event.sessionId);
        if (attempt) attempt.started = true;
      }
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [replaceQueue]);

  const activeQueuedItems = activeSessionId
    ? (queuedBySession[activeSessionId]?.filter((item) => item.projectId === activeProjectId) ?? [])
    : [];

  const enqueueFollowUp = useCallback(
    (replay?: ReplaySelection, privacyProtected?: boolean) => {
      const text = input || matterSuggestion || "";
      const owner = current.current.activeSession;
      if (
        !activeProjectId ||
        !activeSessionId ||
        current.current.key !== key ||
        owner !== activeSession ||
        owner?.projectId !== activeProjectId ||
        !hasChatPayload(text.trim(), attachments)
      )
        return;
      if (attachments.some((a) => a.fileIdentity === "pending")) {
        pushFloatingToast(t("ah.queue.verifyingAttachments"));
        return;
      }
      if (hasBrief(attachments)) {
        pushFloatingToast(t("ah.queue.briefNeedsNewChat"));
        return;
      }
      const item: FollowUp = {
        id: nextId(),
        projectId: activeProjectId,
        text,
        replay,
        route: JSON.stringify([
          owner.projectId,
          owner.providerId,
          owner.modelId,
          access.instances?.[owner.providerId],
        ]),
        task: task?.providerId.startsWith("api:") && task.providerId === owner.providerId ? task : undefined,
        ...(privacyProtected ? { privacyProtected: true } : {}),
        suggested: Boolean(matterSuggestion),
        attachments: attachments.map(matterAttachmentHandle),
      };
      if (attachments.some((a) => a.kind === "loom_note")) {
        if (access.revision === undefined || !access.allows(attachments)) return;
        item.configuredModel = owner.modelId;
        const instanceId = access.instances?.[owner.providerId];
        item.expected = {
          projectId: activeProjectId,
          providerId: owner.providerId,
          modelId: visibleModelId,
          scopeRevision: access.revision,
          ...(instanceId && { instanceId }),
        };
      }
      const scope = chatScope(activeSessionId);
      if (!text.trim().startsWith("/") && references(scope).length) {
        item.panels = references(scope);
        removeReferences(scope, item.panels);
      }
      replaceQueue(activeSessionId, [...(queuedRef.current[activeSessionId] ?? []), item]);
      disposeImageAnnotateDrafts(attachments.flatMap((att) => (att.kind === "image" ? [att.id] : [])));
      setInput("");
      setAttachments([]);
      saveSessionDraft(activeProjectId, activeSessionId, "");
      pushFloatingToast(t("ah.queue.enqueued"));
    },
    [
      activeProjectId,
      activeSessionId,
      activeSession,
      visibleModelId,
      task,
      access,
      key,
      attachments,
      input,
      matterSuggestion,
      replaceQueue,
      setAttachments,
      setInput,
    ]
  );

  const retainUnsent = useCallback(
    (owner: Owner, text: string, attachments: PromptAttachment[], reselect: boolean) => {
      const { sessionId, projectId } = owner;
      if (!projectId || !sessionId || (!text && !attachments.length)) return;
      const item: FollowUp = {
        id: nextId(),
        projectId,
        text,
        attachments,
        review: reselect ? "reselect" : "draft",
        replay: owner.replay,
      };
      replaceQueue(sessionId, [...(queuedRef.current[sessionId] ?? []), item]);
      pushFloatingToast(t("ah.queue.retainedUnsent"));
    },
    [replaceQueue]
  );

  const removeQueuedFollowUp = useCallback(
    (id: string) => {
      if (!activeSessionId || current.current.key !== key) return;
      replaceQueue(
        activeSessionId,
        (queuedRef.current[activeSessionId] ?? []).filter(
          (item) => item.id !== id || item.projectId !== activeProjectId
        )
      );
    },
    [activeSessionId, activeProjectId, key, replaceQueue]
  );

  const editQueuedFollowUp = useCallback(
    (item: QueuedFollowUpItem) => {
      if (
        !activeSessionId ||
        current.current.key !== key ||
        !queuedRef.current[activeSessionId]?.some((row) => row === item && row.projectId === activeProjectId)
      )
        return;
      removeQueuedFollowUp(item.id);
      if (item.panels) restoreReferences(chatScope(activeSessionId), item.panels);
      if (!input && item.replay && selectReplay && !item.suggested) selectReplay(item.text, item.replay);
      else if (!item.suggested && item.text) setInput((prev) => (prev ? `${prev}\n${item.text}` : item.text));
      if (item.attachments.length > 0) {
        setAttachments((prev) => [...prev, ...item.attachments], item.suggested ? item.text : undefined);
      }
      if (item.review === "reselect") pushFloatingToast(t("ah.queue.reselectMatter"));
    },
    [
      activeSessionId,
      activeProjectId,
      key,
      removeQueuedFollowUp,
      setAttachments,
      setInput,
      input,
      selectReplay,
    ]
  );

  return { activeQueuedItems, enqueueFollowUp, editQueuedFollowUp, removeQueuedFollowUp, retainUnsent };
}
