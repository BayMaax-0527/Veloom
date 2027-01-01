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
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { publishFileChanged } from "../components/FileChangeBus.js";
import { invalidateLocalImageDataUrlCache } from "../components/markdown/RichFormattingPure.js";
import { publishProjectFileDeleted } from "../components/SpaceViewHelpers.js";
import { publishWorkbenchFocus } from "../components/WorkbenchFocusEvents.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab, InlineAiTaskState, LiveTurnState } from "./AppTypes.js";
import {
  sessionsListSeqRef,
  upsertSessionRecordCache,
  upsertSessionRecordsCache,
} from "./ChatSharedState.js";
import {
  BROWSER_OPEN_BURST_WINDOW_MS,
  BROWSER_OPEN_DEDUPE_MS,
  BROWSER_OPEN_MAX_BURST,
  createPendingDeltaQueue,
  isSafeBrowserOpenUrl,
  MAX_COMMANDS_BY_SESSION_ENTRIES,
  MAX_EPHEMERAL_GROUNDING_ENTRIES,
  MAX_SESSION_USAGES_ENTRIES,
  mergeEphemeralGroundingBlocks,
  reconcileStreamingSessionIds,
  setBoundedRecordEntry,
} from "./ChatStreamHelpers.js";

export { isSafeBrowserOpenUrl, reconcileStreamingSessionIds, setBoundedRecordEntry };

