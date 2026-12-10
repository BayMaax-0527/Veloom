import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, FolderPlus, Layers, ShieldCheck, X } from "lucide-react";
import type {
  FileEntry, LoomProfile, ProjectRecord, ProviderConfigState, ProviderId, ProviderInfo,
  ScheduledTaskInput, ScheduledTaskPermissions, ScheduledTaskRecord,
} from "../../../shared/src/Types.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { ScheduleTiming } from "./ScheduleTiming.js";

const PERMISSIONS = [
  { key: "projectWrites", label: "写入项目内文件", summary: "写入项目文件" },
  { key: "commands", label: "以本机账号运行 Shell 命令，可访问本机文件和网络", summary: "本机 Shell（可访问文件和网络）" },
  { key: "externalMcp", label: "调用外部 MCP 工具，只读工具可在首次确认时信任，其他操作每次确认", summary: "外部 MCP" },
  { key: "loomWrites", label: "写入所选脉络", summary: "写回脉络" },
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
    id: "loom_fast", label: "定时更新脉络与待办", name: "定时更新脉络与待办", cron: "0 */4 * * *",
    prompt: "检查近期开启「脉络」的对话、已纳入的工作区变更与已启用插件源，沉淀更新个人脉络文档并生成需要处理的待办（无新变化时自动跳过）。",
    cycleMode: "fast",
  },
  {
    id: "loom_slow", label: "定期整理归档脉络", name: "每周整理归档脉络", cron: "0 18 * * 5",
    prompt: "清理超过 45 天未活跃内容、合并重复碎片文档，并从近期审阅记录中归纳个人偏好。",
    cycleMode: "slow",
  },
  {
    id: "mindmap", label: "按脑图剧本巡检", name: "按脑图剧本定时巡检", cron: "0 9 * * 1-5",
    prompt: "严格按照所附思维导图的分支顺序逐步检查与执行任务；每步记录发现的问题、完成结果与需要人工确认的事项，最后汇总成清晰的行动报告。",
  },
];

