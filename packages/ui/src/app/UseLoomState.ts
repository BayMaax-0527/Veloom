import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushAllAutoSaves } from "../components/AutoSaveRegistry.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import {
  GLOBAL_LOOM_ID,
  type FileEntry,
  type LoomActionItem,
  type LoomOverview,
  type LoomRegistryState,
  type PluginManifest,
} from "../../../shared/src/Types.js";
import { confirmAction } from "../components/ConfirmDialog.js";
import type { LoomDocCategoryFilter } from "../components/LoomSidebarV2.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { MarkdownEditorMode } from "../components/MarkdownEditor.js";
import type { TodoDomainFilter, TodoFilterTab, TodoSidebarCategory } from "../components/TodoReviewHubView.js";
import { computeTodoCategoryCounts, isActionSnoozed, isOpenStatus } from "../components/TodoReviewHubHelpers.js";
import { LOOM_OVERVIEW_PATH, type AppNavTab } from "./AppTypes.js";

export interface UseLoomStateParams {
  activeProjectId: string | null;
  navTab: AppNavTab;
  plugins: PluginManifest[];
  recordVisitRef: React.MutableRefObject<() => void>;
  onSelectChatWithPrompt: (prompt: string) => void;
  setSessionToast: (msg: string | null) => void;
}

