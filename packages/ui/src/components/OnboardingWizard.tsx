import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight, Check, CheckCircle2, Cpu, FolderOpen, Sparkles, UserCheck, X } from "lucide-react";
import type { LoomDomainScope, ProjectRecord, ProviderInfo } from "@veloom/shared";
import type { CoreOptions } from "@veloom/shared/LoomCoreTypes";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";

const emptyForm = { ownerName: "", role: "", rules: "" };

const STEP_COPY = {
  1: {
    title: "欢迎使用 Veloom · 先确认你的 AI 引擎",
    desc: "支持直连你自己的 OpenAI / Anthropic / Gemini / 兼容 API Key，或本机已登录的官方 CLI 引擎，不绑定厂商云订阅。",
  },
  2: {
    title: "选择你的本地工作区文件夹",
    desc: "工作区文件夹用于存放你的项目文件与交付物，是否纳入 Velo 视野由你自由决定。",
  },
  3: {
    title: "完善 Velo 身份与规则（可选）",
    desc: "Velo 可整理你选择的工作区文本、对话、邮件和随手记。你可以随时在「Velo → 视野」调整读取范围。",
  },
} as const;

interface OnboardingWizardProps {
  open: boolean;
  initialStep?: 1 | 2 | 3;
  providers: ProviderInfo[];
  activeProject: ProjectRecord | null;
  onOpenSettingsProviders: () => void;
  onPickProject: () => Promise<void>;
  onComplete: () => Promise<void>;
  onFirstEnableRun?: () => void;
  onClose: () => void;
}

