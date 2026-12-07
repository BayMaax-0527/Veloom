import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { CheckCircle2, Cpu, FolderOpen, Sparkles, UserCheck } from "lucide-react";
import type { ProjectRecord, ProviderInfo } from "../../../shared/src/Types.js";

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
  const [ownerName, setOwnerName] = useState("");
  const [ownerPrincipal, setOwnerPrincipal] = useState("");
  const [selfRole, setSelfRole] = useState("");
  const [selfGoal, setSelfGoal] = useState("");
  const [saving, setSaving] = useState(false);

  const readyProviders = providers.filter((p) => p.ready);

  async function handleFinish() {
    setSaving(true);
    try {
      if (activeProject && (ownerName.trim() || ownerPrincipal.trim() || selfRole.trim() || selfGoal.trim())) {
        await window.veloom.loom2
          .setSelfAnchor(activeProject.id, {
            ownerName: ownerName.trim() || "我",
            ownerPrincipal: ownerPrincipal.trim() || "owner",
            role: selfRole.trim(),
            goal: selfGoal.trim(),
          })
          .catch(() => {});
      }
      await onComplete();
    } finally {
      setSaving(false);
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
              { id: 2 as const, label: "2. 本地空间" },
              { id: 3 as const, label: "3. 脉络身份（可选）" },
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
                ? "选择你的首个本地工作空间"
                : "填写个人角色卡，让脉络更懂你的工作"}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {step === 1
              ? "Veloom 支持直连你自己的 OpenAI / Anthropic / Gemini / 兼容 API Key，或本机已登录的官方 CLI 引擎，不绑定厂商云订阅。"
              : step === 2
                ? "所有文档、Word/Excel/PPT 产出物与空间脉络均保存在你本机目录，完全归你掌控。"
                : "帮助脉络准确识别「哪些任务归属你本人」，并按你的岗位目标起草汇报与回复（可随时在脉络页修改）。"}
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
                  <strong>{activeProject ? `已打开空间：${activeProject.name}` : "尚未选择本地工作空间"}</strong>
                  <p>{activeProject ? activeProject.path : "建议选择一个专门存放项目文档、资料与方案的本地文件夹。"}</p>
                </div>
                {activeProject && <CheckCircle2 size={18} className="vl-onboarding-ok" />}
              </div>
              <button type="button" className="btn-primary" onClick={() => void onPickProject()}>
                <FolderOpen size={14} />
                {activeProject ? "更换本地文件夹" : "选择本地项目文件夹"}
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
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                />
              </label>
              <label className="lv2-field">
                <span>工作邮箱 / 账号标识</span>
                <input
                  className="text-input"
                  placeholder="例如：zhangming@company.com"
                  value={ownerPrincipal}
                  onChange={(e) => setOwnerPrincipal(e.target.value)}
                />
              </label>
              <label className="lv2-field">
                <span>当前岗位角色</span>
                <input
                  className="text-input"
                  placeholder="例如：产品负责人 / 运营经理"
                  value={selfRole}
                  onChange={(e) => setSelfRole(e.target.value)}
                />
              </label>
              <label className="lv2-field">
                <span>近期核心目标</span>
                <input
                  className="text-input"
                  placeholder="例如：推进 Q2 重点项目交付与周报沉淀"
                  value={selfGoal}
                  onChange={(e) => setSelfGoal(e.target.value)}
                />
              </label>
            </div>
          )}

          <div className="vl-dialog-footer" style={{ justifyContent: "space-between" }}>
            <button type="button" className="btn-ghost" disabled={saving} onClick={() => void onComplete()}>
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
