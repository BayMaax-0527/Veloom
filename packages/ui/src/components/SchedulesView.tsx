import * as Switch from "@radix-ui/react-switch";
import type {
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  ScheduledRunRetry,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
} from "@veloom/shared";
import type { I18nKey } from "@veloom/shared/I18n.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { joinWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import {
  CalendarClock,
  CheckCircle2,
  CircleAlert,
  CircleStop,
  Clock,
  History,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  formatScheduleTime,
  getRunStatusLabel,
  ScheduleRunDetails,
  ScheduleTaskHistory,
} from "./ScheduleRunDetails.js";
import { type ScheduleEditorDraftGuard, ScheduleTaskEditor } from "./ScheduleTaskEditor.js";
import { scheduleFrequencyLabel } from "./ScheduleTiming.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

export type ScheduleSidebarView = "all" | "enabled" | "paused" | "history";

interface Props {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  defaultProviderId?: ProviderId | null;
  backgroundProviderId?: ProviderId | null;
  backgroundModelId?: string | null;
  defaultModelId?: string | null;
  defaultThoughtLevel?: string | null;
  activeView: ScheduleSidebarView;
  onSelectView?: (view: ScheduleSidebarView) => void;
  selectedTaskId: string | null;
  selectedRunId?: string | null;
  createSignal: number;
  latestRunUpdate: { taskId: string; run: ScheduledTaskRunRecord } | null;
  loomEnabled?: boolean;
  onTasksChange?: (tasks: ScheduledTaskRecord[]) => void;
  onClearSelection?: () => void;
  onRepairCredentials?: (profileId: string) => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenLoom?: (loomId?: string) => void;
  onDistillRunToLoom?: (taskName: string, output: string) => void;
  onOpenSettings?: () => void;
}

const FILTER_KEYS = {
  all: "sk.filterAll",
  enabled: "sk.filterEnabled",
  paused: "sk.filterPaused",
} as const satisfies Record<string, I18nKey>;
type StatusFilter = keyof typeof FILTER_KEYS;
type ProjectRun = ScheduledTaskRunRecord & { taskName: string };
type Panel =
  { kind: "new" } | { kind: "task"; id: string; tab: "edit" | "runs" } | { kind: "run"; run: ProjectRun };

export function SchedulesView(props: Props) {
  const { t } = useT();
  if (!props.project) {
    return (
      <section className="space-page schedule-page">
        <div className="schedule-empty">
          <CalendarClock size={38} strokeWidth={1.3} />
          <h2>{t("sk.openProjectFirst")}</h2>
          <p>{t("sk.savedPerProject")}</p>
        </div>
      </section>
    );
  }
  return <ScheduleWorkspace key={props.project.id} {...props} project={props.project} />;
}