export function OnboardingWizard({
  open,
  initialStep = 1,
  providers,
  activeProject,
  onOpenSettingsProviders,
  onPickProject,
  onComplete,
  onFirstEnableRun,
  onClose,
}: OnboardingWizardProps) {
  const veloom = useVeloomClient();
  const [step, setStep] = useState<1 | 2 | 3>(initialStep);
  const [form, setForm] = useState(emptyForm);
  const [loaded, setLoaded] = useState<CoreOptions | null>(null);
  const [enableLoom, setEnableLoom] = useState(false);
  const [includeWorkspaceInLoom, setIncludeWorkspaceInLoom] = useState(false);
  const [workspaceDomain, setWorkspaceDomain] = useState<LoomDomainScope>("work");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const wasOpenRef = useRef(false);
  const workspaceTouchedForProjectRef = useRef<string | null>(null);
  const activeProjectId = activeProject?.id ?? null;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const readyProviders = providers.filter((p) => p.ready);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      generation.current++;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const current = ++generation.current;
    workspaceTouchedForProjectRef.current = null;
    setStep(initialStep);
    setLoaded(null);
    setEnableLoom(false);
    setIncludeWorkspaceInLoom(false);
    setForm(emptyForm);
    setError("");
    setSaving(false);
    void veloom.loom2.core
      .overview()
      .then(({ options }) => {
        if (current !== generation.current) return;
        const s = options.selection;
        const pid = activeProjectIdRef.current;
        setForm({ ownerName: s.name, role: s.role, rules: s.rules });
        setLoaded(options);
        setEnableLoom(Boolean(options.enabled));
        if (workspaceTouchedForProjectRef.current !== pid) {
          setIncludeWorkspaceInLoom(Boolean(options.enabled) && Boolean(pid) && s.projectIds.includes(pid!));
          setWorkspaceDomain(pid && s.personalProjectIds?.includes(pid) ? "personal" : "work");
        }
      })
      .catch((err) => {
        if (current === generation.current) setError(formatIpcError(err, "读取 Velo 设置失败"));
      });
  }, [open, initialStep, veloom]);

  useEffect(() => {
    if (!open || !loaded) return;
    if (workspaceTouchedForProjectRef.current === activeProjectId) return;
    const s = loaded.selection;
    setIncludeWorkspaceInLoom(
      Boolean(loaded.enabled) && Boolean(activeProjectId) && s.projectIds.includes(activeProjectId!)
    );
    setWorkspaceDomain(
      activeProjectId && s.personalProjectIds?.includes(activeProjectId) ? "personal" : "work"
    );
  }, [open, activeProjectId, loaded]);

  async function handleFinish(skip = false) {
    const current = generation.current;
    setSaving(true);
    setError("");
    let triggerFirstRun = false;
    try {
      if (!skip) {
        const wantsLoom = enableLoom || (Boolean(activeProject) && includeWorkspaceInLoom);
        if (wantsLoom) {
          if (!loaded) throw new Error("尚未读取当前选择，可以稍后设置");
          const firstEnable = !loaded.enabled;
          let targetOptions = loaded;
          if (!targetOptions.enabled) {
            await veloom.loom2.core.setEnabled(true);
            const refreshed = await veloom.loom2.core.overview();
            targetOptions = refreshed.options;
            if (current === generation.current) setLoaded(targetOptions);
          }
          if (targetOptions.scopeIssue) throw new Error("部分来源已变化，请在 Velo 视野中核对后再调整。");
          const { selection } = targetOptions;
          const includeWorkspace = Boolean(activeProject) && includeWorkspaceInLoom;
          const ids = (previous: string[], include: boolean) =>
            !activeProject
              ? previous
              : [...previous.filter((id) => id !== activeProject.id), ...(include ? [activeProject.id] : [])];
          await veloom.loom2.core.configure(
            {
              ...selection,
              name: form.ownerName,
              role: form.role,
              rules: form.rules,
              captures: firstEnable ? true : selection.captures,
              autoProjectChats: firstEnable
                ? (selection.autoProjectChats ?? true)
                : selection.autoProjectChats,
              projectIds: ids(selection.projectIds, includeWorkspace),
              officeProjectIds: selection.officeProjectIds?.filter(
                (id) => id !== activeProject?.id || includeWorkspaceInLoom
              ),
              personalProjectIds: ids(
                selection.personalProjectIds ?? [],
                includeWorkspace && workspaceDomain === "personal"
              ),
            },
            targetOptions.revision
          );
          triggerFirstRun =
            firstEnable && readyProviders.length > 0 && (includeWorkspace || selection.projectIds.length > 0);
        } else if (loaded?.enabled) {
          await veloom.loom2.core.setEnabled(false);
        }
      }
      if (current === generation.current) {
        await onComplete();
        if (triggerFirstRun) onFirstEnableRun?.();
      }
    } catch (err) {
      if (current === generation.current) setError(formatIpcError(err, "保存引导设置失败"));
    } finally {
      if (current === generation.current) setSaving(false);
    }
  }

  const domainEnabled = !!activeProject && includeWorkspaceInLoom;
  const renderHead = (id: 1 | 2 | 3) => {
    const { title, desc } = STEP_COPY[id];
    return step === id ? (
      <div className="vl-onboarding-head">
        <Dialog.Title className="vl-onboarding-title">{title}</Dialog.Title>
        <Dialog.Description className="vl-onboarding-desc">{desc}</Dialog.Description>
      </div>
    ) : (
      <div className="vl-onboarding-head">
        <h2 className="vl-onboarding-title">{title}</h2>
        <p className="vl-onboarding-desc">{desc}</p>
      </div>
    );
  };
  const panelProps = (id: 1 | 2 | 3) => ({
    className: `vl-onboarding-panel${step === id ? " is-active" : ""}`,
    "aria-hidden": step === id ? undefined : true,
    inert: step === id ? undefined : true,
  });

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay vl-onboarding-overlay" />
        <Dialog.Content className="vl-dialog-content vl-onboarding-modal">
          <div className="vl-onboarding-topbar">
            <div className="vl-onboarding-steps" role="tablist" aria-label="引导步骤">
              {[
                { id: 1 as const, label: "AI 引擎" },
                { id: 2 as const, label: "工作区" },
                { id: 3 as const, label: "Velo" },
              ].map((item) => {
                const isActive = step === item.id;
                const isDone = step > item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`vl-onboarding-step-pill${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                    onClick={() => setStep(item.id)}
                  >
                    <span className="vl-onboarding-step-num" aria-hidden="true">
                      {isDone ? <Check size={10} strokeWidth={2.5} /> : item.id}
                    </span>
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="vl-settings-close"
                aria-label="关闭引导"
                data-tooltip="关闭引导"
                disabled={saving}
              >
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>

          <div className="vl-onboarding-stage">
            <section {...panelProps(1)}>
              {renderHead(1)}
              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row">
                  <span className="vl-onboarding-icon-badge" aria-hidden="true">
                    <Cpu size={16} />
                  </span>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">
                      {readyProviders.length > 0
                        ? `已检测到 ${readyProviders.length} 个可用 AI 引擎`
                        : "尚未检测到就绪的 AI 引擎"}
                    </div>
                    <p className="vl-onboarding-row-sub">
                      {readyProviders.length > 0
                        ? readyProviders
                            .slice(0, 4)
                            .map((p) => p.label)
                            .join(" · ")
                        : "前往设置配置直连 API Key 或登录任意官方 CLI 引擎。"}
                    </p>
                  </div>
                  {readyProviders.length > 0 && <CheckCircle2 size={17} className="vl-onboarding-ok" />}
                </div>

                <div className="vl-onboarding-row">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">引擎与密钥配置</div>
                    <p className="vl-onboarding-row-sub">支持自定义模型接口或本机 CLI 授权，随时可增删切换</p>
                  </div>
                  <button
                    type="button"
                    className="vl-modal-pill-btn vl-onboarding-row-btn"
                    onClick={() => {
                      onClose();
                      onOpenSettingsProviders();
                    }}
                  >
                    <span>前往配置引擎</span>
                    <ArrowUpRight size={13} />
                  </button>
                </div>
              </div>
            </section>

            <section {...panelProps(2)}>
              {renderHead(2)}
              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row">
                  <span className="vl-onboarding-icon-badge" aria-hidden="true">
                    <FolderOpen size={16} />
                  </span>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">
                      {activeProject ? `已打开工作区：${activeProject.name}` : "尚未选择本地工作区"}
                    </div>
                    <p
                      className={`vl-onboarding-row-sub${activeProject ? " is-mono" : ""}`}
                      title={activeProject?.path}
                    >
                      {activeProject
                        ? activeProject.path
                        : "建议选择一个专门存放项目文档、资料与方案的本地文件夹。"}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`vl-modal-pill-btn vl-onboarding-row-btn${activeProject ? "" : " is-primary"}`}
                    onClick={() => void onPickProject()}
                  >
                    <FolderOpen size={13} />
                    <span>{activeProject ? "更换文件夹" : "选择文件夹"}</span>
                  </button>
                </div>

                <div className={`vl-onboarding-row${activeProject ? "" : " is-disabled"}`}>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">纳入 Velo 视野</div>
                    <p className="vl-onboarding-row-sub">
                      只保存范围。启用 Velo 并更新时，近期文本与勾选对话会交给所选模型。
                    </p>
                  </div>
                  <Switch.Root
                    className="vl-switch"
                    aria-label="将该工作区纳入 Velo 视野"
                    checked={!!activeProject && includeWorkspaceInLoom}
                    disabled={saving || !loaded || !activeProject}
                    onCheckedChange={(checked) => {
                      workspaceTouchedForProjectRef.current = activeProjectId;
                      setIncludeWorkspaceInLoom(checked);
                      if (checked) setEnableLoom(true);
                    }}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>

                <div className={`vl-onboarding-row${domainEnabled ? "" : " is-disabled"}`}>
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">工作区归属域</div>
                    <p className="vl-onboarding-row-sub">工作与个人数据按域隔离，默认互不干扰</p>
                  </div>
                  <div className="vl-onboarding-segmented" role="tablist" aria-label="工作区归属域">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workspaceDomain === "work"}
                      className="vl-onboarding-seg-tab"
                      disabled={!domainEnabled}
                      onClick={() => setWorkspaceDomain("work")}
                    >
                      工作
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workspaceDomain === "personal"}
                      className="vl-onboarding-seg-tab"
                      disabled={!domainEnabled}
                      onClick={() => setWorkspaceDomain("personal")}
                    >
                      个人
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section {...panelProps(3)}>
              {renderHead(3)}
              <div className="vl-onboarding-group is-form">
                <div className="vl-onboarding-row">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">启用 Velo（需显式开启）</div>
                    <p className="vl-onboarding-row-sub">
                      未开启时不会读取任何对话或文档；开启后仅在手动或授权计划下整理你勾选的来源。
                    </p>
                  </div>
                  <Switch.Root
                    className="vl-switch"
                    aria-label="启用 Velo"
                    checked={enableLoom}
                    disabled={saving || !loaded}
                    onCheckedChange={(checked) => {
                      setEnableLoom(checked);
                      if (!checked) setIncludeWorkspaceInLoom(false);
                    }}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>
                <div className="vl-onboarding-form-grid">
                  <label className="vl-onboarding-field">
                    <span>你的称呼</span>
                    <input
                      className="vl-onboarding-input"
                      placeholder="例如：张明"
                      value={form.ownerName}
                      disabled={saving || !loaded || !enableLoom}
                      onChange={(e) => setForm({ ...form, ownerName: e.target.value })}
                    />
                  </label>
                  <label className="vl-onboarding-field">
                    <span>当前岗位角色</span>
                    <input
                      className="vl-onboarding-input"
                      placeholder="例如：产品负责人 / 运营经理"
                      value={form.role}
                      disabled={saving || !loaded || !enableLoom}
                      onChange={(e) => setForm({ ...form, role: e.target.value })}
                    />
                  </label>
                  <label className="vl-onboarding-field is-wide">
                    <span>需要遵守的规则</span>
                    <input
                      className="vl-onboarding-input"
                      placeholder="例如，实名名册不发群"
                      value={form.rules}
                      disabled={saving || !loaded || !enableLoom}
                      onChange={(e) => setForm({ ...form, rules: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            </section>
          </div>

          {error && (
            <div role="alert" className="error-banner">
              {error}
            </div>
          )}
          <div className="vl-onboarding-footer">
            <button
              type="button"
              className="vl-modal-text-btn vl-onboarding-skip"
              disabled={saving}
              onClick={() => void handleFinish(true)}
            >
              跳过并关闭引导
            </button>
            <div className="vl-onboarding-footer-actions">
              {step > 1 && (
                <button
                  type="button"
                  className="vl-modal-pill-btn vl-onboarding-nav-btn"
                  disabled={saving}
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                >
                  上一步
                </button>
              )}
              {step < 3 ? (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                >
                  下一步
                </button>
              ) : (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  disabled={saving}
                  onClick={() => void handleFinish()}
                >
                  {activeProject ? <UserCheck size={14} /> : <Sparkles size={14} />}
                  <span>{saving ? "正在保存…" : "完成并开始使用"}</span>
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
