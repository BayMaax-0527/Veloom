import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  CalendarClock,
  CheckCircle2,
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
import type {
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
} from "../../../shared/src/Types.js";
import {
  ScheduleRunDetails,
  ScheduleTaskHistory,
  RUN_LABELS,
  formatScheduleTime,
} from "./ScheduleRunDetails.js";
import { ScheduleTaskEditor } from "./ScheduleTaskEditor.js";
import { scheduleFrequencyLabel } from "./ScheduleTiming.js";
import type { ScheduleSidebarView } from "./SchedulesSidebar.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useFloatingToast } from "./FloatingToast.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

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
}

const FILTERS = { all: "全部", enabled: "已启用", paused: "已暂停" } as const;
type StatusFilter = keyof typeof FILTERS;
type ProjectRun = ScheduledTaskRunRecord & { taskName: string };
type Panel =
  { kind: "new" } | { kind: "task"; id: string; tab: "edit" | "runs" } | { kind: "run"; run: ProjectRun };

export function SchedulesView(props: Props) {
  if (!props.project) {
    return (
      <section className="space-page schedule-page">
        <div className="schedule-empty">
          <CalendarClock size={38} strokeWidth={1.3} />
          <h2>先打开一个本地项目</h2>
          <p>定时任务与运行记录保存在对应项目中。</p>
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
}: Props & { project: ProjectRecord }) {
  const [tasks, setTasks] = useState<ScheduledTaskRecord[]>([]);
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
    [run.taskName, run.output, run.error ?? "", RUN_LABELS[run.status]].some((value) =>
      value.toLowerCase().includes(query)
    )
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
      const [taskList, historyList] = await Promise.all([
        window.veloom.schedules.list(project.id),
        window.veloom.schedules.listProjectRuns(project.id),
      ]);
      if (!alive.current || requestVersion.current !== version) return;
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
  useEffect(() => {
    void refresh();
  }, [refresh, currentEvent]);

  useEffect(() => {
    if (activeView !== priorView.current) {
      priorView.current = activeView;
      if (activeView !== "history") setFilter(activeView);
      setSearch("");
      setPanel(null);
    }
    if (priorSignal.current !== createSignal) {
      priorSignal.current = createSignal;
      setPanel({ kind: "new" });
    }
  }, [activeView, createSignal]);
  useEffect(() => {
    if (!selectedTaskId) {
      previousSelection.current = null;
      return;
    }
    if (previousSelection.current !== selectedTaskId && tasks.some((task) => task.id === selectedTaskId)) {
      previousSelection.current = selectedTaskId;
      setPanel({ kind: "task", id: selectedTaskId, tab: "edit" });
    }
  }, [selectedTaskId, tasks]);
  useEffect(() => {
    if (!selectedRunId) {
      previousRunSelection.current = null;
      return;
    }
    const matched = runs.find((run) => run.id === selectedRunId);
    if (previousRunSelection.current !== selectedRunId && matched) {
      previousRunSelection.current = selectedRunId;
      setPanel({ kind: "run", run: matched });
    }
  }, [selectedRunId, runs]);
  const panelIdentity =
    panel?.kind === "task" ? panel.id : panel?.kind === "run" ? panel.run.id : panel?.kind;
  useEffect(() => {
    if (panelIdentity && panelIdentity !== "new") closeButton.current?.focus({ preventScroll: true });
  }, [panelIdentity]);

  function openPanel(next: Panel, button: HTMLElement) {
    opener.current = button;
    setPanel(next);
    setFeedback(null);
  }
  function closePanel() {
    setPanel(null);
    setSearchExpanded(false);
    onClearSelection?.();
    window.requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      else heading.current?.focus({ preventScroll: true });
    });
  }
  async function taskAction(task: ScheduledTaskRecord, action: "run" | "stop" | "toggle" | "delete") {
    if (activeActions.current.has(task.id)) return;
    if (
      action === "delete" &&
      !(await confirmAction({
        title: `删除定时任务「${task.name}」？`,
        description: "该定时任务及其历史运行记录将被一并移除，无法撤销。",
        confirmLabel: "删除任务",
        tone: "danger",
      }))
    ) {
      return;
    }
    activeActions.current.add(task.id);
    setBusyIds(new Set(activeActions.current));
    setFeedback(null);
    try {
      switch (action) {
        case "run": {
          const res = await window.veloom.schedules.runNow(task.id);
          if (!res.ok) throw new Error(res.error || "任务触发失败");
          if (alive.current)
            setPanel((current) => (current === panel ? { kind: "task", id: task.id, tab: "runs" } : current));
          break;
        }
        case "stop":
          await window.veloom.schedules.cancelRun(task.id);
          break;
        case "toggle":
          await window.veloom.schedules.toggle(task.id, !task.enabled);
          break;
        case "delete":
          await window.veloom.schedules.delete(task.id);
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
    const safeName = name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "定时产出";
    const stamp = new Date(run.startedAt).toISOString().slice(0, -1).replace(/[:.]/g, "-");
    const dir = `${project.path.replace(/\/$/, "")}/定时产出`;
    const path = `${dir}/${safeName}-${stamp}.md`;
    try {
      await window.veloom.files.createDir(dir, project.path).catch((reason) => {
        if (!String(reason).includes("目标名称已存在")) throw reason;
      });
      await window.veloom.files.createText(
        path,
        project.path,
        `# ${name}\n\n> 执行时间：${formatScheduleTime(run.startedAt)} · 引擎：${run.providerId}\n\n${run.output}\n`
      );
      if (alive.current) {
        setFeedback({ message: `已保存至 定时产出/${safeName}-${stamp}.md` });
        onOpenLocalFile?.(path);
      }
    } catch (reason) {
      if (alive.current)
        setFeedback({
          error: true,
          message: `保存失败 · ${reason instanceof Error ? reason.message : String(reason)}`,
        });
    }
  }
  const runActions = {
    credentialAction: (run: ScheduledTaskRunRecord) => {
      if (!onRepairCredentials || run.status !== "failed") return;
      const provider = providers.find((p) => p.id === run.providerId);
      const profile = provider?.apiProfileId;
      if (!profile) return;
      if (provider.credentialsUnavailable) {
        return {
          label: "补齐密钥",
          perform: () => {
            setRepairRunId(run.id);
            onRepairCredentials(profile);
          },
        };
      }
      const task = tasks.find((t) => t.id === run.taskId && t.providerId === run.providerId);
      if (
        repairRunId === run.id &&
        provider.ready &&
        task &&
        !task.retiredReason &&
        task.lastRunStatus !== "running"
      ) {
        return {
          label: "按当前任务配置重试一次",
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
  const title = history ? "运行记录" : "定时任务";
  const hasPanel = panel?.kind === "new" || Boolean(activeTask || activeRun);
  const compactSearch = hasPanel && !searchExpanded && !search.trim();
  const searchLabel = history ? "搜索运行记录" : "搜索任务";
  return (
    <section className="space-page vl-management-page schedule-page" aria-label="定时任务工作区">
      <div
        className="schedule-shell"
        data-panel={hasPanel || undefined}
        onKeyDown={(event) => {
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
                  ariaLabel="定时任务视图"
                  items={[
                    {
                      id: "all",
                      label: "任务列表",
                      icon: Clock,
                      count: tasks.length,
                      active: !history,
                      onSelect: () => onSelectView("all"),
                    },
                    {
                      id: "history",
                      label: "运行记录",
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
                  <span className="vl-capsule-count">{(history ? visibleRuns : visibleTasks).length} 项</span>
                </h2>
              )}
              {!history && (
                <ViewFilterStrip
                  ariaLabel="任务状态"
                  items={(Object.entries(FILTERS) as Array<[StatusFilter, string]>).map(([key, label]) => ({
                    id: key,
                    label,
                    active: filter === key,
                    onSelect: () => setFilter(key),
                  }))}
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
                      title={search ? "清空搜索" : "收起搜索"}
                      aria-label={search ? "清空搜索" : "收起搜索"}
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
                aria-label="刷新任务列表"
                title="刷新任务列表"
                onClick={() => void refresh()}
              >
                <RefreshCw size={15} />
              </button>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary schedule-new"
                aria-label="新建定时任务"
                title="新建定时任务"
                onClick={openNew}
              >
                <Plus size={15} />
                <span>新建</span>
              </button>
            </div>
          </div>
          {loadError && (
            <div className="schedule-alert schedule-error" role="alert">
              <span>加载失败 · {loadError}</span>
              <button type="button" className="schedule-text-action" onClick={() => void refresh()}>
                重试
              </button>
            </div>
          )}
          <div className="schedule-list-scroll">
            {!loaded && !loadError ? (
              <div className="schedule-empty" role="status">
                正在加载{title}…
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
                      ? "没有匹配的结果"
                      : history
                        ? "暂无运行记录"
                        : filter === "all"
                          ? "暂无定时任务"
                          : `没有${FILTERS[filter]}的任务`}
                  </h3>
                  {query ? (
                    <button type="button" className="vl-modal-pill-btn" onClick={() => setSearch("")}>
                      清空搜索
                    </button>
                  ) : (
                    !history && (
                      <button type="button" className="vl-modal-pill-btn" onClick={openNew}>
                        新建定时任务
                      </button>
                    )
                  )}
                </div>
              )
            ) : history ? (
              <ul className="schedule-rows" aria-label="项目运行记录">
                {visibleRuns.map((run) => (
                  <li key={run.id}>
                    <button
                      type="button"
                      className="schedule-list-row"
                      aria-expanded={activeRun?.id === run.id}
                      onClick={(event) => openPanel({ kind: "run", run }, event.currentTarget)}
                    >
                      {run.status === "failed" ? (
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
                            {RUN_LABELS[run.status]}
                          </span>
                          <span>{formatScheduleTime(run.startedAt)}</span>
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="schedule-rows" aria-label="项目定时任务">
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
                        aria-label={`${retired ? "查看" : "编辑"} ${task.name}`}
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
                              {retired ? "已停用" : task.enabled ? "已启用" : "已暂停"}
                            </span>
                            <span>{scheduleFrequencyLabel(task.cron)}</span>
                          </span>
                          <span className="schedule-row-meta">
                            <span>最近运行 {formatScheduleTime(task.lastRunAt)}</span>
                            {task.lastRunStatus && (
                              <span className="schedule-status" data-status={task.lastRunStatus}>
                                {RUN_LABELS[task.lastRunStatus]}
                              </span>
                            )}
                            {summaryOnly && <span>（备份摘要）</span>}
                            {!retired &&
                              !task.providerId.startsWith("api:") &&
                              !task.permissions.nativeAgent && (
                                <span className="schedule-warn-pill">待授权本机引擎</span>
                              )}
                          </span>
                        </span>
                      </button>
                      <div className="schedule-row-actions">
                        <button
                          type="button"
                          className="icon-btn-sm"
                          disabled={busy || (retired && !running)}
                          title={running ? "停止" : (task.retiredReason ?? "立即运行")}
                          aria-label={`${running ? "停止" : "立即运行"} ${task.name}`}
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
                          title="运行记录"
                          aria-label={`查看 ${task.name} 的运行记录`}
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
                            task.enabled ? `暂停 ${task.name}` : (task.retiredReason ?? `启用 ${task.name}`)
                          }
                          aria-label={`启用 ${task.name}`}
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
            aria-label={activeRun ? "运行详情" : activeTask ? "任务详情" : "新建定时任务"}
          >
            <header className="schedule-detail-header">
              <h2 className="schedule-detail-title" title={activeRun?.taskName ?? activeTask?.name}>
                {activeRun?.taskName ?? activeTask?.name ?? "新建定时任务"}
              </h2>
              <div className="schedule-detail-actions">
                {activeTask && panel?.kind === "task" && (
                  <ViewFilterStrip
                    ariaLabel="任务详情"
                    items={[
                      {
                        id: "edit",
                        label: "配置",
                        active: panel.tab === "edit",
                        onSelect: () => setPanel({ ...panel, tab: "edit" }),
                      },
                      {
                        id: "runs",
                        label: "记录",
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
                    aria-label="删除定时任务"
                    title="删除定时任务"
                    onClick={() => void taskAction(activeTask, "delete")}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                <button
                  ref={closeButton}
                  type="button"
                  className="vl-settings-close"
                  aria-label="关闭详情，返回列表"
                  title="关闭详情 (Esc)"
                  onClick={closePanel}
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
                onCancel={closePanel}
                onSaved={(saved, opts) => {
                  if (!alive.current) return;
                  if (opts?.auto) {
                    setTasks((prev) => prev.map((t) => (t.id === saved.id ? saved : t)));
                    return;
                  }
                  setPanel((current) => (current === panel ? null : current));
                  setFeedback({ message: `已创建定时任务「${saved.name}」` });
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