function ScheduleWorkspace({
  project,
  providers,
  defaultProviderId,
  defaultModelId,
  defaultThoughtLevel,
  backgroundProviderId,
  backgroundModelId,
  activeView,
  onSelectView,
  selectedTaskId,
  selectedRunId,
  createSignal,
  latestRunUpdate,
  loomEnabled = false,
  onTasksChange,
  onClearSelection,
  onRepairCredentials,
  onOpenLocalFile,
  onOpenLoom,
  onDistillRunToLoom,
  onOpenSettings,
}: Props & { project: ProjectRecord }) {
  const { t } = useT();
  const [tasks, setTasks] = useState<ScheduledTaskRecord[]>([]);
  const tasksRef = useRef<ScheduledTaskRecord[]>(tasks);
  tasksRef.current = tasks;
  const editorGuardRef = useRef<ScheduleEditorDraftGuard | null>(null);
  const leavingEditorRef = useRef(false);
  const [runs, setRuns] = useState<ProjectRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>(activeView === "history" ? "all" : activeView);
  const [repairRunId, setRepairRunId] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const toast = useFloatingToast();
  const setFeedback = useCallback(
    (next: { error?: boolean; message: string } | null) => {
      if (!next?.message) return;
      toast.show(next.message, { tone: next.error ? "error" : "info" });
    },
    [toast]
  );
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const activeActions = useRef(new Set<string>());
  const requestVersion = useRef(0);
  const alive = useRef(true);
  const priorSignal = useRef(createSignal);
  const priorView = useRef(activeView);
  const previousSelection = useRef<string | null>(null);
  const previousRunSelection = useRef<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const history = activeView === "history";
  const currentEvent = latestRunUpdate?.run.projectId === project.id ? latestRunUpdate.run : undefined;
  const activeTask = panel?.kind === "task" ? tasks.find((task) => task.id === panel.id) : undefined;
  const activeRun =
    panel?.kind === "run" ? (runs.find((run) => run.id === panel.run.id) ?? panel.run) : undefined;
  const providerLabels = new Map(providers.map((provider) => [provider.id, provider.label]));
  const query = search.trim().toLowerCase();
  const visibleTasks = tasks.filter(
    (task) =>
      (filter === "all" || task.enabled === (filter === "enabled")) &&
      [task.name, task.prompt, task.cron, scheduleFrequencyLabel(task.cron)].some((value) =>
        value.toLowerCase().includes(query)
      )
  );
  const visibleRuns = runs.filter((run) =>
    [
      run.taskName,
      run.output,
      run.error ?? "",
      run.replication?.question ?? "",
      getRunStatusLabel(run.status),
    ].some((value) => value.toLowerCase().includes(query))
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      requestVersion.current++;
    };
  }, []);
  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const schedulesApi = getVeloomClient().schedules;
      const [taskList, historyList] = await Promise.all([
        schedulesApi.list(project.id),
        schedulesApi.listProjectRuns(project.id),
      ]);
      if (!alive.current || requestVersion.current !== version) return;
      tasksRef.current = taskList;
      setTasks(taskList);
      setRuns(historyList);
      onTasksChange?.(taskList);
      setLoaded(true);
      setLoadError("");
      setPanel((current) =>
        current?.kind === "task" && !taskList.some((task) => task.id === current.id) ? null : current
      );
    } catch (reason) {
      if (alive.current && requestVersion.current === version)
        setLoadError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [project.id, onTasksChange]);
  const lastRunEventRef = useRef(currentEvent);
  useEffect(() => {
    lastRunEventRef.current = currentEvent;
    void refresh();
  }, [refresh, currentEvent]);

  const confirmLeaveEditor = useCallback(async (): Promise<boolean> => {
    const guard = editorGuardRef.current;
    if (!guard || !guard.dirty) return true;
    if (leavingEditorRef.current) return false;
    leavingEditorRef.current = true;
    try {
      if (guard.isNew && guard.dirty) {
        return await confirmAction({
          title: t("sk.discardNewTitle"),
          description: t("sk.discardNewDesc"),
          confirmLabel: t("sk.discardChanges"),
          tone: "danger",
        });
      }
      if (guard.invalidReason) {
        return await confirmAction({
          title: t("sk.discardInvalidTitle"),
          description: t("sk.discardInvalidDesc", { reason: guard.invalidReason }),
          confirmLabel: t("sk.discardChanges"),
          tone: "danger",
        });
      }
      const flushed = await guard.flush();
      return flushed !== false;
    } finally {
      leavingEditorRef.current = false;
    }
  }, [t]);

  useEffect(() => {
    if (activeView !== priorView.current) {
      priorView.current = activeView;
      if (activeView !== "history") setFilter(activeView);
      setSearch("");
      if (editorGuardRef.current?.dirty) {
        void confirmLeaveEditor().then((ok) => {
          if (ok && alive.current) setPanel(null);
        });
      } else {
        setPanel(null);
      }
    }
    if (priorSignal.current !== createSignal) {
      priorSignal.current = createSignal;
      if (editorGuardRef.current?.dirty) {
        void confirmLeaveEditor().then((ok) => {
          if (ok && alive.current) setPanel({ kind: "new" });
        });
      } else {
        setPanel({ kind: "new" });
      }
    }
  }, [activeView, createSignal, confirmLeaveEditor]);
  useEffect(() => {
    if (!selectedTaskId) {
      previousSelection.current = null;
      return;
    }
    if (previousSelection.current !== selectedTaskId && tasks.some((task) => task.id === selectedTaskId)) {
      if (editorGuardRef.current?.dirty) {
        void confirmLeaveEditor().then((ok) => {
          if (!ok || !alive.current) return;
          previousSelection.current = selectedTaskId;
          setPanel({ kind: "task", id: selectedTaskId, tab: "edit" });
        });
        return;
      }
      previousSelection.current = selectedTaskId;
      setPanel({ kind: "task", id: selectedTaskId, tab: "edit" });
    }
  }, [selectedTaskId, tasks, confirmLeaveEditor]);
  useEffect(() => {
    if (!selectedRunId) {
      previousRunSelection.current = null;
      return;
    }
    const matched = runs.find((run) => run.id === selectedRunId);
    if (previousRunSelection.current !== selectedRunId && matched) {
      if (editorGuardRef.current?.dirty) {
        void confirmLeaveEditor().then((ok) => {
          if (!ok || !alive.current) return;
          previousRunSelection.current = selectedRunId;
          setPanel({ kind: "run", run: matched });
        });
        return;
      }
      previousRunSelection.current = selectedRunId;
      setPanel({ kind: "run", run: matched });
    }
  }, [selectedRunId, runs, confirmLeaveEditor]);
  const panelIdentity =
    panel?.kind === "task" ? panel.id : panel?.kind === "run" ? panel.run.id : panel?.kind;
  useEffect(() => {
    if (panelIdentity && panelIdentity !== "new") closeButton.current?.focus({ preventScroll: true });
  }, [panelIdentity]);

  const handleDraftGuardChange = useCallback((guard: ScheduleEditorDraftGuard | null) => {
    editorGuardRef.current = guard;
  }, []);

  function finishClosePanel() {
    setPanel(null);
    setSearchExpanded(false);
    onClearSelection?.();
    window.requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      else heading.current?.focus({ preventScroll: true });
    });
  }

  function openPanel(next: Panel, button: HTMLElement) {
    const keepsSameTaskEditor = panel?.kind === "task" && next.kind === "task" && next.id === panel.id;
    if (!keepsSameTaskEditor && editorGuardRef.current?.dirty) {
      void confirmLeaveEditor().then((ok) => {
        if (!ok || !alive.current) return;
        opener.current = button;
        setPanel(next);
        setFeedback(null);
      });
      return;
    }
    opener.current = button;
    setPanel(next);
    setFeedback(null);
  }
  function closePanel(skipGuard = false) {
    if (!skipGuard && editorGuardRef.current?.dirty) {
      void confirmLeaveEditor().then((ok) => {
        if (!ok || !alive.current) return;
        finishClosePanel();
      });
      return;
    }
    finishClosePanel();
  }
  async function taskAction(
    task: ScheduledTaskRecord,
    action: "run" | "stop" | "toggle" | "delete",
    retry?: ScheduledRunRetry
  ) {
    if (activeActions.current.has(task.id)) return;
    if (
      action === "delete" &&
      !(await confirmAction({
        title: t("sk.deleteConfirmTitle", { name: task.name }),
        description: t("sk.deleteConfirmDesc"),
        confirmLabel: t("sk.deleteTask"),
        tone: "danger",
      }))
    ) {
      return;
    }
    activeActions.current.add(task.id);
    setBusyIds(new Set(activeActions.current));
    setFeedback(null);
    try {
      const schedulesApi = getVeloomClient().schedules;
      switch (action) {
        case "run": {
          const editor = activeTask?.id === task.id && editorGuardRef.current;
          if (editor && editor.dirty && !(await editor.flush())) {
            if (panel?.kind === "task" && panel.tab === "runs") setPanel({ ...panel, tab: "edit" });
            return;
          }
          const res = retry ? await schedulesApi.runNow(task.id, retry) : await schedulesApi.runNow(task.id);
          if (!res.ok) throw new Error(res.error || t("sk.triggerFailed"));
          if (!retry && alive.current)
            setPanel((current) => (current === panel ? { kind: "task", id: task.id, tab: "runs" } : current));
          break;
        }
        case "stop":
          await schedulesApi.cancelRun(task.id);
          break;
        case "toggle":
          await schedulesApi.toggle(task.id, !task.enabled);
          break;
        case "delete":
          await schedulesApi.delete(task.id);
          break;
      }
      if (alive.current) await refresh();
    } catch (reason) {
      if (alive.current)
        setFeedback({ error: true, message: reason instanceof Error ? reason.message : String(reason) });
    } finally {
      activeActions.current.delete(task.id);
      if (alive.current) setBusyIds(new Set(activeActions.current));
    }
  }
  async function saveOutput(name: string, run: ScheduledTaskRunRecord) {
    if (!run.output.trim() || run.projectId !== project.id) return;
    const outputDirName = SPACE_INBOX_DIR_NAME;
    const safeName = name.replace(/[\\/:*?"<>|]+/g, "-").trim() || t("sk.outputDir");
    const stamp = new Date(run.startedAt).toISOString().slice(0, -1).replace(/[:.]/g, "-");
    const dir = joinWorkspacePath(project.path, outputDirName);
    const path = joinWorkspacePath(dir, `${safeName}-${stamp}.md`);
    try {
      const filesApi = getVeloomClient().files;
      await filesApi.createDir(dir, project.path).catch((reason) => {
        // i18n-allow-cjk: matches backend MainIpcWorkspace/ProjectFiles existing-target error message
        if (!String(reason).includes("目标名称已存在")) throw reason;
      });
      await filesApi.createText(
        path,
        project.path,
        `# ${name}\n\n> ${t("sk.outputMeta", { time: formatScheduleTime(run.startedAt), engine: run.providerId })}\n\n${run.output}\n`
      );
      if (alive.current) {
        setFeedback({ message: t("sk.savedTo", { path: `${outputDirName}/${safeName}-${stamp}.md` }) });
        onOpenLocalFile?.(path);
      }
    } catch (reason) {
      if (alive.current)
        setFeedback({
          error: true,
          message: t("sk.saveFailed", { reason: reason instanceof Error ? reason.message : String(reason) }),
        });
    }
  }
  const runActions = {
    projectRoot: project.path,
    resumeAction: (run: ScheduledTaskRunRecord) => {
      if (!run.replication || (run.status !== "partial" && run.status !== "failed")) return;
      const task = tasks.find((item) => item.id === run.taskId);
      if (!task || task.retiredReason || task.selectedSkillId !== run.replication.skillId) return;
      return {
        disabled: busyIds.has(task.id) || task.lastRunStatus === "running",
        perform: (retry: ScheduledRunRetry) => void taskAction(task, "run", retry),
      };
    },
    credentialAction: (run: ScheduledTaskRunRecord) => {
      if (!onRepairCredentials || run.status !== "failed") return;
      const provider = providers.find((p) => p.id === run.providerId);
      const profile = provider?.apiProfileId;
      if (!profile) return;
      if (provider.credentialsUnavailable) {
        return {
          label: t("sk.repairKey"),
          perform: () => {
            setRepairRunId(run.id);
            onRepairCredentials(profile);
          },
        };
      }
      if (run.replication) return;
      const task = tasks.find((t) => t.id === run.taskId && t.providerId === run.providerId);
      if (
        repairRunId === run.id &&
        provider.ready &&
        task &&
        !task.retiredReason &&
        task.lastRunStatus !== "running"
      ) {
        return {
          label: t("sk.retryOnceWithConfig"),
          disabled: busyIds.has(task.id),
          perform: () => {
            setRepairRunId(null);
            void taskAction(task, "run");
          },
        };
      }
    },
    onSaveOutput: saveOutput,
    onOpenLocalFile,
    onOpenLoom: loomEnabled ? onOpenLoom : undefined,
    onDistill: loomEnabled ? onDistillRunToLoom : undefined,
  };
  const openNew = (event: React.MouseEvent<HTMLButtonElement>) =>
    openPanel({ kind: "new" }, event.currentTarget);
  const title = history ? t("sk.runHistory") : t("sk.title");
  const hasPanel = panel?.kind === "new" || Boolean(activeTask || activeRun);
  const compactSearch = hasPanel && !searchExpanded && !search.trim();
  const searchLabel = history ? t("sk.searchRuns") : t("sk.searchTasks");
  const visibleCount = (history ? visibleRuns : visibleTasks).length;
  return (
    <section className="space-page vl-management-page schedule-page" aria-label={t("sk.workspaceAria")}>
      <div
        className="schedule-shell"
        data-panel={hasPanel || undefined}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (
            hasPanel &&
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !(event.target instanceof HTMLSelectElement)
          )
            closePanel();
        }}
      >
        <div className="schedule-list-pane">
          <div
            className="vl-catalog-toolbar schedule-toolbar"
            data-search-open={hasPanel && !compactSearch ? "true" : undefined}
            role="toolbar"
            aria-label={title}
          >
            <div className="vl-catalog-start" ref={heading} tabIndex={-1}>
              {onSelectView ? (
                <ViewFilterStrip
                  ariaLabel={t("sk.viewsAria")}
                  items={[
                    {
                      id: "all",
                      label: t("sk.taskList"),
                      icon: Clock,
                      count: tasks.length,
                      active: !history,
                      onSelect: () => onSelectView("all"),
                    },
                    {
                      id: "history",
                      label: t("sk.runHistory"),
                      icon: History,
                      active: history,
                      onSelect: () => onSelectView("history"),
                    },
                  ]}
                />
              ) : (
                <h2 className="vl-capsule-pill vl-capsule-identity">
                  {history ? <History size={15} /> : <CalendarClock size={15} />}
                  <span className="vl-capsule-title">{title}</span>
                  <span className="vl-capsule-count">
                    {visibleCount === 1
                      ? t("sk.itemCountOne", { count: visibleCount })
                      : t("sk.itemCount", { count: visibleCount })}
                  </span>
                </h2>
              )}
              {!history && (
                <ViewFilterStrip
                  ariaLabel={t("sk.taskStatusAria")}
                  items={(Object.entries(FILTER_KEYS) as Array<[StatusFilter, I18nKey]>).map(
                    ([key, labelKey]) => ({
                      id: key,
                      label: t(labelKey),
                      active: filter === key,
                      onSelect: () => setFilter(key),
                    })
                  )}
                />
              )}
            </div>
            <div className="vl-catalog-actions">
              {compactSearch ? (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon schedule-search-trigger"
                  aria-label={searchLabel}
                  title={searchLabel}
                  onClick={() => {
                    setSearchExpanded(true);
                    window.requestAnimationFrame(() => searchInputRef.current?.focus());
                  }}
                >
                  <Search size={15} />
                </button>
              ) : (
                <div className="vl-capsule-search schedule-search">
                  <Search size={15} className="vl-capsule-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label={searchLabel}
                    placeholder={searchLabel}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    onBlur={() => {
                      if (!search.trim()) setSearchExpanded(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setSearch("");
                        setSearchExpanded(false);
                      }
                    }}
                  />
                  {(search || (hasPanel && searchExpanded)) && (
                    <button
                      type="button"
                      className="vl-capsule-search-clear"
                      title={search ? t("sk.clearSearch") : t("sk.collapseSearch")}
                      aria-label={search ? t("sk.clearSearch") : t("sk.collapseSearch")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setSearch("");
                        setSearchExpanded(false);
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              )}
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon schedule-refresh"
                aria-label={t("sk.refreshTasks")}
                title={t("sk.refreshTasks")}
                onClick={() => void refresh()}
              >
                <RefreshCw size={15} />
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary schedule-new"
                aria-label={t("sk.newTask")}
                title={t("sk.newTask")}
                onClick={openNew}
              >
                <Plus size={15} />
                <span>{t("sk.newShort")}</span>
              </button>
            </div>
          </div>
          {loadError && (
            <div className="schedule-alert schedule-error" role="alert">
              <span>{t("sk.loadFailed", { reason: loadError })}</span>
              <button type="button" className="schedule-text-action" onClick={() => void refresh()}>
                {t("sk.retry")}
              </button>
            </div>
          )}
          <div className="schedule-list-scroll">
            {!loaded && !loadError ? (
              <div className="schedule-empty" role="status">
                {t("sk.loadingView", { title })}
              </div>
            ) : !(history ? visibleRuns : visibleTasks).length ? (
              !loadError && (
                <div className="schedule-empty">
                  {history ? (
                    <History size={42} strokeWidth={1.3} />
                  ) : (
                    <CalendarClock size={42} strokeWidth={1.3} />
                  )}
                  <h3>
                    {query
                      ? t("sk.noMatches")
                      : history
                        ? t("sk.emptyRuns")
                        : filter === "all"
                          ? t("sk.emptyTasks")
                          : filter === "enabled"
                            ? t("sk.emptyEnabledTasks")
                            : t("sk.emptyPausedTasks")}
                  </h3>
                  {query ? (
                    <button type="button" className="vl-modal-pill-btn" onClick={() => setSearch("")}>
                      {t("sk.clearSearch")}
                    </button>
                  ) : (
                    !history && (
                      <button type="button" className="vl-modal-pill-btn" onClick={openNew}>
                        {t("sk.newTask")}
                      </button>
                    )
                  )}
                </div>
              )
            ) : history ? (
              <ul className="schedule-rows" aria-label={t("sk.projectRunsAria")}>
                {visibleRuns.map((run) => (
                  <li key={run.id}>
                    <button
                      type="button"
                      className="schedule-list-row"
                      aria-expanded={activeRun?.id === run.id}
                      onClick={(event) => openPanel({ kind: "run", run }, event.currentTarget)}
                    >
                      {run.status === "partial" ? (
                        <CircleAlert size={18} />
                      ) : run.status === "cancelled" ? (
                        <CircleStop size={18} />
                      ) : run.status === "failed" ? (
                        <XCircle size={18} />
                      ) : run.status === "succeeded" ? (
                        <CheckCircle2 size={18} />
                      ) : (
                        <Clock size={18} />
                      )}
                      <span className="schedule-row-copy">
                        <strong>{run.taskName}</strong>
                        <span className="schedule-row-meta">
                          <span className="schedule-status" data-status={run.status}>
                            {getRunStatusLabel(run.status)}
                          </span>
                          <span>{formatScheduleTime(run.startedAt)}</span>
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="schedule-rows" aria-label={t("sk.projectTasksAria")}>
                {visibleTasks.map((task) => {
                  const running = task.lastRunStatus === "running";
                  const busy = busyIds.has(task.id);
                  const retired = Boolean(task.retiredReason);
                  const summaryOnly =
                    loaded &&
                    Boolean(task.lastRunAt) &&
                    !running &&
                    !runs.some((entry) => entry.taskId === task.id);
                  return (
                    <li
                      key={task.id}
                      className="schedule-task-row"
                      data-selected={activeTask?.id === task.id || undefined}
                    >
                      <button
                        type="button"
                        className="schedule-list-row"
                        aria-expanded={activeTask?.id === task.id}
                        aria-label={
                          retired
                            ? t("sk.viewTaskAria", { name: task.name })
                            : t("sk.editTaskAria", { name: task.name })
                        }
                        onClick={(event) =>
                          openPanel({ kind: "task", id: task.id, tab: "edit" }, event.currentTarget)
                        }
                      >
                        <Clock size={18} />
                        <span className="schedule-row-copy">
                          <strong>{task.name}</strong>
                          <span className="schedule-row-meta">
                            <span
                              className={
                                task.enabled && !retired ? "schedule-state-pill is-on" : "schedule-state-pill"
                              }
                              title={task.retiredReason}
                            >
                              {retired
                                ? t("sk.statusRetired")
                                : task.enabled
                                  ? t("sk.filterEnabled")
                                  : t("sk.filterPaused")}
                            </span>
                            <span>{scheduleFrequencyLabel(task.cron)}</span>
                          </span>
                          <span className="schedule-row-meta">
                            <span>{t("sk.lastRunAt", { time: formatScheduleTime(task.lastRunAt) })}</span>
                            {task.lastRunStatus && (
                              <span className="schedule-status" data-status={task.lastRunStatus}>
                                {getRunStatusLabel(task.lastRunStatus)}
                              </span>
                            )}
                            {summaryOnly && <span>{t("sk.backupSummaryTag")}</span>}
                            {!retired &&
                              !task.providerId.startsWith("api:") &&
                              !task.permissions.nativeAgent && (
                                <span className="schedule-warn-pill">{t("sk.needsNativeAuth")}</span>
                              )}
                          </span>
                        </span>
                      </button>
                      <div className="schedule-row-actions">
                        <button
                          type="button"
                          className="icon-btn-sm"
                          disabled={busy || (retired && !running)}
                          title={running ? t("sk.stop") : (task.retiredReason ?? t("sk.runNow"))}
                          aria-label={
                            running
                              ? t("sk.stopTaskAria", { name: task.name })
                              : t("sk.runNowTaskAria", { name: task.name })
                          }
                          onClick={(event) => {
                            opener.current = event.currentTarget;
                            void taskAction(task, running ? "stop" : "run");
                          }}
                        >
                          {running ? <Square size={13} /> : <Play size={14} />}
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("sk.runHistory")}
                          aria-label={t("sk.viewTaskRunsAria", { name: task.name })}
                          onClick={(event) =>
                            openPanel({ kind: "task", id: task.id, tab: "runs" }, event.currentTarget)
                          }
                        >
                          <History size={15} />
                        </button>
                        <Switch.Root
                          className="switch-root"
                          checked={task.enabled}
                          disabled={busy || (retired && !task.enabled)}
                          title={
                            task.enabled
                              ? t("sk.pauseTaskAria", { name: task.name })
                              : (task.retiredReason ?? t("sk.enableTaskAria", { name: task.name }))
                          }
                          aria-label={t("sk.enableTaskAria", { name: task.name })}
                          onCheckedChange={() => void taskAction(task, "toggle")}
                        >
                          <Switch.Thumb className="switch-thumb" />
                        </Switch.Root>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
        {hasPanel && (
          <aside
            className="schedule-detail"
            aria-label={activeRun ? t("sk.runDetails") : activeTask ? t("sk.taskDetails") : t("sk.newTask")}
          >
            <header className="schedule-detail-header">
              <h2 className="schedule-detail-title" title={activeRun?.taskName ?? activeTask?.name}>
                {activeRun?.taskName ?? activeTask?.name ?? t("sk.newTask")}
              </h2>
              <div className="schedule-detail-actions">
                {activeTask && panel?.kind === "task" && (
                  <ViewFilterStrip
                    ariaLabel={t("sk.taskDetails")}
                    items={[
                      {
                        id: "edit",
                        label: t("sk.tabConfig"),
                        active: panel.tab === "edit",
                        onSelect: () => setPanel({ ...panel, tab: "edit" }),
                      },
                      {
                        id: "runs",
                        label: t("sk.tabRuns"),
                        active: panel.tab === "runs",
                        onSelect: () => setPanel({ ...panel, tab: "runs" }),
                      },
                    ]}
                  />
                )}
                {activeTask && (
                  <button
                    type="button"
                    className="vl-settings-close"
                    disabled={busyIds.has(activeTask.id)}
                    aria-label={t("sk.deleteScheduledTask")}
                    title={t("sk.deleteScheduledTask")}
                    onClick={() => void taskAction(activeTask, "delete")}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                <button
                  ref={closeButton}
                  type="button"
                  className="vl-settings-close"
                  aria-label={t("sk.closeDetailsAria")}
                  title={t("sk.closeDetailsTitle")}
                  onClick={() => closePanel()}
                >
                  <X size={16} />
                </button>
              </div>
            </header>
            {(panel?.kind === "new" || activeTask) && (
              <ScheduleTaskEditor
                key={activeTask?.id ?? "new"}
                task={activeTask}
                project={project}
                providers={providers}
                backgroundProviderId={backgroundProviderId}
                backgroundModelId={backgroundModelId}
                defaultProviderId={defaultProviderId}
                defaultModelId={defaultModelId}
                defaultThoughtLevel={defaultThoughtLevel}
                hidden={panel?.kind === "task" && panel.tab === "runs"}
                onCancel={() => closePanel(true)}
                onDraftGuardChange={handleDraftGuardChange}
                onOpenSettings={onOpenSettings}
                onSaved={(saved, opts) => {
                  if (opts?.auto) {
                    const next = tasksRef.current.map((item) => (item.id === saved.id ? saved : item));
                    tasksRef.current = next;
                    if (alive.current) setTasks(next);
                    onTasksChange?.(next);
                    return;
                  }
                  if (!alive.current) return;
                  setPanel((current) => (current === panel ? null : current));
                  setFeedback({ message: t("sk.taskCreated", { name: saved.name }) });
                  void refresh();
                }}
              />
            )}
            {panel?.kind === "task" && panel.tab === "runs" && activeTask && (
              <ScheduleTaskHistory
                key={`runs-${activeTask.id}`}
                task={activeTask}
                latestRun={currentEvent?.taskId === activeTask.id ? currentEvent : undefined}
                providers={providerLabels}
                {...runActions}
              />
            )}
            {activeRun && (
              <div className="schedule-history-scroll">
                <ScheduleRunDetails
                  run={activeRun}
                  name={activeRun.taskName}
                  retiredReason={tasks.find((task) => task.id === activeRun.taskId)?.retiredReason}
                  providerLabel={providerLabels.get(activeRun.providerId)}
                  {...runActions}
                />
              </div>
            )}
          </aside>
        )}
      </div>
    </section>
  );
}
