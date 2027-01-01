import type { PlanReviewRequest, ProjectRecord, ScheduledTaskRecord, SearchLocation } from "@veloom/shared";
import {
  isDetachedWorkbenchWindowId,
  type WorkbenchForwardToChatPayload,
  type WorkbenchPersistedDetachedWindow,
  type WorkbenchSerializedTab,
  type WorkbenchStateUpdatePayload,
  type WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { alignPathToRoot, isAbsoluteWorkspacePath, joinWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ArtifactPreviewRequest,
  PlanPreviewRequest,
  SidechatTabRequest,
  SubagentTabRequest,
  WorkbenchTabs,
} from "../components/RightWorkbenchPane.js";
import { getDetachableTabIds, reorderWorkbenchTabs } from "../components/RightWorkbenchTabActions.js";
import type { RightTabItem } from "../components/RightWorkbenchTypes.js";
import type { ScheduleSidebarView } from "../components/SchedulesView.js";
import { mergeIncomingWorkbenchTabs } from "../components/WorkbenchDockRoutingHelpers.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import {
  loadPersistedDetachedWorkbenches,
  loadPersistedRightPaneScopes,
  savePersistedDetachedWorkbenches,
  savePersistedRightPaneScopes,
} from "./WorkspaceScenePersistence.js";

export interface WebUrlRequest {
  url: string;
  seq: number;
}

export interface PendingWorkbenchForward {
  payload: WorkbenchForwardToChatPayload;
  expectedProjectId: string | null;
  expectedSessionId: string | null | undefined;
}

export interface PendingCrossProjectDock {
  projectId: string;
  targetSessionId: string | null;
}

export function useSyncedState<T>(
  initial: T | (() => T)
): [T, React.Dispatch<React.SetStateAction<T>>, React.MutableRefObject<T>] {
  const [value, setValueState] = useState<T>(initial);
  const valueRef = useRef<T>(value);
  valueRef.current = value;
  const setValue = useCallback<React.Dispatch<React.SetStateAction<T>>>((next) => {
    if (typeof next !== "function") {
      valueRef.current = next;
    }
    setValueState((prev) => {
      const resolved = typeof next === "function" ? (next as (cur: T) => T)(prev) : next;
      valueRef.current = resolved;
      return resolved;
    });
  }, []);
  return [value, setValue, valueRef];
}

export type RightPaneScopeKey = `chat:session:${string}` | `chat:draft:${string}` | "loomi";

export function resolveChatRightPaneScopeKey(
  activeProjectId: string | null,
  activeSessionId: string | null
): `chat:session:${string}` | `chat:draft:${string}` {
  return activeSessionId ? `chat:session:${activeSessionId}` : `chat:draft:${activeProjectId ?? "__none__"}`;
}

export function resolveRightPaneScopeKey(
  navTab: AppNavTab,
  activeProjectId: string | null,
  activeSessionId: string | null
): RightPaneScopeKey | null {
  if (navTab === "loom" || navTab === "todo") return "loomi";
  if (navTab === "chat") return resolveChatRightPaneScopeKey(activeProjectId, activeSessionId);
  return null;
}

export interface UseRightPaneStateOptions {
  navTab: AppNavTab;
  activeProjectId: string | null;
  activeSessionId: string | null;
  navTabRef: React.RefObject<AppNavTab>;
  activeProjectIdRef: React.RefObject<string | null>;
  activeSessionRef: React.RefObject<string | null>;
}