import { publishProjectPathChange } from "./ProjectPathChanges.js";
import { fetchTranscript, resolveSharedMessagesFetchSeqRef } from "./UseWorkspaceBootstrap.js";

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
  const { activeSessionId, currentProviderId, currentProviderConfig, activeSessionRef } = params;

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
      return { ...msg, blocks: mergeEphemeralGroundingBlocks(msg.blocks ?? [], extra) };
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
  const prevProjectIdRef = useRef(params.activeProjectId);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (prevProjectIdRef.current !== params.activeProjectId) {
      prevProjectIdRef.current = params.activeProjectId;
      invalidateLocalImageDataUrlCache();
    }
  }, [params.activeProjectId]);
  const messagesFetchSeqRef = resolveSharedMessagesFetchSeqRef(activeSessionRef, params.messagesFetchSeqRef);
  const latestRef = useRef({ params, messagesFetchSeqRef });
  latestRef.current = { params, messagesFetchSeqRef };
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
    const pendingDeltasBySession = createPendingDeltaQueue();
    const applyQueuedDeltasForSession = (sessionId: string) => {
      liveTurnsRef.current = pendingDeltasBySession.applyForSession(liveTurnsRef.current, sessionId);
    };
    const applyAllQueuedDeltas = () => {
      liveTurnsRef.current = pendingDeltasBySession.applyAll(liveTurnsRef.current);
    };
    const cancelDeltaRaf = () => {
      if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(deltaRafId);
      }
      deltaRafId = null;
      pendingSessions.clear();
    };
    const flushLiveTurnsSnapshot = () => {
      cancelDeltaRaf();
      applyAllQueuedDeltas();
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
        applyAllQueuedDeltas();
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
        applyAllQueuedDeltas();
        setLiveTurns(liveTurnsRef.current);
      };
      deltaRafId = requestAnimationFrame(paint);
    };
    const unsub = getVeloomClient().chat.onEvent((ev) => {
      const { params: cur, messagesFetchSeqRef: fetchSeqRef } = latestRef.current;

      if (ev.type === "draft_proposed") {
        const root = cur.activeProjectPathRef.current;
        const matchesProject = ev.draft.projectRoot
          ? sameWorkspacePath(ev.draft.projectRoot, root)
          : Boolean(ev.draft.filePath && root && isPathWithinRoot(ev.draft.filePath, root));
        if (!matchesProject) return;
        cur.setDrafts((prev) => [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)]);
        if (!cur.navTabRef || cur.navTabRef.current === "chat") {
          if (cur.setChatRightPaneOpen) cur.setChatRightPaneOpen(true);
          else cur.setShowRightPane(true);
        }
        return;
      }

      if (ev.type === "theme_changed") {
        cur.setSystemTheme(ev.resolvedTheme);
        return;
      }

      if (ev.type === "draft_updated") {
        const root = cur.activeProjectPathRef.current;
        const matchesProject = ev.draft.projectRoot
          ? sameWorkspacePath(ev.draft.projectRoot, root)
          : Boolean(ev.draft.filePath && root && isPathWithinRoot(ev.draft.filePath, root));
        if (!matchesProject) return;
        cur.setDrafts((prev) =>
          prev.some((d) => d.draftId === ev.draft.draftId)
            ? prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d))
            : [ev.draft, ...prev]
        );
        return;
      }

      if (ev.type === "workbench_focus") {
        if (!sameWorkspacePath(ev.projectRoot, cur.activeProjectPathRef.current)) return;
        if (!cur.navTabRef || cur.navTabRef.current === "chat") {
          if (cur.setChatRightPaneOpen) cur.setChatRightPaneOpen(true, ev.sessionId);
          else cur.setShowRightPane(true);
        }
        publishWorkbenchFocus({
          projectRoot: ev.projectRoot,
          view: ev.view,
          path: ev.path,
          relativePath: ev.relativePath,
          draftId: ev.draftId,
          anchor: ev.anchor,
        });
        return;
      }

      if (ev.type === "schedule_run_updated") {
        setLatestScheduleRun({ taskId: ev.taskId, run: ev.run });
        if (ev.run.status === "succeeded" || ev.run.status === "partial") {
          void cur.refreshLoomOverview().catch(() => {});
        }
        return;
      }

      if (ev.type === "config_updated") {
        if (cur.activeSessionRef.current === ev.sessionId) {
          cur.setProviderConfigs((prev) => ({ ...prev, [ev.config.providerId]: ev.config }));
        }
        return;
      }

      if (ev.type === "usage_update") {
        setSessionUsages((prev) =>
          setBoundedRecordEntry(prev, ev.sessionId, ev.usage, MAX_SESSION_USAGES_ENTRIES)
        );
        return;
      }

      if (ev.type === "session_updated") {
        upsertSessionRecordCache(ev.session);
        cur.setSessions((prev) => prev.map((s) => (s.id === ev.session.id ? ev.session : s)));
        return;
      }

      if (ev.type === "commands_updated") {
        setCommandsBySession((prev) =>
          setBoundedRecordEntry(
            prev,
            ev.sessionId,
            { providerId: ev.providerId, commands: ev.commands },
            MAX_COMMANDS_BY_SESSION_ENTRIES
          )
        );
        return;
      }

      if (ev.type === "file_changed") {
        invalidateLocalImageDataUrlCache(ev.filePath);
        publishFileChanged(ev.filePath);
        setFileChangedSignal((prev) => ({ filePath: ev.filePath, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }

      if (ev.type === "project_path_changed") {
        for (const c of ev.changes) {
          publishProjectPathChange({ root: ev.projectRoot, from: c.from, to: c.to, directory: true });
        }
        return;
      }

      if (ev.type === "project_file_deleted") {
        publishProjectFileDeleted({ root: ev.projectRoot, path: ev.path, directory: true });
        return;
      }

      if (ev.type === "browser_open_url") {
        if (!isSafeBrowserOpenUrl(ev.url)) return;
        const scopedEv = ev as typeof ev & {
          sessionId?: string;
          projectId?: string;
          source?: "bridge" | "webview";
        };
        const matchesActiveProject = !scopedEv.projectId || scopedEv.projectId === cur.activeProjectId;
        const matchesActiveSession = scopedEv.sessionId
          ? scopedEv.sessionId === cur.activeSessionRef.current
          : Boolean(cur.activeSessionRef.current && cur.activeSessionRef.current in liveTurnsRef.current);
        if (!matchesActiveProject) {
          return;
        }
        if (scopedEv.sessionId && !matchesActiveSession) {
          return;
        }
        const hasActiveTurn = matchesActiveSession
          ? Boolean(cur.activeSessionRef.current && cur.activeSessionRef.current in liveTurnsRef.current)
          : Object.keys(liveTurnsRef.current).length > 0;
        if (cur.navTabRef && cur.navTabRef.current !== "chat" && !matchesActiveSession) {
          return;
        }
        if (cur.navTabRef && cur.navTabRef.current !== "chat" && !hasActiveTurn) {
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
          const live = latestRef.current.params;
          if (live.setChatRightPaneOpen) live.setChatRightPaneOpen(true);
          else live.setShowRightPane(true);
          live.enqueueWebUrl(ev.url);
        };
        if (hasActiveTurn && cur.navTabRef && cur.navTabRef.current !== "chat") {
          void Promise.resolve(cur.navigateRef.current("chat"))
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
        cur.setPluginAuthProbes((prev) => ({ ...prev, [ev.result.pluginKey]: ev.result }));
        if (ev.result.state === "ready" || ev.result.state === "disabled") {
          void cur.reloadExtensions().catch(() => {});
        }
        return;
      }

      if (ev.type === "turn_started") {
        burstBySession.delete(ev.sessionId);
        pendingDeltasBySession.delete(ev.sessionId);
        const startedState: LiveTurnState = {
          providerId: ev.providerId,
          startedAt: ev.startedAt,
          stage: "connecting",
          stageLabel: t("ah.stream.connecting"),
          blocks: [],
        };
        liveTurnsRef.current = { ...liveTurnsRef.current, [ev.sessionId]: startedState };
        flushLiveTurnsSnapshot();
        cur.setSessions((prev) =>
          prev.map((s) =>
            s.id === ev.sessionId ? { ...s, messageCount: Math.max(1, s.messageCount ?? 0) } : s
          )
        );
        if (ev.sessionId === cur.activeSessionRef.current) {
          cur.setErrorText(null);
          const seq = ++fetchSeqRef.current;
          void fetchTranscript(ev.sessionId, fetchSeqRef)
            .then((msgs) => {
              const live = latestRef.current.params;
              if (
                mountedRef.current &&
                seq === fetchSeqRef.current &&
                live.activeSessionRef.current === ev.sessionId
              ) {
                const hydrated = hydrateEphemeralGrounding(msgs);
                live.setMessages((prev) =>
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
        pendingDeltasBySession.delete(ev.sessionId);
        const nextLiveState: LiveTurnState = {
          providerId: ev.providerId,
          startedAt: ev.startedAt,
          stage: "waiting_response",
          stageLabel: t("ah.stream.connecting"),
          blocks: [],
        };
        liveTurnsRef.current = { ...liveTurnsRef.current, [ev.sessionId]: nextLiveState };
        flushLiveTurnsSnapshot();
        if (ev.sessionId === cur.activeSessionRef.current) {
          fetchSeqRef.current += 1;
          cur.setMessages((prev) => {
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
        pendingDeltasBySession.delete(ev.sessionId);
        // Always clean up liveTurns on turn_released (not only outcome === "cancelled") so retry-cancel
        // or teardown errors never leave a zombie isStreaming === true lock.
        if (ev.sessionId in liveTurnsRef.current) {
          const nextRef = { ...liveTurnsRef.current };
          delete nextRef[ev.sessionId];
          liveTurnsRef.current = nextRef;
        }
        cur.setInlineAiTasksByFile((prev) => {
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
          const curTurn = prev[ev.sessionId];
          if (!curTurn) return prev;
          return {
            ...prev,
            [ev.sessionId]: { ...curTurn, stage: ev.stage, stageLabel: ev.label },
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
          if (ev.type === "text_delta" || ev.type === "thought_delta") {
            pendingDeltasBySession.enqueue(ev.sessionId, ev.type, ev.text);
            scheduleDeltaFlush(ev.sessionId, ev.text.length);
          } else {
            applyQueuedDeltasForSession(ev.sessionId);
            const latestTurn = liveTurnsRef.current[ev.sessionId];
            if (latestTurn) {
              liveTurnsRef.current = {
                ...liveTurnsRef.current,
                [ev.sessionId]: {
                  ...latestTurn,
                  blocks: applyStreamEventToBlocks(latestTurn.blocks, ev),
                },
              };
            }
            flushLiveTurnsSnapshot();
          }
          return;
        }
        setLiveTurns((prev) => {
          const curTurn = prev[ev.sessionId];
          if (!curTurn) return prev;
          return {
            ...prev,
            [ev.sessionId]: {
              ...curTurn,
              blocks: applyStreamEventToBlocks(curTurn.blocks, ev),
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
        if (ev.sessionId === cur.activeSessionRef.current) {
          const seq = ++fetchSeqRef.current;
          void fetchTranscript(ev.sessionId, fetchSeqRef)
            .then((msgs) => {
              const live = latestRef.current.params;
              if (
                mountedRef.current &&
                seq === fetchSeqRef.current &&
                live.activeSessionRef.current === ev.sessionId
              ) {
                live.setMessages(hydrateEphemeralGrounding(msgs));
              }
            })
            .catch(() => {});
        }
        return;
      }

      if (ev.type === "turn_completed") {
        burstBySession.delete(ev.sessionId);
        applyQueuedDeltasForSession(ev.sessionId);
        const liveRef = liveTurnsRef.current[ev.sessionId];
        if (liveRef) {
          const ephemeral = liveRef.blocks.filter(
            (b) => b.type === "web_grounding" && !b.grounding.persistAllowed
          );
          if (ephemeral.length > 0 && ev.message?.id) {
            const cache = ephemeralGroundingRef.current;
            if (cache.has(ev.message.id)) cache.delete(ev.message.id);
            cache.set(ev.message.id, ephemeral);
            if (cache.size > MAX_EPHEMERAL_GROUNDING_ENTRIES) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
          }
          const nextRef = { ...liveTurnsRef.current };
          delete nextRef[ev.sessionId];
          liveTurnsRef.current = nextRef;
        }
        flushLiveTurnsSnapshot();
        if (ev.sessionId === cur.activeSessionRef.current && ev.message) {
          const optimisticMsg = hydrateEphemeralGrounding([ev.message])[0];
          if (optimisticMsg) {
            cur.setMessages((prev) =>
              prev.some((m) => m.id === optimisticMsg.id) ? prev : [...prev, optimisticMsg]
            );
          }
        }
        setPendingPermissionsBySession((prev) => {
          const queue = prev[ev.sessionId];
          if (!queue) return prev;
          const kept = queue.filter((item) => item.lifecycleOwned === true);
          if (kept.length === queue.length) return prev;
          const next = { ...prev };
          if (kept.length === 0) delete next[ev.sessionId];
          else next[ev.sessionId] = kept;
          return next;
        });
        setPendingElicitationsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        cur.setInlineAiTasksByFile((prev) => {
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
          if (changed) void latestRef.current.params.refreshDrafts();
          return changed ? next : prev;
        });
        if (ev.sessionId === cur.activeSessionRef.current) {
          const seq = ++fetchSeqRef.current;
          void fetchTranscript(ev.sessionId, fetchSeqRef)
            .then((messages) => {
              const live = latestRef.current.params;
              if (
                mountedRef.current &&
                seq === fetchSeqRef.current &&
                live.activeSessionRef.current === ev.sessionId
              ) {
                live.setMessages(hydrateEphemeralGrounding(messages));
              }
            })
            .catch(() => {});
        }
        const capturedProjectId = cur.activeProjectId;
        const capturedQuery = cur.searchQueryRef.current;
        if (capturedProjectId) {
          const listSeq = ++sessionsListSeqRef.current;
          void getVeloomClient()
            .sessions.list(capturedProjectId, capturedQuery)
            .then((list) => {
              const live = latestRef.current.params;
              if (
                mountedRef.current &&
                listSeq === sessionsListSeqRef.current &&
                live.activeProjectId === capturedProjectId &&
                live.searchQueryRef.current === capturedQuery
              ) {
                upsertSessionRecordsCache(list);
                live.setSessions(list);
              }
            })
            .catch(() => {});
        }
        return;
      }

      if (ev.type === "app_state_restored") {
        burstBySession.clear();
        pendingDeltasBySession.clear();
        cancelDeltaRaf();
        fetchSeqRef.current += 1;
        liveTurnsRef.current = {};
        ephemeralGroundingRef.current.clear();
        setLiveTurns({});
        setPendingPermissionsBySession({});
        setPendingElicitationsBySession({});
        cur.setErrorText(null);
        cur.onAppStateRestored?.();
        return;
      }

      if (ev.type === "turn_error") {
        burstBySession.delete(ev.sessionId);
        pendingDeltasBySession.delete(ev.sessionId);
        if (ev.sessionId in liveTurnsRef.current) {
          const nextRef = { ...liveTurnsRef.current };
          delete nextRef[ev.sessionId];
          liveTurnsRef.current = nextRef;
        }
        flushLiveTurnsSnapshot();
        cur.setSessions((prev) =>
          prev.map((s) =>
            s.id === ev.sessionId ? { ...s, messageCount: Math.max(1, s.messageCount ?? 0) } : s
          )
        );
        setPendingPermissionsBySession((prev) => {
          const queue = prev[ev.sessionId];
          if (!queue) return prev;
          const kept = queue.filter((item) => item.lifecycleOwned === true);
          if (kept.length === queue.length) return prev;
          const next = { ...prev };
          if (kept.length === 0) delete next[ev.sessionId];
          else next[ev.sessionId] = kept;
          return next;
        });
        setPendingElicitationsBySession((prev) => {
          if (!(ev.sessionId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.sessionId];
          return next;
        });
        cur.setInlineAiTasksByFile((prev) => {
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
        if (ev.sessionId === cur.activeSessionRef.current) {
          cur.setErrorText(ev.error);
          const seq = ++fetchSeqRef.current;
          void fetchTranscript(ev.sessionId, fetchSeqRef)
            .then((msgs) => {
              const live = latestRef.current.params;
              if (
                mountedRef.current &&
                seq === fetchSeqRef.current &&
                live.activeSessionRef.current === ev.sessionId
              ) {
                live.setMessages(hydrateEphemeralGrounding(msgs));
              }
            })
            .catch(() => {});
        }
      }
    });
    return () => {
      cancelDeltaRaf();
      pendingDeltasBySession.clear();
      unsub();
    };
  }, [hydrateEphemeralGrounding]);

  const activeLiveTurn = activeSessionId ? (liveTurns[activeSessionId] ?? null) : null;
  const isStreaming = activeLiveTurn !== null;
  const streamingSessionIdsRef = useRef<ReadonlySet<string>>(new Set());
  const streamingSessionIds = useMemo<ReadonlySet<string>>(() => {
    const next = reconcileStreamingSessionIds(streamingSessionIdsRef.current, liveTurns);
    streamingSessionIdsRef.current = next;
    return next;
  }, [liveTurns]);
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
      const res = await getVeloomClient().chat.respondElicitation(requestId, decision, sessionId);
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
      const res = await getVeloomClient().chat.respondPermission(requestId, optionId);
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
