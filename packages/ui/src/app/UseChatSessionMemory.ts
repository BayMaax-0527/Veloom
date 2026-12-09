import { useCallback, useEffect, useRef, useState } from "react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import type { QueuedFollowUpItem } from "../components/ComposerFollowUpQueue.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { loadSessionDraft, saveSessionDraft } from "./WorkspaceSessionStorage.js";

export interface UseChatSessionMemoryParams {
  activeProjectId: string | null;
  activeSessionId: string | null;
  isStreaming: boolean;
  input: string;
  attachments: PromptAttachment[];
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  onSendPayload: (payload: { text: string; attachments: PromptAttachment[] }) => Promise<void>;
}

export function useChatSessionMemory({
  activeProjectId,
  activeSessionId,
  isStreaming,
  input,
  attachments,
  setInput,
  setAttachments,
  onSendPayload,
}: UseChatSessionMemoryParams) {
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedFollowUpItem[]>>({});
  const queuedRef = useRef(queuedBySession);
  queuedRef.current = queuedBySession;

  const lastScopeRef = useRef<{ projectId: string | null; sessionId: string | null; key: string } | null>(null);
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const hydratingRef = useRef(false);

  // Track streaming transition PER queueKey so switching sessions never triggers another session's queue
  const prevStreamingByKeyRef = useRef<Map<string, boolean>>(new Map());
  const dispatchTimerRef = useRef<number | null>(null);
  const onSendPayloadRef = useRef(onSendPayload);
  onSendPayloadRef.current = onSendPayload;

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

  // Cleanup any pending dispatch timer only on unmount
  useEffect(() => {
    return () => {
      if (dispatchTimerRef.current !== null) {
        window.clearTimeout(dispatchTimerRef.current);
        dispatchTimerRef.current = null;
      }
    };
  }, []);

  const queueKey = activeSessionId ?? `new:${activeProjectId ?? "none"}`;
  const activeQueuedItems = queuedBySession[queueKey] ?? [];

  const enqueueFollowUp = useCallback(() => {
    const cleanText = input.trim();
    if (!cleanText && attachments.length === 0) return;
    const item: QueuedFollowUpItem = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: cleanText,
      attachments: attachments.slice(),
    };
    setQueuedBySession((prev) => ({
      ...prev,
      [queueKey]: [...(prev[queueKey] ?? []), item],
    }));
    setInput("");
    setAttachments([]);
    saveSessionDraft(activeProjectId, activeSessionId, "");
    pushFloatingToast("已加入发送队列，本轮回复完成后将自动发送");
  }, [activeProjectId, activeSessionId, attachments, input, queueKey, setAttachments, setInput]);

  const removeQueuedFollowUp = useCallback(
    (id: string) => {
      setQueuedBySession((prev) => {
        const list = (prev[queueKey] ?? []).filter((x) => x.id !== id);
        if (list.length === 0) {
          const next = { ...prev };
          delete next[queueKey];
          return next;
        }
        return { ...prev, [queueKey]: list };
      });
    },
    [queueKey]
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

  // Auto-dispatch next queued follow-up when streaming transitions true -> false on the SAME queueKey.
  // Deliberately omits queuedBySession from deps so popping nextItem never cancels the dispatch timer!
  useEffect(() => {
    const wasStreaming = prevStreamingByKeyRef.current.get(queueKey) ?? false;
    prevStreamingByKeyRef.current.set(queueKey, isStreaming);
    if (isStreaming) {
      if (dispatchTimerRef.current !== null) {
        window.clearTimeout(dispatchTimerRef.current);
        dispatchTimerRef.current = null;
      }
      return;
    }
    if (!wasStreaming) return;
    const list = queuedRef.current[queueKey];
    if (!list || list.length === 0) return;
    const [nextItem, ...rest] = list;
    setQueuedBySession((prev) => {
      const next = { ...prev };
      if (rest.length === 0) delete next[queueKey];
      else next[queueKey] = rest;
      return next;
    });
    if (dispatchTimerRef.current !== null) {
      window.clearTimeout(dispatchTimerRef.current);
    }
    dispatchTimerRef.current = window.setTimeout(() => {
      dispatchTimerRef.current = null;
      void onSendPayloadRef.current({ text: nextItem.text, attachments: nextItem.attachments });
    }, 180);
  }, [isStreaming, queueKey]);

  return {
    activeQueuedItems,
    enqueueFollowUp,
    editQueuedFollowUp,
    removeQueuedFollowUp,
  };
}
