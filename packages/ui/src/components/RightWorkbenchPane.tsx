import type {
  CanvasDraftRecord,
  EnterKeyMode,
  FileEntry,
  PromptAttachment,
  ProviderId,
  SearchLocation,
  SidechatThread,
} from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDockSpaceFileTarget,
  WorkbenchMainNavTab,
  WorkbenchStateUpdatePayload,
  WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import {
  isPathEqualOrWithinRoot,
  isPathWithinRoot,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { FileDiff } from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { publishProjectPathChange, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { clearCompareEventState, subscribeDocumentCompare } from "./DocumentCompareEvents.js";
import { clearEditorDraft, migrateEditorDraft } from "./EditorDrafts.js";
import { FloatingToastViewport, pushFloatingToast, ToastScopeProvider } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { sanitizeSafeHttpUrl } from "./RightBrowserTab.js";
import {
  type DetachedSendToAiTargetProps,
  RightWorkbenchSendToAiPill,
} from "./RightWorkbenchSendToAiPill.js";
import type { ActivePreviewSelectionScope } from "./ScopedPreviewSelection.js";
import {
  computeDraftStripState,
  decorateVisibleWorkbenchTabs,
  renamePreviewTabsForPathChange,
  reorderWorkbenchTabs,
  resolveTabCloseOutcome,
  resolveTabsAfterFileDeleted,
  upsertArtifactTab,
  upsertBoundedBrowserTab,
  upsertChangesTab,
  upsertFilesTab,
  upsertPreviewFileTab,
} from "./RightWorkbenchTabActions.js";
import { RightWorkbenchTabBody } from "./RightWorkbenchTabBody.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import {
  type ArtifactPreviewRequest,
  buildFileEntryFromPath,
  createBrowserTabItem,
  createGuideTab,
  filterTabsForSession,
  findSoleVisibleGuideTabId,
  type PlanPreviewRequest,
  type RightTabItem,
  type RightWorkbenchSubagentCollabProps,
  resolveActiveTabForSession,
  type SidechatTabRequest,
  upsertPlanPreviewTab,
  upsertSidechatTab,
  upsertSubagentTab,
  type WorkbenchTabs,
} from "./RightWorkbenchTypes.js";
import { subscribeProjectFileDeleted } from "./SpaceViewHelpers.js";
import {
  useWorkbenchDockSync,
  type WorkbenchDockSyncApi,
  type WorkbenchDockTargetSessionParams,
} from "./UseWorkbenchDockSync.js";

export {
  MAX_RIGHT_BROWSER_TABS,
  resolveTabsAfterFileDeleted,
  upsertBoundedBrowserTab,
} from "./RightWorkbenchTabActions.js";
export type {
  ArtifactPreviewRequest,
  PlanPreviewRequest,
  RightWorkbenchSubagentCollabProps,
  SidechatTabRequest,
  SubagentTabRequest,
  WorkbenchTabs,
} from "./RightWorkbenchTypes.js";
export type { RightWorkbenchTabStripDockProps, WorkbenchDockSyncApi } from "./UseWorkbenchDockSync.js";

export interface WorkbenchPaneTabActions {
  closeActiveTab: () => void;
  openNewTab: () => void;
  selectTabByIndex: (index: number) => void;
  selectLastTab: () => void;
  cycleTab: (delta: 1 | -1) => void;
}

export interface RightWorkbenchPaneProps {
  windowId?: WorkbenchWindowId;
  detached?: boolean;
  detachedPlatform?: "darwin" | "other";
  windowDragging?: boolean;
  onWindowDragPointerDown?: React.PointerEventHandler<HTMLElement>;
  onSoleTabWindowDragPointerDown?: React.PointerEventHandler<HTMLElement>;
  onWindowDragDoubleClick?: React.MouseEventHandler<HTMLElement>;
  tabActionsRef?: React.MutableRefObject<WorkbenchPaneTabActions | null>;
  suppressToastViewport?: boolean;
  hostOverlay?: React.ReactNode;
  onExpandFromHub?: () => void;
  onRemoteGroupApplied?: (payload: WorkbenchStateUpdatePayload) => void;
  onDockSyncChange?: (sync: WorkbenchDockSyncApi) => void;
  onDockSpaceFile?: (target: WorkbenchDockSpaceFileTarget, dockToProjectId?: string | null) => void;
  onDockTargetSession?: (params: WorkbenchDockTargetSessionParams) => void;
  loomiAgent?: { agent: AgentController; refreshSignal: number; loomiName?: string };
  agentTab?: { body: React.ReactNode };
  initialState?: WorkbenchTabs;
  onTabsChange: (state: WorkbenchTabs) => void;
  visible: boolean;
  projectId?: string | null;
  activeSessionId?: string | null;
  activeSessionTitle?: string | null;
  mainNavTab?: WorkbenchMainNavTab;
  projectRoot: string | null;
  projectName?: string | null;
  requestedFilePath?: string | null;
  requestedFileLine?: number | null;
  requestedFileLocation?: SearchLocation | null;
  onConsumeRequestedFile?: () => void;
  requestedWebUrl?: string | { url: string; seq: number } | null;
  onConsumeRequestedWebUrl?: (seq?: number) => void;
  requestedArtifact?: ArtifactPreviewRequest | null;
  onConsumeRequestedArtifact?: () => void;
  requestedPlanReview?: PlanPreviewRequest | null;
  onConsumeRequestedPlanReview?: () => void;
  activePlanReview?: PlanPreviewRequest | null;
  resolvedPlanReview?: { sessionId: string; reviewId: string; status: PlanPreviewRequest["status"] } | null;
  onApprovePlanReview?: (sessionId: string, reviewId: string) => Promise<void> | void;
  requestedSidechat?: SidechatTabRequest | null;
  onConsumeRequestedSidechat?: () => void;
  onOpenSidechat?: (replaceGuideId?: string) => void;
  sidechats?: SidechatThread[];
  onSendSidechatMessage?: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onStopSidechat?: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  /** @deprecated No-op retained for existing host callers. */
  onCloseSidechat?: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean } | void>;
  onInsertSidechatReply?: (text: string) => void;
  enterKeyMode?: EnterKeyMode;
  getProviderLabel?: (providerId: ProviderId | null | undefined) => string;
  subagentCollab?: RightWorkbenchSubagentCollabProps;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onCollapse: () => void;
  drafts: CanvasDraftRecord[];
  onRefreshDrafts: () => Promise<void>;
  inlineAiStatusByFile?: Record<string, DocumentAiStatus>;
  onInlineAiRewrite?: (payload: {
    filePath: string;
    label: string;
    prompt: string;
  }) => Promise<{ requestId: string; sessionId: string } | null>;
  onOpenInlineAiReply?: (filePath: string) => void;
  onAskAiForSelection: (
    promptText: string,
    reference?: PromptAttachment
  ) => void | boolean | Promise<void | boolean>;
  allowChatTodo?: boolean;
  detachedSendTarget?: DetachedSendToAiTargetProps | null;
  onAttachFileToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onOpenInSpace?: (filePath: string) => void;
  onOpenGlobalSearch?: (query?: string) => void;
}

