import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushAllAutoSaves } from "../components/AutoSaveRegistry.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import type { LoomActionItem, LoomOverview, LoomRegistryState } from "../../../shared/src/Types.js";
import {
  MAX_AUTO_CONTINUATION_ROUNDS,
  progressText,
  shouldAutoContinueBacklog,
  toSnapshot,
} from "../components/CoreOverview.js";
import { buildLoomCatalog } from "../components/LoomCatalog.js";
import { formatIpcError } from "./ErrorMessages.js";
import type { LoomDocCategoryFilter } from "../components/LoomSidebarV2.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "../components/LoomWorkbenchV2View.js";
import type { MarkdownEditorMode } from "../components/MarkdownEditor.js";
import type {
  TodoDomainFilter,
  TodoFilterTab,
  TodoSidebarCategory,
} from "../components/TodoReviewHubView.js";
import {
  computeTodoCategoryCounts,
  isActionSnoozed,
  isOpenStatus,
} from "../components/TodoReviewHubHelpers.js";
import { LOOM_OVERVIEW_PATH, type AppNavTab } from "./AppTypes.js";

export interface UseLoomStateParams {
  activeProjectId: string | null;
  navTab: AppNavTab;
  loomEnabledPreference?: boolean;
  recordVisitRef: React.MutableRefObject<() => void>;
  onSelectChatWithPrompt: (prompt: string) => void;
  setSessionToast: (msg: string | null) => void;
}

