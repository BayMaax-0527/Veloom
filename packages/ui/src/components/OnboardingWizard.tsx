import React, { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { CheckCircle2, Cpu, FolderOpen, Sparkles, UserCheck } from "lucide-react";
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
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content vl-onboarding-modal">
          <div className="vl-onboarding-steps" aria-label="引导步骤">
            {[
              { id: 1 as const, label: "1. AI 引擎" },
              { id: 2 as const, label: "2. 工作区" },
              { id: 3 as const, label: "3. 个人脉络（可选）" },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                className={`vl-onboarding-step-pill ${step === item.id ? "active" : step > item.id ? "done" : ""}`}
                onClick={() => setStep(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <Dialog.Title className="vl-dialog-title">
            {step === 1
              ? "欢迎使用 Veloom · 先确认你的 AI 引擎"
              : step === 2
                ? "选择你的本地工作区文件夹"
                : "完善个人脉络身份卡（工作与个人自动隔离）"}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {step === 1
              ? "Veloom 支持直连你自己的 OpenAI / Anthropic / Gemini / 兼容 API Key，或本机已登录的官方 CLI 引擎，不绑定厂商云订阅。"
              : step === 2
                ? "工作区文件夹用于存放你的项目文件与交付物，是否纳入个人脉络由你自由决定。"
                : "个人脉络全局唯一，用于串联你的工作区、邮件、日程与速记；工作与个人待办严格隔离，随时可在「脉络 → 配置」调整。"}
          </Dialog.Description>

          {step === 1 && (
            <div className="vl-onboarding-card">
              <div className="vl-onboarding-status">
                <Cpu size={18} />
                <div>
                  <strong>
                    {readyProviders.length > 0
                      ? `已检测到 ${readyProviders.length} 个可用 AI 引擎`
                      : "尚未检测到就绪的 AI 引擎"}
                  </strong>
                  <p>
                    {readyProviders.length > 0
                      ? readyProviders
                          .slice(0, 4)
                          .map((p) => p.label)
                          .join(" · ")
                      : "点击下方按钮前往配置直连 API Key 或登录任意官方 CLI 引擎。"}
                  </p>
                </div>
                {readyProviders.length > 0 && <CheckCircle2 size={18} className="vl-onboarding-ok" />}
              </div>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  onClose();
                  onOpenSettingsProviders();
                }}
              >
                前往配置 API Key / CLI 引擎
              </button>
            </div>
          )}

          {step === 2 && (
            <div className="vl-onboarding-card">
              <div className="vl-onboarding-status">
                <FolderOpen size={18} />
                <div>
                  <strong>{activeProject ? `已打开工作区：${activeProject.name}` : "尚未选择本地工作区"}</strong>
                  <p>{activeProject ? activeProject.path : "建议选择一个专门存放项目文档、资料与方案的本地文件夹。"}</p>
                </div>
                {activeProject && <CheckCircle2 size={18} className="vl-onboarding-ok" />}
              </div>
              {activeProject && (
                <div className="vl-onboarding-loom-optin">
                  <label className="vl-onboarding-check">
                    <input
                      type="checkbox"
                      checked={includeWorkspaceInLoom}
                      onChange={(e) => setIncludeWorkspaceInLoom(e.target.checked)}
                    />
                    <span>将该工作区纳入个人脉络感知</span>
                  </label>
                  {includeWorkspaceInLoom && (
                    <div className="vl-domain-toggle sm" role="group" aria-label="工作区归属域">
                      <button
                        type="button"
                        className={workspaceDomain === "work" ? "is-active" : undefined}
                        onClick={() => setWorkspaceDomain("work")}
                      >
                        工作
                      </button>
                      <button
                        type="button"
                        className={workspaceDomain === "personal" ? "is-active" : undefined}
                        onClick={() => setWorkspaceDomain("personal")}
                      >
                        个人
                      </button>
                    </div>
                  )}
                </div>
              )}
              <button type="button" className="btn-primary" onClick={() => void onPickProject()}>
                <FolderOpen size={14} />
                {activeProject ? "更换工作区文件夹" : "选择本地工作区文件夹"}
              </button>
            </div>
          )}

          {step === 3 && (
            <div className="lv2-form-grid">
              <label className="lv2-field">
                <span>你的称呼</span>
                <input
                  className="text-input"
                  placeholder="例如：张明"
                  value={form.ownerName}
                  disabled={saving || !loaded}
                  onChange={(e) => setForm({ ...form, ownerName: e.target.value })}
                />
              </label>
              <label className="lv2-field">
                <span>工作邮箱 / 账号标识</span>
                <input
                  className="text-input"
                  placeholder="例如：zhangming@company.com"
                  value={form.ownerPrincipal}
                  disabled={saving || !loaded}
                  onChange={(e) => setForm({ ...form, ownerPrincipal: e.target.value })}
                />
              </label>
              <label className="lv2-field">
                <span>当前岗位角色</span>
                <input
                  className="text-input"
                  placeholder="例如：产品负责人 / 运营经理"
                  value={form.role}
                  disabled={saving || !loaded}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                />
              </label>
              <label className="lv2-field">
                <span>近期核心目标</span>
                <input
                  className="text-input"
                  placeholder="例如：推进 Q4 重点项目交付与个人节奏平衡"
                  value={form.goal}
                  disabled={saving || !loaded}
                  onChange={(e) => setForm({ ...form, goal: e.target.value })}
                />
              </label>
            </div>
          )}

          {error && <div role="alert" className="error-banner">{error}</div>}
          <div className="vl-dialog-footer" style={{ justifyContent: "space-between" }}>
            <button type="button" className="btn-ghost" disabled={saving} onClick={() => void handleFinish(true)}>
              跳过并关闭引导
            </button>
            <div style={{ display: "flex", gap: 8 }}>
              {step > 1 && (
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={saving}
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                >
                  上一步
                </button>
              )}
              {step < 3 ? (
                <button type="button" className="btn-primary" onClick={() => setStep((s) => (s === 1 ? 2 : 3))}>
                  下一步
                </button>
              ) : (
                <button type="button" className="btn-primary" disabled={saving} onClick={() => void handleFinish()}>
                  {activeProject ? <UserCheck size={14} /> : <Sparkles size={14} />}
                  {saving ? "正在保存…" : "完成并开始使用"}
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
