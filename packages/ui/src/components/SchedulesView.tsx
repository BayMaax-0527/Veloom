import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  CheckCircle2,
  Clock,
  Edit3,
  FileDown,
  FileText,
  FolderPlus,
  GitBranch,
  History,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  FileEntry,
  LoomProfile,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskPermissions,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
} from "../../../shared/src/types.js";
import { MarkdownView } from "./MarkdownView.js";
import type { ScheduleSidebarView } from "./SchedulesSidebar.js";

interface Props {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  defaultProviderId?: ProviderId | null;
  defaultModelId?: string | null;
  defaultThoughtLevel?: string | null;
  activeView: ScheduleSidebarView;
  selectedTaskId: string | null;
  createSignal: number;
  latestRunUpdate: { taskId: string; run: ScheduledTaskRunRecord } | null;
  loomEnabled?: boolean;
  onTasksChange?: (tasks: ScheduledTaskRecord[]) => void;
  onClearSelection?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenLoom?: (loomId?: string) => void;
  onDistillRunToLoom?: (taskName: string, output: string) => void;
}

const TASK_PERMISSIONS: Array<{ key: keyof ScheduledTaskPermissions; label: string }> = [
  { key: "projectWrites", label: "写入项目内文件" },
  { key: "commands", label: "以本机账号运行 Shell 命令，可访问本机文件和网络" },
  { key: "externalMcp", label: "使用外部 MCP 工具。只读工具可在首次确认时信任，其他操作每次确认" },
  { key: "loomWrites", label: "写入所选脉络" },
];

const CRON_PRESETS = [
  { label: "每天 09:00", cron: "0 9 * * *" },
  { label: "工作日 09:00", cron: "0 9 * * 1-5" },
  { label: "工作日 18:30", cron: "30 18 * * 1-5" },
  { label: "每周五 17:00", cron: "0 17 * * 5" },
  { label: "每周一 09:00", cron: "0 9 * * 1" },
  { label: "每小时整点", cron: "0 * * * *" },
];

function isMindMapEntry(entry: FileEntry): boolean {
  const lower = entry.name.toLowerCase();
  return lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json");
}

