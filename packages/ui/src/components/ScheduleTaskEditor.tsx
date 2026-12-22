import type React from "react";
import { MAX_SCHEDULED_CALENDARS, scheduledCalendarOptions } from "@veloom/shared/ScheduledCalendars.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ChevronDown, FolderOpen, FolderPlus, ShieldCheck, X } from "lucide-react";
import type {
  FileEntry,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskPermissions,
  ScheduledTaskRecord,
} from "../../../shared/src/Types.js";
import { isMindMapFileName } from "../../../shared/src/AttachmentTypes.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { ScheduleTiming } from "./ScheduleTiming.js";

const PERMISSIONS = [
  {
    key: "projectWrites",
    label: "写入项目内文件",
    desc: "允许在当前工作区创建或修改文档、表格与代码文件",
    summary: "写入项目文件",
  },
  {
    key: "commands",
    label: "运行本机 Shell 命令",
    desc: "以本机账号执行终端命令，可访问本机文件与网络",
    summary: "运行 Shell 命令",
  },
  {
    key: "externalMcp",
    label: "调用外部 MCP 工具",
    desc: "首次请在前台点击「立即运行」确认只读工具信任，此后后台定时触发即可静默复用；写入操作每次仍需前台确认",
    summary: "调用外部 MCP",
  },
  {
    key: "webSearch",
    label: "允许联网搜索公开资料",
    desc: "默认关闭且不继承前台会话授权；若需使用搜索类 MCP 工具，请同时开启「调用外部 MCP 工具」",
    summary: "允许联网搜索",
  },
] as const;

const TEMPLATES: Array<{
  id: string;
  label: string;
  name: string;
  cron: string;
  prompt: string;
  projectWrites?: boolean;
}> = [
  {
    id: "morning_brief",
    label: "晨间简报",
    name: "工作日晨间简报",
    cron: "50 8 * * 1-5",
    prompt:
      "结合本空间可读取的资料、所附日历（如有）与最新邮件/文档变更，生成一份 1 分钟可读完的《晨间行动简报》：列出今日最重要 3 件事、即将召开的会议与待回复事项，并给出建议处理顺序。",
  },
  {
    id: "pre_meeting",
    label: "会前背景简报",
    name: "工作日会前背景简报",
    cron: "30 9 * * 1-5",
    prompt:
      "检查所附日历中的今日会议（未附日历时说明缺少资料），结合已授权的参考资料中的人物、历史决议与关联文档，为每场重要会议准备 3-5 条会前背景摘要、未决问题与建议确认口径。",
  },
  {
    id: "evening_recap",
    label: "晚间收口复盘",
    name: "每日晚间收口复盘",
    cron: "0 18 * * 1-5",
    prompt:
      "梳理今日项目空间内变动的文档、邮件与对话进展，提炼已完成事项、新达成的决议、遗留卡点以及明日优先跟进清单。",
  },
  {
    id: "weekly_report_docx",
    label: "周五周报成稿",
    name: "周五周报自动成稿",
    cron: "0 16 * * 5",
    prompt:
      "汇总本周空间内的项目进展、关键成果、下周计划与待协调风险，整理出结构化周报，并调用 veloom_generate_docx 将正式周报 Word 文档保存到 reports/本周工作周报.docx。",
    projectWrites: true,
  },
  {
    id: "mindmap",
    label: "按脑图执行",
    name: "按脑图定时执行",
    cron: "0 9 * * 1-5",
    prompt:
      "严格按照所附思维导图的分支顺序逐步检查与执行任务；每步记录发现的问题、完成结果与需要人工确认的事项，最后汇总成清晰的行动报告。",
  },
];

function isMindMap(entry: FileEntry) {
  return isMindMapFileName(entry.name);
}

