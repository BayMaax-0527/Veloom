import { t as translate } from "@veloom/shared/I18n.js";
import {
  isPathEqualOrWithinRoot,
  isPathWithinRoot,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { FileDiff } from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  isChartFileName,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "../../../shared/src/AttachmentTypes.js";
import { isAudioMediaExt, isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  CanvasDraftRecord,
  EnterKeyMode,
  FileEntry,
  PromptAttachment,
  ProviderId,
  SearchLocation,
  SidechatThread,
} from "../../../shared/src/Types.js";
import { movedPath, publishProjectPathChange, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile, clearEditorDraft, migrateEditorDraft } from "./EditorDrafts.js";
import { FloatingToastViewport, pushFloatingToast, ToastScopeProvider } from "./FloatingToast.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { sanitizeSafeHttpUrl } from "./RightBrowserTab.js";
import { RightWorkbenchSendToAiPill } from "./RightWorkbenchSendToAiPill.js";
import { RightWorkbenchTabBody } from "./RightWorkbenchTabBody.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import {
  appendOrReplaceSoleGuideTab,
  type ArtifactPreviewRequest,
  buildFileEntryFromPath,
  createBrowserTabItem,
  createGuideTab,
  filterTabsForSession,
  findSoleVisibleGuideTabId,
  type PlanPreviewRequest,
  resolveActiveTabForSession,
  type RightTabItem,
  type RightWorkbenchSubagentCollabProps,
  type SidechatTabRequest,
  upsertPlanPreviewTab,
  upsertSidechatTab,
  upsertSubagentTab,
  type WorkbenchTabs,
} from "./RightWorkbenchTypes.js";
import { subscribeProjectFileDeleted } from "./SpaceViewHelpers.js";

export type {
  ArtifactPreviewRequest,
  PlanPreviewRequest,
  RightWorkbenchSubagentCollabProps,
  SidechatTabRequest,
  SubagentTabRequest,
  WorkbenchTabs,
} from "./RightWorkbenchTypes.js";

const ARTIFACT_TITLE_KEYS = {
  "veloom-ui": "dr.pane.artUi",
  "veloom-app": "dr.pane.artApp",
  "veloom-chart": "dr.pane.artChart",
  svg: "dr.pane.artSvg",
  html: "dr.pane.artHtml",
} as const;

export const MAX_RIGHT_BROWSER_TABS = 12;

export function upsertBoundedBrowserTab(
  prev: RightTabItem[],
  tab: RightTabItem,
  currentActiveTabId: string,
  replaceGuideId?: string
): { tabs: RightTabItem[]; nextActiveId: string } {
  const targetUrl = tab.kind === "browser" ? tab.currentUrl.trim() : "";
  if (targetUrl) {
    const duplicate = prev.find((t) => t.kind === "browser" && t.currentUrl.trim() === targetUrl);
    if (duplicate) {
      return { tabs: prev, nextActiveId: duplicate.id };
    }
  }
  const browserTabs = prev.filter((t) => t.kind === "browser");
  if (browserTabs.length >= MAX_RIGHT_BROWSER_TABS) {
    const victim = browserTabs.find((t) => t.id !== currentActiveTabId) ?? browserTabs[0];
    if (victim) {
      const replaced = prev
        .filter((t) => !replaceGuideId || t.id !== replaceGuideId)
        .map((t) => (t.id === victim.id ? tab : t));
      return { tabs: replaced, nextActiveId: tab.id };
    }
  }
  if (replaceGuideId) {
    return {
      tabs: prev.map((t) => (t.id === replaceGuideId ? tab : t)),
      nextActiveId: tab.id,
    };
  }
  return { tabs: [...prev, tab], nextActiveId: tab.id };
}