export function useRightPaneState({
  navTab,
  activeProjectId,
  activeSessionId,
  navTabRef,
  activeProjectIdRef,
  activeSessionRef,
}: UseRightPaneStateOptions) {
  const [scheduleView, setScheduleView] = useState<ScheduleSidebarView>("all");
  const [scheduleTasks, setScheduleTasks] = useState<ScheduledTaskRecord[]>([]);
  const [selectedScheduleTaskId, setSelectedScheduleTaskId] = useState<string | null>(null);
  const [selectedScheduleRunId, setSelectedScheduleRunId] = useState<string | null>(null);
  const [scheduleCreateSignal, setScheduleCreateSignal] = useState(0);

  const rightTabsByProject = useRef(new Map<string, WorkbenchTabs>());
  const noProjectRightTabsRef = useRef<WorkbenchTabs | null>(null);
  const pendingWorkbenchForwardRef = useRef<PendingWorkbenchForward | null>(null);
  const pendingCrossProjectDockRef = useRef<PendingCrossProjectDock | null>(null);

  useEffect(() => {
    setSelectedScheduleRunId(null);
    if (activeProjectId) {
      noProjectRightTabsRef.current = null;
    }
  }, [activeProjectId]);

  const [rightPaneOpenByScope, setRightPaneOpenByScope] = useState<Record<string, boolean>>(() =>
    loadPersistedRightPaneScopes()
  );
  useEffect(() => {
    savePersistedRightPaneScopes(rightPaneOpenByScope);
  }, [rightPaneOpenByScope]);
  const currentRightPaneScope = resolveRightPaneScopeKey(navTab, activeProjectId, activeSessionId);
  const showRightPane = currentRightPaneScope ? Boolean(rightPaneOpenByScope[currentRightPaneScope]) : false;

  const setRightPaneOpenForScope = useCallback(
    (scopeKey: RightPaneScopeKey | null, next: React.SetStateAction<boolean>) => {
      if (!scopeKey) return;
      setRightPaneOpenByScope((prev) => {
        const current = Boolean(prev[scopeKey]);
        const resolved = typeof next === "function" ? next(current) : next;
        if (resolved === current) return prev;
        if (!resolved) {
          const copy = { ...prev };
          delete copy[scopeKey];
          return copy;
        }
        return { ...prev, [scopeKey]: true };
      });
    },
    []
  );

  const setShowRightPane = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    (next) => {
      const liveScope = resolveRightPaneScopeKey(
        navTabRef.current,
        activeProjectIdRef.current,
        activeSessionRef.current
      );
      setRightPaneOpenForScope(liveScope, next);
    },
    [navTabRef, activeProjectIdRef, activeSessionRef, setRightPaneOpenForScope]
  );

  const setChatRightPaneOpen = useCallback(
    (next: React.SetStateAction<boolean>, sessionId?: string | null) => {
      const targetSessionId = sessionId !== undefined ? sessionId : activeSessionRef.current;
      const scopeKey = resolveChatRightPaneScopeKey(activeProjectIdRef.current, targetSessionId);
      setRightPaneOpenForScope(scopeKey, next);
    },
    [activeProjectIdRef, activeSessionRef, setRightPaneOpenForScope]
  );

  const promoteDraftRightPane = useCallback(
    (projectId: string | null, sessionId: string) => {
      const draftKey = resolveChatRightPaneScopeKey(projectId, null);
      const sessionKey = resolveChatRightPaneScopeKey(projectId, sessionId);
      const targetProjectId = activeProjectIdRef.current;
      if (
        projectId === null &&
        targetProjectId &&
        noProjectRightTabsRef.current &&
        noProjectRightTabsRef.current.tabs.length > 0 &&
        !rightTabsByProject.current.has(targetProjectId)
      ) {
        rightTabsByProject.current.set(targetProjectId, noProjectRightTabsRef.current);
        noProjectRightTabsRef.current = null;
      }
      setRightPaneOpenByScope((prev) => {
        const wasOpen = Boolean(prev[draftKey]);
        if (!wasOpen && !(draftKey in prev)) return prev;
        const next = { ...prev };
        delete next[draftKey];
        if (wasOpen) next[sessionKey] = true;
        return next;
      });
    },
    [activeProjectIdRef]
  );

  const clearDraftRightPane = useCallback((projectId: string | null) => {
    if (projectId === null) {
      noProjectRightTabsRef.current = null;
    }
    const draftKey = resolveChatRightPaneScopeKey(projectId, null);
    setRightPaneOpenByScope((prev) => {
      if (!(draftKey in prev)) return prev;
      const next = { ...prev };
      delete next[draftKey];
      return next;
    });
  }, []);

  const clearSessionRightPane = useCallback((sessionId: string) => {
    const sessionKey = resolveChatRightPaneScopeKey(null, sessionId);
    setRightPaneOpenByScope((prev) => {
      if (!(sessionKey in prev)) return prev;
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
  }, []);

  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [requestedFileLine, setRequestedFileLine] = useState<number | null>(null);
  const [requestedFileLocation, setRequestedFileLocation] = useState<SearchLocation | null>(null);
  const [requestedWebUrlQueue, setRequestedWebUrlQueue] = useState<WebUrlRequest[]>([]);
  const webUrlSeqRef = useRef(0);
  const requestedWebUrl = requestedWebUrlQueue[0] ?? null;
  const enqueueWebUrl = useCallback((url: string) => {
    const seq = ++webUrlSeqRef.current;
    setRequestedWebUrlQueue((prev) => [...prev, { url, seq }]);
  }, []);
  const consumeRequestedWebUrl = useCallback((seq?: number) => {
    setRequestedWebUrlQueue((prev) => {
      if (prev.length === 0) return prev;
      if (seq !== undefined) return prev.filter((item) => item.seq !== seq);
      return prev.slice(1);
    });
  }, []);
  const clearRequestedWebUrls = useCallback(() => {
    setRequestedWebUrlQueue([]);
  }, []);
  const [requestedArtifact, setRequestedArtifact] = useState<ArtifactPreviewRequest | null>(null);
  const [requestedPlanReview, setRequestedPlanReview] = useState<PlanPreviewRequest | null>(null);
  const [requestedSidechat, setRequestedSidechat] = useState<SidechatTabRequest | null>(null);
  const [requestedSubagent, setRequestedSubagent] = useState<SubagentTabRequest | null>(null);
  const [activeRightTabId, setActiveRightTabId] = useState<string>("");

  const saveRightTabs = useCallback(
    (state: WorkbenchTabs) => {
      if (activeProjectId) {
        rightTabsByProject.current.set(activeProjectId, state);
      } else {
        noProjectRightTabsRef.current = state;
      }
      setActiveRightTabId((prev) => (prev === state.activeTabId ? prev : state.activeTabId));
    },
    [activeProjectId]
  );

  const reorderRightTabs = useCallback(
    (fromIndex: number, toIndex: number) => {
      const current = activeProjectId
        ? rightTabsByProject.current.get(activeProjectId)
        : noProjectRightTabsRef.current;
      if (!current) return;
      const nextTabs = reorderWorkbenchTabs(current.tabs, fromIndex, toIndex, activeSessionRef.current);
      saveRightTabs({ tabs: nextTabs, activeTabId: current.activeTabId });
    },
    [activeProjectId, activeSessionRef, saveRightTabs]
  );

  const mergeDockedTabsIntoProject = useCallback(
    (
      targetProjectId: string | null,
      incomingTabs: readonly WorkbenchSerializedTab[],
      activeTabId?: string,
      insertIndex?: number
    ) => {
      if (!incomingTabs || incomingTabs.length === 0) return;
      const existing = targetProjectId
        ? rightTabsByProject.current.get(targetProjectId)
        : noProjectRightTabsRef.current;
      const merged = mergeIncomingWorkbenchTabs(existing, incomingTabs, activeTabId, insertIndex);
      if (targetProjectId) {
        rightTabsByProject.current.set(targetProjectId, merged);
      } else {
        noProjectRightTabsRef.current = merged;
      }
    },
    []
  );

  const applyRemoteMainGroup = useCallback(
    (payload: WorkbenchStateUpdatePayload) => {
      if (payload.windowId !== "main") return;
      if (payload.dockSpaceFile || payload.dockToProjectId) return;
      const nextTabs = payload.group.tabs as RightTabItem[];
      const nextState: WorkbenchTabs = {
        tabs: nextTabs,
        activeTabId: payload.group.activeTabId,
      };
      if (payload.group.projectId) {
        rightTabsByProject.current.set(payload.group.projectId, nextState);
      } else {
        noProjectRightTabsRef.current = nextState;
      }
      setActiveRightTabId((prev) => (prev === nextState.activeTabId ? prev : nextState.activeTabId));
      if (payload.expandMainPane && payload.dockTargetSessionId === undefined) {
        const liveScope = resolveRightPaneScopeKey(
          navTabRef.current,
          activeProjectIdRef.current,
          activeSessionRef.current
        );
        if (liveScope) setShowRightPane(true);
        else setChatRightPaneOpen(true);
      } else if (payload.reason === "detach" && getDetachableTabIds(nextTabs).length === 0) {
        setShowRightPane(false);
      }
    },
    [navTabRef, activeProjectIdRef, activeSessionRef, setShowRightPane, setChatRightPaneOpen]
  );

  // Restore previously persisted detached workbench windows once on main-window startup
  const restoredDetachedRef = useRef(false);
  useEffect(() => {
    if (restoredDetachedRef.current || typeof window === "undefined") return;
    if (typeof document !== "undefined" && document.documentElement?.dataset?.workbenchWindow === "true") {
      return;
    }
    const restoreLayout = tryGetVeloomClient()?.workbench?.restoreLayout;
    if (typeof restoreLayout !== "function") return;
    restoredDetachedRef.current = true;
    const persisted = loadPersistedDetachedWorkbenches();
    if (!persisted || persisted.windows.length === 0) return;
    void restoreLayout(persisted).catch(() => {});
  }, []);

  // Persist active detached workbench windows & updated bounds whenever Hub summaries change in main window
  const persistSeqRef = useRef(0);
  const lastPersistedSummaryKeyRef = useRef<string>("");
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof document !== "undefined" && document.documentElement?.dataset?.workbenchWindow === "true") {
      return;
    }
    const api = tryGetVeloomClient()?.workbench;
    if (!api?.onStateUpdated || !api?.getState) return;

    const persistSummaries = async (windows: WorkbenchWindowSummary[]) => {
      const detachedSummaries = windows.filter((w) => isDetachedWorkbenchWindowId(w.windowId));
      const summaryKey = JSON.stringify(
        detachedSummaries.map((w) => [
          w.windowId,
          w.projectId,
          w.tabCount,
          w.activeTabId,
          w.openFilePaths ?? [],
          w.originKind ?? null,
          w.originSessionId ?? null,
          w.bounds?.x ?? null,
          w.bounds?.y ?? null,
          w.bounds?.width ?? null,
          w.bounds?.height ?? null,
        ])
      );
      if (summaryKey === lastPersistedSummaryKeyRef.current) return;
      lastPersistedSummaryKeyRef.current = summaryKey;

      const seq = ++persistSeqRef.current;
      if (detachedSummaries.length === 0) {
        savePersistedDetachedWorkbenches(null);
        return;
      }
      const states = await Promise.all(
        detachedSummaries.map(async (summary) => {
          try {
            const detail = await api.getState(summary.windowId);
            return { summary, detail };
          } catch {
            return null;
          }
        })
      );
      if (seq !== persistSeqRef.current) return;
      const persistedWindows: WorkbenchPersistedDetachedWindow[] = [];
      for (const entry of states) {
        if (!entry || !entry.detail) continue;
        const { summary, detail } = entry;
        const winId = summary.windowId;
        if (!isDetachedWorkbenchWindowId(winId)) continue;
        if (!detail.group.tabs.length) continue;
        persistedWindows.push({
          windowId: winId,
          projectId: detail.group.projectId,
          projectRoot: detail.group.projectRoot,
          projectName: detail.group.projectName,
          activeSessionId: detail.group.activeSessionId,
          ...(detail.group.originKind !== undefined ? { originKind: detail.group.originKind } : {}),
          ...(detail.group.originSessionId !== undefined
            ? { originSessionId: detail.group.originSessionId }
            : {}),
          bounds: summary.bounds ?? { x: 120, y: 120, width: 760, height: 680 },
          tabs: detail.group.tabs,
          activeTabId: detail.group.activeTabId,
        });
      }
      savePersistedDetachedWorkbenches(
        persistedWindows.length > 0
          ? { version: 1, updatedAt: new Date().toISOString(), windows: persistedWindows }
          : null
      );
    };

    return api.onStateUpdated((payload) => {
      if (Array.isArray(payload.windows)) {
        void persistSummaries(payload.windows);
      }
    });
  }, []);

  return {
    scheduleView,
    setScheduleView,
    scheduleTasks,
    setScheduleTasks,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    selectedScheduleRunId,
    setSelectedScheduleRunId,
    scheduleCreateSignal,
    setScheduleCreateSignal,
    showRightPane,
    setShowRightPane,
    setRightPaneOpenForScope,
    setChatRightPaneOpen,
    promoteDraftRightPane,
    clearDraftRightPane,
    clearSessionRightPane,
    requestedFilePath,
    setRequestedFilePath,
    requestedFileLine,
    setRequestedFileLine,
    requestedFileLocation,
    setRequestedFileLocation,
    requestedWebUrl,
    enqueueWebUrl,
    consumeRequestedWebUrl,
    clearRequestedWebUrls,
    requestedArtifact,
    setRequestedArtifact,
    requestedPlanReview,
    setRequestedPlanReview,
    requestedSidechat,
    setRequestedSidechat,
    requestedSubagent,
    setRequestedSubagent,
    activeRightTabId,
    rightTabsByProject,
    pendingWorkbenchForwardRef,
    pendingCrossProjectDockRef,
    saveRightTabs,
    reorderRightTabs,
    mergeDockedTabsIntoProject,
    applyRemoteMainGroup,
  };
}