interface EditorProps {
  project: ProjectRecord;
  task?: ScheduledTaskRecord;
  providers: ProviderInfo[];
  defaultProviderId?: ProviderId | null;
  backgroundProviderId?: ProviderId | null;
  backgroundModelId?: string | null;
  defaultModelId?: string | null;
  defaultThoughtLevel?: string | null;
  onCancel: () => void;
  onSaved: (saved: ScheduledTaskRecord, opts?: { auto?: boolean }) => void;
  hidden: boolean;
}

export function ScheduleTaskEditor(props: EditorProps) {
  const { task, hidden } = props;
  if (!task?.retiredReason) return <ActiveTaskEditor {...props} />;
  return (
    <div className="schedule-form" hidden={hidden}>
      <div className="schedule-form-scroll">
        <p className="schedule-feedback" role="status">
          {task.retiredReason}。可查看历史记录或删除此任务。
        </p>
        <label className="vl-sched-stack-row">
          <span className="vl-sched-stack-label">原任务指令（只读）</span>
          <textarea className="vl-sched-flush-textarea" rows={6} value={task.prompt} readOnly />
        </label>
      </div>
    </div>
  );
}

function ActiveTaskEditor({
  project,
  task,
  providers,
  defaultProviderId,
  backgroundProviderId,
  backgroundModelId,
  defaultModelId,
  defaultThoughtLevel,
  onCancel,
  onSaved,
  hidden,
}: EditorProps) {
  const preferredProviderId = backgroundProviderId || defaultProviderId;
  const defaultReady =
    providers.find((item) => item.id === preferredProviderId && item.ready) ??
    providers.find((item) => item.id === defaultProviderId && item.ready) ??
    providers.find((item) => item.ready);
  const initialProviderId: ProviderId = task?.providerId ?? defaultReady?.id ?? "antigravity";
  const initialModelId = task
    ? (task.modelId ?? "")
    : backgroundProviderId && initialProviderId === backgroundProviderId && backgroundModelId
      ? backgroundModelId
      : initialProviderId === defaultProviderId
        ? (defaultModelId ?? "")
        : "";
  const [name, setName] = useState(task?.name ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [cron, setCron] = useState(task?.cron ?? "0 9 * * 1-5");
  const [validCron, setValidCron] = useState<string | null>(null);
  const [timingVersion, setTimingVersion] = useState(0);
  const [providerId, setProviderId] = useState<ProviderId>(initialProviderId);
  const [modelId, setModelId] = useState(initialModelId);
  const [thoughtLevel, setThoughtLevel] = useState(
    task
      ? (task.thoughtLevel ?? "")
      : initialProviderId === defaultProviderId
        ? (defaultThoughtLevel ?? "")
        : ""
  );
  const engineChosen = useRef(false);
  const [config, setConfig] = useState<ProviderConfigState | null>(null);
  const availableThoughtLevels = thoughtLevelsForModel(config, modelId);
  const hasSelectedLevel = availableThoughtLevels.some((option) => option.value === thoughtLevel);
  const [showModelOptions, setShowModelOptions] = useState(
    Boolean(task?.modelId || task?.thoughtLevel || initialModelId)
  );
  const [permissions, setPermissions] = useState<Partial<ScheduledTaskPermissions>>(task?.permissions ?? {});
  const projectWritesOverridden = useRef(false);
  const [calendars, setCalendars] = useState<ReturnType<typeof scheduledCalendarOptions>>([]);
  const calendarSources = permissions.calendarSources ?? [];
  const availableCount = calendarSources.filter((source) =>
    calendars.some((c) => c.source === source)
  ).length;
  const unavailableCount = calendarSources.length - availableCount;
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [mindmapPath, setMindmapPath] = useState(task?.mindmapPath ?? "");
  const [docPaths, setDocPaths] = useState<string[]>(task?.docPaths ?? []);
  const [externalPaths, setExternalPaths] = useState<string[]>(task?.externalPaths ?? []);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const mounted = useRef(true);
  const nativeAuthRef = useRef<HTMLDivElement>(null);
  const native = !providerId.startsWith("api:");
  const mindmaps = files.filter(isMindMap);
  const documents = files.filter((item) => !isMindMap(item));
  const attachments =
    docPaths.length + externalPaths.length + Number(Boolean(mindmapPath)) + calendarSources.length;
  const provider = providers.find((item) => item.id === providerId);
  const providerLabel = provider?.label ?? providerId;
  const needsNative = native && !permissions.nativeAgent && (task?.enabled ?? true);

  const extraGrants = PERMISSIONS.filter((item) => permissions[item.key]).map((item) => item.summary);
  const grantLabels: string[] = [...extraGrants];
  if (native && permissions.nativeAgent) grantLabels.unshift("本机引擎后台运行");
  if (externalPaths.length) grantLabels.push(`读取 ${externalPaths.length} 项外部资料`);

  if (availableCount) grantLabels.push(`读取 ${availableCount} 个工作日历`);
  if (unavailableCount) grantLabels.push(`${unavailableCount} 个日历不可用`);

  const contextSummaryParts: string[] = [];
  if (attachments > 0) contextSummaryParts.push(`${attachments} 项资料`);
  const contextSummary = contextSummaryParts.length > 0 ? contextSummaryParts.join(" · ") : "未配置";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (hidden) return;
    let active = true;
    void window.veloom.files
      .listProjectFiles(project.path)
      .then((items) => {
        if (active) setFiles(items.filter((item) => !item.isDirectory));
      })
      .catch((reason) => {
        if (active) setError(`无法加载项目资料 · ${String(reason)}`);
      });
    return () => {
      active = false;
    };
  }, [hidden, project.path]);
  useEffect(() => {
    if (hidden) return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const { options } = await window.veloom.loom2.core.overview();
        if (request === revision) setCalendars(scheduledCalendarOptions(options, project.id));
      } catch {
        if (request === revision) setCalendars([]);
      }
    };
    void refresh();
    const off = window.veloom.loom2.onUpdated(refresh);
    return () => {
      revision++;
      off();
    };
  }, [hidden, project.id]);
  useEffect(() => {
    let active = true;
    setConfig(null);
    if (showModelOptions && !hidden && provider?.ready) {
      void window.veloom.providers
        .getConfig(providerId, null, project.id)
        .then((result) => {
          if (active) setConfig(result);
        })
        .catch(() => {
          if (active) setConfig(null);
        });
    }
    return () => {
      active = false;
    };
  }, [hidden, project.id, provider?.ready, providerId, showModelOptions]);

  function applyTemplate(template: (typeof TEMPLATES)[number]) {
    setActiveTemplateId(template.id);
    setName(template.name);
    setPrompt(template.prompt);
    setCron(template.cron);
    setTimingVersion((previous) => previous + 1);
    if (template.id === "mindmap" && mindmaps[0]) setMindmapPath(mindmaps[0].relativePath);
    if (!projectWritesOverridden.current) {
      setPermissions((previous) => ({ ...previous, projectWrites: template.projectWrites === true }));
    }
  }

  const buildTaskInput = useCallback(
    (): ScheduledTaskInput => ({
      id: task?.id,
      projectId: project.id,
      name: name.trim(),
      prompt: prompt.trim(),
      cron: cron.trim(),
      enabled: task?.enabled ?? true,
      providerId,
      modelId: modelId || null,
      thoughtLevel: thoughtLevel || null,
      permissions: {
        ...permissions,
        nativeAgent: native && Boolean(permissions.nativeAgent),
        loomWrites: false,
      },
      mindmapPath: mindmapPath || null,
      docPaths,
      externalPaths,
    }),
    [
      task,
      project.id,
      name,
      prompt,
      cron,
      providerId,
      modelId,
      thoughtLevel,
      permissions,
      native,
      mindmapPath,
      docPaths,
      externalPaths,
    ]
  );

  const canSave = Boolean(
    name.trim() && prompt.trim() && validCron === cron && !needsNative && task?.lastRunStatus !== "running"
  );

  const blockReason = !name.trim()
    ? "请先填写任务名称"
    : !prompt.trim()
      ? "请先填写任务指令"
      : validCron !== cron
        ? "正在校验或请修正运行时间"
        : "";

  const formSignature = useMemo(() => JSON.stringify(buildTaskInput()), [buildTaskInput]);
  const lastSavedSigRef = useRef(task ? formSignature : null);
  const existingDirty = Boolean(
    task && lastSavedSigRef.current !== null && formSignature !== lastSavedSigRef.current
  );

  const persistExistingTask = useCallback(async () => {
    if (!task || !canSave) return;
    const input = buildTaskInput();
    const sig = JSON.stringify(input);
    if (sig === lastSavedSigRef.current) return;
    const saved = await window.veloom.schedules.upsert(input);
    lastSavedSigRef.current = sig;
    if (mounted.current) {
      setError("");
      onSaved(saved, { auto: true });
    }
  }, [task, canSave, buildTaskInput, onSaved]);

  const { saving: autoSaving, flushNow: flushExistingSave } = useDebouncedAutoSave({
    dirty: existingDirty,
    changeKey: formSignature,
    enabled: Boolean(task && canSave),
    delayMs: 650,
    onSave: persistExistingTask,
    onError: (reason) => {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    },
  });

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (task) {
      await flushExistingSave();
      return;
    }
    if (savePending.current || !canSave) return;
    savePending.current = true;
    setSaving(true);
    setError("");
    try {
      const saved = await window.veloom.schedules.upsert(buildTaskInput());
      onSaved(saved);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      savePending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function pickExternal() {
    try {
      const picked = await window.veloom.files.pickExternalPaths();
      if (mounted.current) setExternalPaths((previous) => Array.from(new Set([...previous, ...picked])));
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return (
    <form className="schedule-form" onSubmit={(event) => void save(event)} hidden={hidden}>
      <div className="schedule-form-scroll">
        {/* Quick Templates Strip (New Task Only) */}
        {!task && (
          <section className="vl-sched-section" aria-label="常用模板">
            <header className="vl-sched-section-head">
              <h3>快速模板</h3>
            </header>
            <div className="vl-sched-templates">
              {TEMPLATES.map((template) => (
                <button
                  type="button"
                  key={template.id}
                  className={`vl-sched-tpl-pill${activeTemplateId === template.id ? " is-active" : ""}`}
                  onClick={() => applyTemplate(template)}
                >
                  {template.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Section 1: Task Content & Workspace */}
        <section className="vl-sched-section" aria-label="任务内容">
          <header className="vl-sched-section-head">
            <h3>任务内容</h3>
          </header>
          <div className="vl-sched-group">
            <label className="vl-sched-stack-row">
              <span className="vl-sched-stack-label">任务名称</span>
              <input
                className="vl-sched-flush-input"
                required
                autoFocus={!hidden && !task}
                value={name}
                placeholder="例如：工作日晨间简报"
                onChange={(event) => {
                  setActiveTemplateId(null);
                  setName(event.target.value);
                }}
              />
            </label>
            <label className="vl-sched-stack-row">
              <span className="vl-sched-stack-label">任务指令</span>
              <textarea
                className="vl-sched-flush-textarea"
                required
                rows={4}
                value={prompt}
                placeholder="说明定时执行的具体内容、参考来源与期望输出形式…"
                onChange={(event) => {
                  setActiveTemplateId(null);
                  setPrompt(event.target.value);
                }}
              />
            </label>
            <div className="vl-sched-row vl-sched-location-row">
              <span className="vl-sched-row-k">
                <FolderOpen size={14} className="vl-sched-row-ico" />
                <span>执行位置</span>
              </span>
              <span className="vl-sched-path" title={project.path}>
                <strong>{project.name}</strong>
                <small>{project.path}</small>
              </span>
            </div>
          </div>
        </section>

        {/* Section 2: Schedule Timing */}
        <ScheduleTiming key={timingVersion} cron={cron} onChange={setCron} onValidityChange={setValidCron} />

        {/* Section 3: Engine & Authorization (Always Visible) */}
        <section className="vl-sched-section" aria-label="执行引擎与授权">
          <header className="vl-sched-section-head">
            <h3>执行引擎与授权</h3>
            <span className="vl-sched-section-meta">{native ? "本机引擎" : "直连 API"}</span>
          </header>
          <div className="vl-sched-group">
            <label className="vl-sched-row">
              <span className="vl-sched-row-k">执行引擎</span>
              <select
                className="vl-sched-inline-select"
                value={providerId}
                onChange={(event) => {
                  engineChosen.current = true;
                  setProviderId(event.target.value as ProviderId);
                  setModelId("");
                  setThoughtLevel("");
                  setPermissions((previous) => ({ ...previous, nativeAgent: false }));
                }}
              >
                {!provider && (
                  <option value={providerId} disabled>
                    {providerId}（未就绪）
                  </option>
                )}
                {providers
                  .filter((item) => !item.hidden || item.id === providerId)
                  .map((item) => (
                    <option key={item.id} value={item.id} disabled={!item.ready}>
                      {item.label}
                      {item.credentialsUnavailable ? "（待补密钥）" : item.ready ? "" : "（未就绪）"}
                    </option>
                  ))}
              </select>
            </label>

            <details
              className="vl-sched-inner-disclosure"
              open={showModelOptions}
              onToggle={(event) => setShowModelOptions(event.currentTarget.open)}
            >
              <summary className="vl-sched-disclosure-sum">
                <span>模型与思考强度</span>
                <small>{modelId ? modelId : "引擎默认"}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">指定模型</span>
                  <select
                    className="vl-sched-inline-select"
                    value={modelId}
                    disabled={!config?.models.length}
                    onChange={(event) => {
                      const nextModelId = event.target.value;
                      engineChosen.current = true;
                      setModelId(nextModelId);
                      if (thoughtLevel) {
                        const nextLevels = thoughtLevelsForModel(config, nextModelId);
                        if (!nextLevels.some((option) => option.value === thoughtLevel)) {
                          setThoughtLevel("");
                        }
                      }
                    }}
                  >
                    <option value="">使用引擎默认模型</option>
                    {modelId && !config?.models.some((item) => item.value === modelId) && (
                      <option value={modelId}>{modelId}</option>
                    )}
                    {config?.models.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">思考强度</span>
                  <select
                    className="vl-sched-inline-select"
                    value={config?.thoughtLevelsByModel && !hasSelectedLevel ? "" : thoughtLevel}
                    disabled={!availableThoughtLevels.length}
                    onChange={(event) => {
                      engineChosen.current = true;
                      setThoughtLevel(event.target.value);
                    }}
                  >
                    <option value="">默认思考强度</option>
                    {thoughtLevel && !config?.thoughtLevelsByModel && !hasSelectedLevel && (
                      <option value={thoughtLevel}>{thoughtLevel}</option>
                    )}
                    {availableThoughtLevels.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </details>

            {native && (
              <div
                ref={nativeAuthRef}
                className={`vl-sched-switch-row${needsNative ? " is-required-warn" : ""}`}
              >
                <div className="vl-sched-switch-copy">
                  <div className="vl-sched-switch-title">
                    <span
                      className={`vl-dot ${permissions.nativeAgent ? "is-green" : "is-amber"}`}
                      aria-hidden="true"
                    />
                    <span>允许后台运行本机引擎</span>
                    {needsNative && <span className="vl-sched-req-tag">必选</span>}
                  </div>
                  <p>允许「{providerLabel}」按定时计划在后台自动启动，并使用当前系统账号权限执行。</p>
                </div>
                <Switch.Root
                  className="vl-switch"
                  checked={Boolean(permissions.nativeAgent)}
                  aria-label="允许后台运行本机引擎"
                  onCheckedChange={(checked) => setPermissions({ ...permissions, nativeAgent: checked })}
                >
                  <Switch.Thumb className="vl-switch-thumb" />
                </Switch.Root>
              </div>
            )}

            <details className="vl-sched-inner-disclosure" open={extraGrants.length > 0 || undefined}>
              <summary className="vl-sched-disclosure-sum">
                <span>额外操作权限</span>
                <small>{extraGrants.length > 0 ? `已开 ${extraGrants.length} 项` : "未开启"}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                {PERMISSIONS.map(({ key, label, desc }) => {
                  return (
                    <div key={key} className="vl-sched-switch-row">
                      <div className="vl-sched-switch-copy">
                        <div className="vl-sched-switch-title">{label}</div>
                        <p>{desc}</p>
                      </div>
                      <Switch.Root
                        className="vl-switch"
                        checked={Boolean(permissions[key])}
                        aria-label={label}
                        onCheckedChange={(checked) => {
                          if (key === "projectWrites") projectWritesOverridden.current = true;
                          setPermissions({ ...permissions, [key]: checked });
                        }}
                      >
                        <Switch.Thumb className="vl-switch-thumb" />
                      </Switch.Root>
                    </div>
                  );
                })}
              </div>
            </details>
          </div>
        </section>

        {/* Section 4: Attached References (Collapsible Optional) */}
        <section className="vl-sched-section" aria-label="参考资料">
          <div className="vl-sched-group">
            <details className="vl-sched-inner-disclosure" open={attachments > 0 || undefined}>
              <summary className="vl-sched-disclosure-sum is-top-level">
                <span>参考资料（可选）</span>
                <small>{contextSummary}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">工作日历</span>
                  <select
                    className="vl-sched-inline-select"
                    value=""
                    disabled={!calendars.length || calendarSources.length >= MAX_SCHEDULED_CALENDARS}
                    onChange={(event) => {
                      const source = event.target.value;
                      if (source)
                        setPermissions({ ...permissions, calendarSources: [...calendarSources, source] });
                    }}
                  >
                    <option value="">
                      {!calendars.length
                        ? "暂无可用日历"
                        : availableCount === calendars.length
                          ? "已全部添加"
                          : "添加日历…"}
                    </option>
                    {calendars
                      .filter((item) => !calendarSources.includes(item.source))
                      .map((item) => (
                        <option key={item.source} value={item.source}>
                          {item.label}
                        </option>
                      ))}
                  </select>
                </label>
                <div className="vl-sched-switch-row">
                  <div className="vl-sched-switch-copy">
                    <p>
                      在「Loomi →
                      视野」允许整理工作日历详情后可选。仅将所选日历的近期标题、时间和地点交给任务引擎。
                    </p>
                  </div>
                </div>
                {calendarSources.length > 0 && (
                  <div className="vl-sched-tags-row">
                    <PathList
                      paths={calendarSources}
                      labelFor={(source) =>
                        calendars.find((item) => item.source === source)?.label ?? "不可用的日历"
                      }
                      onRemove={(source) =>
                        setPermissions({
                          ...permissions,
                          calendarSources: calendarSources.filter((s) => s !== source),
                        })
                      }
                    />
                  </div>
                )}

                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">思维导图</span>
                  <select
                    className="vl-sched-inline-select"
                    value={mindmapPath}
                    onChange={(event) => setMindmapPath(event.target.value)}
                  >
                    <option value="">不附带</option>
                    {mindmapPath && !mindmaps.some((item) => item.relativePath === mindmapPath) && (
                      <option value={mindmapPath}>{mindmapPath}</option>
                    )}
                    {mindmaps.map((item) => (
                      <option key={item.relativePath} value={item.relativePath}>
                        {item.relativePath}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">项目内文档</span>
                  <select
                    className="vl-sched-inline-select"
                    value=""
                    onChange={(event) => {
                      if (event.target.value) setDocPaths([...docPaths, event.target.value]);
                    }}
                  >
                    <option value="">{documents.length ? "添加文档…" : "暂无可选文档"}</option>
                    {documents
                      .filter((item) => !docPaths.includes(item.relativePath))
                      .map((item) => (
                        <option key={item.relativePath} value={item.relativePath}>
                          {item.relativePath}
                        </option>
                      ))}
                  </select>
                </label>

                {docPaths.length > 0 && (
                  <div className="vl-sched-tags-row">
                    <PathList
                      paths={docPaths}
                      onRemove={(path) => setDocPaths(docPaths.filter((item) => item !== path))}
                    />
                  </div>
                )}

                <div className="vl-sched-row">
                  <span className="vl-sched-row-k">外部参考资料</span>
                  <button type="button" className="vl-modal-text-btn" onClick={() => void pickExternal()}>
                    <FolderPlus size={13} />
                    <span>选择文件或目录</span>
                  </button>
                </div>

                {externalPaths.length > 0 && (
                  <div className="vl-sched-tags-row">
                    <PathList
                      paths={externalPaths}
                      onRemove={(path) => setExternalPaths(externalPaths.filter((item) => item !== path))}
                    />
                  </div>
                )}
              </div>
            </details>
          </div>
        </section>
      </div>

      <footer className="schedule-editor-footer">
        {needsNative && (
          <div className="vl-sched-auth-banner" role="status">
            <span className="vl-sched-auth-copy">
              <span className="vl-dot is-amber" aria-hidden="true" />
              <span>使用本机引擎「{providerLabel}」前需授权后台运行</span>
            </span>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => setPermissions((previous) => ({ ...previous, nativeAgent: true }))}
            >
              立即授权
            </button>
          </div>
        )}

        {error && (
          <p className="schedule-error" role="alert">
            {error}
          </p>
        )}
        {task?.lastRunStatus === "running" && (
          <p className="schedule-feedback">本次运行结束后即可保存修改。</p>
        )}

        <div className="schedule-footer-actions">
          <div className="vl-sched-footer-meta">
            {!needsNative && (
              <button
                type="button"
                className="vl-sched-perm-trigger"
                title={grantLabels.join("、") || "仅可读取当前项目"}
                onClick={() => nativeAuthRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })}
              >
                <ShieldCheck size={13} className="vl-sched-perm-ico" />
                <span className="vl-sched-perm-text">{grantLabels.join("、") || "仅可读取当前项目"}</span>
              </button>
            )}
            {task ? (
              <span className="vl-sched-block-hint">
                {autoSaving ? "保存中…" : existingDirty ? "待自动保存…" : "修改已自动保存"}
              </span>
            ) : (
              !needsNative && blockReason && <span className="vl-sched-block-hint">{blockReason}</span>
            )}
          </div>

          <div className="schedule-footer-btns">
            {task ? (
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                disabled={existingDirty && !canSave}
                onClick={async () => {
                  if (await flushExistingSave()) onCancel();
                }}
              >
                完成
              </button>
            ) : (
              <>
                <button type="button" className="vl-modal-pill-btn" disabled={saving} onClick={onCancel}>
                  取消
                </button>
                <button
                  type="submit"
                  className="vl-modal-pill-btn is-primary"
                  disabled={saving || !canSave}
                  title={
                    needsNative ? "请先点击上方「立即授权」允许本机引擎后台运行" : blockReason || undefined
                  }
                >
                  {saving ? "保存中…" : "创建任务"}
                </button>
              </>
            )}
          </div>
        </div>
      </footer>
    </form>
  );
}

function PathList({
  paths,
  onRemove,
  labelFor = (path) => path,
}: {
  paths: string[];
  onRemove: (path: string) => void;
  labelFor?: (path: string) => string;
}) {
  return (
    <div className="sched-ext-list">
      {paths.map((path) => (
        <span className="sched-ext-tag" key={path}>
          <span title={labelFor(path)}>{labelFor(path)}</span>
          <button
            type="button"
            title={`移除 ${labelFor(path)}`}
            aria-label={`移除 ${labelFor(path)}`}
            onClick={() => onRemove(path)}
          >
            <X size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}
