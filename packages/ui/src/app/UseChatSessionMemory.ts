import { useCallback, useEffect, useRef, useState } from "react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import type { QueuedFollowUpItem } from "../components/ComposerFollowUpQueue.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { loadSessionDraft, saveSessionDraft } from "./WorkspaceSessionStorage.js";

export interface UseChatSessionMemoryParams {
  activeProjectId: string | null;
  activeSessionId: string | null;
  input: string;
  attachments: PromptAttachment[];
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
}

export function useChatSessionMemory({
  activeProjectId,
  activeSessionId,
  input,
  attachments,
  setInput,
  setAttachments,
}: UseChatSessionMemoryParams) {
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedFollowUpItem[]>>({});
  const queuedRef = useRef(queuedBySession);
  const replaceQueue = useCallback((sessionId: string, items: QueuedFollowUpItem[]) => {
    const next = { ...queuedRef.current };
    if (items.length) next[sessionId] = items;
    else delete next[sessionId];
    queuedRef.current = next;
    setQueuedBySession(next);
  }, []);

  const lastScopeRef = useRef<{ projectId: string | null; sessionId: string | null; key: string } | null>(null);
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const hydratingRef = useRef(false);

  // Flush previous scope's unsent draft immediately before restoring new scope's draft
  useEffect(() => {
    const scopeKey = `${activeProjectId ?? ""}|${activeSessionId ?? ""}`;
    if (lastScopeRef.current && lastScopeRef.current.key === scopeKey) return;
    if (lastScopeRef.current && !hydratingRef.current) {
      saveSessionDraft(
        lastScopeRef.current.projectId,
        lastScopeRef.current.sessionId,
        latestInputRef.current
      );
    }
    lastScopeRef.current = { projectId: activeProjectId, sessionId: activeSessionId, key: scopeKey };
    const saved = loadSessionDraft(activeProjectId, activeSessionId);
    hydratingRef.current = true;
    setInput(saved);
    const id = window.setTimeout(() => {
      hydratingRef.current = false;
    }, 0);
    return () => window.clearTimeout(id);
  }, [activeProjectId, activeSessionId, setInput]);

  // Persist current unsent composer draft (debounced 250ms)
  useEffect(() => {
    if (hydratingRef.current) return;
    const timer = window.setTimeout(() => {
      saveSessionDraft(activeProjectId, activeSessionId, input);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [activeProjectId, activeSessionId, input]);

  // A turn can finish rendering before the main process releases the session.
  // Send only after release, using the queue owner's ID even if the user has navigated away.
  useEffect(() => {
    let mounted = true;
    const dispatches = new Map<string, { started: boolean }>();

    async function dispatch(sessionId: string) {
      if (dispatches.has(sessionId) || !queuedRef.current[sessionId]?.length) return;
      const attempt = { started: false };
      dispatches.set(sessionId, attempt);
      try {
        while (mounted && queuedRef.current[sessionId]?.length) {
          const [item, ...rest] = queuedRef.current[sessionId];
          replaceQueue(sessionId, rest);
          attempt.started = false;
          try {
            const result = await window.veloom.chat.send(sessionId, item.text, item.attachments);
            if (!result.ok) throw new Error(result.error || "发送失败");
          } catch (error) {
            if (mounted) {
              // A started turn already owns its message in history. Keep rejected requests editable.
              if (!attempt.started) replaceQueue(sessionId, [item, ...(queuedRef.current[sessionId] ?? [])]);
              pushFloatingToast(`排队消息发送失败：${error instanceof Error ? error.message : String(error)}`, { tone: "error" });
            }
            break;
          }
        }
      } finally {
        dispatches.delete(sessionId);
      }
    }

    const unsubscribe = window.veloom.chat.onEvent((event) => {
      if (event.type === "turn_released") void dispatch(event.sessionId);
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

  const activeQueuedItems = activeSessionId ? queuedBySession[activeSessionId] ?? [] : [];

  const enqueueFollowUp = useCallback(() => {
    const cleanText = input.trim();
    if (!activeSessionId || (!cleanText && attachments.length === 0)) return;
    const item: QueuedFollowUpItem = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: cleanText,
      attachments: attachments.slice(),
    };
    replaceQueue(activeSessionId, [...(queuedRef.current[activeSessionId] ?? []), item]);
    setInput("");
    setAttachments([]);
    saveSessionDraft(activeProjectId, activeSessionId, "");
    pushFloatingToast("已加入发送队列，本轮回复完成后将自动发送");
  }, [activeProjectId, activeSessionId, attachments, input, replaceQueue, setAttachments, setInput]);

  const removeQueuedFollowUp = useCallback(
    (id: string) => {
      if (activeSessionId) replaceQueue(activeSessionId, (queuedRef.current[activeSessionId] ?? []).filter((item) => item.id !== id));
    },
    [activeSessionId, replaceQueue]
  );

  const editQueuedFollowUp = useCallback(
    (item: QueuedFollowUpItem) => {
      removeQueuedFollowUp(item.id);
      setInput((prev) => (prev.trim() ? `${prev}\n${item.text}` : item.text));
      if (item.attachments.length > 0) {
        setAttachments((prev) => [...prev, ...item.attachments]);
      }
    },
    [removeQueuedFollowUp, setAttachments, setInput]
  );

  return {
    activeQueuedItems,
    enqueueFollowUp,
    editQueuedFollowUp,
    removeQueuedFollowUp,
  };
}
