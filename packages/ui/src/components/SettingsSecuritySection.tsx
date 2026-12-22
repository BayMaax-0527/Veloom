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
          <h3>{t("settings.security.coreGroup")}</h3>
          <p className="vl-settings-section-note">
            在对话输入框的模型菜单中选择授权模式。下方安全限制适用于所有任务，切换档位不会解除禁令。
          </p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">沿用原设置 · 自动批准范围</div>
              <p>
                项目读取 {policy?.autoApproveProjectReads ? "允许" : "询问"} · 新建成果{" "}
                {policy?.autoApproveProjectWrites ? "允许" : "询问"} · 可信外部读取{" "}
                {policy?.autoApproveExternalMcpReads ? "允许" : "询问"}
              </p>
            </div>
            {policy &&
              (policy.autoApproveExternalMcpReads ||
                policy.autoApproveProjectWrites ||
                policy.autoApproveProjectReads) && (
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  disabled={saving}
                  onClick={() =>
                    void updatePolicy(
                      {
                        autoApproveProjectReads: false,
                        autoApproveProjectWrites: false,
                        autoApproveExternalMcpReads: false,
                      },
                      "已撤销原设置的自动批准"
                    )
                  }
                >
                  撤销自动批准
                </button>
              )}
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