export function useRightPaneHandlers(opts: {
  activeProject: ProjectRecord | null;
  setNavTab: (tab: AppNavTab) => Promise<boolean>;
  openSpaceFile: (absPath: string) => void;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setChatRightPaneOpen?: (next: React.SetStateAction<boolean>, sessionId?: string | null) => void;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setRequestedFileLine: React.Dispatch<React.SetStateAction<number | null>>;
  setRequestedFileLocation: React.Dispatch<React.SetStateAction<SearchLocation | null>>;
  enqueueWebUrl: (url: string) => void;
  setRequestedArtifact: React.Dispatch<React.SetStateAction<ArtifactPreviewRequest | null>>;
  setRequestedPlanReview: React.Dispatch<React.SetStateAction<PlanPreviewRequest | null>>;
  setRequestedSidechat: React.Dispatch<React.SetStateAction<SidechatTabRequest | null>>;
  setRequestedSubagent: React.Dispatch<React.SetStateAction<SubagentTabRequest | null>>;
}) {
  const {
    activeProject,
    setNavTab,
    openSpaceFile,
    setShowRightPane,
    setChatRightPaneOpen,
    setRequestedFilePath,
    setRequestedFileLine,
    setRequestedFileLocation,
    enqueueWebUrl,
    setRequestedArtifact,
    setRequestedPlanReview,
    setRequestedSidechat,
    setRequestedSubagent,
  } = opts;

  const openChatRightPane = useCallback(
    (sessionId?: string | null) => {
      if (setChatRightPaneOpen) setChatRightPaneOpen(true, sessionId);
      else setShowRightPane(true);
    },
    [setChatRightPaneOpen, setShowRightPane]
  );

  const handleOpenLocalFile = useCallback(
    async (filePath: string, line?: number, location?: SearchLocation) => {
      if (activeProject?.path) {
        const workbench = tryGetVeloomClient()?.workbench;
        if (typeof workbench?.findDetachedFile === "function") {
          const { found } = await workbench
            .findDetachedFile({
              projectId: activeProject.id,
              projectRoot: activeProject.path,
              filePath,
              focusIfFound: true,
            })
            .catch(() => ({ found: false }));
          if (found) return;
        }
      }
      if (!(await setNavTab("chat"))) return;
      openChatRightPane();
      setRequestedFilePath(filePath);
      setRequestedFileLine(line ?? null);
      setRequestedFileLocation(location ?? null);
    },
    [
      activeProject,
      setNavTab,
      openChatRightPane,
      setRequestedFilePath,
      setRequestedFileLine,
      setRequestedFileLocation,
    ]
  );

  const handleOpenWebUrl = useCallback(
    async (url: string) => {
      if (!(await setNavTab("chat"))) return;
      openChatRightPane();
      enqueueWebUrl(url);
    },
    [setNavTab, openChatRightPane, enqueueWebUrl]
  );

  useEffect(() => {
    const onOpenWebUrl = (e: Event) => {
      const url = (e as CustomEvent<{ url?: string }>).detail?.url;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        void handleOpenWebUrl(url);
      }
    };
    window.addEventListener("veloom:open-web-url", onOpenWebUrl);
    return () => window.removeEventListener("veloom:open-web-url", onOpenWebUrl);
  }, [handleOpenWebUrl]);

  const handlePreviewArtifact = useCallback(
    async (
      lang: ArtifactPreviewRequest["lang"],
      code: string,
      title?: string,
      location?: ArtifactPreviewRequest["location"]
    ) => {
      if (!(await setNavTab("chat"))) return;
      const normalizedLocation = location ? { owner: location.owner, slot: location.slot } : undefined;
      openChatRightPane();
      setRequestedArtifact({ lang, code, title, location: normalizedLocation, seq: Date.now() });
    },
    [setNavTab, openChatRightPane, setRequestedArtifact]
  );

  const handleOpenArtifactInSpace = useCallback(
    (relOrAbsPath: string) => {
      if (!activeProject || !relOrAbsPath.trim()) return;
      const trimmed = relOrAbsPath.trim();
      const absPath = isAbsoluteWorkspacePath(trimmed)
        ? alignPathToRoot(trimmed, activeProject.path)
        : joinWorkspacePath(activeProject.path, trimmed);
      openSpaceFile(absPath);
    },
    [activeProject, openSpaceFile]
  );

  const handlePreviewPlanReview = useCallback(
    (review: PlanReviewRequest) => {
      openChatRightPane(review.sessionId);
      setRequestedPlanReview({
        reviewId: review.id,
        sessionId: review.sessionId,
        summary: review.summary,
        planMarkdown: review.planMarkdown,
        status: review.status,
        seq: Date.now(),
      });
    },
    [openChatRightPane, setRequestedPlanReview]
  );

  const handleOpenSidechatTab = useCallback(
    (sidechatId: string, title?: string, sessionId?: string) => {
      openChatRightPane(sessionId);
      setRequestedSidechat({
        sidechatId,
        sessionId,
        title,
        seq: Date.now(),
      });
    },
    [openChatRightPane, setRequestedSidechat]
  );

  const handleOpenSubagentTab = useCallback(
    (subagentId: string, title?: string, sessionId?: string) => {
      openChatRightPane(sessionId);
      setRequestedSubagent({
        subagentId,
        sessionId,
        title,
        seq: Date.now(),
      });
    },
    [openChatRightPane, setRequestedSubagent]
  );

  return {
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    handleOpenArtifactInSpace,
    handlePreviewPlanReview,
    handleOpenSidechatTab,
    handleOpenSubagentTab,
  };
}
