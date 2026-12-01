import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  CheckCircle2,
  Clock,
  Edit3,
  FileText,
  FolderPlus,
  GitBranch,
  History,
  Loader2,
  Play,
  Plus,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  FileEntry,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
} from "../../../shared/src/types.js";
import { MarkdownView } from "./MarkdownView.js";
import type { ScheduleSidebarView } from "./SchedulesSidebar.js";

interface Props {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  activeView: ScheduleSidebarView;
  selectedTaskId: string | null;
  createSignal: number;
  latestRunUpdate: { taskId: string; run: ScheduledTaskRunRecord } | null;
  onTasksChange?: (tasks: ScheduledTaskRecord[]) => void;
  onClearSelection?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
}

const CRON_PRESETS = [
  { label: "每天 09:00", cron: "0 9 * * *" },
  { label: "工作日 09:00", cron: "0 9 * * 1-5" },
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
  activeView,
  selectedTaskId,
  createSignal,
  latestRunUpdate,
  onTasksChange,
  onClearSelection,
  onOpenLocalFile,
}: Props) {
  const [tasks, setTasks] = useState<ScheduledTaskRecord[]>([]);
  const [projectFiles, setProjectFiles] = useState<FileEntry[]>([]);
  const [projectRuns, setProjectRuns] = useState<Array<ScheduledTaskRunRecord & { taskName: string }>>([]);
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);

  // Form state
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [providerId, setProviderId] = useState<ProviderId>("antigravity");
  const [prompt, setPrompt] = useState("");
  const [mindmapPath, setMindmapPath] = useState<string>("");
  const [docPaths, setDocPaths] = useState<string[]>([]);
  const [externalPaths, setExternalPaths] = useState<string[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  // Run history
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [runsByTask, setRunsByTask] = useState<Record<string, ScheduledTaskRunRecord[]>>({});
  const [runningFeedback, setRunningFeedback] = useState<string | null>(null);

  const readyProviders = useMemo(() => providers.filter((p) => p.ready), [providers]);
  const mindmapFiles = useMemo(() => projectFiles.filter(isMindMapEntry), [projectFiles]);
  const docFiles = useMemo(() => projectFiles.filter((f) => !isMindMapEntry(f)), [projectFiles]);

  const loadData = useCallback(async () => {
    if (!project) {
      setTasks([]);
      setProjectFiles([]);
      setProjectRuns([]);
      onTasksChange?.([]);
      return;
    }
    const [taskList, files, runs] = await Promise.all([
      window.veloom.schedules.list(project.id),
      window.veloom.files.listProjectFiles(project.path),
      window.veloom.schedules.listProjectRuns(project.id),
    ]);
    setTasks(taskList);
    setProjectFiles(files);
    setProjectRuns(runs);
    onTasksChange?.(taskList);
  }, [project, onTasksChange]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (createSignal > 0 && project) {
      setEditingId(undefined);
      setName("");
      setCron("0 9 * * 1-5");
      setProviderId(readyProviders[0]?.id ?? "antigravity");
      setPrompt("");
      setMindmapPath("");
      setDocPaths([]);
      setExternalPaths([]);
      setFormError(null);
      setEditing(true);
    }
  }, [createSignal]);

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

  function openNewForm() {
    setEditingId(undefined);
    setName("");
    setCron("0 9 * * 1-5");
    setProviderId(readyProviders[0]?.id ?? "antigravity");
    setPrompt("");
    setMindmapPath("");
    setDocPaths([]);
    setExternalPaths([]);
    setFormError(null);
    setEditing(true);
  }

  function openEditForm(task: ScheduledTaskRecord) {
    setEditingId(task.id);
    setName(task.name);
    setCron(task.cron);
    setProviderId(task.providerId);
    setPrompt(task.prompt);
    setMindmapPath(task.mindmapPath ?? "");
    setDocPaths(task.docPaths ?? []);
    setExternalPaths(task.externalPaths ?? []);
    setFormError(null);
    setEditing(true);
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
        enabled: true,
        providerId,
        prompt: prompt.trim(),
        mindmapPath: mindmapPath || null,
        docPaths,
        externalPaths,
      };
      await window.veloom.schedules.upsert(payload);
      setEditing(false);
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggle(task: ScheduledTaskRecord, enabled: boolean) {
    const updated = await window.veloom.schedules.toggle(task.id, enabled);
    setTasks((prev) => {
      const next = prev.map((t) => (t.id === updated.id ? updated : t));
      onTasksChange?.(next);
      return next;
    });
  }

  async function handleDelete(taskId: string) {
    await window.veloom.schedules.delete(taskId);
    setTasks((prev) => {
      const next = prev.filter((t) => t.id !== taskId);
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
    setDocPaths((prev) => (prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]));
  }

  if (!project) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 48 }}>
            <span className="empty-badge">极简定时任务</span>
            <h2>请先在左侧打开一个本地项目</h2>
            <p>定时任务归属于具体本地项目，支持按 Cron 自动唤醒指定 ACP 引擎，并按需附带脑图、项目文档或外部文件。</p>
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
    return base;
  }, [tasks, activeView, selectedTaskId]);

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

  return (
    <div className="ext-page">
      <div className="ext-container">
        <div className="sched-header">
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h2 className="sched-title">{viewTitle}</h2>
              {selectedTaskId && activeView !== "history" && onClearSelection && (
                <button type="button" className="btn-ghost mm-tool-btn" onClick={onClearSelection}>
                  查看全部
                </button>
              )}
            </div>
            <p className="sched-subtitle">
              项目「{project.name}」 · 只需设置时间、引擎与指令；思维导图、项目文档与外部文件均为可选增量挂载。
            </p>
          </div>
          {!editing && (
            <button type="button" className="btn-primary" onClick={openNewForm}>
              <Plus size={14} />
              新建定时任务
            </button>
          )}
        </div>

        {runningFeedback && <div className="error-banner">{runningFeedback}</div>}

        {editing && (
          <div className="ext-card sched-form">
            <div className="ext-card-top">
              <div className="ext-card-title">{editingId ? "编辑定时任务" : "新建定时任务"}</div>
              <button type="button" className="icon-btn-sm" onClick={() => setEditing(false)}>
                <X size={14} />
              </button>
            </div>

            <div className="form-grid">
              <div className="sched-field">
                <label className="sched-label">任务名称（必填）</label>
                <input
                  className="text-input"
                  placeholder="例如：每日晨会纪要整理"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div className="sched-field">
                <label className="sched-label">执行引擎（必填）</label>
                <select
                  className="text-input"
                  value={providerId}
                  onChange={(e) => setProviderId(e.target.value as ProviderId)}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.ready}>
                      {p.label} {p.ready ? "" : "（未安装）"}
                    </option>
                  ))}
                </select>
              </div>
            </div>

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
            </div>

            <div className="sched-field">
              <label className="sched-label">任务指令（必填）</label>
              <textarea
                className="sched-textarea"
                rows={4}
                placeholder="用自然语言告诉 AI 到点要完成什么任务、输出到哪里…"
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
                  <span className="sched-hint">当前项目还没有 `.mindmap.json` 文件，可在右侧文件栏点击 + 新建。</span>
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
                    <FolderPlus size={12} /> 附带项目外文件 / 目录（自动通过 ACP 授权目录传入）
                  </label>
                  <button type="button" className="btn-ghost" style={{ height: 26, fontSize: 12 }} onClick={() => void handlePickExternal()}>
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
            {projectRuns.length === 0 ? (
              <div className="ext-card" style={{ color: "var(--vl-muted)", fontSize: 13 }}>
                暂无运行记录。你可以任选一条定时任务点击「立即运行」进行测试。
              </div>
            ) : (
              projectRuns.map((run) => (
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
                      <span className="pill-tag">{run.providerId}</span>
                    </span>
                    <span className="sched-hint">{formatTime(run.startedAt)}</span>
                  </div>
                  {run.error && <div className="tl-compaction-error">{run.error}</div>}
                  {run.output && (
                    <div className="sched-run-output">
                      <MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="card-list">
            {filteredTasks.length === 0 && !editing ? (
              <div className="ext-card" style={{ color: "var(--vl-muted)", fontSize: 13 }}>
                {tasks.length === 0
                  ? "当前项目还没有定时任务。点击左上角或右上角「新建定时任务」即可创建；思维导图、项目文档或外部目录均为可选增量挂载。"
                  : "当前筛选条件下没有定时任务。"}
              </div>
            ) : (
              filteredTasks.map((task) => {
                const isRunning = task.lastRunStatus === "running";
                const runs = runsByTask[task.id] ?? [];
                const expanded = expandedTaskId === task.id;

                return (
                  <div className="ext-card" key={task.id}>
                    <div className="ext-card-top">
                      <div className="ext-card-title">
                        <Clock size={14} />
                        <span>{task.name}</span>
                        <span className="pill-tag" style={{ fontFamily: "var(--mono)" }}>
                          {task.cron}
                        </span>
                        <span className="pill-tag">{task.providerId}</span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ height: 26, fontSize: 12 }}
                          disabled={isRunning}
                          onClick={() => void handleRunNow(task)}
                        >
                          {isRunning ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                          <span>{isRunning ? "执行中…" : "立即运行"}</span>
                        </button>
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
                          onClick={() => void handleDelete(task.id)}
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
                                <span className="sched-hint">{formatTime(run.startedAt)}</span>
                              </div>
                              {run.error && <div className="tl-compaction-error">{run.error}</div>}
                              {run.output && (
                                <div className="sched-run-output">
                                  <MarkdownView content={run.output} onOpenLocalFile={onOpenLocalFile} />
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
  );
}