export function resolveTabsAfterFileDeleted(
  snapshot: readonly RightTabItem[],
  activeTabId: string,
  activeSessionId: string | null | undefined,
  targetPath: string,
  isDirectory: boolean
): {
  changed: boolean;
  deletedPaths: string[];
  nextTabs: RightTabItem[];
  nextActiveId: string;
  createdGuide: Extract<RightTabItem, { kind: "guide" }> | null;
} {
  const matchesDeleted = (t: RightTabItem) =>
    t.kind === "preview" &&
    (isDirectory
      ? isPathEqualOrWithinRoot(t.entry.path, targetPath)
      : sameWorkspacePath(t.entry.path, targetPath));
  const deletedPaths: string[] = [];
  const remaining: RightTabItem[] = [];
  for (const tab of snapshot) {
    if (tab.kind === "preview" && matchesDeleted(tab)) deletedPaths.push(tab.entry.path);
    else remaining.push(tab);
  }
  if (deletedPaths.length === 0) {
    return {
      changed: false,
      deletedPaths,
      nextTabs: [...snapshot],
      nextActiveId: activeTabId,
      createdGuide: null,
    };
  }
  const visibleBefore = filterTabsForSession(snapshot, activeSessionId);
  const nextVisible = filterTabsForSession(remaining, activeSessionId);
  if (nextVisible.length === 0) {
    const guide = createGuideTab();
    return {
      changed: true,
      deletedPaths,
      nextTabs: [...remaining, guide],
      nextActiveId: guide.id,
      createdGuide: guide,
    };
  }
  if (nextVisible.some((t) => t.id === activeTabId)) {
    return {
      changed: true,
      deletedPaths,
      nextTabs: remaining,
      nextActiveId: activeTabId,
      createdGuide: null,
    };
  }
  const prevIdx = visibleBefore.findIndex((t) => t.id === activeTabId);
  const fallback =
    prevIdx >= 0
      ? (nextVisible[Math.max(0, Math.min(prevIdx - 1, nextVisible.length - 1))] ?? nextVisible[0]!)
      : nextVisible[0]!;
  return { changed: true, deletedPaths, nextTabs: remaining, nextActiveId: fallback.id, createdGuide: null };
}

interface RightWorkbenchPaneProps {
  loomiAgent?: { agent: AgentController; refreshSignal: number; loomiName?: string };
  agentTab?: { body: React.ReactNode };
  initialState?: WorkbenchTabs;
  onTabsChange: (state: WorkbenchTabs) => void;
  visible: boolean;
  projectId?: string | null;
  activeSessionId?: string | null;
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
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onOpenInSpace?: (filePath: string) => void;
  onOpenGlobalSearch?: (query?: string) => void;
}

