import type {
  AvailableCommandItem,
  CanvasDraftRecord,
  ElicitationDecisionPayload,
  ElicitationRequestPayload,
  MessageRecord,
  PermissionRequestPayload,
  PluginAuthProbeResult,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskRunRecord,
  SessionRecord,
  TimelineBlock,
  UsageInfo,
} from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { applyStreamEventToBlocks } from "@veloom/shared/Timeline.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppNavTab, InlineAiTaskState, LiveTurnState } from "./AppTypes.js";
import { fetchTranscript, resolveSharedMessagesFetchSeqRef } from "./UseWorkspaceBootstrap.js";

const BROWSER_OPEN_BURST_WINDOW_MS = 5_000;
const BROWSER_OPEN_MAX_BURST = 4;
const BROWSER_OPEN_DEDUPE_MS = 800;

export function isSafeBrowserOpenUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export interface UseChatStreamEventsParams {
  activeProjectId: string | null;
  activeSessionId: string | null;
  currentProviderId: ProviderId;
  currentProviderConfig: ProviderConfigState | null;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  activeSessionRef: React.MutableRefObject<string | null>;
  searchQueryRef: React.MutableRefObject<string>;
  navigateRef: React.RefObject<(tab: AppNavTab) => unknown>;
  refreshDrafts: () => Promise<void>;
  refreshLoomOverview: () => Promise<void>;
  reloadExtensions: () => Promise<void>;
  onAppStateRestored?: () => void;
  setDrafts: React.Dispatch<React.SetStateAction<CanvasDraftRecord[]>>;
  navTabRef?: React.RefObject<AppNavTab>;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setChatRightPaneOpen?: (next: React.SetStateAction<boolean>, sessionId?: string | null) => void;
  setSystemTheme: React.Dispatch<React.SetStateAction<"light" | "dark">>;
  setProviderConfigs: React.Dispatch<React.SetStateAction<Partial<Record<ProviderId, ProviderConfigState>>>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  enqueueWebUrl: (url: string) => void;
  setPluginAuthProbes: React.Dispatch<React.SetStateAction<Record<string, PluginAuthProbeResult>>>;
  setInlineAiTasksByFile: React.Dispatch<React.SetStateAction<Record<string, InlineAiTaskState>>>;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  messagesFetchSeqRef?: React.MutableRefObject<number>;
}

