import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ChevronDown, FolderOpen, FolderPlus, Layers, ShieldCheck, X } from "lucide-react";
import type {
  FileEntry, LoomProfile, ProjectRecord, ProviderConfigState, ProviderId, ProviderInfo,
  ScheduledTaskInput, ScheduledTaskPermissions, ScheduledTaskRecord,
} from "../../../shared/src/Types.js";
import { isMindMapFileName } from "../../../shared/src/AttachmentTypes.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { ScheduleTiming } from "./ScheduleTiming.js";
import "./ScheduleTaskEditor.css";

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
    desc: "只读工具首次确认后信任，写入类操作每次仍需确认",
    summary: "调用外部 MCP",
  },
  {
    key: "loomWrites",
    label: "写回关联脉络",
    desc: "允许将定时整理结果写入下方选择的脉络",
    summary: "写回脉络",
  },
] as const;

const TEMPLATES: Array<{
  id: string;
  label: string;
  name: string;
  cron: string;
  prompt: string;
  cycleMode?: "fast" | "slow";
  projectWrites?: boolean;
}> = [
  {
    id: "morning_brief", label: "晨间简报", name: "工作日晨间简报", cron: "50 8 * * 1-5",
    prompt: "结合本空间脉络、未闭环待办、今日日历会议与最新邮件/文档变更，生成一份 1 分钟可读完的《晨间行动简报》：列出今日最重要 3 件事、即将召开的会议与待回复事项，并给出建议处理顺序。",
  },
  {
    id: "pre_meeting", label: "会前背景简报", name: "工作日会前背景简报", cron: "30 9 * * 1-5",
    prompt: "检查今日日历会议列表，结合空间脉络中的人物、历史决议与关联文档，为每场重要会议准备 3-5 条会前背景摘要、未决问题与建议确认口径。",
  },
  {
    id: "evening_recap", label: "晚间收口复盘", name: "每日晚间收口复盘", cron: "0 18 * * 1-5",
    prompt: "梳理今日项目空间内变动的文档、邮件与对话进展，提炼已完成事项、新达成的决议、遗留卡点以及明日优先跟进清单。",
  },
  {
    id: "weekly_report_docx", label: "周五周报成稿", name: "周五周报自动成稿", cron: "0 16 * * 5",
    prompt: "汇总本周空间内的项目进展、关键成果、下周计划与待协调风险，整理出结构化周报，并调用 veloom_generate_docx 将正式周报 Word 文档保存到 reports/本周工作周报.docx。",
    projectWrites: true,
  },
  {
    id: "loom_fast", label: "同步更新脉络", name: "定时更新脉络与待办", cron: "0 */4 * * *",
    prompt: "检查近期开启「脉络」的对话、已纳入的工作区变更与已启用信息源，整理更新个人脉络文档并生成需要处理的待办（无新变化时自动跳过）。",
    cycleMode: "fast",
  },
  {
    id: "loom_slow", label: "深度整理脉络", name: "每周整理归档脉络", cron: "0 18 * * 5",
    prompt: "清理超过 45 天未活跃内容、合并重复碎片文档，并从近期反馈记录中总结个人偏好。",
    cycleMode: "slow",
  },
  {
    id: "mindmap", label: "按脑图执行", name: "按脑图定时执行", cron: "0 9 * * 1-5",
    prompt: "严格按照所附思维导图的分支顺序逐步检查与执行任务；每步记录发现的问题、完成结果与需要人工确认的事项，最后汇总成清晰的行动报告。",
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
  loomEnabled: boolean;
  onOpenLoom?: (id: string) => void;
  onCancel: () => void;
  onSaved: (saved: ScheduledTaskRecord, opts?: { auto?: boolean }) => void;
  hidden: boolean;
}

export function ScheduleTaskEditor({
  project, task, providers, defaultProviderId, defaultModelId, defaultThoughtLevel, backgroundProviderId, backgroundModelId,
  loomEnabled, onOpenLoom, onCancel, onSaved, hidden,
}: EditorProps) {
  const defaultReady = providers.find((item) => item.id === defaultProviderId && item.ready) ?? providers.find((item) => item.ready);
  const [name, setName] = useState(task?.name ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [cron, setCron] = useState(task?.cron ?? "0 9 * * 1-5");
  const [validCron, setValidCron] = useState<string | null>(null);
  const [timingVersion, setTimingVersion] = useState(0);
  const [providerId, setProviderId] = useState<ProviderId>(task?.providerId ?? defaultReady?.id ?? "antigravity");
  const [modelId, setModelId] = useState(task ? task.modelId ?? "" : providerId === defaultProviderId ? defaultModelId ?? "" : "");
  const [thoughtLevel, setThoughtLevel] = useState(task ? task.thoughtLevel ?? "" : providerId === defaultProviderId ? defaultThoughtLevel ?? "" : "");
  const engineChosen = useRef(false);
  const [config, setConfig] = useState<ProviderConfigState | null>(null);
  const availableThoughtLevels = thoughtLevelsForModel(config, modelId);
  const hasSelectedLevel = availableThoughtLevels.some((option) => option.value === thoughtLevel);
  const [showModelOptions, setShowModelOptions] = useState(Boolean(task?.modelId || task?.thoughtLevel));
  const [permissions, setPermissions] = useState<Partial<ScheduledTaskPermissions>>(task?.permissions ?? {});
  const [loomCycleMode, setLoomCycleMode] = useState<"" | "fast" | "slow">(task?.loom?.cycleMode ?? "");
  const [loomId, setLoomId] = useState(task?.loom?.cycleMode ? "" : task?.loom?.id ?? "");
  const [loomChanged, setLoomChanged] = useState(false);
  const [looms, setLooms] = useState<LoomProfile[]>([]);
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
  const dws = task?.dingtalk;
  const loomName = looms.find((item) => item.id === loomId)?.name ?? loomId;
  const mindmaps = files.filter(isMindMap);
  const documents = files.filter((item) => !isMindMap(item));
  const attachments = docPaths.length + externalPaths.length + Number(Boolean(mindmapPath));
  const provider = providers.find((item) => item.id === providerId);
  const providerLabel = provider?.label ?? providerId;
  const needsNative = native && !permissions.nativeAgent && (task?.enabled ?? true);

  const extraGrants = PERMISSIONS.filter((item) => permissions[item.key] && (item.key !== "loomWrites" || loomId))
    .map((item) => item.key === "loomWrites" ? `写回「${loomName}」` : item.summary);
  const grantLabels = [...extraGrants];
  if (native && permissions.nativeAgent) grantLabels.unshift("本机引擎后台运行");
  if (loomId && !permissions.loomWrites) grantLabels.push(`读取「${loomName}」`);
  if (externalPaths.length) grantLabels.push(`读取 ${externalPaths.length} 项外部资料`);

  const contextSummaryParts: string[] = [];
  if (loomCycleMode === "fast") contextSummaryParts.push("自动同步脉络");
  else if (loomCycleMode === "slow") contextSummaryParts.push("自动深度整理");
  else if (loomId) contextSummaryParts.push(`脉络：${loomName}`);
  if (attachments > 0) contextSummaryParts.push(`${attachments} 项资料`);
  const contextSummary = contextSummaryParts.length > 0 ? contextSummaryParts.join(" · ") : "未配置";

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (hidden) return;
    let active = true;
    void window.veloom.files.listProjectFiles(project.path)
      .then((items) => { if (active) setFiles(items.filter((item) => !item.isDirectory)); })
      .catch((reason) => { if (active) setError(`无法加载项目资料 · ${String(reason)}`); });
    void window.veloom.loom.listProfiles()
      .then((registry) => { if (active) setLooms(registry.looms); })
      .catch((reason) => { if (active) setError(`无法加载脉络 · ${String(reason)}`); });
    return () => { active = false; };
  }, [hidden, project.path]);
  useEffect(() => {
    let active = true;
    setConfig(null);
    if (showModelOptions && !hidden && provider?.ready) {
      void window.veloom.providers.getConfig(providerId, null, project.id)
        .then((result) => { if (active) setConfig(result); })
        .catch(() => { if (active) setConfig(null); });
    }
    return () => { active = false; };
  }, [hidden, project.id, provider?.ready, providerId, showModelOptions]);

  function changeLoom(value: string) {
    setLoomId(value);
    setLoomChanged(true);
    if (!value) setPermissions((previous) => ({ ...previous, loomWrites: false }));
  }

  function changeCycleMode(mode: "" | "fast" | "slow") {
    setLoomCycleMode(mode);
    if (task || engineChosen.current || mode === loomCycleMode) return;
    const dedicated = Boolean(
      mode && backgroundProviderId && providers.some((item) => item.id === backgroundProviderId && item.ready)
    );
    const nextProvider = dedicated ? backgroundProviderId! : defaultReady?.id ?? "antigravity";
    setProviderId(nextProvider);
    setModelId(dedicated ? backgroundModelId ?? "" : nextProvider === defaultProviderId ? defaultModelId ?? "" : "");
    setThoughtLevel(!dedicated && nextProvider === defaultProviderId ? defaultThoughtLevel ?? "" : "");
    if (nextProvider !== providerId) setPermissions((previous) => ({ ...previous, nativeAgent: false }));
  }

  function applyTemplate(template: typeof TEMPLATES[number]) {
    setActiveTemplateId(template.id);
    setName(template.name);
    setPrompt(template.prompt);
    setCron(template.cron);
    setTimingVersion((previous) => previous + 1);
    changeCycleMode(template.cycleMode ?? "");
    if (template.cycleMode) {
      changeLoom("");
    } else if (template.id === "mindmap") {
      if (mindmaps[0]) setMindmapPath(mindmaps[0].relativePath);
    } else {
      if (template.projectWrites) {
        setPermissions((previous) => ({ ...previous, projectWrites: true }));
      }
      const target = loomId || (loomEnabled ? looms[0]?.id : "");
      if (target) {
        changeLoom(target);
        setPermissions((previous) => ({ ...previous, loomWrites: true }));
      }
    }
  }

  const buildTaskInput = useCallback((): ScheduledTaskInput => ({
    id: task?.id, projectId: project.id, name: name.trim(), prompt: prompt.trim(), cron: cron.trim(),
    enabled: task?.enabled ?? true, providerId, modelId: modelId || null, thoughtLevel: thoughtLevel || null,
    permissions: { ...permissions, nativeAgent: native && Boolean(permissions.nativeAgent), loomWrites: Boolean(!loomCycleMode && loomId && permissions.loomWrites) },
    loomId: loomCycleMode ? null : (task?.loom && !task.loom.cycleMode && !loomChanged ? undefined : loomId || null),
    loomCycleMode: loomCycleMode || null,
    mindmapPath: mindmapPath || null, docPaths, externalPaths,
  }), [task, project.id, name, prompt, cron, providerId, modelId, thoughtLevel, permissions, native, loomCycleMode, loomId, loomChanged, mindmapPath, docPaths, externalPaths]);

  const canSave = Boolean(name.trim() && prompt.trim() && validCron === cron && !needsNative && (!dws || loomId)
    && task?.lastRunStatus !== "running");

  const blockReason = !name.trim()
    ? "请先填写任务名称"
    : !prompt.trim()
      ? "请先填写任务指令"
      : validCron !== cron
        ? "正在校验或请修正运行时间"
        : dws && !loomId
          ? "请先选择目标脉络"
          : "";

  const formSignature = useMemo(() => JSON.stringify(buildTaskInput()), [buildTaskInput]);
  const lastSavedSigRef = useRef(task ? formSignature : null);
  const existingDirty = Boolean(task && lastSavedSigRef.current !== null && formSignature !== lastSavedSigRef.current);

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

  const dwsSummary = dws && `钉钉账号 ${dws.profile} 的待办与听记摘要${dws.groupId ? `、群聊 ${dws.groupId} 的消息` : ""}，交给所选模型整理并写入「${loomName || "请选择脉络"}」。`;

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
                {!provider && <option value={providerId} disabled>{providerId}（未就绪）</option>}
                {providers
                  .filter((item) => (!item.hidden || item.id === providerId) && (!dws || item.id.startsWith("api:")))
                  .map((item) => (
                    <option key={item.id} value={item.id} disabled={!item.ready}>
                      {item.label}{item.ready ? "" : "（未就绪）"}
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
                      engineChosen.current = true;
                      setModelId(event.target.value);
                    }}
                  >
                    <option value="">使用引擎默认模型</option>
                    {modelId && !config?.models.some((item) => item.value === modelId) && (
                      <option value={modelId}>{modelId}</option>
                    )}
                    {config?.models.map((item) => (
                      <option key={item.value} value={item.value}>{item.name}</option>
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
                      <option key={item.value} value={item.value}>{item.name}</option>
                    ))}
                  </select>
                </label>
              </div>
            </details>

            {native && !dws && (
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

            {!dws && (
              <details className="vl-sched-inner-disclosure" open={extraGrants.length > 0 || undefined}>
                <summary className="vl-sched-disclosure-sum">
                  <span>额外操作权限</span>
                  <small>{extraGrants.length > 0 ? `已开 ${extraGrants.length} 项` : "仅读取项目"}</small>
                  <ChevronDown size={14} className="vl-sched-chev" />
                </summary>
                <div className="vl-sched-disclosure-body">
                  {PERMISSIONS.map(({ key, label, desc }) => {
                    const disabled = key === "loomWrites" && !loomId;
                    return (
                      <div key={key} className={`vl-sched-switch-row${disabled ? " is-muted" : ""}`}>
                        <div className="vl-sched-switch-copy">
                          <div className="vl-sched-switch-title">{label}</div>
                          <p>{disabled ? "请先在下方关联一个脉络后开启" : desc}</p>
                        </div>
                        <Switch.Root
                          className="vl-switch"
                          checked={Boolean(permissions[key])}
                          disabled={disabled}
                          aria-label={label}
                          onCheckedChange={(checked) => setPermissions({ ...permissions, [key]: checked })}
                        >
                          <Switch.Thumb className="vl-switch-thumb" />
                        </Switch.Root>
                      </div>
                    );
                  })}
                </div>
              </details>
            )}
          </div>
        </section>

        {/* Section 4: Loom & Attached References (Collapsible Optional) */}
        <section className="vl-sched-section" aria-label={dws ? "钉钉采集与脉络" : "脉络与参考资料"}>
          <div className="vl-sched-group">
            <details
              className="vl-sched-inner-disclosure"
              open={Boolean(dws || loomCycleMode || loomId || attachments > 0) || undefined}
            >
              <summary className="vl-sched-disclosure-sum is-top-level">
                <span>{dws ? "钉钉采集与脉络" : "脉络与参考资料（可选）"}</span>
                <small>{dws ? (loomName || "请选择脉络") : contextSummary}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                {!dws && (
                  <label className="vl-sched-row">
                    <span className="vl-sched-row-k">自动整理模式</span>
                    <select
                      className="vl-sched-inline-select"
                      value={loomCycleMode}
                      onChange={(event) => {
                        const mode = event.target.value as "" | "fast" | "slow";
                        changeCycleMode(mode);
                        if (mode) changeLoom("");
                      }}
                    >
                      <option value="">普通定时任务</option>
                      <option value="fast">同步新内容并更新待办</option>
                      <option value="slow">深度整理归档与总结偏好</option>
                    </select>
                  </label>
                )}

                {!loomCycleMode && (
                  <label className="vl-sched-row">
                    <span className="vl-sched-row-k">关联脉络</span>
                    <select
                      className="vl-sched-inline-select"
                      value={loomId}
                      onChange={(event) => changeLoom(event.target.value)}
                    >
                      <option value="">不关联脉络</option>
                      {loomEnabled && looms.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                      {loomId && (!loomEnabled || !looms.some((item) => item.id === loomId)) && (
                        <option value={loomId}>{loomName}（当前不可用）</option>
                      )}
                    </select>
                  </label>
                )}

                {task?.loom && onOpenLoom && (
                  <div className="vl-sched-row">
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      onClick={() => onOpenLoom(task.loom!.id)}
                    >
                      <Layers size={13} />
                      <span>查看已绑定的脉络</span>
                    </button>
                  </div>
                )}

                {dws && <div className="vl-sched-note-row">{dwsSummary}</div>}

                {!dws && (
                  <>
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
                          <option key={item.relativePath} value={item.relativePath}>{item.relativePath}</option>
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
                            <option key={item.relativePath} value={item.relativePath}>{item.relativePath}</option>
                          ))}
                      </select>
                    </label>

                    {docPaths.length > 0 && (
                      <div className="vl-sched-tags-row">
                        <PathList paths={docPaths} onRemove={(path) => setDocPaths(docPaths.filter((item) => item !== path))} />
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
                  </>
                )}
              </div>
            </details>
          </div>
        </section>
      </div>

      <footer className="schedule-editor-footer">
        {needsNative ? (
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
        ) : (
          <div className="schedule-permission-summary">
            <button
              type="button"
              className="vl-sched-perm-trigger"
              onClick={() => nativeAuthRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })}
            >
              <ShieldCheck size={13} />
              <span>授权范围</span>
            </button>
            <span className="vl-middot" aria-hidden="true">·</span>
            <span
              className="vl-sched-perm-text"
              title={dwsSummary || grantLabels.join("、") || "仅可读取当前项目"}
            >
              {dwsSummary || grantLabels.join("、") || "仅可读取当前项目"}
            </span>
          </div>
        )}

        {error && <p className="schedule-error" role="alert">{error}</p>}
        {task?.lastRunStatus === "running" && <p className="schedule-feedback">本次运行结束后即可保存修改。</p>}

        <div className="schedule-footer-actions">
          {task ? (
            <>
              <span className="vl-sched-block-hint">
                {autoSaving ? "保存中…" : existingDirty ? "待自动保存…" : "修改已自动保存"}
              </span>
              <div className="schedule-footer-btns">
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
              </div>
            </>
          ) : (
            <>
              <span className="vl-sched-block-hint">
                {!needsNative ? blockReason : ""}
              </span>
              <div className="schedule-footer-btns">
                <button type="button" className="vl-modal-pill-btn" disabled={saving} onClick={onCancel}>
                  取消
                </button>
                <button
                  type="submit"
                  className="vl-modal-pill-btn is-primary"
                  disabled={saving || !canSave}
                  title={needsNative ? "请先点击上方「立即授权」允许本机引擎后台运行" : blockReason || undefined}
                >
                  {saving ? "保存中…" : "创建任务"}
                </button>
              </div>
            </>
          )}
        </div>
      </footer>
    </form>
  );
}

function PathList({ paths, onRemove }: { paths: string[]; onRemove: (path: string) => void }) {
  return <div className="sched-ext-list">{paths.map((path) => (
    <span className="sched-ext-tag" key={path}>
      <span title={path}>{path}</span>
      <button type="button" title={`移除 ${path}`} aria-label={`移除 ${path}`} onClick={() => onRemove(path)}>
        <X size={12} />
      </button>
    </span>
  ))}</div>;
}
