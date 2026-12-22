import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  SearchLocation,
} from "../../../shared/src/Types.js";
import { flushAllAutoSaves } from "../components/AutoSaveRegistry.js";
import { saveRightPane } from "../components/LoomEditorSaves.js";
import type { LoomDocCategoryFilter } from "../components/LoomRoleLabels.js";
import type { LoomSubView } from "../components/LoomWorkbenchV2View.js";
import type { MarkdownEditorMode } from "../components/MarkdownEditor.js";
import type { PluginsNavView } from "../components/PluginsSidebar.js";
import type { ScheduleSidebarView } from "../components/SchedulesSidebar.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import type { TodoSidebarCategory } from "../components/TodoReviewHubView.js";
import type { MarketplaceCatalog } from "../MarketplaceCatalog.js";
import { COLLAPSE_WIDTH, workspaceColumns } from "../WorkspaceLayout.js";
import {
  type AppNavTab,
  addReference,
  buildProjectReference,
  DEFAULT_SPACE_CATEGORY_COUNTS,
  type InlineAiTaskState,
  type PageVisit,
  type QuickSourceItem,
  type SpaceLocation,
} from "./AppTypes.js";
import { movedPath, movedRelative, useProjectPathChange } from "./ProjectPathChanges.js";
import { loadPersistedLayout, savePersistedLayout } from "./WorkspaceSessionStorage.js";

export interface UseAppNavigationParams {
  agent?: Pick<
    import("./UseProactiveAgent.js").AgentController,
    "selection" | "filter" | "focus" | "setFilter"
  >;
  navTab: AppNavTab;
  selectTab: React.Dispatch<React.SetStateAction<AppNavTab>>;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  activeSessionId: string | null;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  setSessionToast: React.Dispatch<React.SetStateAction<string | null>>;
  setMessageTarget: React.Dispatch<
    React.SetStateAction<{ sessionId: string; id: string; query: string } | null>
  >;
  activeLoomProfileId: string | null;
  loomSelectedFile: string;
  loomSubView: LoomSubView;
  setLoomSubView: React.Dispatch<React.SetStateAction<LoomSubView>>;
  loomSelectedDocId: string | null;
  setLoomSelectedDocId: React.Dispatch<React.SetStateAction<string | null>>;
  loomHighlightedAnchorId?: string | null;
  setLoomHighlightedAnchorId?(id: string | null): void;
  loomFocusedCoreId?: string | null;
  restoreLoomFocus?(id: string | null): void;
  loomDocReturnTarget?: "graph" | "list";
  setLoomDocReturnTarget?(view: "graph" | "list"): void;
  loomDocRoleFilter: LoomDocCategoryFilter;
  setLoomDocRoleFilter: React.Dispatch<React.SetStateAction<LoomDocCategoryFilter>>;
  todoCategory: TodoSidebarCategory;
  setTodoCategory: React.Dispatch<React.SetStateAction<TodoSidebarCategory>>;
  todoProposalId: string | null;
  setTodoProposalId: React.Dispatch<React.SetStateAction<string | null>>;
  selectedTodoActionId: string | null;
  setSelectedTodoActionId: React.Dispatch<React.SetStateAction<string | null>>;
  confirmDiscardLoomDirty: () => Promise<boolean>;
  handleSelectLoom: (loomId: string, file?: string, remember?: boolean) => Promise<void>;
  openLoomFile: (loomId: string | undefined, file: string, mode: MarkdownEditorMode) => Promise<void>;
  scheduleView: ScheduleSidebarView;
  setScheduleView: React.Dispatch<React.SetStateAction<ScheduleSidebarView>>;
  selectedScheduleTaskId: string | null;
  setSelectedScheduleTaskId: React.Dispatch<React.SetStateAction<string | null>>;
  pendingJumpScheduleTaskIdRef: React.MutableRefObject<string | null>;
  catalog: MarketplaceCatalog;
  marketplaceQuery: string;
  showRightPane: boolean;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setRequestedWebUrl: React.Dispatch<React.SetStateAction<string | null>>;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachments: PromptAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  quickInput: string;
  setQuickInput: React.Dispatch<React.SetStateAction<string>>;
  quickAttachments: PromptAttachment[];
  setQuickAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  quickSources: QuickSourceItem[];
  setQuickSources: React.Dispatch<React.SetStateAction<QuickSourceItem[]>>;
  quickOpen: boolean;
  setQuickOpen: React.Dispatch<React.SetStateAction<boolean>>;
  quickShowTranscript: boolean;
  setQuickShowTranscript: React.Dispatch<React.SetStateAction<boolean>>;
  quickPinned: boolean;
  setQuickPinned: React.Dispatch<React.SetStateAction<boolean>>;
  setInlineAiTasksByFile: React.Dispatch<React.SetStateAction<Record<string, InlineAiTaskState>>>;
  flashSessionToast: (msg: string) => void;
}