export function useLoomState(params: UseLoomStateParams) {
  const {
    activeProjectId,
    navTab,
    plugins,
    recordVisitRef,
    onSelectChatWithPrompt,
    setSessionToast,
  } = params;

  // Legacy Loom V1 registry/profile state (used by RightWorkbenchPane, PluginsWorkbenchView, Composer, SchedulesView)
  const [loomRegistry, setLoomRegistry] = useState<LoomRegistryState>({ activeLoomId: null, looms: [] });
  const [loomOverview, setLoomOverview] = useState<LoomOverview | null>(null);
  const [loomSelectedFile, setLoomSelectedFile] = useState<string>(LOOM_OVERVIEW_PATH);
  const [loomEditorMode, setLoomEditorMode] = useState<MarkdownEditorMode>("preview");
  const loomSelection = useRef<{ loomId: string; file: string } | null>(null);
  const loomProfileRequest = useRef(0);
  const loomDirtyRef = useRef(false);

  // M7 Single-Space Loom & Foreground Todo Review Hub State
  const [loom2Snapshot, setLoom2Snapshot] = useState<LoomWorkspaceSnapshot | null>(null);
  const [loom2Actions, setLoom2Actions] = useState<LoomActionItem[]>([]);
  const loom2ActionsRef = useRef(loom2Actions);
  loom2ActionsRef.current = loom2Actions;
  const [todoNowMs, setTodoNowMs] = useState(Date.now);
  const latestLoomRequest = useRef(0);
  const [loom2Loading, setLoom2Loading] = useState(false);
  const [loom2RunningCycle, setLoom2RunningCycle] = useState(false);
  const loom2Feedback: { tone: "info" | "error"; text: string } | null = null;
  const setLoom2Feedback = useCallback(
    (next: { tone: "info" | "error"; text: string } | null) => {
      if (!next?.text) return;
      pushFloatingToast(next.text, { tone: next.tone === "error" ? "error" : "info" });
    },
    []
  );
  const [loom2RefreshSignal, setLoom2RefreshSignal] = useState(0);
  const [todoFilter, setTodoFilter] = useState<TodoFilterTab>("open");
  const [todoDomainFilter, setTodoDomainFilter] = useState<TodoDomainFilter>("all");
  const [todoCategory, setTodoCategory] = useState<TodoSidebarCategory>("open");
  const [todoSearchQuery, setTodoSearchQuery] = useState("");
  const [todoCreateSignal, setTodoCreateSignal] = useState(0);
  const [selectedTodoActionId, setSelectedTodoActionId] = useState<string | null>(null);
  const [loomSubView, setLoomSubView] = useState<LoomSubView>("graph");
  const [loomDocRoleFilter, setLoomDocRoleFilter] = useState<LoomDocCategoryFilter>("all");
  const [loomDocSearchQuery, setLoomDocSearchQuery] = useState("");
  const [loomDocReturnTarget, setLoomDocReturnTarget] = useState<"graph" | "list">("graph");
  const [loomStarMapMode, setLoomStarMapMode] = useState<"panorama" | "focus">("panorama");
  const [loomFocusedCoreId, setLoomFocusedCoreId] = useState<string | null>(null);
  const [loomSelectedDocId, setLoomSelectedDocId] = useState<string | null>(null);
  const [loomHighlightedAnchorId, setLoomHighlightedAnchorId] = useState<string | null>(null);

  const loomPlugin = useMemo(
    () => plugins.find((p) => p.id === "veloom.context-loom") ?? null,
    [plugins]
  );
  const loomEnabled = Boolean(loomPlugin?.enabled);
  const activeLoomProfile = useMemo(
    () =>
      loomRegistry.looms.find((l) => l.id === loomRegistry.activeLoomId) ??
      loomRegistry.looms[0] ??
      null,
    [loomRegistry]
  );

  const refreshLoom2State = useCallback(
    async (_projectIdOverride?: string | null) => {
      const request = ++latestLoomRequest.current;
      if (!window.veloom?.loom2) {
        setLoom2Snapshot(null);
        setLoom2Actions([]);
        setSelectedTodoActionId(null);
        return;
      }
      setLoom2Loading(true);
      try {
        const [snap, actions] = await Promise.all([
          window.veloom.loom2.getWorkspaceState(GLOBAL_LOOM_ID),
          window.veloom.loom2.listActions(GLOBAL_LOOM_ID),
        ]);
        if (latestLoomRequest.current !== request) return;
        setLoom2Snapshot(snap);
        const nonDeleted = actions.filter((a) => a.status !== "deleted");
        setLoom2Actions(nonDeleted);
        setSelectedTodoActionId((prev) =>
          prev && nonDeleted.some((a) => a.actionId === prev) ? prev : null
        );
      } catch {
        // Keep previous snapshot silently on transient refresh failure
      } finally {
        if (latestLoomRequest.current === request) setLoom2Loading(false);
      }
    },
    []
  );

  // Load global personal Loom once on mount (switching workspace folders does NOT reset Loom/Todo!)
  useEffect(() => {
    void refreshLoom2State();
  }, [refreshLoom2State]);

  useEffect(() => {
    if (navTab === "todo" || navTab === "loom") {
      void refreshLoom2State();
    }
  }, [navTab, refreshLoom2State]);

  const handleRunLoom2FastCycle = useCallback(async () => {
    if (loom2RunningCycle) return;
    setLoom2RunningCycle(true);
    setLoom2Feedback(null);
    try {
      const report = (await window.veloom.loom2.runFastCycleNow(activeProjectId ?? GLOBAL_LOOM_ID)) as {
        skippedZeroToken?: boolean;
        stage0DeltaCount?: number;
        touchedDocIds?: string[];
        submittedActionIds?: string[];
      } | null;
      await refreshLoom2State();
      setLoom2RefreshSignal((n) => n + 1);
      if (report?.skippedZeroToken) {
        setLoom2Feedback({
          tone: "info",
          text: "已是最新：未检测到新的对话、已纳入工作区文件或外部变更，已跳过更新。",
        });
      } else {
        const deltas = report?.stage0DeltaCount ?? 0;
        const docs = report?.touchedDocIds?.length ?? 0;
        const actions = report?.submittedActionIds?.length ?? 0;
        setLoom2Feedback({
          tone: "info",
          text: `更新完成：处理 ${deltas} 条新内容，更新 ${docs} 篇文档，新增 ${actions} 条待办。`,
        });
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setLoom2Feedback({ tone: "error", text: `更新失败：${msg}` });
    } finally {
      setLoom2RunningCycle(false);
    }
  }, [activeProjectId, loom2RunningCycle, refreshLoom2State]);

  const handleRunLoom2SlowGardener = useCallback(async () => {
    if (loom2RunningCycle) return;
    setLoom2RunningCycle(true);
    setLoom2Feedback(null);
    try {
      const report = (await window.veloom.loom2.runSlowGardenerNow(activeProjectId ?? GLOBAL_LOOM_ID)) as {
        llmConsolidationRan?: boolean;
        deterministicReport?: {
          dormantCooledDocIds?: string[];
          mergedDocIds?: string[];
          evictedDocIds?: string[];
        };
      } | null;
      await refreshLoom2State(activeProjectId);
      setLoom2RefreshSignal((n) => n + 1);
      const det = report?.deterministicReport;
      const cooled = det?.dormantCooledDocIds?.length ?? 0;
      const merged = det?.mergedDocIds?.length ?? 0;
      const evicted = det?.evictedDocIds?.length ?? 0;
      if (cooled === 0 && merged === 0 && evicted === 0 && !report?.llmConsolidationRan) {
        setLoom2Feedback({
          tone: "info",
          text: "整理完成：当前脉络状态良好，没有需要归并或归档的内容。",
        });
      } else {
        const parts: string[] = [];
        if (cooled > 0) parts.push(`归档休眠 ${cooled} 篇`);
        if (merged > 0) parts.push(`合并 ${merged} 篇`);
        if (evicted > 0) parts.push(`清理过期 ${evicted} 篇`);
        if (report?.llmConsolidationRan) parts.push("已完成偏好归纳与语义刷新");
        setLoom2Feedback({
          tone: "info",
          text: `整理归档完成：${parts.join("，")}。`,
        });
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setLoom2Feedback({ tone: "error", text: `整理归档失败：${msg}` });
    } finally {
      setLoom2RunningCycle(false);
    }
  }, [activeProjectId, loom2RunningCycle, refreshLoom2State]);

  const selectedTodoAction = useMemo(
    () => loom2Actions.find((a) => a.actionId === selectedTodoActionId) ?? null,
    [loom2Actions, selectedTodoActionId]
  );

  const focusTodoAction = useCallback((actionId: string) => {
    const target = loom2ActionsRef.current.find((a) => a.actionId === actionId);
    if (!target) {
      setTodoCategory("open");
    } else if (!isOpenStatus(target.status)) {
      setTodoCategory("closed");
    } else if (isActionSnoozed(target, Date.now())) {
      setTodoCategory("snoozed");
    } else {
      setTodoCategory((prev) => {
        if (prev === "closed" || prev === "snoozed") return "open";
        if (prev === "work" && target.domainScope === "personal") return "open";
        if (prev === "personal" && target.domainScope !== "personal") return "open";
        return prev;
      });
    }
    setTodoSearchQuery("");
    setSelectedTodoActionId(actionId);
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    const updateClock = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setTodoNowMs(now);
      let next = Infinity;
      for (const action of loom2Actions) {
        if (!action.snoozedUntil || !isOpenStatus(action.status)) continue;
        const expiry = Date.parse(action.snoozedUntil);
        if (expiry > now && expiry < next) next = expiry;
      }
      if (Number.isFinite(next)) timer = window.setTimeout(updateClock, Math.min(next - now, 2_147_483_647));
    };
    updateClock();
    window.addEventListener("focus", updateClock);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", updateClock);
    };
  }, [loom2Actions]);
  const pendingTodoCount = useMemo(
    () => computeTodoCategoryCounts(loom2Actions, todoNowMs).open,
    [loom2Actions, todoNowMs]
  );

  useEffect(() => {
    const onTodoMutated = () => {
      void refreshLoom2State(activeProjectId);
    };
    window.addEventListener("veloom:todo-mutated", onTodoMutated);
    return () => window.removeEventListener("veloom:todo-mutated", onTodoMutated);
  }, [activeProjectId, refreshLoom2State]);

  const beginLoomSelection = useCallback((loomId: string, file: string, mode: MarkdownEditorMode) => {
    const selection = { loomId, file };
    if (loomSelection.current?.loomId !== loomId) setLoomOverview(null);
    loomSelection.current = selection;
    loomDirtyRef.current = false;
    setLoomSelectedFile(file);
    setLoomEditorMode(mode);
    return selection;
  }, []);

  const openLoomFile = useCallback(
    async (
      loomId: string | undefined,
      file: string,
      mode: MarkdownEditorMode,
      overview?: Promise<LoomOverview> | LoomOverview
    ) => {
      if (!loomId) return;
      const selection = beginLoomSelection(loomId, file, mode);
      try {
        const [nextOverview] = await Promise.all([
          overview ?? (file === LOOM_OVERVIEW_PATH ? window.veloom.loom.getOverview(loomId) : null),
          file === LOOM_OVERVIEW_PATH ? null : window.veloom.loom.readFile(file, loomId),
        ]);
        if (loomSelection.current !== selection) return;
        if (nextOverview) setLoomOverview(nextOverview);
      } catch {
        // Ignore stale or transient read errors
      }
    },
    [beginLoomSelection]
  );

  const loadLoomData = useCallback(
    async (loomId?: string, file = LOOM_OVERVIEW_PATH, mode: MarkdownEditorMode = "preview") => {
      if (loomId) await openLoomFile(loomId, file, mode, window.veloom.loom.init(loomId));
    },
    [openLoomFile]
  );

  const refreshLoomOverview = useCallback(async () => {
    const selection = loomSelection.current;
    if (!selection) return;
    const overview = await window.veloom.loom.getOverview(selection.loomId);
    if (loomSelection.current === selection) setLoomOverview(overview);
  }, []);

  useEffect(() => {
    if (!loomEnabled) {
      loomSelection.current = null;
      loomDirtyRef.current = false;
      setLoomOverview(null);
    } else if (loomRegistry.activeLoomId && loomRegistry.activeLoomId !== loomSelection.current?.loomId) {
      void loadLoomData(loomRegistry.activeLoomId);
    }
  }, [loomEnabled, loomRegistry.activeLoomId, loadLoomData]);

  const confirmDiscardLoomDirty = useCallback(async (): Promise<boolean> => {
    if (!(await flushAllAutoSaves("loom"))) return false;
    loomDirtyRef.current = false;
    return true;
  }, []);

  const handleSelectLoomFile = useCallback(
    async (relPath: string, mode: MarkdownEditorMode = "preview") => {
      if (loomSelection.current?.loomId !== activeLoomProfile?.id || !(await confirmDiscardLoomDirty())) return;
      if (navTab === "loom" && relPath !== loomSelectedFile) recordVisitRef.current();
      await openLoomFile(activeLoomProfile?.id, relPath, mode);
    },
    [activeLoomProfile?.id, confirmDiscardLoomDirty, loomSelectedFile, navTab, openLoomFile, recordVisitRef]
  );

  const handleSelectLoom = useCallback(
    async (loomId: string, file = LOOM_OVERVIEW_PATH, remember = true) => {
      if (!(await confirmDiscardLoomDirty())) return;
      if (remember && navTab === "loom" && (loomId !== activeLoomProfile?.id || file !== loomSelectedFile)) {
        recordVisitRef.current();
      }
      const request = ++loomProfileRequest.current;
      const selection = beginLoomSelection(loomId, file, "preview");
      try {
        const res = await window.veloom.loom.selectActiveProfile(loomId);
        if (request !== loomProfileRequest.current) return;
        setLoomRegistry(res.registry);
        if (loomSelection.current === selection) await openLoomFile(loomId, file, "preview", res.overview);
      } catch {
        // Ignore stale failure
      }
    },
    [activeLoomProfile?.id, beginLoomSelection, confirmDiscardLoomDirty, loomSelectedFile, navTab, openLoomFile, recordVisitRef]
  );

  const handleRebuildLoomIndex = useCallback(async () => {
    const selection = loomSelection.current;
    if (!selection) return false;
    if (selection.file === "INDEX.md") {
      if (!(await flushAllAutoSaves("loom"))) return false;
      loomDirtyRef.current = false;
    }
    const overview = await window.veloom.loom.rebuildIndex(selection.loomId);
    if (loomSelection.current !== selection) return false;
    if (selection.file === "INDEX.md") await openLoomFile(selection.loomId, selection.file, loomEditorMode, overview);
    else setLoomOverview(overview);
    return true;
  }, [loomEditorMode, openLoomFile]);

  const handlePickLoomDir = useCallback(async () => {
    if (!(await flushAllAutoSaves("loom"))) return false;
    loomDirtyRef.current = false;
    const request = ++loomProfileRequest.current;
    const loomId = activeLoomProfile?.id;
    const res = await window.veloom.loom.pickDir(loomId);
    if (!res.ok || request !== loomProfileRequest.current) return false;
    if (res.registry) setLoomRegistry(res.registry);
    if (loomEnabled) await openLoomFile(loomId, "SUMMARY.md", "preview", res.overview);
    return true;
  }, [activeLoomProfile?.id, loomEnabled, openLoomFile]);

  const handleDistillContentToLoom = useCallback(
    (snippet: string, sourceLabel: string) => {
      const loomLabel = activeLoomProfile?.name ?? "当前脉络";
      const promptText = [
        `请将以下来自「${sourceLabel}」的关键结论、决策或可复用经验，归并沉淀到脉络「${loomLabel}」中：`,
        "1. 先调用 veloom_loom_read_summary 与 veloom_loom_search 检查是否已有相关 L1 专题，避免重复建篇；",
        "2. 用 veloom_loom_upsert_note 增量更新或新建对应 L1 专题（标注日期与来源）；",
        "3. 如有影响长期工作口径的要点，再同步精简更新 L3 总纲（veloom_loom_update_summary）。",
        "",
        "---",
        snippet.slice(0, 6000),
      ].join("\n");
      onSelectChatWithPrompt(promptText);
    },
    [activeLoomProfile?.name, onSelectChatWithPrompt]
  );

  const handleDistillFileToLoom = useCallback(
    (entry: FileEntry) => {
      setSessionToast(`正在扫描并整理「${entry.name}」进脉络（原文件保留在项目空间，不复制搬运）…`);
      void handleRunLoom2FastCycle();
    },
    [handleRunLoom2FastCycle, setSessionToast]
  );

  const handleCreateTodoFromMessage = useCallback(
    async (snippet: string, sourceLabel: string, domainScope: "work" | "personal") => {
      const firstLine = snippet
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*|^\s*[-*•]\s*|\*\*/g, "").trim())
        .find((line) => line.length > 0);
      const rawTitle = firstLine || sourceLabel || "对话跟进事项";
      const title = rawTitle.length > 48 ? `${rawTitle.slice(0, 47)}…` : rawTitle;
      const notes = snippet.trim().slice(0, 1500);
      try {
        const created = await window.veloom.loom2.createManualTodo({
          title,
          domainScope,
          notes,
        });
        await refreshLoom2State();
        setSelectedTodoActionId(created.actionId);
        setSessionToast(`已转为「${domainScope === "personal" ? "个人" : "工作"}」待办：${title}`);
      } catch (err) {
        setSessionToast(err instanceof Error ? `创建待办失败：${err.message}` : "创建待办失败");
      }
    },
    [refreshLoom2State, setSessionToast]
  );

  return {
    loomRegistry,
    setLoomRegistry,
    loomOverview,
    loomSelectedFile,
    loomDirtyRef,
    loomEnabled,
    activeLoomProfile,
    loom2Snapshot,
    loom2Actions,
    loom2Loading,
    loom2RunningCycle,
    loom2Feedback,
    setLoom2Feedback,
    loom2RefreshSignal,
    setLoom2RefreshSignal,
    todoFilter,
    setTodoFilter,
    todoDomainFilter,
    setTodoDomainFilter,
    todoCategory,
    setTodoCategory,
    todoSearchQuery,
    setTodoSearchQuery,
    todoCreateSignal,
    setTodoCreateSignal,
    selectedTodoActionId,
    setSelectedTodoActionId,
    focusTodoAction,
    selectedTodoAction,
    pendingTodoCount,
    todoNowMs,
    loomSubView,
    setLoomSubView,
    loomDocRoleFilter,
    setLoomDocRoleFilter,
    loomDocSearchQuery,
    setLoomDocSearchQuery,
    loomDocReturnTarget,
    setLoomDocReturnTarget,
    loomStarMapMode,
    setLoomStarMapMode,
    loomFocusedCoreId,
    setLoomFocusedCoreId,
    loomSelectedDocId,
    setLoomSelectedDocId,
    loomHighlightedAnchorId,
    setLoomHighlightedAnchorId,
    refreshLoom2State,
    handleRunLoom2FastCycle,
    handleRunLoom2SlowGardener,
    openLoomFile,
    refreshLoomOverview,
    confirmDiscardLoomDirty,
    handleSelectLoomFile,
    handleSelectLoom,
    handleRebuildLoomIndex,
    handlePickLoomDir,
    handleDistillContentToLoom,
    handleDistillFileToLoom,
    handleCreateTodoFromMessage,
  };
}