export function RightWorkbenchPane({
  loomiAgent,
  agentTab,
  initialState,
  onTabsChange,
  visible,
  projectId = null,
  activeSessionId,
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
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
  onOpenGlobalSearch,
}: RightWorkbenchPaneProps) {
  const { t: tr } = useT();
  const [tabs, setTabs] = useState<RightTabItem[]>(
    () =>
      initialState?.tabs.map((tab) =>
        tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
      ) ?? [createGuideTab()]
  );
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

  // Expanding an empty rightbar installs the default Start Page (Guide) automatically
  useEffect(() => {
    if (visible && tabs.length === 0) {
      const g = createGuideTab();
      setTabs([g]);
      setActiveTabId(g.id);
    }
  }, [visible, tabs.length]);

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
    if (existing) {
      setActiveTabId(existing.id);
      if (replaceGuideId) setTabs((prev) => prev.filter((t) => t.id !== replaceGuideId));
      return;
    }
    const filesTab: RightTabItem = { id: "files", kind: "files", title: translate("dr.localFiles") };
    setTabs((prev) => {
      if (prev.some((t) => t.kind === "files")) {
        return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
      }
      return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? filesTab : t)) : [...prev, filesTab];
    });
    setActiveTabId(filesTab.id);
  }, []);

  const openOrFocusChanges = useCallback((subTab: "git" | "drafts" = "git", replaceGuideId?: string) => {
    const existing = tabsRef.current.find((t) => t.kind === "changes");
    const targetId = existing?.id ?? "changes";
    const changesTab: RightTabItem = {
      id: "changes",
      kind: "changes",
      title: translate("dr.pane.changesReview"),
      initialSubTab: subTab,
      subTabSeq: 1,
    };
    setTabs((prev) => {
      if (prev.some((t) => t.kind === "changes")) {
        const updated = prev.map((t) =>
          t.kind === "changes" ? { ...t, initialSubTab: subTab, subTabSeq: (t.subTabSeq ?? 0) + 1 } : t
        );
        return replaceGuideId ? updated.filter((t) => t.id !== replaceGuideId) : updated;
      }
      return replaceGuideId
        ? prev.map((t) => (t.id === replaceGuideId ? changesTab : t))
        : [...prev, changesTab];
    });
    setActiveTabId(targetId);
  }, []);

  const openTerminalTab = useCallback((replaceGuideId?: string) => {
    const id = `terminal:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const tab: RightTabItem = { id, kind: "terminal", title: translate("dr.pane.terminal") };
    setTabs((prev) => {
      if (replaceGuideId) return prev.map((t) => (t.id === replaceGuideId ? tab : t));
      return [...prev, tab];
    });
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
      const tabId = `preview:${entry.path}`;
      const lineSeq = targetLine ? Date.now() : undefined;
      setTabs((prev) => {
        const existing = prev.find((t) => t.id === tabId);
        if (existing) {
          if ((targetLine || location) && existing.kind === "preview") {
            return prev.map((t) =>
              t.id === tabId && t.kind === "preview"
                ? { ...t, targetLine, lineSeq, location: location && { ...location } }
                : t
            );
          }
          return prev;
        }
        const nextTab: RightTabItem = {
          id: tabId,
          kind: "preview",
          title: entry.name,
          entry,
          initialMode: mode,
          targetLine,
          location,
          lineSeq,
          dirty: false,
        };
        if (replaceActiveGuide) {
          return appendOrReplaceSoleGuideTab(prev, nextTab, activeSessionIdRef.current);
        }
        return [...prev, nextTab];
      });
      setActiveTabId(tabId);
    },
    []
  );

  const activeTabBySessionRef = useRef<Map<string, string>>(new Map());
  const prevSessionIdRef = useRef<string | null | undefined>(activeSessionId);
  useEffect(() => {
    if (activeSessionId === undefined) return;
    const sessionChanged = prevSessionIdRef.current !== activeSessionId;
    prevSessionIdRef.current = activeSessionId;
    const { nextActiveId, needsGuide } = resolveActiveTabForSession(
      tabsRef.current,
      activeSessionId,
      activeTabIdRef.current,
      activeTabBySessionRef.current,
      sessionChanged
    );
    if (nextActiveId !== null) {
      if (nextActiveId !== activeTabIdRef.current) setActiveTabId(nextActiveId);
      return;
    }
    if (needsGuide && visible) {
      const g = createGuideTab();
      setTabs((prev) => (prev.some((tab) => tab.kind === "guide") ? prev : [...prev, g]));
      setActiveTabId(g.id);
    } else if (activeTabIdRef.current !== "") {
      setActiveTabId("");
    }
  }, [activeSessionId, activeTabId, visible]);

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
    const isSurfaceArtifact =
      requestedArtifact.lang === "veloom-ui" || requestedArtifact.lang === "veloom-app";
    const normalizedLocation = requestedArtifact.location
      ? { owner: requestedArtifact.location.owner, slot: requestedArtifact.location.slot }
      : undefined;
    const id =
      isSurfaceArtifact && normalizedLocation
        ? `artifact:${requestedArtifact.lang}:${JSON.stringify([normalizedLocation.owner, normalizedLocation.slot])}`
        : `artifact:${requestedArtifact.seq}`;
    const title = requestedArtifact.title || translate(ARTIFACT_TITLE_KEYS[requestedArtifact.lang]);
    const nextTab: RightTabItem = {
      id,
      kind: "artifact",
      lang: requestedArtifact.lang,
      code: requestedArtifact.code,
      location: normalizedLocation,
      title,
    };
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev.map((t) => (t.id === id ? nextTab : t))
        : appendOrReplaceSoleGuideTab(prev, nextTab, activeSessionIdRef.current)
    );
    setActiveTabId(id);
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

  const matchesCurrentSession = (sid?: string | null) =>
    !sid || activeSessionIdRef.current === undefined || sid === activeSessionIdRef.current;

  // Open Plan Review preview tab inside Right Workbench (native tab, zero fixed portal)
  useEffect(() => {
    if (!requestedPlanReview) return;
    setTabs((prev) => upsertPlanPreviewTab(prev, requestedPlanReview).tabs);
    if (matchesCurrentSession(requestedPlanReview.sessionId)) {
      setActiveTabId(`plan_preview:${requestedPlanReview.reviewId}`);
    }
    onConsumeRequestedPlanReview?.();
  }, [requestedPlanReview, onConsumeRequestedPlanReview]);

  // Open native Sidechat tab inside Right Workbench
  useEffect(() => {
    if (!requestedSidechat) return;
    setTabs((prev) => upsertSidechatTab(prev, requestedSidechat, activeSessionIdRef.current).tabs);
    if (matchesCurrentSession(requestedSidechat.sessionId)) {
      setActiveTabId(`sidechat:${requestedSidechat.sidechatId}`);
    }
    onConsumeRequestedSidechat?.();
  }, [requestedSidechat, onConsumeRequestedSidechat]);

  // Open native Subagent tab inside Right Workbench
  useEffect(() => {
    const req = subagentCollab?.requestedSubagent;
    if (!req) return;
    setTabs((prev) => upsertSubagentTab(prev, req, activeSessionIdRef.current).tabs);
    if (matchesCurrentSession(req.sessionId)) setActiveTabId(`subagent:${req.subagentId}`);
    subagentCollab?.onConsumeRequestedSubagent?.();
  }, [subagentCollab?.requestedSubagent, subagentCollab?.onConsumeRequestedSubagent]);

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

  function setTabDirty(tabId: string, dirty: boolean) {
    setTabs((previous) => {
      const tab = previous.find((t) => t.id === tabId);
      if (!tab || tab.kind !== "preview" || Boolean(tab.dirty) === dirty) {
        return previous;
      }
      return previous.map((item) => (item === tab ? { ...tab, dirty } : item));
    });
  }

  async function closeTab(tabId: string) {
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (!target) return;
    if (target.kind === "preview" && target.dirty) {
      if (!(await flushAllAutoSaves(`workbench:${target.entry.path}`))) {
        const discard = await confirmAction({
          title: tr("dr.pane.autosaveFailTitle"),
          description: tr("dr.pane.autosaveFailDesc"),
          confirmLabel: tr("dr.pane.discardAndClose"),
          tone: "danger",
        });
        if (!discard) return;
        clearEditorDraft(target.entry.path, "md");
        clearEditorDraft(target.entry.path, "map");
      }
    }

    const snapshot = tabsRef.current;
    const currentSessionId = activeSessionIdRef.current;
    const visibleBefore = filterTabsForSession(snapshot, currentSessionId);
    const visibleIdx = visibleBefore.findIndex((t) => t.id === tabId);
    const nextVisible = filterTabsForSession(
      snapshot.filter((t) => t.id !== tabId),
      currentSessionId
    );
    setTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (visibleIdx < 0) return;
    if (nextVisible.length === 0) {
      setActiveTabId("");
      onCollapse();
      return;
    }
    if (activeTabIdRef.current === tabId) {
      setActiveTabId((nextVisible[Math.max(0, visibleIdx - 1)] ?? nextVisible[0]).id);
    }
  }

  const handleFileRenamed = useCallback(
    (oldPath: string, newPath: string, isDirectory: boolean) => {
      if (!projectRoot) return;
      const change = { root: projectRoot, from: oldPath, to: newPath, directory: isDirectory };
      let nextActiveId: string | null = null;
      const currentActive = activeTabIdRef.current;
      for (const t of tabsRef.current) {
        if (t.kind !== "preview") continue;
        const updatedPath = movedPath(t.entry.path, change);
        if (updatedPath !== t.entry.path) {
          if (t.dirty) {
            migrateEditorDraft(t.entry.path, updatedPath, "md");
            migrateEditorDraft(t.entry.path, updatedPath, "map");
          } else {
            clearEditorDraft(t.entry.path, "md");
            clearEditorDraft(t.entry.path, "map");
          }
          const nextTabId = `preview:${updatedPath}`;
          for (const [sid, remembered] of activeTabBySessionRef.current) {
            if (remembered === t.id) activeTabBySessionRef.current.set(sid, nextTabId);
          }
          if (currentActive === t.id) nextActiveId = nextTabId;
        }
      }
      setTabs((prev) =>
        prev.map((t) => {
          if (t.kind !== "preview") return t;
          const updatedPath = movedPath(t.entry.path, change);
          if (updatedPath === t.entry.path) return t;
          const nextEntry = buildFileEntryFromPath(updatedPath, projectRoot);
          return {
            ...t,
            id: `preview:${updatedPath}`,
            title: nextEntry.name,
            entry: nextEntry,
            dirty: t.dirty,
          };
        })
      );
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

  async function handleApplyDraft(draft: CanvasDraftRecord) {
    if (!projectRoot) return;
    const res = await window.veloom.files.applyDraft(draft.draftId, projectRoot);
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
    const res = await window.veloom.files.rejectDraft(draftId, projectRoot);
    if (!res.ok) {
      pushFloatingToast(res.error, { scope: "right", tone: "error" });
      return;
    }
    pushFloatingToast(tr("dr.pane.rejectDraftOk"), { scope: "right" });
    await onRefreshDrafts();
  }

  const pendingDrafts = drafts.filter((d) => d.status === "pending");
  // Cached project tabs are navigation hints. Never re-expose an old title after a scope change.
  const visibleTabs = filterTabsForSession(tabs, activeSessionId).map((tab) => {
    if (tab.kind === "files") return { ...tab, title: tr("dr.localFiles") };
    if (tab.kind === "changes") return { ...tab, title: tr("dr.pane.changesReview") };
    if (tab.kind === "plan_preview") {
      if (activePlanReview && activePlanReview.reviewId === tab.reviewId) {
        return {
          ...tab,
          planMarkdown: activePlanReview.planMarkdown,
          summary: activePlanReview.summary,
          status: activePlanReview.status,
        };
      }
      return tab;
    }
    if (tab.kind === "sidechat") {
      const live = sidechats?.find((s) => s.id === tab.sidechatId);
      return live ? { ...tab, title: live.title.slice(0, 36) } : tab;
    }
    if (tab.kind === "subagent") {
      const live = subagentCollab?.subagents?.find((s) => s.id === tab.subagentId);
      return live ? { ...tab, title: live.name.slice(0, 36) } : tab;
    }
    return tab;
  });
  const activeTab = visibleTabs.find((t) => t.id === activeTabId) ?? null;
  useProjectPathChange(({ root, from, to, directory }) => {
    if (sameWorkspacePath(root, projectRoot)) handleFileRenamed(from, to, directory);
  });
  useEffect(() => {
    if (!projectRoot) return;
    return subscribeProjectFileDeleted((detail) => {
      if (sameWorkspacePath(detail.root, projectRoot)) handleFileDeleted(detail.path, detail.directory);
    });
  }, [projectRoot, handleFileDeleted]);

  const activePreviewEntry = activeTab?.kind === "preview" ? activeTab.entry : null;
  const activePreviewPath = activePreviewEntry?.path ?? null;
  const activePreviewSupportsDraftUi = Boolean(
    activePreviewEntry &&
      (isMindMapFileName(activePreviewEntry.name) ||
        (!isChartFileName(activePreviewEntry.name) &&
          !isOfficeDocExt(activePreviewEntry.ext) &&
          !isSpreadsheetExt(activePreviewEntry.ext) &&
          !isImageMediaExt(activePreviewEntry.ext) &&
          !isVideoMediaExt(activePreviewEntry.ext) &&
          !isAudioMediaExt(activePreviewEntry.ext) &&
          canReviewDraftFile(activePreviewEntry.ext)))
  );
  const activeTabHasOwnDrafts = Boolean(
    activePreviewPath &&
      activePreviewSupportsDraftUi &&
      pendingDrafts.some((d) => sameWorkspacePath(d.filePath, activePreviewPath))
  );
  const externalDrafts = pendingDrafts.filter(
    (d) => !activePreviewPath || !sameWorkspacePath(d.filePath, activePreviewPath)
  );

  return (
    <aside
      className={`right-pane ${fullscreen ? "fullscreen" : ""}`}
      data-collapsed={!visible ? "true" : undefined}
      aria-hidden={!visible || undefined}
    >
      {/* 40px Shell Top-Chrome Dockkit Tab Strip */}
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
        />
      )}

      {/* Content Shell below the 40px Titlebar Seam */}
      <ToastScopeProvider scope="right">
        <div className="rp-content-shell">
          <FloatingToastViewport scope="right" />
          {/* Compact Pending Drafts Banner (suppressed when active tab already owns its own review card) */}
          {agentTab?.body}
          {!agentTab &&
            !activeTabHasOwnDrafts &&
            externalDrafts.length > 0 &&
            activeTab?.kind !== "changes" && (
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

          {/* Tab Content Host (keepMounted for live browser, preview editors, and file tree) */}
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
            onApplyDraft={handleApplyDraft}
            onRejectDraft={handleRejectDraft}
            onApprovePlanReview={async (sessionId, reviewId) => {
              await onApprovePlanReview?.(sessionId, reviewId);
              setTabs((prev) =>
                prev.map((tab) =>
                  tab.kind === "plan_preview" && tab.reviewId === reviewId
                    ? { ...tab, status: "approved" }
                    : tab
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
          />

          {/* Unified EverCalc-style Left-Edge Floating "Send to AI" Pill (replaces inconsistent per-tab top AI buttons) */}
          <RightWorkbenchSendToAiPill
            activeTab={!agentTab ? activeTab : null}
            activeTabId={activeTabId}
            tabSendActionRef={tabSendActionRef}
            hasRegisteredSendAction={registeredSendTabId === activeTabId}
            onAskAiForSelection={onAskAiForSelection}
            onAttachFileToChat={onAttachFileToChat}
          />
        </div>
      </ToastScopeProvider>
    </aside>
  );
}