function isMindMap(entry: FileEntry) {
  return /\.(mindmap|vmap|mm)\.json$/i.test(entry.name);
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
  const [showEngine, setShowEngine] = useState(false);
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
  const permissionDetails = useRef<HTMLDetailsElement>(null);
  const native = !providerId.startsWith("api:");
  const dws = task?.dingtalk;
  const loomName = looms.find((item) => item.id === loomId)?.name ?? loomId;
  const mindmaps = files.filter(isMindMap);
  const documents = files.filter((item) => !isMindMap(item));
  const attachments = docPaths.length + externalPaths.length + Number(Boolean(mindmapPath));
  const provider = providers.find((item) => item.id === providerId);
  const needsNative = native && !permissions.nativeAgent && (task?.enabled ?? true);
  const grantLabels = PERMISSIONS.filter((item) => permissions[item.key] && (item.key !== "loomWrites" || loomId))
    .map((item) => item.key === "loomWrites" ? `写回「${loomName}」` : item.summary);
  if (native && permissions.nativeAgent) grantLabels.unshift("本机引擎使用本机账号权限");
  if (needsNative) grantLabels.unshift("启用前需授权本机引擎");
  if (loomId && !permissions.loomWrites) grantLabels.push(`读取「${loomName}」`);
  if (externalPaths.length) grantLabels.push(`读取 ${externalPaths.length} 项外部资料`);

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
    if (showEngine && !hidden && provider?.ready) {
      void window.veloom.providers.getConfig(providerId, null, project.id)
        .then((result) => { if (active) setConfig(result); })
        .catch(() => { if (active) setConfig(null); });
    }
    return () => { active = false; };
  }, [hidden, project.id, provider?.ready, providerId, showEngine]);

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
    const provider = dedicated ? backgroundProviderId! : defaultReady?.id ?? "antigravity";
    setProviderId(provider);
    setModelId(dedicated ? backgroundModelId ?? "" : provider === defaultProviderId ? defaultModelId ?? "" : "");
    setThoughtLevel(!dedicated && provider === defaultProviderId ? defaultThoughtLevel ?? "" : "");
    if (provider !== providerId) setPermissions((previous) => ({ ...previous, nativeAgent: false }));
  }

  function applyTemplate(template: typeof TEMPLATES[number]) {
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
        <label className="schedule-field">
          <span>任务名称</span>
          <input className="text-input" required autoFocus={!hidden && !task} value={name} placeholder="例如：每日阅读摘要" onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="schedule-field">
          <span>任务指令</span>
          <textarea className="sched-textarea" required rows={4} value={prompt} placeholder="说明任务内容和预期结果" onChange={(event) => setPrompt(event.target.value)} />
        </label>
        <div className="schedule-rule">
          <div className="schedule-rule-row">
            <span>执行位置</span><span className="schedule-path" title={project.path}>{project.name}<small>{project.path}</small></span>
          </div>
        </div>
        <ScheduleTiming key={timingVersion} cron={cron} onChange={setCron} onValidityChange={setValidCron} />
        <div className="schedule-options">
          <details ref={permissionDetails}>
            <summary><span>{dws ? "钉钉采集与脉络" : "脉络与后台授权"}</span><ChevronDown size={15} /></summary>
            <div className="schedule-option-body">
              {!dws && (
                <label className="schedule-field">
                  <span>本空间脉络自动循环</span>
                  <select
                    className="text-input"
                    value={loomCycleMode}
                    onChange={(event) => {
                      const mode = event.target.value as "" | "fast" | "slow";
                      changeCycleMode(mode);
                      if (mode) changeLoom("");
                    }}
                  >
                    <option value="">不启用（普通定时任务）</option>
                    <option value="fast">定时更新脉络与待办（扫描新内容并更新待办，无变化自动跳过）</option>
                    <option value="slow">定期整理归档（清理不活跃内容、合并重复文档与归纳习惯）</option>
                  </select>
                </label>
              )}
              {!loomCycleMode && (
                <label className="schedule-field">
                  <span>关联脉络</span>
                  <select className="text-input" value={loomId} onChange={(event) => changeLoom(event.target.value)}>
                    <option value="">不关联脉络</option>
                    {loomEnabled && looms.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    {loomId && (!loomEnabled || !looms.some((item) => item.id === loomId)) && <option value={loomId}>{loomName}（当前不可用）</option>}
                  </select>
                </label>
              )}
              {task?.loom && onOpenLoom && <button type="button" className="schedule-text-action" onClick={() => onOpenLoom(task.loom!.id)}><Layers size={13} />查看已绑定的脉络</button>}
              {dws ? <p>{dwsSummary}</p> : <>
                {native && <label className="schedule-check">
                  <input type="checkbox" checked={Boolean(permissions.nativeAgent)} onChange={(event) => setPermissions({ ...permissions, nativeAgent: event.target.checked })} />
                  <span>允许 ACP 本机引擎后台启动，原生工具使用本机账号权限</span>
                </label>}
                {PERMISSIONS.map(({ key, label }) => <label key={key} className="schedule-check">
                  <input type="checkbox" checked={Boolean(permissions[key])} disabled={key === "loomWrites" && !loomId}
                    onChange={(event) => setPermissions({ ...permissions, [key]: event.target.checked })} />
                  <span>{label}</span>
                </label>)}
              </>}
            </div>
          </details>
          <details onToggle={(event) => setShowEngine(event.currentTarget.open)}>
            <summary><span>执行引擎与模型</span><small>{provider?.label ?? providerId}</small><ChevronDown size={15} /></summary>
            <div className="schedule-option-body">
              <label className="schedule-field"><span>执行引擎</span>
                <select className="text-input" value={providerId} onChange={(event) => {
                  engineChosen.current = true;
                  setProviderId(event.target.value as ProviderId); setModelId(""); setThoughtLevel("");
                  setPermissions((previous) => ({ ...previous, nativeAgent: false }));
                }}>
                  {!provider && <option value={providerId} disabled>{providerId}（未就绪）</option>}
                  {providers
                    .filter((item) => (!item.hidden || item.id === providerId) && (!dws || item.id.startsWith("api:")))
                    .map((item) => (
                    <option key={item.id} value={item.id} disabled={!item.ready}>{item.label}{item.ready ? "" : "（未就绪）"}</option>
                  ))}
                </select>
              </label>
              <label className="schedule-field"><span>指定模型</span>
                <select className="text-input" value={modelId} disabled={!config?.models.length} onChange={(event) => { engineChosen.current = true; setModelId(event.target.value); }}>
                  <option value="">使用引擎默认模型</option>
                  {modelId && !config?.models.some((item) => item.value === modelId) && <option value={modelId}>{modelId}</option>}
                  {config?.models.map((item) => <option key={item.value} value={item.value}>{item.name}</option>)}
                </select>
              </label>
              <label className="schedule-field"><span>思考强度</span>
                <select className="text-input" value={config?.thoughtLevelsByModel && !hasSelectedLevel ? "" : thoughtLevel} disabled={!availableThoughtLevels.length} onChange={(event) => { engineChosen.current = true; setThoughtLevel(event.target.value); }}>
                  <option value="">默认思考强度</option>
                  {thoughtLevel && !config?.thoughtLevelsByModel && !hasSelectedLevel && <option value={thoughtLevel}>{thoughtLevel}</option>}
                  {availableThoughtLevels.map((item) => <option key={item.value} value={item.value}>{item.name}</option>)}
                </select>
              </label>
            </div>
          </details>
          {!dws && <details>
            <summary><span>挂载资料</span>{attachments > 0 && <small>{attachments} 项</small>}<ChevronDown size={15} /></summary>
            <div className="schedule-option-body">
              <label className="schedule-field"><span>思维导图</span>
                <select className="text-input" value={mindmapPath} onChange={(event) => setMindmapPath(event.target.value)}>
                  <option value="">不附带思维导图</option>
                  {mindmapPath && !mindmaps.some((item) => item.relativePath === mindmapPath) && <option value={mindmapPath}>{mindmapPath}</option>}
                  {mindmaps.map((item) => <option key={item.relativePath} value={item.relativePath}>{item.relativePath}</option>)}
                </select>
              </label>
              <label className="schedule-field"><span>项目内文档</span>
                <select className="text-input" value="" onChange={(event) => { if (event.target.value) setDocPaths([...docPaths, event.target.value]); }}>
                  <option value="">{documents.length ? "选择要附带的文档" : "项目内暂无可选文档"}</option>
                  {documents.filter((item) => !docPaths.includes(item.relativePath)).map((item) => <option key={item.relativePath} value={item.relativePath}>{item.relativePath}</option>)}
                </select>
              </label>
              {docPaths.length > 0 && <PathList paths={docPaths} onRemove={(path) => setDocPaths(docPaths.filter((item) => item !== path))} />}
              <button type="button" className="schedule-text-action" onClick={() => void pickExternal()}><FolderPlus size={14} />选择外部文件 / 目录</button>
              {externalPaths.length > 0 && <PathList paths={externalPaths} onRemove={(path) => setExternalPaths(externalPaths.filter((item) => item !== path))} />}
            </div>
          </details>}
          {!task && <details>
            <summary><span>常用模板</span><ChevronDown size={15} /></summary>
            <div className="schedule-option-body schedule-templates">
              {TEMPLATES.map((template) => <button type="button" key={template.id} className="btn-ghost" onClick={() => applyTemplate(template)}>{template.label}</button>)}
            </div>
          </details>}
        </div>
      </div>
      <footer className="schedule-editor-footer">
        <div className="schedule-permission-summary">
          <button type="button" className="schedule-text-action" onClick={() => {
            const details = permissionDetails.current;
            if (details) { details.open = true; details.scrollIntoView({ block: "start" }); details.querySelector("summary")?.focus({ preventScroll: true }); }
          }}><ShieldCheck size={14} />授权范围</button>
          <span>{dwsSummary || grantLabels.join("、") || "仅可读取项目"}</span>
        </div>
        {error && <p className="schedule-error" role="alert">{error}</p>}
        {task?.lastRunStatus === "running" && <p className="schedule-feedback">本次运行结束后即可保存修改。</p>}
        <div className="schedule-footer-actions">
          {task ? (
            <>
              <span className="schedule-feedback" style={{ marginInlineEnd: "auto", color: "var(--vl-muted)" }}>
                {autoSaving ? "保存中…" : existingDirty ? "待自动保存…" : "修改已自动保存"}
              </span>
              <button
                type="button"
                className="btn-ghost"
                disabled={existingDirty && !canSave}
                onClick={async () => {
                  if (await flushExistingSave()) onCancel();
                }}
              >
                完成
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn-ghost" disabled={saving} onClick={onCancel}>取消</button>
              <button type="submit" className="btn-primary" disabled={saving || !canSave}>{saving ? "保存中…" : "创建任务"}</button>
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
      <span title={path}>{path}</span><button type="button" title={`移除 ${path}`} aria-label={`移除 ${path}`} onClick={() => onRemove(path)}><X size={12} /></button>
    </span>
  ))}</div>;
}
