import React, { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight, Check, CheckCircle2, Cpu, FolderOpen, Sparkles, UserCheck, X } from "lucide-react";
import type { LoomDomainScope, ProjectRecord, ProviderInfo } from "../../../shared/src/Types.js";
import { GLOBAL_LOOM_ID } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";

const emptyForm = { ownerName: "", ownerPrincipal: "", role: "", goal: "" };

interface OnboardingWizardProps {
  open: boolean;
  providers: ProviderInfo[];
  activeProject: ProjectRecord | null;
  onOpenSettingsProviders: () => void;
  onPickProject: () => Promise<void>;
  onComplete: () => Promise<void>;
  onClose: () => void;
}

export function OnboardingWizard({
  open,
  providers,
  activeProject,
  onOpenSettingsProviders,
  onPickProject,
  onComplete,
  onClose,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [form, setForm] = useState(emptyForm);
  const [loaded, setLoaded] = useState<typeof form | null>(null);
  const [includeWorkspaceInLoom, setIncludeWorkspaceInLoom] = useState(true);
  const [workspaceDomain, setWorkspaceDomain] = useState<LoomDomainScope>("work");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const readyProviders = providers.filter((p) => p.ready);

  useEffect(() => {
    const current = ++generation.current;
    setLoaded(null);
    setForm(emptyForm);
    setError("");
    setSaving(false);
    if (open) {
      void window.veloom.loom2
        .getWorkspaceState(GLOBAL_LOOM_ID)
        .then(({ selfAnchor, externalSources }) => {
          if (current !== generation.current) return;
          const initial = {
            ownerName: selfAnchor?.ownerName ?? "",
            ownerPrincipal: selfAnchor?.ownerPrincipal ?? "",
            role: selfAnchor?.role ?? "",
            goal: selfAnchor?.goal ?? "",
          };
          setForm(initial);
          setLoaded(initial);
          if (activeProject) {
            const existing = externalSources.find(
              (s) => s.sourceType === "workspace" && s.sourceId === `workspace:${activeProject.id}`
            );
            if (existing) {
              setIncludeWorkspaceInLoom(existing.enabled);
              setWorkspaceDomain(existing.domainScope ?? "work");
            }
          }
        })
        .catch((err) => {
          if (current === generation.current) setError(formatIpcError(err, "读取个人脉络身份卡失败"));
        });
    }
    return () => {
      generation.current++;
    };
  }, [open, activeProject?.id]);

  async function handleFinish(skip = false) {
    const current = generation.current;
    setSaving(true);
    try {
      if (!skip) {
        if (activeProject) {
          await window.veloom.loom2.upsertExternalSource(GLOBAL_LOOM_ID, {
            sourceId: `workspace:${activeProject.id}`,
            pluginId: activeProject.path,
            displayName: activeProject.name,
            sourceType: "workspace",
            enabled: includeWorkspaceInLoom,
            domainScope: workspaceDomain,
            scopeInstruction: "",
            allowedReadTools: [],
            enhancedCollectorId: null,
          });
        }
        if (loaded) {
          const patch: Partial<typeof form> = {};
          for (const key of Object.keys(form) as Array<keyof typeof form>) {
            if (form[key] !== loaded[key]) patch[key] = form[key].trim();
          }
          if (Object.keys(patch).length) await window.veloom.loom2.setSelfAnchor(GLOBAL_LOOM_ID, patch);
        }
      }
      if (current === generation.current) await onComplete();
    } catch (err) {
      if (current === generation.current) setError(formatIpcError(err, "保存引导设置失败"));
    } finally {
      if (current === generation.current) setSaving(false);
    }
  }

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
                { id: 3 as const, label: "个人脉络" },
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

          <div className="vl-onboarding-head">
            <Dialog.Title className="vl-onboarding-title">
              {step === 1
                ? "欢迎使用 Veloom · 先确认你的 AI 引擎"
                : step === 2
                  ? "选择你的本地工作区文件夹"
                  : "完善个人脉络身份卡（可选）"}
            </Dialog.Title>
            <Dialog.Description className="vl-onboarding-desc">
              {step === 1
                ? "支持直连你自己的 OpenAI / Anthropic / Gemini / 兼容 API Key，或本机已登录的官方 CLI 引擎，不绑定厂商云订阅。"
                : step === 2
                  ? "工作区文件夹用于存放你的项目文件与交付物，是否纳入个人脉络由你自由决定。"
                  : "个人脉络全局唯一，用于串联工作区、邮件、日程与速记；工作与个人待办严格隔离，随时可在「脉络 → 配置」调整。"}
            </Dialog.Description>
          </div>

          {step === 1 && (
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
          )}

          {step === 2 && (
            <div className="vl-onboarding-group">
              <div className="vl-onboarding-row">
                <span className="vl-onboarding-icon-badge" aria-hidden="true">
                  <FolderOpen size={16} />
                </span>
                <div className="vl-onboarding-row-copy">
                  <div className="vl-onboarding-row-title">
                    {activeProject ? `已打开工作区：${activeProject.name}` : "尚未选择本地工作区"}
                  </div>
                  <p className={`vl-onboarding-row-sub${activeProject ? " is-mono" : ""}`} title={activeProject?.path}>
                    {activeProject ? activeProject.path : "建议选择一个专门存放项目文档、资料与方案的本地文件夹。"}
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

              {activeProject && (
                <>
                  <div className="vl-onboarding-row">
                    <div className="vl-onboarding-row-copy">
                      <div className="vl-onboarding-row-title">纳入个人脉络感知</div>
                      <p className="vl-onboarding-row-sub">开启后可自动关联该工作区内的文档、进度与待办</p>
                    </div>
                    <Switch.Root
                      className="vl-switch"
                      aria-label="将该工作区纳入个人脉络感知"
                      checked={includeWorkspaceInLoom}
                      onCheckedChange={setIncludeWorkspaceInLoom}
                    >
                      <Switch.Thumb className="vl-switch-thumb" />
                    </Switch.Root>
                  </div>

                  {includeWorkspaceInLoom && (
                    <div className="vl-onboarding-row">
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
                          onClick={() => setWorkspaceDomain("work")}
                        >
                          工作
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={workspaceDomain === "personal"}
                          className="vl-onboarding-seg-tab"
                          onClick={() => setWorkspaceDomain("personal")}
                        >
                          个人
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="vl-onboarding-group is-form">
              <div className="vl-onboarding-form-grid">
                <label className="vl-onboarding-field">
                  <span>你的称呼</span>
                  <input
                    className="vl-onboarding-input"
                    placeholder="例如：张明"
                    value={form.ownerName}
                    disabled={saving || !loaded}
                    onChange={(e) => setForm({ ...form, ownerName: e.target.value })}
                  />
                </label>
                <label className="vl-onboarding-field">
                  <span>当前岗位角色</span>
                  <input
                    className="vl-onboarding-input"
                    placeholder="例如：产品负责人 / 运营经理"
                    value={form.role}
                    disabled={saving || !loaded}
                    onChange={(e) => setForm({ ...form, role: e.target.value })}
                  />
                </label>
                <label className="vl-onboarding-field is-wide">
                  <span>工作邮箱 / 账号标识</span>
                  <input
                    className="vl-onboarding-input"
                    placeholder="例如：zhangming@company.com"
                    value={form.ownerPrincipal}
                    disabled={saving || !loaded}
                    onChange={(e) => setForm({ ...form, ownerPrincipal: e.target.value })}
                  />
                </label>
                <label className="vl-onboarding-field is-wide">
                  <span>近期核心目标</span>
                  <input
                    className="vl-onboarding-input"
                    placeholder="例如：推进 Q4 重点项目交付与个人节奏平衡"
                    value={form.goal}
                    disabled={saving || !loaded}
                    onChange={(e) => setForm({ ...form, goal: e.target.value })}
                  />
                </label>
              </div>
            </div>
          )}

          {error && <div role="alert" className="error-banner">{error}</div>}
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