export function useAppNavigation(params: UseAppNavigationParams) {
  const {
    navTab,
    selectTab,
    projects,
    activeProject,
    activeProjectId,
    setActiveProjectId,
    setSearchQuery,
    activeSessionId,
    setActiveSessionId,
    setMessages,
    setErrorText,
    setSessionToast,
    setMessageTarget,
    activeLoomProfileId,
    loomSelectedFile,
    loomSubView,
    setLoomSubView,
    loomSelectedDocId,
    setLoomSelectedDocId,
    loomDocRoleFilter,
    setLoomDocRoleFilter,
    todoCategory,
    setTodoCategory,
    todoProposalId,
    setTodoProposalId,
    selectedTodoActionId,
    setSelectedTodoActionId,
    confirmDiscardLoomDirty,
    handleSelectLoom,
    openLoomFile,
    scheduleView,
    setScheduleView,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    pendingJumpScheduleTaskIdRef,
    catalog,
    marketplaceQuery,
    showRightPane,
    setShowRightPane,
    setRequestedFilePath,
    setRequestedWebUrl,
    input,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    setQuickSources,
    quickOpen,
    setQuickOpen,
    quickShowTranscript,
    setQuickShowTranscript,
    quickPinned,
    setQuickPinned,
    setInlineAiTasksByFile,
    flashSessionToast,
  } = params;

  const [visitedSpace, setVisitedSpace] = useState(navTab === "space");
  const [spaceLocation, setSpaceLocation] = useState<SpaceLocation>({ path: "", directory: true });
  const [spaceCategory, setSpaceCategory] = useState<SpaceCategory>("all");
  const [spaceCategoryCounts, setSpaceCategoryCounts] = useState<Record<SpaceCategory, number>>(
    DEFAULT_SPACE_CATEGORY_COUNTS
  );
  const [directoryRequest, setDirectoryRequest] = useState<{ relativePath: string; seq: number } | null>(
    null
  );
  const [spaceSearchTarget, setSpaceSearchTarget] = useState<{
    filePath: string;
    location: SearchLocation;
  } | null>(null);
  const [requestedSpaceFilePath, setRequestedSpaceFilePath] = useState<string | null>(null);
  const [visits, setVisits] = useState<{ before: PageVisit[]; after: PageVisit[] }>({
    before: [],
    after: [],
  });
  const [pluginNavigation, setPluginNavigation] = useState(0);
  const [pluginsNavView, setPluginsNavView] = useState<PluginsNavView>({ kind: "marketplace" });

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => loadPersistedLayout().sidebarCollapsed);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadPersistedLayout().sidebarWidth);
  const [rightPreference, setRightPreference] = useState<number | null>(
    () => loadPersistedLayout().rightPreference
  );
  const [rightFullscreen, setRightFullscreen] = useState(false);

  useEffect(() => {
    savePersistedLayout({ sidebarCollapsed, sidebarWidth, rightPreference });
  }, [sidebarCollapsed, sidebarWidth, rightPreference]);
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [quickChatReturnOrigin, setQuickChatReturnOrigin] = useState<{
    tab: Exclude<AppNavTab, "chat">;
    showTranscript: boolean;
    pinned: boolean;
  } | null>(null);

  const navigationSequence = useRef(0);
  const spacesByProject = useRef(new Map<string, { space: SpaceLocation; category: SpaceCategory }>());
  const pendingSpaceVisit = useRef<{ page: PageVisit; history: typeof visits } | null>(null);
  const pendingSpaceFileRef = useRef<{
    projectId: string;
    filePath: string;
    location?: SearchLocation;
  } | null>(null);
  const replaySpace = useRef<SpaceLocation | null>(null);
  const displayedProjectId = useRef(activeProjectId);
  const displayedSessionId = useRef(activeSessionId);
  useLayoutEffect(() => {
    displayedSessionId.current = activeSessionId;
  }, [activeSessionId]);
  function sameDraft() {
    return displayedProjectId.current === activeProjectId && displayedSessionId.current === activeSessionId;
  }
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const quickRootRef = useRef<HTMLDivElement | null>(null);
  const quickLauncherRef = useRef<HTMLButtonElement | null>(null);
  const quickReturnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      resizeCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (navTab === "chat") {
      setQuickOpen(false);
      setQuickPinned(false);
    }
  }, [navTab, setQuickOpen, setQuickPinned]);

  useLayoutEffect(() => {
    if (displayedProjectId.current === activeProjectId) return;
    displayedProjectId.current = activeProjectId;
    pendingSpaceVisit.current = null;
    setVisits({ before: [], after: [] });
    replaySpace.current = null;
    setSpaceLocation({ path: "", directory: true });
    setDirectoryRequest(null);
    setSpaceSearchTarget(null);
    const savedSpace = activeProjectId ? spacesByProject.current.get(activeProjectId) : null;
    const pendingFile = pendingSpaceFileRef.current;
    if (pendingFile && pendingFile.projectId === activeProjectId && activeProject?.path) {
      pendingSpaceFileRef.current = null;
      const ref = buildProjectReference(activeProject, pendingFile.filePath);
      if (ref?.relativePath) {
        const loc = { path: ref.relativePath, directory: false };
        setVisitedSpace(true);
        setSpaceCategory("all");
        setSpaceLocation(loc);
        replaySpace.current = loc;
        setSpaceSearchTarget(
          pendingFile.location
            ? { filePath: pendingFile.filePath, location: { ...pendingFile.location } }
            : null
        );
        setRequestedSpaceFilePath(pendingFile.filePath);
      } else {
        setSpaceCategory("all");
        setRequestedSpaceFilePath(null);
      }
    } else if (savedSpace && activeProject?.path) {
      setSpaceCategory(savedSpace.category);
      setSpaceLocation(savedSpace.space);
      replaySpace.current = savedSpace.space;
      if (savedSpace.space.directory) {
        setDirectoryRequest({ relativePath: savedSpace.space.path, seq: ++navigationSequence.current });
      }
      setRequestedSpaceFilePath(
        savedSpace.space.directory
          ? null
          : `${activeProject.path.replace(/\/+$/, "")}/${savedSpace.space.path}`
      );
    } else {
      setSpaceCategory("all");
      setRequestedSpaceFilePath(null);
    }
    setRequestedFilePath(null);
    setRequestedWebUrl(null);
    setQuickOpen(false);
    setQuickShowTranscript(false);
    setQuickPinned(false);
    setQuickChatReturnOrigin(null);
    setInlineAiTasksByFile({});
    setActiveSessionId(null);
    setMessages([]);
    setErrorText(null);
    setSessionToast(null);
    const pendingTaskId = pendingJumpScheduleTaskIdRef.current;
    pendingJumpScheduleTaskIdRef.current = null;
    setSelectedScheduleTaskId(pendingTaskId);
  }, [activeProjectId]);

  useProjectPathChange((change) => {
    if (!activeProjectId || change.root !== activeProject?.path) return;
    const location = (space: SpaceLocation) => ({ ...space, path: movedRelative(space.path, change) });
    const visit = (page: PageVisit) => ({ ...page, space: location(page.space) });
    const history = (stack: typeof visits) => ({
      before: stack.before.map(visit),
      after: stack.after.map(visit),
    });
    const saved = spacesByProject.current.get(activeProjectId);
    if (saved) spacesByProject.current.set(activeProjectId, { ...saved, space: location(saved.space) });
    const pending = pendingSpaceVisit.current;
    if (pending) pendingSpaceVisit.current = { page: visit(pending.page), history: history(pending.history) };
    if (replaySpace.current) replaySpace.current = location(replaySpace.current);
    setVisits(history);
    setSpaceLocation(location);
    setDirectoryRequest((req) => req && { ...req, relativePath: movedRelative(req.relativePath, change) });
    setSpaceSearchTarget((target) => target && { ...target, filePath: movedPath(target.filePath, change) });
    setRequestedSpaceFilePath((path) => path && movedPath(path, change));
    setRequestedFilePath((path) => path && movedPath(path, change));
  });

  const currentPage: PageVisit = {
    tab: navTab,
    sessionId: activeSessionId,
    space: spaceLocation,
    category: spaceCategory,
    loomId: activeLoomProfileId,
    loomFile: loomSelectedFile,
    loomSubView,
    loomSelectedDocId,
    loomHighlightedAnchorId: params.loomHighlightedAnchorId,
    loomFocusedCoreId: params.loomFocusedCoreId,
    loomDocReturnTarget: params.loomDocReturnTarget,
    loomDocRoleFilter,
    todoCategory,
    todoProposalId,
    selectedTodoActionId,
    scheduleView,
    taskId: selectedScheduleTaskId,
    pluginView: pluginsNavView,
    catalogQuery: marketplaceQuery,
    agentSelection: params.agent?.selection,
    agentFilter: params.agent?.filter,
  };

  function recordVisit() {
    setVisits((previous) => ({ before: [...previous.before.slice(-63), currentPage], after: [] }));
  }

  const todoNavigation = useRef(0);
  const displayedTab = useRef(navTab);
  useLayoutEffect(() => {
    displayedTab.current = navTab;
  }, [navTab]);

  const loomNavigation = useRef(0);
  async function saveLoomBeforeLeaving() {
    if (displayedTab.current !== "loom") return true;
    const request = ++loomNavigation.current;
    return (await confirmDiscardLoomDirty()) && request === loomNavigation.current;
  }

  async function saveTodoBeforeLeaving() {
    if (displayedTab.current !== "todo") return true;
    const request = ++todoNavigation.current;
    return (await flushAllAutoSaves("todo")) && request === todoNavigation.current;
  }

  const projectNavigation = useRef(0);
  async function saveBeforeProjectChange(removingId?: string) {
    const request = ++projectNavigation.current;
    const changingProject = !removingId || removingId === activeProjectId;
    const [todo, loom, right] = await Promise.all([
      changingProject ? saveTodoBeforeLeaving() : true,
      saveLoomBeforeLeaving(),
      saveRightPane(changingProject ? "workbench" : "loomPane"),
    ]);
    return (
      todo &&
      loom &&
      right &&
      request === projectNavigation.current &&
      displayedProjectId.current === activeProjectId
    );
  }

  async function selectProject(id: string) {
    if (id === activeProjectId) {
      projectNavigation.current++;
      return true;
    }
    if (!(await saveBeforeProjectChange())) return false;
    setActiveProjectId(id);
    setSearchQuery("");
    return true;
  }

  async function setNavTab(tab: AppNavTab, projectId?: string | null) {
    if (projectId && projectId !== activeProjectId) {
      if (!(await saveBeforeProjectChange())) return false;
    } else {
      projectNavigation.current++;
      if (displayedTab.current === "todo" && !(await saveTodoBeforeLeaving())) return false;
      if (displayedTab.current === "loom" && !(await saveLoomBeforeLeaving())) return false;
    }
    if (tab === "todo" && params.agent) {
      tab = "loom";
      params.agent.setFilter("owner_todo");
      params.agent.focus();
      setShowRightPane(true);
    }
    if (tab === displayedTab.current) return true;
    recordVisit();
    if (tab === "space") setVisitedSpace(true);
    if (tab !== "chat") setMessageTarget(null);
    setQuickChatReturnOrigin(null);
    setQuickOpen(false);
    selectTab(tab);
    return true;
  }

  async function openPluginView(view: PluginsNavView) {
    const changed =
      view.kind !== pluginsNavView.kind ||
      (view.kind === "detail" &&
        pluginsNavView.kind === "detail" &&
        view.itemKey !== pluginsNavView.itemKey) ||
      (view.kind === "installed" &&
        pluginsNavView.kind === "installed" &&
        view.groupId !== pluginsNavView.groupId) ||
      (view.kind === "marketplace" &&
        pluginsNavView.kind === "marketplace" &&
        (view.categoryId ?? view.category ?? "") !==
          (pluginsNavView.categoryId ?? pluginsNavView.category ?? ""));
    if (navTab === "plugins" && changed) recordVisit();
    if (!(await setNavTab("plugins"))) return false;
    setPluginsNavView(view);
    return true;
  }

  async function openPluginHome() {
    if (
      navTab === "plugins" &&
      pluginsNavView.kind === "marketplace" &&
      !pluginsNavView.category &&
      marketplaceQuery
    ) {
      recordVisit();
    }
    if (!(await openPluginView({ kind: "marketplace" }))) return;
    setPluginNavigation((version) => version + 1);
    void catalog.refresh(false, "");
  }

  function cancelSpaceNavigation() {
    const pending = pendingSpaceVisit.current;
    if (!pending) return;
    pendingSpaceVisit.current = null;
    replaySpace.current = pending.page.space;
    setSpaceLocation(pending.page.space);
    setSpaceCategory(pending.page.category);
    setVisits(pending.history);
    selectTab(pending.page.tab);
  }

  async function openSpaceFile(filePath: string, location?: SearchLocation) {
    const ref = buildProjectReference(activeProject, filePath);
    if (!ref?.relativePath) return;
    if (!(await setNavTab("space"))) return;
    setSpaceSearchTarget(location ? { filePath, location: { ...location } } : null);
    if (spaceLocation.directory || ref.relativePath !== spaceLocation.path) {
      pendingSpaceVisit.current = { page: currentPage, history: visits };
      replaySpace.current = { path: ref.relativePath, directory: false };
      if (navTab === "space") recordVisit();
      setRequestedSpaceFilePath(filePath);
    }
  }

  async function openSpaceFileInProject(
    filePath: string,
    projectId?: string | null,
    location?: SearchLocation
  ) {
    if (projectId && projectId !== activeProjectId) {
      const targetProject = projects.find((p) => p.id === projectId);
      if (targetProject) {
        if (!(await saveBeforeProjectChange())) return;
        pendingSpaceFileRef.current = { projectId, filePath, location };
        setVisitedSpace(true);
        setSearchQuery("");
        setActiveProjectId(projectId);
        selectTab("space");
        return;
      }
    }
    await openSpaceFile(filePath, location);
  }

  function browseDirectory(path: string, category: SpaceCategory = "all") {
    setSpaceSearchTarget(null);
    pendingSpaceVisit.current = { page: currentPage, history: visits };
    const location = { path, directory: true };
    replaySpace.current = location;
    setSpaceLocation(location);
    setSpaceCategory(category);
    setRequestedSpaceFilePath(null);
    setDirectoryRequest({ relativePath: path, seq: ++navigationSequence.current });
  }

  function handleSpaceLocation(relativePath: string | null, isDirectory = false) {
    if (!activeProjectId || navTab !== "space" || displayedProjectId.current !== activeProjectId) return;
    const location = { path: relativePath ?? "", directory: isDirectory || !relativePath };
    const expected = replaySpace.current;
    if (expected && (expected.path !== location.path || expected.directory !== location.directory)) return;
    replaySpace.current = null;
    pendingSpaceVisit.current = null;
    if (location.directory) setSpaceSearchTarget(null);
    spacesByProject.current.set(activeProjectId, { space: location, category: spaceCategory });
    if (location.path === spaceLocation.path && location.directory === spaceLocation.directory) return;
    if (!expected) recordVisit();
    setSpaceLocation(location);
  }

  async function travel(back: boolean) {
    const stack = back ? visits.before : visits.after;
    const destination = stack.at(-1);
    if (!destination) return;
    projectNavigation.current++;
    if (!(await saveTodoBeforeLeaving()) || !(await saveLoomBeforeLeaving())) return;
    setVisits((prev) => {
      const curStack = back ? prev.before : prev.after;
      if (curStack.at(-1) !== destination) return prev;
      return back
        ? { before: prev.before.slice(0, -1), after: [...prev.after, currentPage] }
        : { before: [...prev.before, currentPage], after: prev.after.slice(0, -1) };
    });
    setQuickChatReturnOrigin(null);
    setQuickOpen(false);
    setMessageTarget(null);
    selectTab(destination.tab);
    if (destination.tab === "chat") {
      setActiveSessionId(destination.sessionId);
    } else if (destination.tab === "todo") {
      setTodoCategory(destination.todoCategory);
      setTodoProposalId(destination.todoProposalId ?? null);
      setSelectedTodoActionId(destination.selectedTodoActionId);
    } else if (destination.tab === "space") {
      setVisitedSpace(true);
      if (
        destination.category !== spaceCategory ||
        destination.space.path !== spaceLocation.path ||
        destination.space.directory !== spaceLocation.directory
      ) {
        if (destination.space.directory) browseDirectory(destination.space.path, destination.category);
        else if (activeProject) {
          pendingSpaceVisit.current = { page: currentPage, history: visits };
          replaySpace.current = destination.space;
          setSpaceCategory(destination.category);
          setSpaceLocation(destination.space);
          setRequestedSpaceFilePath(`${activeProject.path.replace(/\/+$/, "")}/${destination.space.path}`);
        }
      }
    } else if (destination.tab === "loom") {
      setLoomSubView(destination.loomSubView);
      setLoomDocRoleFilter(destination.loomDocRoleFilter);
      setLoomSelectedDocId(destination.loomSelectedDocId);
      params.setLoomHighlightedAnchorId?.(destination.loomHighlightedAnchorId ?? null);
      params.restoreLoomFocus?.(destination.loomFocusedCoreId ?? null);
      params.setLoomDocReturnTarget?.(destination.loomDocReturnTarget ?? "graph");
      if (params.agent) {
        params.agent.setFilter(destination.agentFilter ?? "all");
        params.agent.focus(destination.agentSelection);
      }
      if (destination.loomId && destination.loomId !== activeLoomProfileId) {
        void handleSelectLoom(destination.loomId, destination.loomFile, false);
      } else if (destination.loomId && destination.loomFile !== loomSelectedFile) {
        void openLoomFile(destination.loomId, destination.loomFile, "preview");
      }
    } else if (destination.tab === "schedules") {
      setScheduleView(destination.scheduleView);
      setSelectedScheduleTaskId(destination.taskId);
    } else if (destination.tab === "plugins") {
      setPluginsNavView(destination.pluginView);
      if (marketplaceQuery !== destination.catalogQuery) {
        setPluginNavigation((version) => version + 1);
        void catalog.refresh(false, destination.catalogQuery);
      }
    }
  }

  function rememberQuickFocus() {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || quickRootRef.current?.contains(active)) return;
    if (active.closest("main")) {
      quickReturnFocusRef.current = active;
    }
  }

  function collapseQuickChat() {
    setQuickOpen(false);
    setQuickPinned(false);
    const saved = quickReturnFocusRef.current;
    quickReturnFocusRef.current = null;
    window.requestAnimationFrame(() => {
      if (saved && saved.isConnected) saved.focus({ preventScroll: true });
      else quickLauncherRef.current?.focus({ preventScroll: true });
    });
  }

  function quickPrompt() {
    const userText = quickInput.trim();
    const sourceTexts = quickSources.map((source) => source.text).filter(Boolean);
    if (!userText && sourceTexts.length > 0 && quickSources.some((s) => s.kind === "todo")) {
      return [t("ah.nav.todoPromptPrefix"), ...sourceTexts].join("\n\n");
    }
    return [userText, ...sourceTexts].filter(Boolean).join("\n\n");
  }

  function askHere(
    prompt: string,
    reference?: PromptAttachment,
    label?: string,
    meta?: { kind?: "file" | "todo" | "loom"; actionId?: string }
  ) {
    if (!activeProject && reference && meta?.kind !== "todo" && meta?.kind !== "loom") {
      flashSessionToast(t("ah.selectProjectFirst"));
      return;
    }
    rememberQuickFocus();
    const sourceLabel = label || reference?.relativePath || t("ah.nav.currentPage");
    const matchPath = reference?.path;
    const isTodoSource = meta?.kind === "todo";
    setQuickSources((previous) => [
      ...previous.filter((s) => {
        if (isTodoSource) return s.kind !== "todo";
        return matchPath ? s.reference?.path !== matchPath : s.label !== sourceLabel;
      }),
      {
        label: sourceLabel,
        text: prompt,
        reference,
        kind: meta?.kind,
        actionId: meta?.actionId,
      },
    ]);
    if (!quickPinned) setQuickShowTranscript(false);
    setQuickOpen(true);
  }

  async function moveToChat(
    prompt: string,
    filePath?: string,
    extraFilePaths?: string[],
    fileIdentity?: string
  ) {
    if (!sameDraft() || !(await setNavTab("chat")) || !sameDraft()) return false;
    setInput((previous) => [previous.trimEnd(), prompt].filter(Boolean).join("\n\n"));
    const allPaths = [filePath, ...(extraFilePaths ?? [])].filter((p): p is string => Boolean(p));
    setAttachments((previous) =>
      allPaths.reduce((list, path) => {
        const ref = buildProjectReference(activeProject, path);
        if (ref && path === filePath && fileIdentity) ref.fileIdentity = fileIdentity;
        return addReference(list, ref);
      }, previous)
    );
    if (filePath) {
      setShowRightPane(true);
      setRequestedFilePath(filePath);
    }
    return true;
  }

  async function expandQuickChat() {
    const originTab = displayedTab.current !== "chat" ? displayedTab.current : null;
    const wasTranscript = quickShowTranscript;
    const wasPinned = quickPinned;
    if (!(await moveToChat(quickPrompt())) || !sameDraft()) return;
    setQuickChatReturnOrigin(
      originTab ? { tab: originTab, showTranscript: wasTranscript, pinned: wasPinned } : null
    );
    setAttachments((previous) =>
      quickSources.reduce(
        (list, source) => addReference(list, source.reference),
        quickAttachments.reduce(addReference, previous)
      )
    );
    setQuickInput("");
    setQuickAttachments([]);
    setQuickSources([]);
  }

  async function collapseBackToQuickChat() {
    const origin = quickChatReturnOrigin;
    if (!origin) return;
    const draftInput = input;
    const draftAttachments = attachments;
    if (!sameDraft() || !(await setNavTab(origin.tab)) || !sameDraft()) return;
    if (draftInput.trim()) {
      setQuickInput((previous) => [previous.trimEnd(), draftInput.trim()].filter(Boolean).join("\n\n"));
      setInput("");
    }
    if (draftAttachments.length > 0) {
      setQuickAttachments((previous) => draftAttachments.reduce(addReference, previous));
      setAttachments([]);
    }
    setQuickPinned(origin.pinned);
    setQuickShowTranscript(true);
    setQuickOpen(true);
  }

  const agentPage = navTab === "loom" || navTab === "todo";
  const rightbarVisible = agentPage
    ? Boolean(params.agent?.selection) || showRightPane
    : navTab === "chat" && showRightPane;
  const quickAvailable = navTab !== "chat" && !agentPage;
  const quickVisible = quickAvailable && quickOpen;
  const quickTranscriptActive = quickVisible && (quickShowTranscript || quickPinned);
  const columns = workspaceColumns(
    viewport,
    sidebarCollapsed,
    sidebarWidth,
    rightPreference ?? (agentPage ? Math.min(472, Math.max(416, Math.round(viewport * 0.34))) : null),
    rightbarVisible || (quickTranscriptActive && quickPinned)
  );
  const rightbarFullscreen = rightbarVisible && (rightFullscreen || !columns.canDock);
  const rightbarDocked = rightbarVisible && !rightbarFullscreen;
  const quickDocked = quickTranscriptActive && quickPinned && columns.canDock;
  const projectReady = displayedProjectId.current === activeProjectId;

  function startResize(side: "left" | "right", startX: number) {
    resizeCleanupRef.current?.();
    setDraggingSide(side);
    const initial = side === "left" ? columns.left : columns.right;
    const onMove = (ev: MouseEvent) => {
      if (side === "left") {
        const next = initial + (ev.clientX - startX);
        if (next <= COLLAPSE_WIDTH) {
          setSidebarCollapsed(true);
        } else {
          setSidebarCollapsed(false);
          setSidebarWidth(Math.min(columns.leftMax, Math.max(240, next)));
        }
      } else {
        const next = initial - (ev.clientX - startX);
        if (next <= COLLAPSE_WIDTH) {
          setRightFullscreen(false);
          if (quickDocked) setQuickOpen(false);
          else {
            if (agentPage) params.agent?.focus();
            setShowRightPane(false);
          }
        } else {
          if (!quickDocked) setShowRightPane(true);
          setRightFullscreen(false);
          setRightPreference(Math.min(columns.rightMax, Math.max(240, next)));
        }
      }
    };
    const cleanup = () => {
      resizeCleanupRef.current = null;
      setDraggingSide(null);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
  }

  return {
    visitedSpace,
    spaceLocation,
    spaceCategory,
    spaceCategoryCounts,
    setSpaceCategoryCounts,
    directoryRequest,
    requestedSpaceFilePath,
    spaceSearchTarget,
    setRequestedSpaceFilePath,
    visits,
    pluginNavigation,
    pluginsNavView,
    sidebarCollapsed,
    setSidebarCollapsed,
    rightFullscreen,
    setRightFullscreen,
    draggingSide,
    spacesByProject,
    displayedProjectId,
    quickRootRef,
    quickLauncherRef,
    rightbarVisible,
    quickAvailable,
    quickVisible,
    quickTranscriptActive,
    quickChatReturnOrigin,
    columns,
    rightbarFullscreen,
    rightbarDocked,
    quickDocked,
    projectReady,
    recordVisit,
    saveTodoBeforeLeaving,
    saveLoomBeforeLeaving,
    saveBeforeProjectChange,
    selectProject,
    setNavTab,
    openPluginView,
    openPluginHome,
    cancelSpaceNavigation,
    openSpaceFile,
    openSpaceFileInProject,
    browseDirectory,
    handleSpaceLocation,
    travel,
    rememberQuickFocus,
    collapseQuickChat,
    quickPrompt,
    askHere,
    moveToChat,
    expandQuickChat,
    collapseBackToQuickChat,
    startResize,
  };
}
