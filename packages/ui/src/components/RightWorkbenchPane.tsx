import { t as translate } from "@veloom/shared/I18n.js";
import { FileDiff } from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  isChartFileName,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "../../../shared/src/AttachmentTypes.js";
import { libraryTitle, safeCaption } from "../../../shared/src/LibraryAccess.js";
import { isImageMediaExt, isVideoMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  LoomActionItem,
  LoomDocSummaryCard,
  PromptAttachment,
  SearchLocation,
  SidechatThread,
} from "../../../shared/src/Types.js";
import { movedPath, publishProjectPathChange, useProjectPathChange } from "../app/ProjectPathChanges.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import { matterCaption } from "./CoreOverview.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { canReviewDraftFile, clearEditorDraft } from "./EditorDrafts.js";
import { FloatingToastViewport, pushFloatingToast, ToastScopeProvider } from "./FloatingToast.js";
import type { LoomCatalog, OpenLoomItem } from "./LoomCatalog.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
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

export type {
  ArtifactPreviewRequest,
  PlanPreviewRequest,
  RightWorkbenchSubagentCollabProps,
  SidechatTabRequest,
  SubagentTabRequest,
  WorkbenchTabs,
} from "./RightWorkbenchTypes.js";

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
  loom2Docs?: LoomDocSummaryCard[];
  loomCatalog?: LoomCatalog | null;
  loom2Actions?: LoomActionItem[];
  onRefreshLoom2?: () => Promise<void> | void;
  onOpenLoom2DocInMain?: OpenLoomItem;
  onOpenTodoActionInMain?: (actionId: string) => void;
  requestedFilePath?: string | null;
  requestedFileLine?: number | null;
  onConsumeRequestedFile?: () => void;
  requestedWebUrl?: string | null;
  onConsumeRequestedWebUrl?: () => void;
  requestedArtifact?: ArtifactPreviewRequest | null;
  onConsumeRequestedArtifact?: () => void;
  requestedPlanReview?: PlanPreviewRequest | null;
  onConsumeRequestedPlanReview?: () => void;
  activePlanReview?: PlanPreviewRequest | null;
  resolvedPlanReview?: { sessionId: string; reviewId: string; status: PlanPreviewRequest["status"] } | null;
  onApprovePlanReview?: (sessionId: string, reviewId: string) => Promise<void> | void;
  requestedSidechat?: SidechatTabRequest | null;
  onConsumeRequestedSidechat?: () => void;
  sidechats?: SidechatThread[];
  onSendSidechatMessage?: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onStopSidechat?: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  onCloseSidechat?: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean } | void>;
  onInsertSidechatReply?: (text: string) => void;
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
  loom2Docs = [],
  loomCatalog,
  loom2Actions = [],
  onRefreshLoom2,
  onOpenLoom2DocInMain,
  onOpenTodoActionInMain,
  requestedFilePath,
  requestedFileLine,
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
  sidechats,
  onSendSidechatMessage,
  onStopSidechat,
  onCloseSidechat,
  onInsertSidechatReply,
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
      initialState?.tabs
        .filter((tab) => tab.kind !== "loom2_doc" && tab.kind !== "loom2_action")
        .map((tab) => (tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab)) ?? [
        createGuideTab(),
      ]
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

  // Clear stale Send-to-AI callback synchronously during render when switching tabs
  // so the newly active child's useEffect can register its callback right after commit.
  if (lastClearedSendTabIdRef.current !== activeTabId) {
    lastClearedSendTabIdRef.current = activeTabId;
    tabSendActionRef.current = null;
  }

  const registerActiveTabSendAction = useCallback((fn: (() => Promise<boolean> | boolean) | null) => {
    tabSendActionRef.current = fn;
  }, []);

  const loomiMode = Boolean(loomiAgent);
  const wasLoomiModeRef = useRef(false);
  useEffect(() => {
    const enteredLoomi = loomiMode && !wasLoomiModeRef.current;
    wasLoomiModeRef.current = loomiMode;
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
  }, [loomiMode, requestedFilePath, requestedWebUrl, requestedArtifact]);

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

  const openOrFocusCatalog = useCallback((replaceGuideId?: string) => {
    const existing = tabsRef.current.find((t) => t.kind === "catalog");
    if (existing) {
      setActiveTabId(existing.id);
      if (replaceGuideId) setTabs((prev) => prev.filter((t) => t.id !== replaceGuideId));
      return;
    }
    const catTab: RightTabItem = { id: "catalog", kind: "catalog", title: translate("dr.contentCatalog") };
    setTabs((prev) => {
      if (prev.some((t) => t.kind === "catalog")) {
        return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
      }
      return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? catTab : t)) : [...prev, catTab];
    });
    setActiveTabId(catTab.id);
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

  const openLoom2DocInTab = useCallback(
    (docId: string, title: string, replaceGuideId?: string, anchor?: string) => {
      const tabId = `loom2_doc:${docId}`;
      const nextTab: RightTabItem = {
        id: tabId,
        kind: "loom2_doc",
        docId,
        anchor,
        title: title.slice(0, 32),
        dirty: false,
      };
      setTabs((prev) => {
        if (prev.some((t) => t.id === tabId)) {
          // Retain the mounted editor and its dirty flag. Opening by title clears the old hit.
          const next = prev.map((t) =>
            t.kind === "loom2_doc" && t.id === tabId ? { ...t, anchor, anchorSeq: (t.anchorSeq ?? 0) + 1 } : t
          );
          return replaceGuideId ? next.filter((t) => t.id !== replaceGuideId) : next;
        }
        return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? nextTab : t)) : [...prev, nextTab];
      });
      setActiveTabId(tabId);
    },
    []
  );

  const openLoom2ActionInTab = useCallback((actionId: string, title: string, replaceGuideId?: string) => {
    const tabId = `loom2_action:${actionId}`;
    const nextTab: RightTabItem = { id: tabId, kind: "loom2_action", actionId, title: title.slice(0, 32) };
    setTabs((prev) => {
      if (prev.some((t) => t.id === tabId)) {
        return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
      }
      return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? nextTab : t)) : [...prev, nextTab];
    });
    setActiveTabId(tabId);
  }, []);

  const openBrowserTab = useCallback((url = "", replaceGuideId?: string) => {
    const tab = createBrowserTabItem(url);
    setTabs((prev) => {
      if (replaceGuideId) {
        return prev.map((t) => (t.id === replaceGuideId ? tab : t));
      }
      return [...prev, tab];
    });
    setActiveTabId(tab.id);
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

  // Open local file requested externally (chat diff card, deliverable card, file:// link, file:line)
  useEffect(() => {
    if (!requestedFilePath || !projectRoot) return;
    const normReq = requestedFilePath.replaceAll("\\", "/");
    const normRoot = projectRoot.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
    if (normReq.startsWith(normRoot)) {
      openFileInTab(
        buildFileEntryFromPath(requestedFilePath, projectRoot),
        "preview",
        true,
        requestedFileLine ?? undefined
      );
    }
    onConsumeRequestedFile?.();
  }, [requestedFilePath, requestedFileLine, projectRoot, openFileInTab, onConsumeRequestedFile]);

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
    const title =
      requestedArtifact.title ||
      (requestedArtifact.lang === "veloom-ui"
        ? translate("dr.pane.artUi")
        : requestedArtifact.lang === "veloom-app"
          ? translate("dr.pane.artApp")
          : requestedArtifact.lang === "veloom-chart"
            ? translate("dr.pane.artChart")
            : requestedArtifact.lang === "svg"
              ? translate("dr.pane.artSvg")
              : translate("dr.pane.artHtml"));
    const nextTab: RightTabItem = {
      id,
      kind: "artifact",
      lang: requestedArtifact.lang,
      code: requestedArtifact.code,
      location: normalizedLocation,
      title,
    };
    setTabs((prev) => {
      if (prev.some((t) => t.id === id)) {
        return prev.map((t) => (t.id === id ? nextTab : t));
      }
      return appendOrReplaceSoleGuideTab(prev, nextTab, activeSessionIdRef.current);
    });
    setActiveTabId(id);
    onConsumeRequestedArtifact?.();
  }, [requestedArtifact, onConsumeRequestedArtifact]);

  // Open web URL requested externally (chat https:// link or webview popup)
  useEffect(() => {
    if (!requestedWebUrl) return;
    const onlyGuideId = findSoleVisibleGuideTabId(tabsRef.current, activeSessionIdRef.current) ?? undefined;
    openBrowserTab(requestedWebUrl, onlyGuideId);
    onConsumeRequestedWebUrl?.();
  }, [requestedWebUrl, openBrowserTab, onConsumeRequestedWebUrl]);

  // Open Plan Review preview tab inside Right Workbench (native tab, zero fixed portal)
  useEffect(() => {
    if (!requestedPlanReview) return;
    setTabs((prev) => upsertPlanPreviewTab(prev, requestedPlanReview).tabs);
    setActiveTabId(`plan_preview:${requestedPlanReview.reviewId}`);
    onConsumeRequestedPlanReview?.();
  }, [requestedPlanReview, onConsumeRequestedPlanReview]);

  // Open native Sidechat tab inside Right Workbench
  useEffect(() => {
    if (!requestedSidechat) return;
    setTabs((prev) => upsertSidechatTab(prev, requestedSidechat, activeSessionId).tabs);
    setActiveTabId(`sidechat:${requestedSidechat.sidechatId}`);
    onConsumeRequestedSidechat?.();
  }, [requestedSidechat, activeSessionId, onConsumeRequestedSidechat]);

  // Open native Subagent tab inside Right Workbench
  useEffect(() => {
    const req = subagentCollab?.requestedSubagent;
    if (!req) return;
    setTabs((prev) => upsertSubagentTab(prev, req, activeSessionId).tabs);
    setActiveTabId(`subagent:${req.subagentId}`);
    subagentCollab?.onConsumeRequestedSubagent?.();
  }, [subagentCollab?.requestedSubagent, subagentCollab?.onConsumeRequestedSubagent, activeSessionId]);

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
      if (
        !tab ||
        (tab.kind !== "preview" && tab.kind !== "loom_note" && tab.kind !== "loom2_doc") ||
        Boolean(tab.dirty) === dirty
      ) {
        return previous;
      }
      return previous.map((item) => (item === tab ? { ...tab, dirty } : item));
    });
  }

  async function closeTab(tabId: string) {
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (!target) return;
    if (
      (target.kind === "preview" || target.kind === "loom_note" || target.kind === "loom2_doc") &&
      target.dirty
    ) {
      if (!(await flushAllAutoSaves("workbench"))) {
        const discard = await confirmAction({
          title: tr("dr.pane.autosaveFailTitle"),
          description: tr("dr.pane.autosaveFailDesc"),
          confirmLabel: tr("dr.pane.discardAndClose"),
          tone: "danger",
        });
        if (!discard) return;
      }
    }

    const snapshot = tabsRef.current;
    const visibleBefore = filterTabsForSession(snapshot, activeSessionId);
    const visibleIdx = visibleBefore.findIndex((t) => t.id === tabId);
    const nextVisible = filterTabsForSession(
      snapshot.filter((t) => t.id !== tabId),
      activeSessionId
    );
    setTabs((prev) => prev.filter((t) => t.id !== tabId));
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
          clearEditorDraft(t.entry.path, "md");
          clearEditorDraft(t.entry.path, "map");
          if (currentActive === t.id) nextActiveId = `preview:${updatedPath}`;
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
            dirty: false,
          };
        })
      );
      if (nextActiveId) setActiveTabId(nextActiveId);
    },
    [projectRoot]
  );

  const handleFileDeleted = useCallback((targetPath: string, isDirectory: boolean) => {
    const prefix = `${targetPath.replace(/\/+$/, "")}/`;
    const matchesDeleted = (t: RightTabItem) => {
      if (t.kind !== "preview") return false;
      return !isDirectory ? t.entry.path === targetPath : t.entry.path.startsWith(prefix);
    };
    const snapshot = tabsRef.current;
    const remaining = snapshot.filter((t) => !matchesDeleted(t));
    if (remaining.length === snapshot.length) return;
    for (const t of snapshot) {
      if (t.kind === "preview" && matchesDeleted(t)) {
        clearEditorDraft(t.entry.path, "md");
        clearEditorDraft(t.entry.path, "map");
      }
    }
    if (remaining.length === 0) {
      const g = createGuideTab();
      setTabs([g]);
      setActiveTabId(g.id);
      return;
    }
    setTabs((prev) => {
      const filtered = prev.filter((t) => !matchesDeleted(t));
      return filtered.length > 0 ? filtered : [createGuideTab()];
    });
    if (!remaining.some((t) => t.id === activeTabIdRef.current)) {
      setActiveTabId(remaining[0].id);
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
    if (draft.filePath && draft.filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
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
    if (tab.kind === "catalog") return { ...tab, title: tr("dr.contentCatalog") };
    if (tab.kind === "files") return { ...tab, title: tr("dr.localFiles") };
    if (tab.kind === "changes") return { ...tab, title: tr("dr.pane.changesReview") };
    if (tab.kind === "loom_note") return { ...tab, title: tr("dr.pane.legacyDisabled") };
    if (tab.kind === "loom2_doc") {
      const doc = loomCatalog?.library.get(tab.docId);
      const matter = loomCatalog?.matters.get(tab.docId);
      const title =
        loomCatalog?.contexts.get(tab.docId)?.title ||
        loom2Docs.find((d) => d.docId === tab.docId)?.title ||
        tr("dr.loomDetail");
      return {
        ...tab,
        title: doc
          ? libraryTitle(doc)
          : matter
            ? safeCaption(matter.title, tr("dr.sensitiveMatter"))
            : matterCaption(safeCaption(title, tr("dr.loomDetail"))),
      };
    }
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
    if (tab.kind === "loom2_action")
      return {
        ...tab,
        title: safeCaption(
          loom2Actions.find((a) => a.actionId === tab.actionId)?.title || tr("nav.todo"),
          tr("titlebar.bcTodoSensitive")
        ).slice(0, 32),
      };
    return tab;
  });
  const activeTab = visibleTabs.find((t) => t.id === activeTabId) ?? null;
  const allowReference =
    activeTab?.kind === "loom2_doc"
      ? loomCatalog === undefined
        ? loom2Docs.some((d) => d.docId === activeTab.docId)
        : !!loomCatalog?.chatDocuments.has(activeTab.docId)
      : activeTab?.kind !== "loom2_action" ||
        loom2Actions.some((a) => a.actionId === activeTab.actionId && a.origin === "user");
  useProjectPathChange(({ root, from, to, directory }) => {
    if (root === projectRoot) handleFileRenamed(from, to, directory);
  });

  const activePreviewEntry = activeTab?.kind === "preview" ? activeTab.entry : null;
  const activePreviewPath = activePreviewEntry?.path ?? null;
  const activeLoom2DocId = activeTab?.kind === "loom2_doc" ? activeTab.docId : null;
  const activeLoom2ActionId = activeTab?.kind === "loom2_action" ? activeTab.actionId : null;
  const activePreviewSupportsDraftUi = Boolean(
    activePreviewEntry &&
      (isMindMapFileName(activePreviewEntry.name) ||
        (!isChartFileName(activePreviewEntry.name) &&
          !isOfficeDocExt(activePreviewEntry.ext) &&
          !isSpreadsheetExt(activePreviewEntry.ext) &&
          !isImageMediaExt(activePreviewEntry.ext) &&
          !isVideoMediaExt(activePreviewEntry.ext) &&
          canReviewDraftFile(activePreviewEntry.name)))
  );
  const activeTabHasOwnDrafts = Boolean(
    activePreviewPath &&
      activePreviewSupportsDraftUi &&
      pendingDrafts.some((d) => d.filePath === activePreviewPath)
  );
  const externalDrafts = pendingDrafts.filter((d) => !activePreviewPath || d.filePath !== activePreviewPath);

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

          {/* Tab Content Host (keepMounted for live browser, preview editors, catalog, and file tree) */}
          <RightWorkbenchTabBody
            loomiAgent={loomiAgent}
            tabs={visibleTabs}
            activeTabId={activeTabId}
            visible={visible && !agentTab}
            hidden={!!agentTab}
            projectId={projectId}
            projectRoot={projectRoot}
            projectName={projectName}
            loom2Docs={loom2Docs}
            loomCatalog={loomCatalog}
            loom2Actions={loom2Actions}
            pendingDrafts={pendingDrafts}
            activePreviewPath={activePreviewPath}
            activeLoom2DocId={activeLoom2DocId}
            activeLoom2ActionId={activeLoom2ActionId}
            fileChangedSignal={fileChangedSignal}
            inlineAiStatusByFile={inlineAiStatusByFile}
            onRefreshLoom2={onRefreshLoom2}
            onRefreshDrafts={onRefreshDrafts}
            onOpenLoom2DocInMain={onOpenLoom2DocInMain}
            onOpenTodoActionInMain={onOpenTodoActionInMain}
            onInlineAiRewrite={onInlineAiRewrite}
            onOpenInlineAiReply={onOpenInlineAiReply}
            onAskAiForSelection={onAskAiForSelection}
            allowChatTodo={allowChatTodo}
            onAttachFileToChat={onAttachFileToChat}
            onAttachImageToChat={onAttachImageToChat}
            onOpenInSpace={onOpenInSpace}
            onOpenFiles={openOrFocusFiles}
            onOpenCatalog={openOrFocusCatalog}
            onOpenBrowser={openBrowserTab}
            onOpenChanges={openOrFocusChanges}
            onOpenTerminal={openTerminalTab}
            onOpenLoom2Doc={openLoom2DocInTab}
            onOpenLoom2Action={openLoom2ActionInTab}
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
            onCloseSidechat={onCloseSidechat}
            onInsertSidechatReply={onInsertSidechatReply}
            subagentCollab={subagentCollab}
            onCloseTab={(tabId) => void closeTab(tabId)}
            onRegisterActiveTabSendAction={registerActiveTabSendAction}
          />

          {/* Unified EverCalc-style Left-Edge Floating "Send to AI" Pill (replaces inconsistent per-tab top AI buttons) */}
          <RightWorkbenchSendToAiPill
            activeTab={!agentTab && allowReference ? activeTab : null}
            activeTabId={activeTabId}
            tabSendActionRef={tabSendActionRef}
            onAskAiForSelection={onAskAiForSelection}
            onAttachFileToChat={onAttachFileToChat}
          />
        </div>
      </ToastScopeProvider>
    </aside>
  );
}
