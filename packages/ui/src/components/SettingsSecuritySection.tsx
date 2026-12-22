import { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight, ChevronRight, FolderPlus, Plus, RotateCcw, ShieldAlert, X } from "lucide-react";
import type { PermissionPolicy } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";

const DEFAULT_SHELL_ALLOW = [
  "ls *",
  "pwd",
  "cat *",
  "head *",
  "tail *",
  "git status*",
  "git diff*",
  "git log*",
];
const DEFAULT_SHELL_DENY = [
  "rm -rf /*",
  "rm -rf ~*",
  "sudo *",
  "mkfs*",
  "dd if=*",
  "git push --force*",
  "git push -f*",
];
const DEFAULT_PROTECTED_FILES = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_ed25519",
  "*credentials*",
  "*secret*",
];

type SecurityPresetId = "strict" | "balanced" | "fluid";

const SECURITY_PRESETS: ReadonlyArray<{
  id: SecurityPresetId;
  title: string;
  desc: string;
  patch: Partial<PermissionPolicy>;
}> = [
  {
    id: "strict",
    title: "严格审批",
    desc: "读写、Shell 与 MCP 均需逐次确认",
    patch: {
      autoApproveProjectReads: false,
      autoApproveProjectWrites: false,
      requireConfirmForShell: true,
      autoApproveExternalMcpReads: false,
      requireConfirmForExternalWrites: true,
    },
  },
  {
    id: "balanced",
    title: "标准开发（推荐）",
    desc: "项目与只读 MCP 免确认，写入和命令确认",
    patch: {
      autoApproveProjectReads: true,
      autoApproveProjectWrites: false,
      requireConfirmForShell: true,
      autoApproveExternalMcpReads: true,
      requireConfirmForExternalWrites: true,
    },
  },
  {
    id: "fluid",
    title: "高效工作区",
    desc: "项目内读写自动放行，危险命令仍拦截",
    patch: {
      autoApproveProjectReads: true,
      autoApproveProjectWrites: true,
      requireConfirmForShell: true,
      autoApproveExternalMcpReads: true,
      requireConfirmForExternalWrites: true,
    },
  },
];

function detectSecurityPreset(policy: PermissionPolicy | null): SecurityPresetId | null {
  if (!policy) return null;
  for (const preset of SECURITY_PRESETS) {
    const p = preset.patch;
    if (
      Boolean(policy.autoApproveProjectReads) === Boolean(p.autoApproveProjectReads) &&
      Boolean(policy.autoApproveProjectWrites) === Boolean(p.autoApproveProjectWrites) &&
      Boolean(policy.requireConfirmForShell) === Boolean(p.requireConfirmForShell) &&
      Boolean(policy.autoApproveExternalMcpReads) === Boolean(p.autoApproveExternalMcpReads) &&
      (policy.requireConfirmForExternalWrites !== false) === Boolean(p.requireConfirmForExternalWrites)
    ) {
      return preset.id;
    }
  }
  return null;
}

interface SettingsSecuritySectionProps {
  loomiName?: string;
  onOpenLoomi?: () => void;
  onNotice: (message: string | null) => void;
}

