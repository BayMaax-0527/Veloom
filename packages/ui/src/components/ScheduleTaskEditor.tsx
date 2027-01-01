import * as Switch from "@radix-ui/react-switch";
import type {
  FileEntry,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskPermissions,
  ScheduledTaskRecord,
} from "@veloom/shared";
import { isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import { thoughtLevelsForModel } from "@veloom/shared/CoreTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import { MAX_SCHEDULED_CALENDARS, scheduledCalendarOptions } from "@veloom/shared/ScheduledCalendars.js";
import { ChevronDown, FolderOpen, FolderPlus, ShieldCheck } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import {
  SCHEDULE_PERMISSIONS as PERMISSIONS,
  SCHEDULE_TEMPLATES as TEMPLATES,
} from "./ScheduleTaskPresets.js";
import { PathList, ScheduleReferencePicker } from "./ScheduleTaskResources.js";
import { ScheduleTiming } from "./ScheduleTiming.js";

function isMindMap(entry: FileEntry) {
  return isMindMapFileName(entry.name);
}

export interface ScheduleEditorDraftGuard {
  dirty: boolean;
  isNew?: boolean;
  invalidReason: string | null;
  flush: () => Promise<boolean>;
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
  onDraftGuardChange?: (guard: ScheduleEditorDraftGuard | null) => void;
  onOpenSettings?: () => void;
  hidden: boolean;
}

export function ScheduleTaskEditor(props: EditorProps) {
  const { t } = useT();
  const { task, hidden } = props;
  if (!task?.retiredReason) return <ActiveTaskEditor {...props} />;
  return (
    <div className="schedule-form" hidden={hidden}>
      <div className="schedule-form-scroll">
        <p className="schedule-feedback" role="status">
          {t("sk.retiredTaskNotice", { reason: task.retiredReason })}
        </p>
        <label className="vl-sched-stack-row">
          <span className="vl-sched-stack-label">{t("sk.originalPromptReadOnly")}</span>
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
  onDraftGuardChange,
  onOpenSettings,
  hidden,
}: EditorProps) {
  const { t } = useT();
  const engineSectionRef = useRef<HTMLElement>(null);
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
  const [selectedSkillId, setSelectedSkillId] = useState(task?.selectedSkillId ?? "");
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

  const extraGrants = PERMISSIONS.filter((item) => permissions[item.key]).map((item) => t(item.summaryKey));
  const grantLabels: string[] = [...extraGrants];
  if (native && permissions.nativeAgent) grantLabels.unshift(t("sk.grantNativeAgent"));
  if (externalPaths.length) {
    grantLabels.push(
      externalPaths.length === 1
        ? t("sk.grantExternalPathsOne", { count: externalPaths.length })
        : t("sk.grantExternalPaths", { count: externalPaths.length })
    );
  }

  if (availableCount) {
    grantLabels.push(
      availableCount === 1
        ? t("sk.grantCalendarsOne", { count: availableCount })
        : t("sk.grantCalendars", { count: availableCount })
    );
  }
  if (unavailableCount) {
    grantLabels.push(
      unavailableCount === 1
        ? t("sk.grantCalendarsUnavailableOne", { count: unavailableCount })
        : t("sk.grantCalendarsUnavailable", { count: unavailableCount })
    );
  }

  const contextSummaryParts: string[] = [];
  if (attachments > 0) {
    contextSummaryParts.push(
      attachments === 1
        ? t("sk.attachmentsCountOne", { count: attachments })
        : t("sk.attachmentsCount", { count: attachments })
    );
  }
  const contextSummary =
    contextSummaryParts.length > 0 ? contextSummaryParts.join(" · ") : t("sk.notConfigured");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (hidden) return;
    let active = true;
    void getVeloomClient()
      .files.listProjectFiles(project.path)
      .then((items) => {
        if (active) setFiles(items.filter((item) => !item.isDirectory));
      })
      .catch((reason) => {
        if (active) setError(translate("sk.loadFilesFailed", { reason: String(reason) }));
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
        const { options } = await getVeloomClient().loom2.core.overview();
        if (request === revision) setCalendars(scheduledCalendarOptions(options, project.id));
      } catch {
        if (request === revision) setCalendars([]);
      }
    };
    void refresh();
    const off = getVeloomClient().loom2.onUpdated(refresh);
    return () => {
      revision++;
      off();
    };
  }, [hidden, project.id]);
  useEffect(() => {
    let active = true;
    setConfig(null);
    if (showModelOptions && !hidden && provider?.ready) {
      void getVeloomClient()
        .providers.getConfig(providerId, null, project.id)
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
    setSelectedSkillId("");
    setActiveTemplateId(template.id);
    setName(t(template.nameKey));
    setPrompt(t(template.promptKey));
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
      selectedSkillId: selectedSkillId || null,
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
      selectedSkillId,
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

  const providerReady = Boolean(provider?.ready);
  const requiresReadyProvider = !task || Boolean(task.enabled);
  const canSave = Boolean(
    name.trim() &&
      (selectedSkillId || prompt.trim()) &&
      validCron === cron &&
      !needsNative &&
      (!requiresReadyProvider || providerReady) &&
      task?.lastRunStatus !== "running"
  );

  const blockReason = !name.trim()
    ? t("sk.blockNameRequired")
    : !selectedSkillId && !prompt.trim()
      ? t("sk.blockPromptRequired")
      : requiresReadyProvider && !providerReady
        ? t("sk.noReadyProviderHint")
        : validCron !== cron
          ? t("sk.blockTimingInvalid")
          : "";

  const formSignature = useMemo(() => {
    const { enabled: _enabled, ...editable } = buildTaskInput();
    return JSON.stringify(editable);
  }, [buildTaskInput]);
  const lastSavedSigRef = useRef(formSignature);
  const formDirty = formSignature !== lastSavedSigRef.current;
  const existingDirty = Boolean(task && formDirty);
  const draftInvalidReason = !canSave
    ? blockReason ||
      (needsNative
        ? t("sk.nativeAuthBanner", { provider: providerLabel })
        : task?.lastRunStatus === "running"
          ? t("sk.waitRunFinishToSave")
          : t("sk.blockTimingInvalid"))
    : null;
  const invalidReason = existingDirty ? draftInvalidReason : null;

  const persistExistingTask = useCallback(async () => {
    if (!task || !canSave) return;
    const input = buildTaskInput();
    const { enabled: _enabled, ...editable } = input;
    const sig = JSON.stringify(editable);
    if (sig === lastSavedSigRef.current) return;
    const saved = await getVeloomClient().schedules.upsert(input);
    lastSavedSigRef.current = sig;
    if (mounted.current) setError("");
    onSaved(saved, { auto: true });
  }, [task, canSave, buildTaskInput, onSaved]);

  const { saving: autoSaving, flushNow: flushExistingSave } = useDebouncedAutoSave({
    dirty: existingDirty,
    changeKey: formSignature,
    enabled: Boolean(task && canSave),
    failWhenDisabled: Boolean(invalidReason),
    delayMs: 650,
    scope: "schedule",
    onSave: persistExistingTask,
    onBlockedFlush: () => {
      if (mounted.current && invalidReason) setError(invalidReason);
    },
    onError: (reason) => {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    },
  });

  useEffect(() => {
    if (!onDraftGuardChange) return;
    onDraftGuardChange(
      task
        ? { dirty: existingDirty, isNew: false, invalidReason, flush: flushExistingSave }
        : {
            dirty: formDirty,
            isNew: true,
            invalidReason: formDirty ? draftInvalidReason : null,
            flush: async () => false,
          }
    );
    return () => onDraftGuardChange(null);
  }, [
    onDraftGuardChange,
    task,
    existingDirty,
    formDirty,
    invalidReason,
    draftInvalidReason,
    flushExistingSave,
  ]);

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
      const saved = await getVeloomClient().schedules.upsert(buildTaskInput());
      lastSavedSigRef.current = formSignature;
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
      const picked = await getVeloomClient().files.pickExternalPaths();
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
          <section className="vl-sched-section" aria-label={t("sk.templatesAria")}>
            <header className="vl-sched-section-head">
              <h3>{t("sk.quickTemplates")}</h3>
            </header>
            <div className="vl-sched-templates">
              {TEMPLATES.map((template) => (
                <button
                  type="button"
                  key={template.id}
                  className={`vl-sched-tpl-pill${activeTemplateId === template.id ? " is-active" : ""}`}
                  onClick={() => applyTemplate(template)}
                >
                  {t(template.labelKey)}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Section 1: Task Content & Workspace */}
        <section className="vl-sched-section" aria-label={t("sk.taskContent")}>
          <header className="vl-sched-section-head">
            <h3>{t("sk.taskContent")}</h3>
          </header>
          <div className="vl-sched-group">
            <label className="vl-sched-stack-row">
              <span className="vl-sched-stack-label">{t("sk.taskName")}</span>
              <input
                className="vl-sched-flush-input"
                required
                autoFocus={!hidden && !task}
                value={name}
                title={name || undefined}
                placeholder={t("sk.taskNamePlaceholder")}
                onChange={(event) => {
                  setActiveTemplateId(null);
                  setName(event.target.value);
                }}
              />
            </label>
            <ScheduleReferencePicker
              projectPath={project.path}
              hidden={hidden}
              value={selectedSkillId}
              onChange={(skill, previousName) => {
                setSelectedSkillId(skill?.managedPersonalId ?? "");
                if (!task && (!name.trim() || activeTemplateId || name === previousName))
                  setName(skill?.name ?? "");
                if (activeTemplateId) setPrompt("");
                setActiveTemplateId(null);
                if (!task && !projectWritesOverridden.current) {
                  setPermissions((previous) => ({ ...previous, projectWrites: Boolean(skill) }));
                }
              }}
            />
            <label className="vl-sched-stack-row">
              <span className="vl-sched-stack-label">
                {t(selectedSkillId ? "sk.workGoal" : "sk.taskPrompt")}
              </span>
              <textarea
                className="vl-sched-flush-textarea"
                required={!selectedSkillId}
                rows={selectedSkillId ? 2 : 4}
                value={prompt}
                placeholder={t(selectedSkillId ? "sk.workGoalPlaceholder" : "sk.taskPromptPlaceholder")}
                onChange={(event) => {
                  setActiveTemplateId(null);
                  setPrompt(event.target.value);
                }}
              />
            </label>
            <div className="vl-sched-row">
              <span className="vl-sched-row-k">
                <FolderOpen size={14} className="vl-sched-row-ico" />
                <span>{t("sk.executionLocation")}</span>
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
        <section ref={engineSectionRef} className="vl-sched-section" aria-label={t("sk.engineAndAuth")}>
          <header className="vl-sched-section-head">
            <h3>{t("sk.engineAndAuth")}</h3>
            <span className="vl-sched-section-meta">{native ? t("sk.nativeEngine") : t("sk.directApi")}</span>
          </header>
          <div className="vl-sched-group">
            {requiresReadyProvider && !providerReady && (
              <div className="vl-sched-auth-banner" role="alert">
                <span className="vl-sched-auth-copy">
                  <span className="vl-dot is-amber" aria-hidden="true" />
                  <span>{t("sk.noReadyProviderHint")}</span>
                </span>
                {onOpenSettings && (
                  <button type="button" className="vl-modal-pill-btn" onClick={onOpenSettings}>
                    {t("sk.configureEngineBtn")}
                  </button>
                )}
              </div>
            )}
            <label className="vl-sched-row">
              <span className="vl-sched-row-k">{t("sk.engine")}</span>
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
                    {providerId}
                    {t("sk.statusNotReadySuffix")}
                  </option>
                )}
                {providers
                  .filter((item) => !item.hidden || item.id === providerId)
                  .map((item) => (
                    <option key={item.id} value={item.id} disabled={!item.ready}>
                      {item.label}
                      {item.credentialsUnavailable
                        ? t("sk.statusNeedsKeySuffix")
                        : item.ready
                          ? ""
                          : t("sk.statusNotReadySuffix")}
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
                <span>{t("sk.modelAndThinking")}</span>
                <small>{modelId ? modelId : t("sk.engineDefault")}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">{t("sk.specificModel")}</span>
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
                    <option value="">{t("sk.useEngineDefaultModel")}</option>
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
                  <span className="vl-sched-row-k">{t("sk.thoughtLevel")}</span>
                  <select
                    className="vl-sched-inline-select"
                    value={thoughtLevel}
                    disabled={!availableThoughtLevels.length && !thoughtLevel}
                    onChange={(event) => {
                      engineChosen.current = true;
                      setThoughtLevel(event.target.value);
                    }}
                  >
                    <option value="">{t("sk.defaultThoughtLevel")}</option>
                    {thoughtLevel && !hasSelectedLevel && (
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
                    <span>{t("sk.allowNativeBackground")}</span>
                    {needsNative && <span className="vl-sched-req-tag">{t("sk.requiredTag")}</span>}
                  </div>
                  <p>{t("sk.allowNativeBackgroundDesc", { provider: providerLabel })}</p>
                </div>
                <Switch.Root
                  className="vl-switch"
                  checked={Boolean(permissions.nativeAgent)}
                  aria-label={t("sk.allowNativeBackground")}
                  onCheckedChange={(checked) => setPermissions({ ...permissions, nativeAgent: checked })}
                >
                  <Switch.Thumb className="vl-switch-thumb" />
                </Switch.Root>
              </div>
            )}

            <details className="vl-sched-inner-disclosure" open={extraGrants.length > 0 || undefined}>
              <summary className="vl-sched-disclosure-sum">
                <span>{t("sk.extraPermissions")}</span>
                <small>
                  {extraGrants.length > 0
                    ? t("sk.extraPermissionsCount", { count: extraGrants.length })
                    : t("sk.notEnabled")}
                </small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                {PERMISSIONS.map(({ key, labelKey, descKey }) => {
                  const label = t(labelKey);
                  return (
                    <div key={key} className="vl-sched-switch-row">
                      <div className="vl-sched-switch-copy">
                        <div className="vl-sched-switch-title">{label}</div>
                        <p>
                          {t(
                            key === "projectWrites" && selectedSkillId ? "sk.tableProjectWritesDesc" : descKey
                          )}
                        </p>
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
        <section className="vl-sched-section" aria-label={t("sk.references")}>
          <div className="vl-sched-group">
            <details className="vl-sched-inner-disclosure" open={attachments > 0 || undefined}>
              <summary className="vl-sched-disclosure-sum is-top-level">
                <span>{t("sk.referencesOptional")}</span>
                <small>{contextSummary}</small>
                <ChevronDown size={14} className="vl-sched-chev" />
              </summary>
              <div className="vl-sched-disclosure-body">
                <label className="vl-sched-row">
                  <span className="vl-sched-row-k">{t("sk.workCalendar")}</span>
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
                        ? t("sk.noAvailableCalendars")
                        : availableCount === calendars.length
                          ? t("sk.allCalendarsAdded")
                          : t("sk.addCalendar")}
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
                    <p>{t("sk.workCalendarHint")}</p>
                  </div>
                </div>
                {calendarSources.length > 0 && (
                  <div className="vl-sched-tags-row">
                    <PathList
                      paths={calendarSources}
                      labelFor={(source) =>
                        calendars.find((item) => item.source === source)?.label ?? t("sk.unavailableCalendar")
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
                  <span className="vl-sched-row-k">{t("sk.mindmap")}</span>
                  <select
                    className="vl-sched-inline-select"
                    value={mindmapPath}
                    onChange={(event) => setMindmapPath(event.target.value)}
                  >
                    <option value="">{t("sk.noneAttached")}</option>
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
                  <span className="vl-sched-row-k">{t("sk.projectDocs")}</span>
                  <select
                    className="vl-sched-inline-select"
                    value=""
                    onChange={(event) => {
                      if (event.target.value) setDocPaths([...docPaths, event.target.value]);
                    }}
                  >
                    <option value="">{documents.length ? t("sk.addDoc") : t("sk.noAvailableDocs")}</option>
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
                  <span className="vl-sched-row-k">{t("sk.externalRefs")}</span>
                  <button type="button" className="vl-modal-text-btn" onClick={() => void pickExternal()}>
                    <FolderPlus size={13} />
                    <span>{t("sk.pickExternal")}</span>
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
              <span>{t("sk.nativeAuthBanner", { provider: providerLabel })}</span>
            </span>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => setPermissions((previous) => ({ ...previous, nativeAgent: true }))}
            >
              {t("sk.authorizeNow")}
            </button>
          </div>
        )}

        {error && (
          <p className="schedule-error" role="alert">
            {error}
          </p>
        )}
        {task?.lastRunStatus === "running" && (
          <p className="schedule-feedback">{t("sk.waitRunFinishToSave")}</p>
        )}

        <div className="schedule-footer-actions">
          <div className="vl-sched-footer-meta">
            {!needsNative && (
              <button
                type="button"
                className="vl-sched-perm-trigger"
                title={grantLabels.join(t("sk.listSeparator")) || t("sk.readOnlyProject")}
                onClick={() => {
                  const target = nativeAuthRef.current ?? engineSectionRef.current;
                  target?.scrollIntoView({ block: "center", behavior: "smooth" });
                }}
              >
                <ShieldCheck size={13} className="vl-sched-perm-ico" />
                <span className="vl-sched-perm-text">
                  {grantLabels.join(t("sk.listSeparator")) || t("sk.readOnlyProject")}
                </span>
              </button>
            )}
            {task ? (
              <span className="vl-sched-block-hint" role={invalidReason ? "alert" : undefined}>
                {autoSaving
                  ? t("sk.saving")
                  : invalidReason
                    ? invalidReason
                    : existingDirty
                      ? t("sk.pendingAutoSave")
                      : t("sk.changesAutoSaved")}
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
                {t("sk.done")}
              </button>
            ) : (
              <>
                <button type="button" className="vl-modal-pill-btn" disabled={saving} onClick={onCancel}>
                  {t("sk.cancel")}
                </button>
                <button
                  type="submit"
                  className="vl-modal-pill-btn is-primary"
                  disabled={saving || !canSave}
                  title={needsNative ? t("sk.createBlockedNativeTitle") : blockReason || undefined}
                >
                  {saving ? t("sk.saving") : t("sk.createTask")}
                </button>
              </>
            )}
          </div>
        </div>
      </footer>
    </form>
  );
}