function formatTime(iso: string | null): string {
  if (!iso) return "从未运行";
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function SchedulesView({
  project,
  providers,
  defaultProviderId,
  defaultModelId,
  defaultThoughtLevel,
  activeView,
  selectedTaskId,
  createSignal,
  latestRunUpdate,
  loomEnabled = false,
  onTasksChange,
  onClearSelection,
  onOpenLocalFile,
  onOpenLoom,
  onDistillRunToLoom,
}: Props) {
  const [tasks, setTasks] = useState<ScheduledTaskRecord[]>([]);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [projectRuns, setProjectRuns] = useState<Array<ScheduledTaskRunRecord & { taskName: string }>>([]);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);

  // Form state
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [cronPreview, setCronPreview] = useState<{
    valid: boolean;
    error?: string;
    nextRunAt: string | null;
  } | null>(null);
  const [providerId, setProviderId] = useState<ProviderId>("antigravity");
  const [modelId, setModelId] = useState<string>("");
  const [thoughtLevel, setThoughtLevel] = useState<string>("");
  const [providerConfig, setProviderConfig] = useState<ProviderConfigState | null>(null);
  const [loadingProviderCfg, setLoadingProviderCfg] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [mindmapPath, setMindmapPath] = useState<string>("");
  const [docPaths, setDocPaths] = useState<string[]>([]);
  const [externalPaths, setExternalPaths] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<Partial<ScheduledTaskPermissions>>({});
  const [loomOptions, setLoomOptions] = useState<LoomProfile[]>([]);
  const [allLooms, setAllLooms] = useState<LoomProfile[]>([]);
  const [loomId, setLoomId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Run history
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [runsByTask, setRunsByTask] = useState<Record<string, ScheduledTaskRunRecord[]>>({});
  const [runningFeedback, setRunningFeedback] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const [taskSearch, setTaskSearch] = useState("");

  const readyProviders = useMemo(() => providers.filter((p) => p.ready), [providers]);
  const editingTask = tasks.find((task) => task.id === editingId);
  const native = !providerId.startsWith("api:");
  const mindmapFiles = useMemo(() => projectFiles.filter(isMindMapEntry), [projectFiles]);
  const docFiles = useMemo(() => projectFiles.filter((f) => !isMindMapEntry(f)), [projectFiles]);

  const loomNameById = useMemo(
    () => new Map(allLooms.map((l) => [l.id, l.name])),
    [allLooms]
  );

  const providerLabelById = useMemo(
    () => new Map(providers.map((p) => [p.id, p.label])),
    [providers]
  );

  const loadData = useCallback(async () => {
    if (!project) {
      setTasks([]);
      setProjectFiles([]);
      setProjectRuns([]);
      onTasksChange?.([]);
      return;
    }
    const [taskList, files, runs, loomReg] = await Promise.all([
      window.veloom.schedules.list(project.id),
      window.veloom.files.listProjectFiles(project.path),
      window.veloom.schedules.listProjectRuns(project.id),
      window.veloom.loom.listProfiles().catch(() => ({ activeLoomId: null, looms: [] })),
    ]);
    setTasks(taskList);
    setProjectFiles(files);
    setProjectRuns(runs);
    setAllLooms(loomReg.looms);
    onTasksChange?.(taskList);
  }, [project, onTasksChange]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (createSignal > 0 && project) openNewForm();
  }, [createSignal]);

  // Load available Loom profiles when form opens
  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    void Promise.all([window.veloom.loom.listProfiles(), window.veloom.extensions.listPlugins()])
      .then(([registry, plugins]) => {
        if (!cancelled) {
          setAllLooms(registry.looms);
          setLoomOptions(
            plugins.some((plugin) => plugin.id === "veloom.context-loom" && plugin.enabled)
              ? registry.looms
              : []
          );
        }
      })
      .catch((error) => {
        if (!cancelled) setFormError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [editing]);

  // Fetch models & thought levels whenever selected provider changes in the form
  useEffect(() => {
    if (!editing) return;
    const targetProv = providers.find((p) => p.id === providerId);
    if (!targetProv?.ready) {
      setProviderConfig(null);
      return;
    }
    let cancelled = false;
    setLoadingProviderCfg(true);
    void window.veloom.providers
      .getConfig(providerId, null)
      .then((cfg) => {
        if (cancelled) return;
        setProviderConfig(cfg);
        setModelId((cur) => {
          if (cur && cfg.models.some((m) => m.value === cur)) return cur;
          return cfg.currentModelId ?? cfg.models[0]?.value ?? "";
        });
        setThoughtLevel((cur) => {
          if (cur && cfg.thoughtLevels.some((t) => t.value === cur)) return cur;
          return cfg.currentThoughtLevel ?? "";
        });
      })
      .catch(() => {
        if (!cancelled) setProviderConfig(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingProviderCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editing, providerId, providers]);

  // Real-time Cron preview
  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.veloom.schedules
        .previewCron(cron)
        .then((res) => {
          if (!cancelled) setCronPreview(res);
        })
        .catch(() => {
          if (!cancelled) setCronPreview(null);
        });
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [editing, cron]);

  useEffect(() => {
    if (!latestRunUpdate || !project) return;
    const { taskId, run } = latestRunUpdate;
    setRunsByTask((prev) => {
      const existing = prev[taskId] ?? [];
      const idx = existing.findIndex((r) => r.id === run.id);
      const next =
        idx !== -1
          ? existing.map((r) => (r.id === run.id ? run : r))
          : [run, ...existing];
      return { ...prev, [taskId]: next };
    });
    void Promise.all([
      window.veloom.schedules.list(project.id),
      window.veloom.schedules.listProjectRuns(project.id),
    ]).then(([taskList, runs]) => {
      setTasks(taskList);
      setProjectRuns(runs);
      onTasksChange?.(taskList);
    });
  }, [latestRunUpdate, project, onTasksChange]);

  function flashStatus(msg: string) {
    setStatusToast(msg);
    window.setTimeout(() => setStatusToast((cur) => (cur === msg ? null : cur)), 3200);
  }

  function openNewForm() {
    setEditingId(undefined);
    setName("");
    setCron("0 9 * * 1-5");
    const preferredReady =
      defaultProviderId && readyProviders.some((p) => p.id === defaultProviderId)
        ? defaultProviderId
        : readyProviders[0]?.id ?? "antigravity";
    setProviderId(preferredReady);
    setModelId(preferredReady === defaultProviderId ? defaultModelId ?? "" : "");
    setThoughtLevel(preferredReady === defaultProviderId ? defaultThoughtLevel ?? "" : "");
    setPrompt("");
    setMindmapPath("");
    setDocPaths([]);
    setExternalPaths([]);
    setPermissions({});
    setLoomId("");
    setFormError(null);
    setEditing(true);
  }

  function openEditForm(task: ScheduledTaskRecord) {
    setEditingId(task.id);
    setName(task.name);
    setCron(task.cron);
    setProviderId(task.providerId);
    setModelId(task.modelId ?? "");
    setThoughtLevel(task.thoughtLevel ?? "");
    setPrompt(task.prompt);
    setMindmapPath(task.mindmapPath ?? "");
    setDocPaths(task.docPaths ?? []);
    setExternalPaths(task.externalPaths ?? []);
    setPermissions(task.permissions);
    setLoomId(task.loom?.id ?? "");
    setFormError(null);
    setEditing(true);
  }

  function applyScheduleTemplate(kind: "daily_loom" | "weekly_summary" | "mindmap_patrol") {
    const defaultLoom = loomOptions[0]?.id ?? "";
    if (kind === "daily_loom") {
      setName("每日项目进展归并到脉络");
      setCron("30 18 * * 1-5");
      if (defaultLoom) setLoomId(defaultLoom);
      setPermissions((prev) => ({ ...prev, loomWrites: Boolean(defaultLoom) }));
      setPrompt(
        "检查当前项目今日变动的文档与记录，提炼关键进展、新决策与未解决卡点；先查 L2 索引避免重复建篇，将增量内容归并更新到对应 L1 专题脉络，最后输出一份简明更新清单。"
      );
      return;
    }
    if (kind === "weekly_summary") {
      setName("每周脉络复盘与总纲刷新");
      setCron("0 17 * * 5");
      if (defaultLoom) setLoomId(defaultLoom);
      setPermissions((prev) => ({ ...prev, loomWrites: Boolean(defaultLoom) }));
      setPrompt(
        "回顾所关联脉络的 L2 索引与本周更新过的 L1 专题，识别重复或过时内容并整理合并，同步精简刷新 L3 总纲（SUMMARY.md，保持 1–2 页高密度），并在输出中列出下周最需要推进的 3 项待办。"
      );
      return;
    }
    setName("按脑图剧本定时巡检");
    setCron("0 9 * * 1-5");
    if (mindmapFiles[0]) setMindmapPath(mindmapFiles[0].relativePath);
    setPrompt(
      "严格按照所附思维导图的分支顺序逐步检查与执行任务；每步记录发现的问题、完成结果与需要人工确认的事项，最后汇总成清晰的行动报告。"
    );
  }

  async function handleSave() {
    if (!project) return;
    setFormError(null);
    try {
      const payload: ScheduledTaskInput = {
        id: editingId,
        projectId: project.id,
        name: name.trim(),
        cron: cron.trim(),
        enabled: editingTask?.enabled ?? true,
        providerId,
        modelId: modelId || null,
        thoughtLevel: thoughtLevel || null,
        permissions: {
          ...permissions,
          nativeAgent: native && permissions.nativeAgent,
          loomWrites: Boolean(loomId && permissions.loomWrites),
        },
        loomId: loomId || null,
        prompt: prompt.trim(),
        mindmapPath: mindmapPath || null,
        docPaths,
        externalPaths,
      };
      await window.veloom.schedules.upsert(payload);
      setEditing(false);
      await loadData();
      flashStatus(editingId ? `已更新定时任务「${payload.name}」` : `已创建定时任务「${payload.name}」`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggle(task: ScheduledTaskRecord, enabled: boolean) {
    try {
      const updated = await window.veloom.schedules.toggle(task.id, enabled);
      setTasks((prev) => {
        const next = prev.map((t) => (t.id === updated.id ? updated : t));
        onTasksChange?.(next);
        return next;
      });
    } catch (error) {
      setRunningFeedback(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDelete(task: ScheduledTaskRecord) {
    if (!window.confirm(`确定删除定时任务「${task.name}」及其历史运行记录吗？`)) return;
    await window.veloom.schedules.delete(task.id);
    setTasks((prev) => {
      const next = prev.filter((t) => t.id !== task.id);
      onTasksChange?.(next);
      return next;
    });
  }

  async function handleRunNow(task: ScheduledTaskRecord) {
    setRunningFeedback(null);
    const res = await window.veloom.schedules.runNow(task.id);
    if (!res.ok) {
      setRunningFeedback(res.error || "触发失败");
      return;
    }
    setExpandedTaskId(task.id);
    const runs = await window.veloom.schedules.listRuns(task.id);
    setRunsByTask((prev) => ({ ...prev, [task.id]: runs }));
  }

  async function handleCancelRun(task: ScheduledTaskRecord) {
    await window.veloom.schedules.cancelRun(task.id);
    flashStatus(`已发送停止指令：${task.name}`);
  }

  async function handleSaveRunToSpace(taskName: string, run: ScheduledTaskRunRecord) {
    if (!project || !run.output.trim()) return;
    const safeName = taskName.replace(/[\\/:*?"<>|]+/g, "-").trim() || "定时产出";
    const stamp = new Date(run.startedAt).toISOString().replace(/[:.]/g, "-").slice(0, 16);
    const dirPath = `${project.path.replace(/\/$/, "")}/定时产出`;
    const filePath = `${dirPath}/${safeName}-${stamp}.md`;
    try {
      await window.veloom.files.createDir(dirPath, project.path).catch(() => {});
      const md = `# ${taskName}\n\n> 执行时间：${formatTime(run.startedAt)} · 引擎：${run.providerId}\n\n${run.output}\n`;
      await window.veloom.files.createText(filePath, project.path, md);
      flashStatus(`已保存至 定时产出/${safeName}-${stamp}.md`);
      onOpenLocalFile?.(filePath);
    } catch (error) {
      setRunningFeedback(`保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handleToggleRuns(taskId: string) {
    if (expandedTaskId === taskId) {
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId(taskId);
    const runs = await window.veloom.schedules.listRuns(taskId);
    setRunsByTask((prev) => ({ ...prev, [taskId]: runs }));
  }

  async function handlePickExternal() {
    const picked = await window.veloom.files.pickExternalPaths();
    if (picked.length === 0) return;
    setExternalPaths((prev) => Array.from(new Set([...prev, ...picked])));
  }

  function toggleProjectDoc(relPath: string) {
    setDocPaths((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]
    );
  }

  if (!project) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 48 }}>
            <span className="empty-badge">极简定时任务</span>
            <h2>请先在左侧打开一个本地项目</h2>
            <p>定时任务归属于具体本地项目，支持按 Cron 自动唤醒指定引擎与模型，并按需联动脉络、脑图、项目文档或外部文件。</p>
          </div>
        </div>
      </div>
    );
  }

  const filteredTasks = useMemo(() => {
    let base = tasks;
    if (selectedTaskId && activeView !== "history") {
      base = base.filter((t) => t.id === selectedTaskId);
    } else if (activeView === "enabled") {
      base = base.filter((t) => t.enabled);
    } else if (activeView === "paused") {
      base = base.filter((t) => !t.enabled);
    }
    const q = taskSearch.trim().toLowerCase();
    if (q) {
      base = base.filter(
        (t) =>
          t.name.toLowerCase().includes(q) ||
          t.prompt.toLowerCase().includes(q) ||
          t.cron.toLowerCase().includes(q)
      );
    }
    return base;
  }, [tasks, activeView, selectedTaskId, taskSearch]);

  const filteredRuns = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    if (!q) return projectRuns;
    return projectRuns.filter(
      (r) =>
        r.taskName.toLowerCase().includes(q) ||
        (r.output ?? "").toLowerCase().includes(q)
    );
  }, [projectRuns, taskSearch]);

  const viewTitle =
    activeView === "history"
      ? "运行记录"
      : selectedTaskId && filteredTasks[0]
        ? filteredTasks[0].name
        : activeView === "enabled"
          ? "已启用的定时任务"
          : activeView === "paused"
            ? "已暂停的定时任务"
            : "全部定时任务";

  const activeCount = activeView === "history" ? filteredRuns.length : filteredTasks.length;

  return (
    <div className="space-page vl-management-page">
      <div className="vl-catalog-toolbar">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity">
            {activeView === "history" ? <History size={15} /> : <Clock size={15} />}
            <span className="vl-capsule-title">{viewTitle}</span>
            <span className="vl-capsule-count">{activeCount} 项</span>
          </div>
          {selectedTaskId && activeView !== "history" && onClearSelection && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              onClick={onClearSelection}
            >
              查看全部
            </button>
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              placeholder={activeView === "history" ? "搜索运行记录" : "搜索任务"}
              value={taskSearch}
              onChange={(e) => setTaskSearch(e.target.value)}
            />
            {taskSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                aria-label="清空搜索"
                onClick={() => setTaskSearch("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新任务列表"
            onClick={() => void loadData()}
          >
            <RefreshCw size={15} />
          </button>
          {!editing && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              onClick={openNewForm}
            >
              <Plus size={15} />
              <span>新建定时任务</span>
            </button>
          )}
        </div>
      </div>

      <div className="ext-page" style={{ paddingTop: 6 }}>
        <div className="ext-container" style={{ maxWidth: 960 }}>

        {statusToast && <div className="draft-feedback">{statusToast}</div>}
        {runningFeedback && <div className="error-banner">{runningFeedback}</div>}

        {editing && (
          <div className="ext-card sched-form">
            <div className="ext-card-top">
              <div className="ext-card-title">{editingId ? "编辑定时任务" : "新建定时任务"}</div>
              <button type="button" className="icon-btn-sm" onClick={() => setEditing(false)}>
                <X size={14} />
              </button>
            </div>

            {/* Quick Loom-update & playbook templates for new tasks */}
            {!editingId && (
              <div className="api-preset-row">
                <span className="api-preset-label">常用模板：</span>
                <button
                  type="button"
                  className="api-preset-chip"
                  onClick={() => applyScheduleTemplate("daily_loom")}
                >
                  每日工作归并到脉络
                </button>
                <button
                  type="button"
                  className="api-preset-chip"
                  onClick={() => applyScheduleTemplate("weekly_summary")}
                >
                  每周复盘并刷新 L3 总纲
                </button>
                <button
                  type="button"
                  className="api-preset-chip"
                  onClick={() => applyScheduleTemplate("mindmap_patrol")}
                >
                  按脑图剧本巡检项目
                </button>
              </div>
            )}

            <div className="form-grid">
              <div className="sched-field">
                <label className="sched-label">任务名称（必填）</label>
                <input
                  className="text-input"
                  placeholder="例如：每日进展整理到脉络"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div className="sched-field">
                <label className="sched-label">执行引擎（必填）</label>
                <select
                  className="text-input"
                  value={providerId}
                  onChange={(e) => {
                    setProviderId(e.target.value as ProviderId);
                    setModelId("");
                    setThoughtLevel("");
                  }}
                >
                  {providers
                    .filter((p) => !editingTask?.dingtalk || p.kind === "api")
                    .map((p) => (
                      <option key={p.id} value={p.id} disabled={!p.ready}>
                        {p.label} {p.ready ? "" : "（未就绪）"}
                      </option>
                    ))}
                </select>
              </div>

              <div className="sched-field">
                <label className="sched-label">
                  指定模型（可选{loadingProviderCfg ? " · 加载中…" : ""}）
                </label>
                <select
                  className="text-input"
                  value={modelId}
                  disabled={loadingProviderCfg || !providerConfig || providerConfig.models.length === 0}
                  onChange={(e) => setModelId(e.target.value)}
                >
                  <option value="">使用引擎默认模型</option>
                  {(providerConfig?.models ?? []).map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sched-field">
                <label className="sched-label">思考强度（可选）</label>
                <select
                  className="text-input"
                  value={thoughtLevel}
                  disabled={
                    loadingProviderCfg || !providerConfig || providerConfig.thoughtLevels.length === 0
                  }
                  onChange={(e) => setThoughtLevel(e.target.value)}
                >
                  <option value="">默认思考强度</option>
                  {(providerConfig?.thoughtLevels ?? []).map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <fieldset className="sched-field">
              <legend className="sched-label">关联脉络与后台授权</legend>
              <select
                className="text-input"
                aria-label="关联脉络"
                value={loomId}
                onChange={(event) => {
                  const nextLoom = event.target.value;
                  setLoomId(nextLoom);
                  if (!nextLoom) {
                    setPermissions((prev) => ({ ...prev, loomWrites: false }));
                  }
                }}
              >
                <option value="">不关联脉络</option>
                {loomOptions.map((loom) => (
                  <option key={loom.id} value={loom.id}>
                    {loom.name}
                  </option>
                ))}
                {loomId && !loomOptions.some((loom) => loom.id === loomId) && (
                  <option value={loomId}>当前绑定的脉络不可用</option>
                )}
              </select>

              {editingTask?.dingtalk ? (
                <span className="sched-hint">
                  钉钉增量采集任务：将自动读取绑定账号（{editingTask.dingtalk.profile}）的待办/听记并归并写入所选脉络。
                </span>
              ) : (
                <>
                  {native && (
                    <label className="sched-hint">
                      <input
                        type="checkbox"
                        checked={Boolean(permissions.nativeAgent)}
                        onChange={(event) =>
                          setPermissions({ ...permissions, nativeAgent: event.target.checked })
                        }
                      />
                      允许 ACP 引擎以本机账号后台启动（引擎原生工具使用自身系统权限）
                    </label>
                  )}
                  <span className="sched-hint">
                    直连 API 默认仅可只读项目与关联脉络；如需写入文件、写回脉络或调用命令，请显式勾选：
                  </span>
                  {TASK_PERMISSIONS.map(({ key, label }) => (
                    <label className="sched-hint" key={key}>
                      <input
                        type="checkbox"
                        checked={Boolean(permissions[key])}
                        disabled={key === "loomWrites" && !loomId}
                        onChange={(event) =>
                          setPermissions({ ...permissions, [key]: event.target.checked })
                        }
                      />
                      {label}
                    </label>
                  ))}
                </>
              )}
            </fieldset>

            <div className="sched-field">
              <label className="sched-label">触发时间 · 5 段 Cron（分 时 日 月 周，必填）</label>
              <div className="sched-preset-row">
                {CRON_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset.cron}
                    className={`sched-preset-btn ${cron === preset.cron ? "active" : ""}`}
                    onClick={() => setCron(preset.cron)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <input
                className="text-input"
                style={{ fontFamily: "var(--mono)" }}
                placeholder="0 9 * * 1-5"
                value={cron}
                onChange={(e) => setCron(e.target.value)}
              />
              {cronPreview && (
                <span
                  className="sched-hint"
                  style={{ color: cronPreview.valid ? "var(--vl-muted)" : "var(--danger)" }}
                >
                  {cronPreview.valid
                    ? cronPreview.nextRunAt
                      ? `下次预计触发：${formatTime(cronPreview.nextRunAt)}`
                      : "Cron 表达式有效"
                    : cronPreview.error || "Cron 格式无效"}
                </span>
              )}
            </div>

            <div className="sched-field">
              <label className="sched-label">任务指令（必填）</label>
              <textarea
                className="sched-textarea"
                rows={4}
                placeholder="用自然语言告诉 AI 到点要完成什么任务、是否写入所选脉络或输出到哪个文档…"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>

            <div className="sched-optional-box">
              <div className="sched-optional-title">可选增量挂载（均非必填，按需附带）</div>

              {/* Optional Mindmap */}
              <div className="sched-field">
                <label className="sched-label">
                  <GitBranch size={12} /> 附带思维导图（用于告诉 AI 分步骤执行逻辑）
                </label>
                <select
                  className="text-input"
                  value={mindmapPath}
                  onChange={(e) => setMindmapPath(e.target.value)}
                >
                  <option value="">不附带思维导图</option>
                  {mindmapFiles.map((f) => (
                    <option key={f.path} value={f.relativePath}>
                      {f.relativePath}
                    </option>
                  ))}
                </select>
                {mindmapFiles.length === 0 && (
                  <span className="sched-hint">当前项目还没有 `.mindmap.json` 文件，可在空间或右侧文件栏新建。</span>
                )}
              </div>

              {/* Optional Project Docs */}
              <div className="sched-field">
                <label className="sched-label">
                  <FileText size={12} /> 附带项目内文档（已选 {docPaths.length} 份）
                </label>
                {docFiles.length > 0 ? (
                  <div className="sched-doc-picker">
                    {docFiles.slice(0, 40).map((f) => {
                      const active = docPaths.includes(f.relativePath);
                      return (
                        <button
                          type="button"
                          key={f.path}
                          className={`sched-doc-chip ${active ? "active" : ""}`}
                          onClick={() => toggleProjectDoc(f.relativePath)}
                        >
                          {f.relativePath}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <span className="sched-hint">项目内暂无可选文档</span>
                )}
              </div>

              {/* Optional External Files / Directories */}
              <div className="sched-field">
                <div className="sched-ext-row">
                  <label className="sched-label">
                    <FolderPlus size={12} /> 附带项目外参考文件 / 目录
                  </label>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => void handlePickExternal()}
                  >
                    选择外部文件 / 目录
                  </button>
                </div>
                {externalPaths.length > 0 && (
                  <div className="sched-ext-list">
                    {externalPaths.map((p) => (
                      <span className="sched-ext-tag" key={p}>
                        <span title={p}>{p}</span>
                        <button
                          type="button"
                          onClick={() => setExternalPaths((prev) => prev.filter((x) => x !== p))}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {formError && <div className="error-banner">{formError}</div>}

            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setEditing(false)}>
                取消
              </button>
              <button type="button" className="btn-primary" onClick={() => void handleSave()}>
                保存定时任务
              </button>
            </div>
          </div>
        )}

        {activeView === "history" && !editing ? (
          <div className="card-list">
            {filteredRuns.length === 0 ? (
              <div className="ext-card" style={{ color: "var(--vl-muted)", fontSize: 13 }}>
                {taskSearch ? "没有匹配的运行记录。" : "暂无运行记录。你可以任选一条定时任务点击「立即运行」进行测试。"}
              </div>
            ) : (
              filteredRuns.map((run) => {
                const parentTask = tasks.find((t) => t.id === run.taskId);
                return (
                  <div className="ext-card" key={run.id}>
                    <div className="sched-run-head">
                      <span className="sched-run-status" data-status={run.status}>
                        {run.status === "running" ? (
                          <Loader2 size={13} className="spin" />
                        ) : run.status === "succeeded" ? (
                          <CheckCircle2 size={13} />
                        ) : (
                          <XCircle size={13} />
                        )}
                        <strong>{run.taskName}</strong>
                        <span className="pill-tag">
                          {providerLabelById.get(run.providerId) ?? run.providerId}
                        </span>
                      </span>
                      <span className="sched-hint">{formatTime(run.scheduledAt ?? run.startedAt)}</span>
                    </div>
                    {run.error && <div className="tl-compaction-error">{run.error}</div>}
                    {run.output && (
                      <div className="sched-run-output">
                        <MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} />
                      </div>
                    )}
                    {run.status !== "running" && (
                      <div className="sched-run-footer">
                        {parentTask?.loom && onOpenLoom && (
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            onClick={() => onOpenLoom(parentTask.loom!.id)}
                          >
                            <Layers size={12} />
                            <span>查看关联脉络</span>
                          </button>
                        )}
                        {run.output && (
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            onClick={() => void handleSaveRunToSpace(run.taskName, run)}
                          >
                            <FileDown size={12} />
                            <span>存为空间文档</span>
                          </button>
                        )}
                        {run.output && loomEnabled && onDistillRunToLoom && (
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            onClick={() => onDistillRunToLoom(run.taskName, run.output)}
                          >
                            <Sparkles size={12} />
                            <span>沉淀到脉络</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <div className="card-list">
            {filteredTasks.length === 0 && !editing ? (
              <div className="ext-card" style={{ color: "var(--vl-muted)", fontSize: 13 }}>
                {tasks.length === 0
                  ? "当前项目还没有定时任务。点击右上角「新建定时任务」即可从脉络更新模板或空白表单创建。"
                  : "当前筛选条件下没有定时任务。"}
              </div>
            ) : (
              filteredTasks.map((task) => {
                const isRunning = task.lastRunStatus === "running";
                const runs = runsByTask[task.id] ?? [];
                const expanded = expandedTaskId === task.id;
                const boundLoomName = task.loom
                  ? loomNameById.get(task.loom.id) ?? "已绑定脉络"
                  : null;

                return (
                  <div className="ext-card" key={task.id}>
                    <div className="ext-card-top">
                      <div className="ext-card-title">
                        <Clock size={14} />
                        <span>{task.name}</span>
                        <span className="pill-tag" style={{ fontFamily: "var(--mono)" }}>
                          {task.cron}
                        </span>
                        <span className="pill-tag">
                          {providerLabelById.get(task.providerId) ?? task.providerId}
                          {task.modelId ? ` · ${task.modelId}` : ""}
                        </span>
                        {!task.providerId.startsWith("api:") && !task.permissions.nativeAgent && <span className="pill-tag">待授权本机引擎</span>}
                        {task.dingtalk && (
                          <span className="pill-tag">钉钉 · {task.dingtalk.profile}</span>
                        )}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        {isRunning ? (
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ height: 26, fontSize: 12 }}
                            onClick={() => void handleCancelRun(task)}
                          >
                            <Square size={11} />
                            <span>停止</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ height: 26, fontSize: 12 }}
                            onClick={() => void handleRunNow(task)}
                          >
                            <Play size={12} />
                            <span>立即运行</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="运行记录"
                          onClick={() => void handleToggleRuns(task.id)}
                        >
                          <History size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="编辑"
                          onClick={() => openEditForm(task)}
                        >
                          <Edit3 size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="删除"
                          onClick={() => void handleDelete(task)}
                        >
                          <Trash2 size={14} />
                        </button>
                        <Switch.Root
                          className="switch-root"
                          checked={task.enabled}
                          onCheckedChange={(checked) => void handleToggle(task, checked)}
                        >
                          <Switch.Thumb className="switch-thumb" />
                        </Switch.Root>
                      </div>
                    </div>

                    <div className="sched-task-prompt">{task.prompt}</div>

                    <div className="sched-task-meta">
                      <span>最近运行：{formatTime(task.lastRunAt)}</span>
                      {boundLoomName && (
                        <button
                          type="button"
                          className="pill-tag sched-loom-link"
                          title="点击跳转到该脉络查看最新沉淀"
                          onClick={() => onOpenLoom?.(task.loom?.id)}
                        >
                          <Layers size={10} /> {boundLoomName}
                          {task.permissions.loomWrites || task.dingtalk ? "（可写回）" : "（只读）"}
                        </button>
                      )}
                      {task.mindmapPath && (
                        <span className="pill-tag">
                          <GitBranch size={10} /> 脑图：{task.mindmapPath}
                        </span>
                      )}
                      {task.docPaths.length > 0 && (
                        <span className="pill-tag">
                          <FileText size={10} /> {task.docPaths.length} 份项目文档
                        </span>
                      )}
                      {task.externalPaths.length > 0 && (
                        <span className="pill-tag">
                          <FolderPlus size={10} /> {task.externalPaths.length} 项外部路径
                        </span>
                      )}
                    </div>

                    {expanded && (
                      <div className="sched-runs">
                        {runs.length === 0 ? (
                          <div className="sched-hint">暂无运行记录，可点击「立即运行」实测一次。</div>
                        ) : (
                          runs.map((run) => (
                            <div className="sched-run-row" key={run.id}>
                              <div className="sched-run-head">
                                <span className="sched-run-status" data-status={run.status}>
                                  {run.status === "running" ? (
                                    <Loader2 size={12} className="spin" />
                                  ) : run.status === "succeeded" ? (
                                    <CheckCircle2 size={12} />
                                  ) : (
                                    <XCircle size={12} />
                                  )}
                                  <span>
                                    {run.status === "running"
                                      ? "运行中"
                                      : run.status === "succeeded"
                                        ? "已完成"
                                        : "失败"}
                                  </span>
                                </span>
                                <span className="sched-hint">
                                  {formatTime(run.scheduledAt ?? run.startedAt)}
                                </span>
                              </div>
                              {run.error && <div className="tl-compaction-error">{run.error}</div>}
                              {run.output && (
                                <div className="sched-run-output">
                                  <MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} />
                                </div>
                              )}
                              {run.status !== "running" && (
                                <div className="sched-run-footer">
                                  {task.loom && onOpenLoom && (
                                    <button
                                      type="button"
                                      className="btn-ghost mm-tool-btn"
                                      onClick={() => onOpenLoom(task.loom!.id)}
                                    >
                                      <Layers size={12} />
                                      <span>查看更新的脉络</span>
                                    </button>
                                  )}
                                  {run.output && (
                                    <button
                                      type="button"
                                      className="btn-ghost mm-tool-btn"
                                      onClick={() => void handleSaveRunToSpace(task.name, run)}
                                    >
                                      <FileDown size={12} />
                                      <span>存为空间文档</span>
                                    </button>
                                  )}
                                  {run.output && loomEnabled && onDistillRunToLoom && (
                                    <button
                                      type="button"
                                      className="btn-ghost mm-tool-btn"
                                      onClick={() => onDistillRunToLoom(task.name, run.output)}
                                    >
                                      <Sparkles size={12} />
                                      <span>沉淀到脉络</span>
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