export function useLoomState(params: UseLoomStateParams) {
  const {
    activeProjectId,
    navTab,
    loomEnabledPreference,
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
  const loomCatalog = useMemo(
    () => (loom2Snapshot ? buildLoomCatalog(loom2Snapshot) : undefined),
    [loom2Snapshot]
  );
  const [loom2Actions, setLoom2Actions] = useState<LoomActionItem[]>([]);
  const loom2ActionsRef = useRef(loom2Actions);
  loom2ActionsRef.current = loom2Actions;
  const [todoNowMs, setTodoNowMs] = useState(Date.now);
  const latestLoomRequest = useRef(0);
  const [loom2Error, setLoom2Error] = useState("");
  const [loom2Loading, setLoom2Loading] = useState(false);
  const [loom2RunningCycle, setLoom2RunningCycle] = useState(false);
  const loom2Feedback: { tone: "info" | "error"; text: string } | null = null;
  const setLoom2Feedback = useCallback((next: { tone: "info" | "error"; text: string } | null) => {
    if (!next?.text) return;
    pushFloatingToast(next.text, { tone: next.tone === "error" ? "error" : "info" });
  }, []);
  const [loom2RefreshSignal, setLoom2RefreshSignal] = useState(0);
  const [todoFilter, setTodoFilter] = useState<TodoFilterTab>("open");
  const [todoDomainFilter, setTodoDomainFilter] = useState<TodoDomainFilter>("all");
  const [todoCategory, setTodoCategory] = useState<TodoSidebarCategory>("open");
  const [todoSearchQuery, setTodoSearchQuery] = useState("");
  const [todoCreateSignal, setTodoCreateSignal] = useState(0);
  const [todoProposalId, setTodoProposalId] = useState<string | null>(null);
  const [selectedTodoActionId, setSelectedTodoActionId] = useState<string | null>(null);
  const [loomSubView, setLoomSubView] = useState<LoomSubView>("graph");
  const [loomDocRoleFilter, setLoomDocRoleFilter] = useState<LoomDocCategoryFilter>("all");
  const [loomDocSearchQuery, setLoomDocSearchQuery] = useState("");
  const [loomDocReturnTarget, setLoomDocReturnTarget] = useState<"graph" | "list">("graph");
  const [loomStarMapMode, setLoomStarMapMode] = useState<"panorama" | "focus">("panorama");
  const [loomFocusedCoreId, setLoomFocusedCoreId] = useState<string | null>(null);
  const [loomSelectedDocId, setLoomSelectedDocId] = useState<string | null>(null);
  const [loomHighlightedAnchorId, setLoomHighlightedAnchorId] = useState<string | null>(null);

  const loomEnabled = loom2Snapshot?.options.enabled ?? Boolean(loomEnabledPreference);
  const activeLoomProfile = useMemo(
    () => loomRegistry.looms.find((l) => l.id === loomRegistry.activeLoomId) ?? loomRegistry.looms[0] ?? null,
    [loomRegistry]
  );

  const refreshLoom2State = useCallback(async (_projectIdOverride?: string | null) => {
    const request = ++latestLoomRequest.current;
    if (!window.veloom?.loom2) {
      setLoom2Snapshot(null);
      setLoom2Actions([]);
      setSelectedTodoActionId(null);
      return;
    }
    setLoom2Loading(true);
    try {
      const snap = toSnapshot(await window.veloom.loom2.core.overview());
      if (latestLoomRequest.current !== request) return;
      setLoom2Snapshot(snap);
      setLoom2Error("");
      const actions = snap.actions;
      const nonDeleted = actions.filter((a) => a.status !== "deleted");
      setLoom2Actions(nonDeleted);
      setSelectedTodoActionId((prev) => (prev && nonDeleted.some((a) => a.actionId === prev) ? prev : null));
    } catch (e) {
      if (latestLoomRequest.current !== request) return;
      setLoom2Error(formatIpcError(e, "读取脉络失败"));
      setLoom2Snapshot(null);
      setLoom2Actions([]);
    } finally {
      if (latestLoomRequest.current === request) setLoom2Loading(false);
    }
  }, []);

  // A directory or account may have disappeared while another app was active.
  // Recheck the projection only. This never runs extraction or contacts the model.
  useEffect(() => {
    const refresh = () => {
      void refreshLoom2State();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refreshLoom2State]);

  const lastTab = useRef(navTab);
  useEffect(() => {
    if (navTab !== lastTab.current && (navTab === "todo" || navTab === "loom" || navTab === "chat")) {
      void refreshLoom2State();
    }
    lastTab.current = navTab;
  }, [navTab, refreshLoom2State]);

  const handleRunLoom2FastCycle = useCallback(async () => {
    if (loom2RunningCycle || !(await flushAllAutoSaves("loom"))) return;
    setLoom2RunningCycle(true);
    try {
      let report = await window.veloom.loom2.core.run();
      let round = 1;
      while (round < MAX_AUTO_CONTINUATION_ROUNDS && shouldAutoContinueBacklog(report)) {
        await refreshLoom2State();
        round += 1;
        const next = await window.veloom.loom2.core.run();
        if (next.runId === report.runId) break;
        report = next;
      }
      if (report.status === "completed") {
        setLoom2Feedback({ tone: "info", text: progressText(report) });
      } else if (report.status !== "partial" || navTab !== "loom") {
        setLoom2Feedback({ tone: report.status === "failed" ? "error" : "info", text: progressText(report) });
      }
    } catch (e) {
      setLoom2Feedback({ tone: "error", text: formatIpcError(e, "更新失败") });
    } finally {
      await refreshLoom2State();
      setLoom2RunningCycle(false);
    }
  }, [loom2RunningCycle, navTab, refreshLoom2State, setLoom2Feedback]);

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
    setTodoProposalId(null);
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

  const refreshLoomOverview = refreshLoom2State;

  const confirmDiscardLoomDirty = useCallback(async (): Promise<boolean> => {
    if (!(await flushAllAutoSaves("loom"))) return false;
    loomDirtyRef.current = false;
    return true;
  }, []);

  // Restored navigation entries can open the current overview but cannot resurrect a legacy profile.
  const openLoomFile = useCallback(
    async (_id?: string, _path?: string, _mode?: MarkdownEditorMode) => {
      if (!(await confirmDiscardLoomDirty())) return;
      setLoomSelectedDocId(null);
      setLoomSubView("graph");
    },
    [confirmDiscardLoomDirty]
  );
  const handleSelectLoomFile = useCallback(
    async (_path: string, _mode?: MarkdownEditorMode) => openLoomFile(),
    [openLoomFile]
  );
  const handleSelectLoom = useCallback(
    async (_id: string, _file?: string, _remember?: boolean) => openLoomFile(),
    [openLoomFile]
  );

  const handleDistillContentToLoom = useCallback(
    async (snippet: string, sourceLabel: string) => {
      try {
        const domainScope =
          activeProjectId && loom2Snapshot?.options.selection.personalProjectIds?.includes(activeProjectId)
            ? "personal"
            : "work";
        const saved = await window.veloom.quickInbox.submit({
          projectId: activeProjectId ?? undefined,
          domainScope,
          text: sourceLabel + "\n" + snippet,
        });
        if (!saved.ok) throw new Error(saved.error || "未能收集");
        setSessionToast(
          loom2Snapshot?.options.selection.captures
            ? "已存入快速收集，下次手动更新时归纳"
            : "已存入快速收集，尚未授权脉络读取"
        );
      } catch (error) {
        setSessionToast(formatIpcError(error, "收集失败"));
      }
    },
    [activeProjectId, loom2Snapshot, setSessionToast]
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
    loomCatalog,
    loom2Actions,
    loom2Loading,
    loom2Error,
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
    todoProposalId,
    setTodoProposalId,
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
    openLoomFile,
    refreshLoomOverview,
    confirmDiscardLoomDirty,
    handleSelectLoomFile,
    handleSelectLoom,
    handleDistillContentToLoom,
    handleCreateTodoFromMessage,
  };
}