export function RightWorkbenchPane({
  windowId = "main",
  detached = false,
  detachedPlatform,
  windowDragging = false,
  onWindowDragPointerDown,
  onSoleTabWindowDragPointerDown,
  onWindowDragDoubleClick,
  tabActionsRef,
  suppressToastViewport = false,
  hostOverlay,
  onExpandFromHub,
  onRemoteGroupApplied,
  onDockSyncChange,
  onDockSpaceFile,
  onDockTargetSession,
  loomiAgent,
  agentTab,
  initialState,
  onTabsChange,
  visible,
  projectId = null,
  activeSessionId,
  activeSessionTitle,
  mainNavTab,
  projectRoot,
  projectName,
  requestedFilePath,
  requestedFileLine,
  requestedFileLocation,
  onConsumeRequestedFile,
  requestedWebUrl,
  onConsumeRequestedWebUrl,
  requestedArtifact,
  onConsumeRequestedArtifact,
  requestedPlanReview,
  onConsumeRequestedPlanReview,
  activePlanReview,
  resolvedPlanReview,
  onApprovePlanReview,
  requestedSidechat,
  onConsumeRequestedSidechat,
  onOpenSidechat,
  sidechats,
  onSendSidechatMessage,
  onStopSidechat,
  onInsertSidechatReply,
  enterKeyMode,
  getProviderLabel,
  subagentCollab,
  fileChangedSignal,
  fullscreen,
  onToggleFullscreen,
  onCollapse,
  drafts,
  onRefreshDrafts,
  inlineAiStatusByFile,
  onInlineAiRewrite,
  onOpenInlineAiReply,
  onAskAiForSelection,
  allowChatTodo,
  detachedSendTarget,
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
  onOpenGlobalSearch,
}: RightWorkbenchPaneProps) {
  const { t: tr } = useT();
  const [tabs, setTabs] = useState<RightTabItem[]>(() => {
    if (initialState?.tabs) {
      return initialState.tabs.map((tab) =>
        tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
      );
    }
    return detached ? [] : [createGuideTab()];
  });
  const [activeTabId, setActiveTabId] = useState(
    () => tabs.find((t) => t.id === initialState?.activeTabId)?.id ?? tabs[0]?.id ?? ""
  );
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  React.useLayoutEffect(() => {
    onTabsChange({ tabs, activeTabId });
  }, [tabs, activeTabId, onTabsChange]);

  const tabSendActionRef = useRef<(() => Promise<boolean> | boolean) | null>(null);
  const lastClearedSendTabIdRef = useRef<string | null>(activeTabId);
  const [registeredSendTabId, setRegisteredSendTabId] = useState<string | null>(null);
  const [previewSelectionState, setPreviewSelectionState] = useState<{
    tabId: string;
    selection: ActivePreviewSelectionScope;
  } | null>(null);

  // Clear stale Send-to-AI callback synchronously during render when switching tabs
  // so the newly active child's useEffect can register its callback right after commit.
  if (lastClearedSendTabIdRef.current !== activeTabId) {
    lastClearedSendTabIdRef.current = activeTabId;
    tabSendActionRef.current = null;
  }

  const registerActiveTabSendAction = useCallback((fn: (() => Promise<boolean> | boolean) | null) => {
    tabSendActionRef.current = fn;
    const next = fn ? activeTabIdRef.current : null;
    setRegisteredSendTabId((prev) => (prev === next ? prev : next));
  }, []);

  const registerActivePreviewSelection = useCallback((selection: ActivePreviewSelectionScope | null) => {
    const tabId = activeTabIdRef.current;
    setPreviewSelectionState((prev) => {
      if (!selection) return prev && prev.tabId === tabId ? null : prev;
      return { tabId, selection };
    });
  }, []);

  const activePreviewSelection =
    previewSelectionState && previewSelectionState.tabId === activeTabId
      ? previewSelectionState.selection
      : null;

  const loomiMode = Boolean(loomiAgent);
  const loomiVisible = loomiMode && visible;
  const wasLoomiVisibleRef = useRef(false);
  useEffect(() => {
    const enteredLoomi = loomiVisible && !wasLoomiVisibleRef.current;
    wasLoomiVisibleRef.current = loomiVisible;
    if (!enteredLoomi) return;
    if (requestedFilePath || requestedWebUrl || requestedArtifact) return;
    const existingGuide = tabsRef.current.find((t) => t.kind === "guide");
    if (existingGuide) {
      setActiveTabId(existingGuide.id);
    } else {
      const g = createGuideTab();
      setTabs((prev) => [g, ...prev]);
      setActiveTabId(g.id);
    }
  }, [loomiVisible, requestedFilePath, requestedWebUrl, requestedArtifact]);

  // Expanding an empty docked rightbar installs the default Start Page (Guide) automatically
  useEffect(() => {
    if (visible && !detached && tabs.length === 0) {
      const g = createGuideTab();
      setTabs([g]);
      setActiveTabId(g.id);
    }
  }, [visible, detached, tabs.length]);

  const handleReorderTab = useCallback((fromIndex: number, toIndex: number) => {
    setTabs((prev) => reorderWorkbenchTabs(prev, fromIndex, toIndex, activeSessionIdRef.current));
  }, []);

  const onRemoteGroupAppliedRef = useRef(onRemoteGroupApplied);
  onRemoteGroupAppliedRef.current = onRemoteGroupApplied;
  const activeTabBySessionRef = useRef<Map<string, string>>(new Map());
  const handleApplyRemoteGroup = useCallback((payload: WorkbenchStateUpdatePayload) => {
    const nextTabs = payload.group.tabs.map((tab) =>
      tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
    ) as RightTabItem[];
    const nextActive =
      nextTabs.find((tab) => tab.id === payload.group.activeTabId)?.id ?? nextTabs[0]?.id ?? "";
    tabsRef.current = nextTabs;
    activeTabIdRef.current = nextActive;
    if (typeof payload.dockTargetSessionId === "string" && nextActive) {
      activeTabBySessionRef.current.set(payload.dockTargetSessionId, nextActive);
    }
    setTabs(nextTabs);
    setActiveTabId(nextActive);
    onRemoteGroupAppliedRef.current?.(payload);
  }, []);

  const dockSync = useWorkbenchDockSync({
    windowId,
    detached,
    projectId,
    projectRoot,
    projectName: projectName ?? null,
    activeSessionId,
    activeSessionTitle,
    mainNavTab,
    tabs,
    activeTabId,
    enabled: true,
    syncOutbound: !loomiMode && !agentTab,
    onApplyRemoteGroup: handleApplyRemoteGroup,
    onReorderTab: handleReorderTab,
    onExpandMainPane: onExpandFromHub,
    onCollapseMainPane: onCollapse,
    onDockSpaceFile,
    onDockTargetSession,
  });

  useEffect(() => {
    onDockSyncChange?.(dockSync);
  }, [onDockSyncChange, dockSync]);

  const openOrFocusGuide = useCallback(() => {
    const existing = tabsRef.current.find((t) => t.kind === "guide");
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const g = createGuideTab();
    setTabs((prev) => (prev.some((t) => t.kind === "guide") ? prev : [...prev, g]));
    setActiveTabId(g.id);
  }, []);

  const openOrFocusFiles = useCallback((replaceGuideId?: string) => {
    const existing = tabsRef.current.find((t) => t.kind === "files");
    setTabs((prev) => upsertFilesTab(prev, replaceGuideId));
    setActiveTabId(existing?.id ?? "files");
  }, []);

  const openOrFocusChanges = useCallback((subTab?: "git" | "drafts", replaceGuideId?: string) => {
    const existing = tabsRef.current.find((t) => t.kind === "changes");
    setTabs((prev) => upsertChangesTab(prev, subTab, replaceGuideId));
    setActiveTabId(existing?.id ?? "changes");
  }, []);

  const prevCompareRootRef = useRef(projectRoot);
  useEffect(() => {
    if (prevCompareRootRef.current && prevCompareRootRef.current !== projectRoot) clearCompareEventState();
    prevCompareRootRef.current = projectRoot;
  }, [projectRoot]);

  useEffect(() => {
    return subscribeDocumentCompare(() => {
      openOrFocusChanges();
    });
  }, [openOrFocusChanges]);

  const openTerminalTab = useCallback((replaceGuideId?: string) => {
    const id = `terminal:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const tab: RightTabItem = { id, kind: "terminal", title: translate("dr.pane.terminal") };
    setTabs((prev) =>
      replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? tab : t)) : [...prev, tab]
    );
    setActiveTabId(id);
  }, []);

  const openBrowserTab = useCallback((url = "", replaceGuideId?: string) => {
    const trimmed = url.trim();
    const safeUrl = trimmed ? sanitizeSafeHttpUrl(trimmed) : "";
    if (trimmed && !safeUrl) return;
    const tab = createBrowserTabItem(safeUrl ?? "");
    const snapshot = tabsRef.current;
    const { tabs: nextTabs, nextActiveId } = upsertBoundedBrowserTab(
      snapshot,
      tab,
      activeTabIdRef.current,
      replaceGuideId
    );
    if (nextTabs !== snapshot) {
      setTabs((prev) => upsertBoundedBrowserTab(prev, tab, activeTabIdRef.current, replaceGuideId).tabs);
    }
    setActiveTabId(nextActiveId);
  }, []);

  const openFileInTab = useCallback(
    (
      entry: FileEntry,
      mode: MarkdownEditorMode = "preview",
      replaceActiveGuide = false,
      targetLine?: number,
      location?: SearchLocation
    ) => {
      if (entry.isDirectory) return;
      setTabs(
        (prev) =>
          upsertPreviewFileTab(
            prev,
            entry,
            mode,
            replaceActiveGuide,
            activeSessionIdRef.current,
            targetLine,
            location
          ).tabs
      );
      setActiveTabId(`preview:${entry.path}`);
    },
    []
  );

  const prevSessionIdRef = useRef<string | null | undefined>(activeSessionId);
  useEffect(() => {
    if (activeSessionId === undefined) return;
    const sessionChanged = prevSessionIdRef.current !== activeSessionId;
    prevSessionIdRef.current = activeSessionId;
    const { nextActiveId, needsGuide } = resolveActiveTabForSession(
      tabsRef.current,
      activeSessionId,
      activeTabId,
      activeTabBySessionRef.current,
      sessionChanged
    );
    if (nextActiveId !== null) {
      if (nextActiveId !== activeTabId) setActiveTabId(nextActiveId);
      return;
    }
    if (needsGuide && visible && !detached) {
      const g = createGuideTab();
      setTabs((prev) => (prev.some((tab) => tab.kind === "guide") ? prev : [...prev, g]));
      setActiveTabId(g.id);
    } else if (activeTabId !== "") {
      setActiveTabId("");
    }
  }, [activeSessionId, activeTabId, visible, detached]);

  // Open local file requested externally (chat diff card, deliverable card, file:// link, file:line, pdf#pN&quote=)
  useEffect(() => {
    if (!requestedFilePath || !projectRoot) return;
    if (isPathWithinRoot(requestedFilePath, projectRoot)) {
      openFileInTab(
        buildFileEntryFromPath(requestedFilePath, projectRoot),
        "preview",
        true,
        requestedFileLine ?? undefined,
        requestedFileLocation ?? undefined
      );
    }
    onConsumeRequestedFile?.();
  }, [
    requestedFilePath,
    requestedFileLine,
    requestedFileLocation,
    projectRoot,
    openFileInTab,
    onConsumeRequestedFile,
  ]);

  // Open live HTML/SVG/Surface code artifact preview requested from chat code block
  useEffect(() => {
    if (!requestedArtifact) return;
    const { activeTabId: nextId } = upsertArtifactTab(
      tabsRef.current,
      requestedArtifact,
      activeSessionIdRef.current
    );
    setTabs((prev) => upsertArtifactTab(prev, requestedArtifact, activeSessionIdRef.current).tabs);
    setActiveTabId(nextId);
    onConsumeRequestedArtifact?.();
  }, [requestedArtifact, onConsumeRequestedArtifact]);

  // Open web URL requested externally (chat https:// link or webview popup)
  useEffect(() => {
    if (!requestedWebUrl) return;
    const targetUrl = typeof requestedWebUrl === "string" ? requestedWebUrl : requestedWebUrl.url;
    const targetSeq = typeof requestedWebUrl === "string" ? undefined : requestedWebUrl.seq;
    if (!targetUrl || sanitizeSafeHttpUrl(targetUrl)) {
      const onlyGuideId = findSoleVisibleGuideTabId(tabsRef.current, activeSessionIdRef.current) ?? undefined;
      openBrowserTab(targetUrl, onlyGuideId);
    }
    onConsumeRequestedWebUrl?.(targetSeq);
  }, [requestedWebUrl, openBrowserTab, onConsumeRequestedWebUrl]);

  const matchesCurrentSession = useCallback(
    (sid?: string | null) =>
      !sid || activeSessionIdRef.current === undefined || sid === activeSessionIdRef.current,
    []
  );

  useEffect(() => {
    if (!requestedPlanReview) return;
    setTabs((prev) => upsertPlanPreviewTab(prev, requestedPlanReview).tabs);
    if (matchesCurrentSession(requestedPlanReview.sessionId)) {
      setActiveTabId(`plan_preview:${requestedPlanReview.reviewId}`);
    }
    onConsumeRequestedPlanReview?.();
  }, [requestedPlanReview, onConsumeRequestedPlanReview, matchesCurrentSession]);

  useEffect(() => {
    if (!requestedSidechat) return;
    setTabs((prev) => upsertSidechatTab(prev, requestedSidechat, activeSessionIdRef.current).tabs);
    if (matchesCurrentSession(requestedSidechat.sessionId)) {
      setActiveTabId(`sidechat:${requestedSidechat.sidechatId}`);
    }
    onConsumeRequestedSidechat?.();
  }, [requestedSidechat, onConsumeRequestedSidechat, matchesCurrentSession]);

  useEffect(() => {
    const req = subagentCollab?.requestedSubagent;
    if (!req) return;
    setTabs((prev) => upsertSubagentTab(prev, req, activeSessionIdRef.current).tabs);
    if (matchesCurrentSession(req.sessionId)) setActiveTabId(`subagent:${req.subagentId}`);
    subagentCollab?.onConsumeRequestedSubagent?.();
  }, [subagentCollab?.requestedSubagent, subagentCollab?.onConsumeRequestedSubagent, matchesCurrentSession]);

  useEffect(() => {
    if (!resolvedPlanReview) return;
    setTabs((prev) =>
      prev.map((tab) =>
        tab.kind === "plan_preview" &&
        tab.reviewId === resolvedPlanReview.reviewId &&
        tab.sessionId === resolvedPlanReview.sessionId
          ? { ...tab, status: resolvedPlanReview.status }
          : tab
      )
    );
  }, [resolvedPlanReview]);

  const setTabDirty = useCallback((tabId: string, dirty: boolean) => {
    setTabs((previous) => {
      const tab = previous.find((t) => t.id === tabId);
      if (!tab || tab.kind !== "preview" || Boolean(tab.dirty) === dirty) return previous;
      return previous.map((item) => (item === tab ? { ...tab, dirty } : item));
    });
  }, []);

  async function closeTab(tabId: string) {
    const t = tabsRef.current.find((item) => item.id === tabId);
    if (!t) return;
    if (t.kind === "preview" && t.dirty) {
      if (!(await flushAllAutoSaves(`workbench:${t.entry.path}`))) {
        const discard = await confirmAction({
          title: tr("dr.pane.autosaveFailTitle"),
          description: tr("dr.pane.autosaveFailDesc"),
          confirmLabel: tr("dr.pane.discardAndClose"),
          tone: "danger",
        });
        if (!discard) return;
        clearEditorDraft(t.entry.path, "md");
        clearEditorDraft(t.entry.path, "map");
      }
    }

    const outcome = resolveTabCloseOutcome(
      tabsRef.current,
      activeTabIdRef.current,
      activeSessionIdRef.current,
      tabId
    );
    setTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (outcome.nextActiveId !== null) setActiveTabId(outcome.nextActiveId);
    if (outcome.shouldCollapse) onCollapse();
  }

  const handleFileRenamed = useCallback(
    (oldPath: string, newPath: string, isDirectory: boolean) => {
      if (!projectRoot) return;
      const change = { root: projectRoot, from: oldPath, to: newPath, directory: isDirectory };
      const outcome = renamePreviewTabsForPathChange(
        tabsRef.current,
        activeTabIdRef.current,
        projectRoot,
        change
      );
      if (!outcome.changed) return;
      for (const m of outcome.draftMigrations) {
        migrateEditorDraft(m.oldPath, m.newPath, "md");
        migrateEditorDraft(m.oldPath, m.newPath, "map");
      }
      for (const p of outcome.draftClears) {
        clearEditorDraft(p, "md");
        clearEditorDraft(p, "map");
      }
      for (const { oldId, newId } of outcome.renamedTabIds) {
        for (const [sid, remembered] of activeTabBySessionRef.current) {
          if (remembered === oldId) activeTabBySessionRef.current.set(sid, newId);
        }
      }
      const nextActiveId = outcome.nextActiveId;
      const applyRename = (prev: RightTabItem[]) =>
        renamePreviewTabsForPathChange(prev, activeTabIdRef.current, projectRoot, change).nextTabs;
      setTabs((prev) => applyRename(prev));
      if (nextActiveId) setActiveTabId(nextActiveId);
    },
    [projectRoot]
  );

  const handleFileDeleted = useCallback((targetPath: string, isDirectory: boolean) => {
    const currentSessionId = activeSessionIdRef.current;
    const prevActiveId = activeTabIdRef.current;
    const outcome = resolveTabsAfterFileDeleted(
      tabsRef.current,
      prevActiveId,
      currentSessionId,
      targetPath,
      isDirectory
    );
    if (!outcome.changed) return;
    tabsRef.current = outcome.nextTabs;
    activeTabIdRef.current = outcome.nextActiveId;
    for (const deletedPath of outcome.deletedPaths) {
      clearEditorDraft(deletedPath, "md");
      clearEditorDraft(deletedPath, "map");
    }
    const matchesDeleted = (t: RightTabItem) => {
      if (t.kind !== "preview") return false;
      return isDirectory
        ? isPathEqualOrWithinRoot(t.entry.path, targetPath)
        : sameWorkspacePath(t.entry.path, targetPath);
    };
    setTabs((prev) => {
      const filtered = prev.filter((t) => !matchesDeleted(t));
      if (outcome.createdGuide && filterTabsForSession(filtered, currentSessionId).length === 0) {
        return [...filtered, outcome.createdGuide];
      }
      return filtered;
    });
    if (outcome.nextActiveId !== prevActiveId) {
      setActiveTabId(outcome.nextActiveId);
    }
  }, []);

  const handleUpdateTabTitle = useCallback((tabId: string, nextTitle: string) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, title: nextTitle } : t)));
  }, []);

  const handleUpdateBrowserUrl = useCallback((tabId: string, nextUrl: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId && t.kind === "browser" ? { ...t, currentUrl: nextUrl } : t))
    );
  }, []);

  const handleUpdateTerminalSessionId = useCallback((tabId: string, ptySessionId: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && t.kind === "terminal" && t.ptySessionId !== ptySessionId
          ? { ...t, ptySessionId }
          : t
      )
    );
  }, []);

  async function handleApplyDraft(draft: CanvasDraftRecord) {
    if (!projectRoot) return;
    const res = await getVeloomClient().files.applyDraft(draft.draftId, projectRoot);
    if (!res.ok) {
      pushFloatingToast(res.error || tr("dr.pane.applyDraftFailed"), { scope: "right", tone: "error" });
      return;
    }
    pushFloatingToast(tr("dr.pane.applyDraftOk", { target: draft.targetId }), {
      scope: "right",
      tone: "success",
    });
    await onRefreshDrafts();
    if (draft.filePath && isPathWithinRoot(draft.filePath, projectRoot)) {
      openFileInTab(buildFileEntryFromPath(draft.filePath, projectRoot));
    }
  }

  async function handleRejectDraft(draftId: string) {
    if (!projectRoot) return;
    const res = await getVeloomClient().files.rejectDraft(draftId, projectRoot);
    if (!res.ok) {
      pushFloatingToast(res.error, { scope: "right", tone: "error" });
      return;
    }
    pushFloatingToast(tr("dr.pane.rejectDraftOk"), { scope: "right" });
    await onRefreshDrafts();
  }

  const pendingDrafts = drafts.filter((d) => d.status === "pending");
  const visibleTabs = decorateVisibleWorkbenchTabs(tabs, activeSessionId, {
    activePlanReview,
    sidechats,
    subagents: subagentCollab?.subagents,
  });
  const activeTab = visibleTabs.find((t) => t.id === activeTabId) ?? null;

  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;
  const visibleTabsRef = useRef(visibleTabs);
  visibleTabsRef.current = visibleTabs;
  useEffect(() => {
    if (!tabActionsRef) return;
    tabActionsRef.current = {
      closeActiveTab: () => {
        const cur = activeTabIdRef.current || visibleTabsRef.current[0]?.id;
        if (cur) void closeTabRef.current(cur);
      },
      openNewTab: () => {
        openOrFocusGuide();
      },
      selectTabByIndex: (index: number) => {
        const target = visibleTabsRef.current[index];
        if (target) setActiveTabId(target.id);
      },
      selectLastTab: () => {
        const list = visibleTabsRef.current;
        const target = list[list.length - 1];
        if (target) setActiveTabId(target.id);
      },
      cycleTab: (delta: 1 | -1) => {
        const list = visibleTabsRef.current;
        if (list.length <= 1) return;
        const idx = list.findIndex((item) => item.id === activeTabIdRef.current);
        const start = Math.max(idx, 0);
        const next = list[(start + delta + list.length) % list.length];
        if (next) setActiveTabId(next.id);
      },
    };
    return () => {
      tabActionsRef.current = null;
    };
  }, [tabActionsRef, openOrFocusGuide]);

  useProjectPathChange(({ root, from, to, directory }) => {
    if (sameWorkspacePath(root, projectRoot)) handleFileRenamed(from, to, directory);
  });
  useEffect(() => {
    if (!projectRoot) return;
    return subscribeProjectFileDeleted((detail) => {
      if (sameWorkspacePath(detail.root, projectRoot)) handleFileDeleted(detail.path, detail.directory);
    });
  }, [projectRoot, handleFileDeleted]);

  const { activePreviewPath, activeTabHasOwnDrafts, externalDrafts } = computeDraftStripState(
    activeTab,
    pendingDrafts
  );

  const contentShell = (
    <div className="rp-content-shell">
      {!suppressToastViewport && <FloatingToastViewport scope="right" />}
      {agentTab?.body}
      {!agentTab && !activeTabHasOwnDrafts && externalDrafts.length > 0 && activeTab?.kind !== "changes" && (
        <div className="rp-draft-strip" role="status">
          <span className="rp-draft-strip-text">
            <FileDiff size={13} />
            <span>{tr("dr.pane.externalDrafts", { count: externalDrafts.length })}</span>
          </span>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral rp-draft-strip-btn"
            onClick={() => openOrFocusChanges("drafts")}
          >
            <span>{tr("dr.pane.reviewAll")}</span>
          </button>
        </div>
      )}

      <RightWorkbenchTabBody
        loomiAgent={loomiAgent}
        tabs={visibleTabs}
        activeTabId={activeTabId}
        visible={visible && !agentTab}
        hidden={!!agentTab}
        projectId={projectId}
        projectRoot={projectRoot}
        projectName={projectName}
        pendingDrafts={pendingDrafts}
        activePreviewPath={activePreviewPath}
        fileChangedSignal={fileChangedSignal}
        inlineAiStatusByFile={inlineAiStatusByFile}
        onRefreshDrafts={onRefreshDrafts}
        onInlineAiRewrite={onInlineAiRewrite}
        onOpenInlineAiReply={onOpenInlineAiReply}
        onAskAiForSelection={onAskAiForSelection}
        allowChatTodo={allowChatTodo}
        onAttachFileToChat={onAttachFileToChat}
        onAttachImageToChat={onAttachImageToChat}
        onOpenInSpace={onOpenInSpace}
        onOpenFiles={openOrFocusFiles}
        onOpenSidechat={onOpenSidechat}
        onOpenBrowser={openBrowserTab}
        onOpenChanges={openOrFocusChanges}
        onOpenTerminal={openTerminalTab}
        onOpenGlobalSearch={onOpenGlobalSearch}
        onOpenFile={openFileInTab}
        onFileRenamed={(from, to, directory) => {
          if (projectRoot) publishProjectPathChange({ root: projectRoot, from, to, directory });
        }}
        onFileDeleted={handleFileDeleted}
        onSetTabDirty={setTabDirty}
        onUpdateTabTitle={handleUpdateTabTitle}
        onUpdateBrowserUrl={handleUpdateBrowserUrl}
        onUpdateTerminalSessionId={handleUpdateTerminalSessionId}
        onApplyDraft={handleApplyDraft}
        onRejectDraft={handleRejectDraft}
        onApprovePlanReview={async (sessionId, reviewId) => {
          await onApprovePlanReview?.(sessionId, reviewId);
          setTabs((prev) =>
            prev.map((tab) =>
              tab.kind === "plan_preview" && tab.reviewId === reviewId ? { ...tab, status: "approved" } : tab
            )
          );
        }}
        sidechats={sidechats}
        onSendSidechatMessage={onSendSidechatMessage}
        onStopSidechat={onStopSidechat}
        onInsertSidechatReply={onInsertSidechatReply}
        enterKeyMode={enterKeyMode}
        getProviderLabel={getProviderLabel}
        subagentCollab={subagentCollab}
        onCloseTab={(tabId) => void closeTab(tabId)}
        onRegisterActiveTabSendAction={registerActiveTabSendAction}
        onRegisterActivePreviewSelection={registerActivePreviewSelection}
      />

      <RightWorkbenchSendToAiPill
        activeTab={!agentTab ? activeTab : null}
        activeTabId={activeTabId}
        tabSendActionRef={tabSendActionRef}
        hasRegisteredSendAction={registeredSendTabId === activeTabId}
        activePreviewSelection={!agentTab ? activePreviewSelection : null}
        onAskAiForSelection={onAskAiForSelection}
        onAttachFileToChat={onAttachFileToChat}
        detachedSendTarget={detachedSendTarget}
      />
    </div>
  );

  const pane = (
    <aside
      className={`right-pane ${fullscreen ? "fullscreen" : ""}`}
      data-collapsed={!visible ? "true" : undefined}
      data-detached-workbench={detached ? "true" : undefined}
      data-workbench-window-id={windowId}
      aria-hidden={!visible || undefined}
    >
      {!agentTab && (
        <RightWorkbenchTabStrip
          loomiMode={loomiMode}
          tabs={visibleTabs}
          activeTabId={activeTabId}
          visible={visible}
          fullscreen={fullscreen}
          onSelectTab={setActiveTabId}
          onCloseTab={(tabId) => void closeTab(tabId)}
          onOpenGuide={openOrFocusGuide}
          onToggleFullscreen={onToggleFullscreen}
          onCollapse={onCollapse}
          {...(!loomiMode
            ? {
                ...dockSync.tabStripProps,
                detachedPlatform,
                detachedProjectId: detached ? (projectId ?? null) : null,
                detachedProjectName: detached ? (projectName ?? null) : null,
                detachedProjectRoot: detached ? projectRoot : null,
                windowDragging,
                onWindowDragPointerDown,
                onSoleTabWindowDragPointerDown,
                onWindowDragDoubleClick,
              }
            : {})}
        />
      )}

      {suppressToastViewport ? (
        contentShell
      ) : (
        <ToastScopeProvider scope="right">{contentShell}</ToastScopeProvider>
      )}
    </aside>
  );

  if (!hostOverlay) return pane;
  return (
    <>
      {hostOverlay}
      {pane}
    </>
  );
}