function RuleTagEditor({
  items,
  placeholder,
  ariaLabel,
  tone = "neutral",
  disabled,
  onChange,
  onReset,
}: {
  items: string[];
  placeholder: string;
  ariaLabel: string;
  tone?: "neutral" | "danger";
  disabled?: boolean;
  onChange: (next: string[]) => void;
  onReset?: () => void;
}) {
  const [draft, setDraft] = useState("");

  const addRule = () => {
    const clean = draft.trim();
    if (!clean) return;
    if (!items.includes(clean)) {
      onChange([...items, clean]);
    }
    setDraft("");
  };

  return (
    <div className="vl-rule-editor">
      <div className="vl-rule-tags">
        {items.length === 0 ? (
          <span className="vl-rule-empty">暂无规则</span>
        ) : (
          items.map((rule) => (
            <span key={rule} className={`vl-rule-chip${tone === "danger" ? " is-danger" : ""}`}>
              <code>{rule}</code>
              <button
                type="button"
                className="vl-rule-chip-rm"
                data-tooltip={`移除规则 ${rule}`}
                aria-label={`移除规则 ${rule}`}
                disabled={disabled}
                onClick={() => onChange(items.filter((x) => x !== rule))}
              >
                <X size={11} />
              </button>
            </span>
          ))
        )}
      </div>
      <div className="vl-rule-input-row">
        <input
          type="text"
          className="text-input"
          aria-label={ariaLabel}
          placeholder={placeholder}
          disabled={disabled}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addRule();
            }
          }}
        />
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={disabled || !draft.trim()}
          onClick={addRule}
        >
          <Plus size={13} />
          <span>添加</span>
        </button>
        {onReset && (
          <button
            type="button"
            className="vl-modal-text-btn"
            disabled={disabled}
            onClick={onReset}
            data-tooltip="恢复默认规则"
          >
            <RotateCcw size={12} />
            <span>恢复默认</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function SettingsSecuritySection({
  loomiName = "Loomi",
  onOpenLoomi,
  onNotice,
}: SettingsSecuritySectionProps) {
  const { t } = useT();
  const [policy, setPolicy] = useState<PermissionPolicy | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void window.veloom.settings
      .getPermissionPolicy()
      .then((res) => {
        if (active) setPolicy(res);
      })
      .catch((error) => {
        if (active) onNotice(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [onNotice]);

  async function updatePolicy(patch: Partial<PermissionPolicy>, noticeText?: string) {
    if (!policy || saving) return;
    setSaving(true);
    try {
      const updated = await window.veloom.settings.setPermissionPolicy({ ...policy, ...patch });
      setPolicy(updated);
      if (noticeText) onNotice(noticeText);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  async function handleAddTrustedDir() {
    if (!policy) return;
    const picked = await window.veloom.settings.pickDirectory("选择允许 AI 只读访问的项目外信任目录");
    if (!picked) return;
    const current = policy.trustedExternalReadDirs ?? [];
    if (current.includes(picked)) {
      onNotice("该目录已在信任列表中");
      return;
    }
    await updatePolicy({ trustedExternalReadDirs: [...current, picked] }, "已添加项目外只读信任目录");
  }

  async function handleClearSessionApprovals() {
    const res = await window.veloom.settings.clearSessionApprovals();
    onNotice(
      res.clearedSessions > 0
        ? `已清空 ${res.clearedSessions} 个活跃会话中记住的临时工具授权。`
        : "当前没有需要清空的会话临时授权记录。"
    );
  }

  const activePreset = detectSecurityPreset(policy);
  const denyCount = policy?.shellDenyPatterns?.length ?? 0;
  const allowCount = policy?.shellAllowPatterns?.length ?? 0;
  const protectedCount = policy?.protectedFilePatterns?.length ?? 0;
  const trustedCount = policy?.trustedExternalReadDirs?.length ?? 0;

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.security")}</h2>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.security.presetsGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div
            className="vl-security-preset-grid"
            role="radiogroup"
            aria-label={t("settings.security.presetsGroup")}
          >
            {SECURITY_PRESETS.map((preset) => {
              const selected = activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!policy || saving}
                  className={`vl-security-preset-card${selected ? " is-active" : ""}`}
                  onClick={() => void updatePolicy(preset.patch, `已切换安全档位：${preset.title}`)}
                >
                  <div className="vl-security-preset-title">{preset.title}</div>
                  <div className="vl-security-preset-desc">{preset.desc}</div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.security.coreGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.autoReads")}</div>
              <p>AI 读取当前项目内非敏感文件或搜索内容时自动放行</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.security.autoReads")}
              disabled={!policy || saving}
              checked={policy?.autoApproveProjectReads ?? false}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveProjectReads: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.autoWrites")}</div>
              <p>允许直接写入当前项目内非敏感文件（始终禁止越界与密钥文件）</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.security.autoWrites")}
              disabled={!policy || saving}
              checked={policy?.autoApproveProjectWrites ?? false}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveProjectWrites: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.confirmShell")}</div>
              <p>未命中白名单的命令弹窗核对；命中黑名单将直接拒绝</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.security.confirmShell")}
              disabled={!policy || saving}
              checked={policy?.requireConfirmForShell ?? true}
              onCheckedChange={(checked) => void updatePolicy({ requireConfirmForShell: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.rememberSession")}</div>
              <p>同一对话中批准过的同类操作不再重复弹窗</p>
            </div>
            <div className="vl-settings-inline-actions">
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => void handleClearSessionApprovals()}
              >
                <RotateCcw size={13} />
                <span>{t("settings.security.clearCache")}</span>
              </button>
              <Switch.Root
                className="switch-root"
                aria-label={t("settings.security.rememberSession")}
                disabled={!policy || saving}
                checked={policy?.rememberSessionApprovals ?? true}
                onCheckedChange={(checked) => void updatePolicy({ rememberSessionApprovals: checked })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.autoMcpReads")}</div>
              <p>仅对声明为只读查询的 MCP 工具免确认放行（如检索文档、读取日历）</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.security.autoMcpReads")}
              disabled={!policy || saving}
              checked={Boolean(policy?.autoApproveExternalMcpReads)}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveExternalMcpReads: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.confirmMcpWrites")}</div>
              <p>
                开启后，通过 MCP 发送消息或修改外部数据时需逐次确认。除已明确授权的持续委托外，Loomi
                的外发草稿仍需你审阅并签发。
              </p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.security.confirmMcpWrites")}
              disabled={!policy || saving}
              checked={policy?.requireConfirmForExternalWrites !== false}
              onCheckedChange={(checked) => void updatePolicy({ requireConfirmForExternalWrites: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.security.advancedGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">Shell 命令黑 / 白名单</span>
                <span className="vl-disclosure-summary-sub">
                  支持通配符 * 与串联命令逐段校验，黑名单优先级最高
                </span>
              </div>
              <span className="pill-tag">
                拦截 {denyCount} · 放行 {allowCount}
              </span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-setting-label vl-settings-inline-row">
                  <ShieldAlert size={14} />
                  <span>永久拦截黑名单</span>
                </div>
                <RuleTagEditor
                  items={policy?.shellDenyPatterns ?? []}
                  placeholder="新增拦截规则，例如：curl * | sh 或 rm -rf *"
                  ariaLabel="新增 Shell 拦截规则"
                  tone="danger"
                  disabled={!policy || saving}
                  onChange={(next) => void updatePolicy({ shellDenyPatterns: next })}
                  onReset={() =>
                    void updatePolicy({ shellDenyPatterns: DEFAULT_SHELL_DENY }, "已恢复默认 Shell 黑名单")
                  }
                />
              </div>
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-setting-label">自动放行白名单</div>
                <RuleTagEditor
                  items={policy?.shellAllowPatterns ?? []}
                  placeholder="新增自动放行命令，例如：npm test* 或 pytest*"
                  ariaLabel="新增 Shell 自动放行规则"
                  disabled={!policy || saving}
                  onChange={(next) => void updatePolicy({ shellAllowPatterns: next })}
                  onReset={() =>
                    void updatePolicy({ shellAllowPatterns: DEFAULT_SHELL_ALLOW }, "已恢复默认 Shell 白名单")
                  }
                />
              </div>
            </div>
          </details>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">受保护敏感文件规则</span>
                <span className="vl-disclosure-summary-sub">
                  命中规则的密钥与凭据文件严禁自动读取或覆盖写入
                </span>
              </div>
              <span className="pill-tag">{protectedCount} 条规则</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body">
              <RuleTagEditor
                items={policy?.protectedFilePatterns ?? []}
                placeholder="例如：.env、*.pem、*token*"
                ariaLabel="新增敏感文件保护规则"
                tone="danger"
                disabled={!policy || saving}
                onChange={(next) => void updatePolicy({ protectedFilePatterns: next })}
                onReset={() =>
                  void updatePolicy(
                    { protectedFilePatterns: DEFAULT_PROTECTED_FILES },
                    "已恢复默认敏感文件保护列表"
                  )
                }
              />
            </div>
          </details>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">项目外只读信任目录</span>
                <span className="vl-disclosure-summary-sub">允许在当前空间外只读参考指定目录，严禁写入</span>
              </div>
              <span className="pill-tag">{trustedCount} 个目录</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body vl-disclosure-stack">
              <div className="vl-settings-inline-spread">
                <span className="vl-disclosure-summary-sub">添加桌面、下载或公共资料库供 AI 只读查阅</span>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={!policy || saving}
                  onClick={() => void handleAddTrustedDir()}
                >
                  <FolderPlus size={13} />
                  <span>添加目录</span>
                </button>
              </div>
              {trustedCount > 0 ? (
                <div className="vl-trusted-dir-list">
                  {(policy?.trustedExternalReadDirs ?? []).map((dir) => (
                    <div className="vl-trusted-dir-item" key={dir}>
                      <span title={dir}>{dir}</span>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        data-tooltip={`移除信任目录 ${dir}`}
                        aria-label={`移除信任目录 ${dir}`}
                        disabled={saving}
                        onClick={() =>
                          void updatePolicy({
                            trustedExternalReadDirs: (policy?.trustedExternalReadDirs ?? []).filter(
                              (d) => d !== dir
                            ),
                          })
                        }
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="vl-rule-empty">暂未添加项目外信任目录</span>
              )}
            </div>
          </details>

          {onOpenLoomi && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{loomiName} 外发保护与草稿边界</div>
                <p>
                  控制是否完全禁止 {loomiName} 外发消息和邮件，可在「{loomiName}」页面集中调整
                </p>
              </div>
              <button type="button" className="vl-modal-text-btn" onClick={onOpenLoomi}>
                <span>前往 {loomiName} 设置</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          )}
        </div>
      </section>
      <ComputerUsePanel mode="security" />
    </div>
  );
}