export function useChatStreamEvents(params: UseChatStreamEventsParams) {
  const {
    activeProjectId,
    activeSessionId,
    currentProviderId,
    currentProviderConfig,
    activeProjectPathRef,
    activeSessionRef,
    searchQueryRef,
    navigateRef,
    refreshDrafts,
    refreshLoomOverview,
    reloadExtensions,
    onAppStateRestored,
    setDrafts,
    navTabRef,
    setShowRightPane,
    setChatRightPaneOpen,
    setSystemTheme,
    setProviderConfigs,
    setSessions,
    setMessages,
    enqueueWebUrl,
    setPluginAuthProbes,
    setInlineAiTasksByFile,
    setErrorText,
  } = params;

  const [liveTurns, setLiveTurns] = useState<Record<string, LiveTurnState>>({});
  const liveTurnsRef = useRef<Record<string, LiveTurnState>>({});
  const recentBrowserOpensRef = useRef<Array<{ url: string; ts: number }>>([]);
  const ephemeralGroundingRef = useRef<Map<string, TimelineBlock[]>>(new Map());
  const hydrateEphemeralGrounding = useCallback((list: MessageRecord[]): MessageRecord[] => {
    const overlay = ephemeralGroundingRef.current;
    if (overlay.size === 0) return list;
    return list.map((msg) => {
      const extra = overlay.get(msg.id);
      if (!extra?.length) return msg;
      const existing = msg.blocks ?? [];
      const extraByProvider = new Map<string, TimelineBlock>();
      for (const blk of extra) {
        if (blk.type === "web_grounding") extraByProvider.set(blk.grounding.provider, blk);
      }
      const replaced = new Set<string>();
      const merged = existing.map((blk) => {
        if (blk.type === "web_grounding" && !blk.grounding.persistAllowed) {
          const replacement = extraByProvider.get(blk.grounding.provider);
          if (replacement) {
            replaced.add(blk.grounding.provider);
            return replacement;
          }
        }
        return blk;
      });
      for (const blk of extra) {
        if (blk.type !== "web_grounding" || !replaced.has(blk.grounding.provider)) {
          merged.push(blk);
        }
      }
      return { ...msg, blocks: merged };
    });
  }, []);
  const [sessionUsages, setSessionUsages] = useState<Record<string, UsageInfo>>({});
  const [pendingPermissionsBySession, setPendingPermissionsBySession] = useState<
    Record<string, PermissionRequestPayload[]>
  >({});
  const [pendingElicitationsBySession, setPendingElicitationsBySession] = useState<
    Record<string, ElicitationRequestPayload[]>
  >({});
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const messagesFetchSeqRef = resolveSharedMessagesFetchSeqRef(activeSessionRef, params.messagesFetchSeqRef);
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const onAppStateRestoredRef = useRef(onAppStateRestored);
  onAppStateRestoredRef.current = onAppStateRestored;
  const [commandsBySession, setCommandsBySession] = useState<
    Record<string, { providerId: ProviderId; commands: AvailableCommandItem[] }>
  >({});
  const [fileChangedSignal, setFileChangedSignal] = useState<{ filePath: string; seq: number } | null>(null);
  const [latestScheduleRun, setLatestScheduleRun] = useState<{
    taskId: string;
    run: ScheduledTaskRunRecord;
  } | null>(null);

  useEffect(() => {
    let deltaRafId: number | null = null;
    const burstBySession = new Map<string, { lastPaint: number; burstLength: number }>();
    const pendingSessions = new Set<string>();
    const cancelDeltaRaf = () => {
      if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(deltaRafId);
      }
      deltaRafId = null;
      pendingSessions.clear();
    };
    const flushLiveTurnsSnapshot = () => {
      cancelDeltaRaf();
      setLiveTurns(liveTurnsRef.current);
    };
    const scheduleDeltaFlush = (sessionId: string, length: number) => {
      // The first fragment and short responses stay responsive. As Markdown
      // grows, batch more fragments per parse per session. Non-text updates always flush.
      const state = burstBySession.get(sessionId) ?? { lastPaint: 0, burstLength: 0 };
      state.burstLength += length;
      burstBySession.set(sessionId, state);
      pendingSessions.add(sessionId);
      if (typeof requestAnimationFrame !== "function") {
        pendingSessions.clear();
        setLiveTurns(liveTurnsRef.current);
        return;
      }
      if (deltaRafId !== null) return;
      const paint = (now: number) => {
        let ready = pendingSessions.size === 0;
        for (const sid of pendingSessions) {
          const entry = burstBySession.get(sid);
          if (
            !entry ||
            entry.lastPaint === 0 ||
            now - entry.lastPaint >= Math.min(100, 25 + entry.burstLength / 42)
          ) {
            ready = true;
            break;
          }
        }
        if (!ready) {
          deltaRafId = requestAnimationFrame(paint);
          return;
        }
        for (const sid of pendingSessions) {
          const entry = burstBySession.get(sid);
          if (entry) entry.lastPaint = now;
        }
        pendingSessions.clear();
        deltaRafId = null;
        if (!mountedRef.current) return;
        setLiveTurns(liveTurnsRef.current);
      };
      deltaRafId = requestAnimationFrame(paint);
    };
    const unsub = window.veloom.chat.onEvent((ev) => {
      if (ev.type === "draft_proposed") {
        if (ev.draft.projectRoot !== activeProjectPathRef.current) return;
        setDrafts((prev) => [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)]);
        if (!navTabRef || navTabRef.current === "chat") {
          if (setChatRightPaneOpen) setChatRightPaneOpen(true);
          else setShowRightPane(true);
        }
        return;
      }

      if (ev.type === "theme_changed") {
        setSystemTheme(ev.resolvedTheme);
        return;
      }

      if (ev.type === "draft_updated") {
        setDrafts((prev) => prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d)));
        return;
      }

      if (ev.type === "schedule_run_updated") {
        setLatestScheduleRun({ taskId: ev.taskId, run: ev.run });
        if (ev.run.status === "succeeded" || ev.run.status === "partial") {
          void refreshLoomOverview().catch(() => {});
        }
        return;
      }

      if (ev.type === "config_updated") {
        if (activeSessionRef.current === ev.sessionId) {
          setProviderConfigs((prev) => ({ ...prev, [ev.config.providerId]: ev.config }));
        }
        return;
      }

      if (ev.type === "usage_update") {
        setSessionUsages((prev) => ({ ...prev, [ev.sessionId]: ev.usage }));
        return;
      }

      if (ev.type === "session_updated") {
        setSessions((prev) => prev.map((s) => (s.id === ev.session.id ? ev.session : s)));
        return;
      }

      if (ev.type === "commands_updated") {
        setCommandsBySession((prev) => ({
          ...prev,
          [ev.sessionId]: { providerId: ev.providerId, commands: ev.commands },
        }));
        return;
      }

      if (ev.type === "file_changed") {
        setFileChangedSignal((prev) => ({ filePath: ev.filePath, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }

      if (ev.type === "browser_open_url") {
        if (!isSafeBrowserOpenUrl(ev.url)) return;
        const hasActiveTurn = Object.keys(liveTurnsRef.current).length > 0;
        if (navTabRef && navTabRef.current !== "chat" && !hasActiveTurn) {
          return;
        }
        const now = Date.now();
        const recent = recentBrowserOpensRef.current.filter(
          (item) => now - item.ts < BROWSER_OPEN_BURST_WINDOW_MS
        );
        if (
          recent.some((item) => item.url === ev.url && now - item.ts < BROWSER_OPEN_DEDUPE_MS) ||
          recent.length >= BROWSER_OPEN_MAX_BURST
        ) {
          recentBrowserOpensRef.current = recent;
          return;
        }
        recent.push({ url: ev.url, ts: now });
        recentBrowserOpensRef.current = recent;
        const openBrowser = () => {
          if (!mountedRef.current) return;
          if (setChatRightPaneOpen) setChatRightPaneOpen(true);
          else setShowRightPane(true);
          enqueueWebUrl(ev.url);
        };
        if (hasActiveTurn && navTabRef && navTabRef.current !== "chat") {
          void Promise.resolve(navigateRef.current("chat"))
            .then((ok) => {
              if (ok === false) return;
              openBrowser();
            })
            .catch(() => {});
          return;
        }
        openBrowser();
        return;
      }

      if (ev.type === "browser_download_updated") {
        window.dispatchEvent(
          new CustomEvent("veloom:browser-download", {
            detail: {
              id: ev.id,
              fileName: ev.fileName,
              savePath: ev.savePath,
              receivedBytes: ev.receivedBytes,
              totalBytes: ev.totalBytes,
              state: ev.state,
            },
          })
        );
        return;
      }

      if (ev.type === "plugin_auth_changed") {
        setPluginAuthProbes((prev) => ({ ...prev, [ev.result.pluginKey]: ev.result }));
        if (ev.result.state === "ready" || ev.result.state === "disabled") {
          void reloadExtensions().catch(() => {});
        }
        return;
      }

      if (ev.type === "turn_started") {
        burstBySession.delete(ev.sessionId);
        const startedState: LiveTurnState = {
          providerId: ev.providerId,
          startedAt: ev.startedAt,
          stage: "connecting",
          stageLabel: t("ah.stream.connecting"),
          blocks: [],
        };
        liveTurnsRef.current = { ...liveTurnsRef.current, [ev.sessionId]: startedState };
        flushLiveTurnsSnapshot();
        setSessions((prev) =>
          prev.map((s) =>
            s.id === ev.sessionId ? { ...s, messageCount: Math.max(1, s.messageCount ?? 0) } : s
          )
        );
        if (ev.sessionId === activeSessionRef.current) {
          setErrorText(null);
          const seq = ++messagesFetchSeqRef.current;
          void fetchTranscript(ev.sessionId, messagesFetchSeqRef)
            .then((msgs) => {
              if (
                mountedRef.current &&
                seq === messagesFetchSeqRef.current &&
                activeSessionRef.current === ev.sessionId
              ) {
                const hydrated = hydrateEphemeralGrounding(msgs);
                setMessages((prev) =>
                  hydrated.length ||
                  !prev.some((m) => m.id.startsWith("local-") && m.sessionId === ev.sessionId)
                    ? hydrated
                    : prev
                );
              }
            })
            .catch(() => {});
        }
        return;
      }

      if (ev.type === "turn_steer_committed") {
        burstBySession.delete(ev.sessionId);
        const nextLiveState: LiveTurnState = {
          providerId: ev.providerId,
          startedAt: ev.startedAt,
          stage: "waiting_response",
          stageLabel: t("ah.stream.connecting"),
          blocks: [],
        };
        liveTurnsRef.current = { ...liveTurnsRef.current, [ev.sessionId]: nextLiveState };
        flushLiveTurnsSnapshot();
        if (ev.sessionId === activeSessionRef.current) {
          messagesFetchSeqRef.current += 1;
          setMessages((prev) => {
            const next = [...prev];
            if (ev.assistantMessage && !next.some((m) => m.id === ev.assistantMessage!.id)) {
              next.push(ev.assistantMessage);
            }
            if (!next.some((m) => m.id === ev.userMessage.id)) {
              next.push(ev.userMessage);
            }
            return next;
          });
        }
        return;
      }

      if (ev.type === "turn_released") {
        burstBySession.delete(ev.sessionId);
        if (ev.outcome === "cancelled") {
          if (ev.sessionId in liveTurnsRef.current) {
            const nextRef = { ...liveTurnsRef.current };
            delete nextRef[ev.sessionId];
            liveTurnsRef.current = nextRef;
          }
          setInlineAiTasksByFile((prev) => {
            let changed = false;
            const next: typeof prev = {};
            for (const [fp, task] of Object.entries(prev)) {
              if (task.sessionId === ev.sessionId && task.phase === "running") {
                next[fp] = { ...task, phase: "reply" };
                changed = true;
              } else {
                next[fp] = task;
              }
            }
            return changed ? next : prev;
          });
        }
        flushLiveTurnsSnapshot();
        return;
      }

      if (ev.type === "turn_stage") {
        const curRef = liveTurnsRef.current[ev.sessionId];
        // Some providers emit the current stage before every text fragment.
        // An unchanged label must not force a reparse of all pending Markdown.
        if (curRef && curRef.stage === ev.stage && curRef.stageLabel === ev.label) return;
        if (curRef) {
          liveTurnsRef.current = {
            ...liveTurnsRef.current,
            [ev.sessionId]: { ...curRef, stage: ev.stage, stageLabel: ev.label },
          };
          flushLiveTurnsSnapshot();
          return;
        }
        setLiveTurns((prev) => {
          const cur = prev[ev.sessionId];
          if (!cur) return prev;
          return {
            ...prev,
            [ev.sessionId]: { ...cur, stage: ev.stage, stageLabel: ev.label },
          };
        });
        return;
      }

      if (
        ev.type === "loom_recall" ||
        ev.type === "text_delta" ||
        ev.type === "image_block" ||
        ev.type === "thought_delta" ||
        ev.type === "tool_call" ||
        ev.type === "tool_call_update" ||
        ev.type === "plan_update" ||
        ev.type === "plan_removed" ||
        ev.type === "notice" ||
        ev.type === "compaction_update" ||
        ev.type === "web_grounding"
      ) {
        const curRef = liveTurnsRef.current[ev.sessionId];
        if (curRef) {
          liveTurnsRef.current = {
            ...liveTurnsRef.current,
            [ev.sessionId]: {
              ...curRef,
              blocks: applyStreamEventToBlocks(curRef.blocks, ev),
            },
          };
          if (ev.type === "text_delta" || ev.type === "thought_delta") {
            scheduleDeltaFlush(ev.sessionId, ev.text.length);
          } else {
            flushLiveTurnsSnapshot();
          }
          return;
        }
        setLiveTurns((prev) => {
          const cur = prev[ev.sessionId];
          if (!cur) return prev;
          return {
            ...prev,
            [ev.sessionId]: {
              ...cur,
              blocks: applyStreamEventToBlocks(cur.blocks, ev),
            },
          };
        });
        return;
      }

      if (ev.type === "permission_request") {
        setPendingPermissionsBySession((prev) => {
          const queue = prev[ev.sessionId] ?? [];
          if (queue.some((item) => item.requestId === ev.request.requestId)) return prev;
          return { ...prev, [ev.sessionId]: [...queue, ev.request] };
        });
        return;
      }

      if (ev.type === "permission_resolved") {
        setPendingPermissionsBySession((prev) => {
          const queue = prev[ev.sessionId];
          if (!queue || queue.length === 0) return prev;
          const nextQueue = queue.filter((item) => item.requestId !== ev.requestId);
          if (nextQueue.length === queue.length) return prev;
          const next = { ...prev };
          if (nextQueue.length === 0) delete next[ev.sessionId];
          else next[ev.sessionId] = nextQueue;
          return next;
        });
        return;
      }

      if (ev.type === "elicitation_request") {
        setPendingElicitationsBySession((prev) => {
          const queue = prev[ev.sessionId] ?? [];
          if (queue.some((item) => item.requestId === ev.request.requestId)) return prev;
          return { ...prev, [ev.sessionId]: [...queue, ev.request] };
        });
        return;
      }

      if (ev.type === "elicitation_resolved") {
        setPendingElicitationsBySession((prev) => {
          const queue = prev[ev.sessionId];
          if (!queue || queue.length === 0) return prev;
          const nextQueue = queue.filter((item) => item.requestId !== ev.requestId);
          if (nextQueue.length === queue.length) return prev;
          const next = { ...prev };
          if (nextQueue.length === 0) delete next[ev.sessionId];
          else next[ev.sessionId] = nextQueue;
          return next;
        });
        return;
      }

      if (ev.type === "session_compacted") {
        if (ev.sessionId === activeSessionRef.current) {
          const seq = ++messagesFetchSeqRef.current;
          void fetchTranscript(ev.sessionId, messagesFetchSeqRef)
            .then((msgs) => {
              if (
                mountedRef.current &&
                seq === messagesFetchSeqRef.current &&
                activeSessionRef.current === ev.sessionId
              ) {
                setMessages(hydrateEphemeralGrounding(msgs));
              }
            })
            .catch(() => {});
        }
        return;
      }

      if (ev.type === "turn_completed") {
        burstBySession.delete(ev.sessionId);
        const liveRef = liveTurnsRef.current[ev.sessionId];
        if (liveRef) {
          const ephemeral = liveRef.blocks.filter(
            (b) => b.type === "web_grounding" && !b.grounding.persistAllowed
          );
          if (ephemeral.length > 0 && ev.message?.id) {
            ephemeralGroundingRef.current.set(ev.message.id, ephemeral);
          }
          const nextRef = { ...liveTurnsRef.current };
          delete nextRef[ev.sessionId];
          liveTurnsRef.current = nextRef;
        }
        flushLiveTurnsSnapshot();
        setPendingPermissionsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setPendingElicitationsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setInlineAiTasksByFile((prev) => {
          let changed = false;
          const next: typeof prev = {};
          for (const [fp, task] of Object.entries(prev)) {
            if (task.sessionId === ev.sessionId && task.phase === "running") {
              next[fp] = { ...task, phase: "reply" };
              changed = true;
            } else {
              next[fp] = task;
            }
          }
          if (changed) void refreshDrafts();
          return changed ? next : prev;
        });
        if (ev.sessionId === activeSessionRef.current) {
          const seq = ++messagesFetchSeqRef.current;
          void fetchTranscript(ev.sessionId, messagesFetchSeqRef)
            .then((messages) => {
              if (
                mountedRef.current &&
                seq === messagesFetchSeqRef.current &&
                activeSessionRef.current === ev.sessionId
              ) {
                setMessages(hydrateEphemeralGrounding(messages));
              }
            })
            .catch(() => {});
        }
        if (activeProjectId) {
          const capturedProjectId = activeProjectId;
          void window.veloom.sessions.list(capturedProjectId, searchQueryRef.current).then((list) => {
            if (activeProjectIdRef.current === capturedProjectId) {
              setSessions(list);
            }
          });
        }
        return;
      }

      if (ev.type === "app_state_restored") {
        burstBySession.clear();
        cancelDeltaRaf();
        messagesFetchSeqRef.current += 1;
        liveTurnsRef.current = {};
        ephemeralGroundingRef.current.clear();
        setLiveTurns({});
        setPendingPermissionsBySession({});
        setPendingElicitationsBySession({});
        setErrorText(null);
        onAppStateRestoredRef.current?.();
        return;
      }

      if (ev.type === "turn_error") {
        burstBySession.delete(ev.sessionId);
        if (ev.sessionId in liveTurnsRef.current) {
          const nextRef = { ...liveTurnsRef.current };
          delete nextRef[ev.sessionId];
          liveTurnsRef.current = nextRef;
        }
        flushLiveTurnsSnapshot();
        setSessions((prev) =>
          prev.map((s) =>
            s.id === ev.sessionId ? { ...s, messageCount: Math.max(1, s.messageCount ?? 0) } : s
          )
        );
        setPendingPermissionsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setPendingElicitationsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        setInlineAiTasksByFile((prev) => {
          let changed = false;
          const next: typeof prev = {};
          for (const [fp, task] of Object.entries(prev)) {
            if (task.sessionId === ev.sessionId && task.phase === "running") {
              next[fp] = { ...task, phase: "reply" };
              changed = true;
            } else {
              next[fp] = task;
            }
          }
          return changed ? next : prev;
        });
        if (ev.sessionId === activeSessionRef.current) {
          setErrorText(ev.error);
          const seq = ++messagesFetchSeqRef.current;
          void fetchTranscript(ev.sessionId, messagesFetchSeqRef)
            .then((msgs) => {
              if (
                mountedRef.current &&
                seq === messagesFetchSeqRef.current &&
                activeSessionRef.current === ev.sessionId
              ) {
                setMessages(hydrateEphemeralGrounding(msgs));
              }
            })
            .catch(() => {});
        }
      }
    });
    return () => {
      cancelDeltaRaf();
      unsub();
    };
  }, [activeProjectId]);

  const activeLiveTurn = activeSessionId ? (liveTurns[activeSessionId] ?? null) : null;
  const isStreaming = activeLiveTurn !== null;
  const streamingSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(liveTurns)),
    [liveTurns]
  );
  const streamingSessionId = useMemo(() => Object.keys(liveTurns)[0] ?? null, [liveTurns]);
  const pendingPermission = activeSessionId
    ? (pendingPermissionsBySession[activeSessionId]?.[0] ?? null)
    : null;
  const pendingElicitationQueue = activeSessionId
    ? (pendingElicitationsBySession[activeSessionId] ?? [])
    : [];
  const pendingElicitation = pendingElicitationQueue[0] ?? null;
  const pendingElicitationCount = pendingElicitationQueue.length;
  const activeUsage = activeSessionId ? (sessionUsages[activeSessionId] ?? null) : null;

  const submitElicitation = useCallback(
    async (sessionId: string, requestId: string, decision: ElicitationDecisionPayload) => {
      const res = await window.veloom.chat.respondElicitation(requestId, decision, sessionId);
      if (!res?.ok) throw new Error(t("ah.stream.elicitationSubmitFailed"));
      setPendingElicitationsBySession((prev) => {
        const queue = prev[sessionId];
        if (!queue) return prev;
        const remaining = queue.filter((item) => item.requestId !== requestId);
        const next = { ...prev };
        if (remaining.length === 0) delete next[sessionId];
        else next[sessionId] = remaining;
        return next;
      });
    },
    []
  );

  const handleElicitationDecision = useCallback(
    async (requestId: string, decision: ElicitationDecisionPayload) => {
      const target = pendingElicitationQueue.find((item) => item.requestId === requestId);
      if (target) await submitElicitation(target.sessionId, requestId, decision);
    },
    [pendingElicitationQueue, submitElicitation]
  );
  const loomiElicitations = useMemo(
    () =>
      Object.entries(pendingElicitationsBySession).flatMap(([sessionId, queue]) =>
        sessionId.startsWith("loomi:") ? queue.filter((item) => item.sessionId === sessionId) : []
      ),
    [pendingElicitationsBySession]
  );
  const loomiPermissions = useMemo(
    () =>
      Object.entries(pendingPermissionsBySession).flatMap(([sessionId, queue]) =>
        sessionId.startsWith("loomi:") ? queue.filter((item) => item.sessionId === sessionId) : []
      ),
    [pendingPermissionsBySession]
  );
  const respondToLoomi = useCallback(
    async (sessionId: string, requestId: string, decision: ElicitationDecisionPayload) => {
      if (
        !sessionId.startsWith("loomi:") ||
        !pendingElicitationsBySession[sessionId]?.some(
          (item) => item.sessionId === sessionId && item.requestId === requestId
        )
      )
        throw new Error(t("ah.stream.requestEnded"));
      await submitElicitation(sessionId, requestId, decision);
    },
    [pendingElicitationsBySession, submitElicitation]
  );
  const respondPermissionToLoomi = useCallback(
    async (sessionId: string, requestId: string, optionId: string | null) => {
      if (
        !sessionId.startsWith("loomi:") ||
        !pendingPermissionsBySession[sessionId]?.some(
          (item) => item.sessionId === sessionId && item.requestId === requestId
        )
      )
        throw new Error(t("ah.stream.confirmEnded"));
      const res = await window.veloom.chat.respondPermission(requestId, optionId);
      if (!res?.ok) throw new Error(t("ah.stream.permissionSubmitFailed"));
      setPendingPermissionsBySession((prev) => {
        const queue = prev[sessionId];
        if (!queue) return prev;
        const remaining = queue.filter((item) => item.requestId !== requestId);
        const next = { ...prev };
        if (remaining.length === 0) delete next[sessionId];
        else next[sessionId] = remaining;
        return next;
      });
    },
    [pendingPermissionsBySession]
  );

  const activeAvailableCommands =
    activeSessionId && commandsBySession[activeSessionId]?.providerId === currentProviderId
      ? commandsBySession[activeSessionId]!.commands
      : (currentProviderConfig?.commands ?? []);
  const hasNativeCompactCommand =
    !currentProviderId.startsWith("api:") &&
    activeAvailableCommands.some((cmd) => cmd.name.trim().replace(/^\/+/, "").toLowerCase() === "compact");

  return {
    liveTurns,
    hydrateEphemeralGrounding,
    loomiElicitations,
    loomiPermissions,
    respondToLoomi,
    respondPermissionToLoomi,
    sessionUsages,
    pendingPermissionsBySession,
    setPendingPermissionsBySession,
    pendingElicitationsBySession,
    setPendingElicitationsBySession,
    commandsBySession,
    fileChangedSignal,
    latestScheduleRun,
    activeLiveTurn,
    isStreaming,
    streamingSessionId,
    streamingSessionIds,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount,
    activeUsage,
    handleElicitationDecision,
    hasNativeCompactCommand,
  };
}
