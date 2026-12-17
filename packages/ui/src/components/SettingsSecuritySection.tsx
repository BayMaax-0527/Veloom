import { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { FolderPlus, Plus, RotateCcw, ShieldAlert, X } from "lucide-react";
import { canConfigureVelo, VeloUnavailable, type VeloSettings } from "./SettingsVeloControls.js";
import type { PermissionPolicy } from "../../../shared/src/Types.js";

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
  velo?: VeloSettings;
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

export function SettingsSecuritySection({ onNotice, velo }: SettingsSecuritySectionProps) {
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

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>权限与安全</h2>
        <p>细粒度划定工作区读写、Shell 命令黑白名单、敏感文件保护、外部 MCP 工具与项目外目录的安全边界。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>Velo 外发</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">禁止 Velo 外发消息和邮件</div>
              <p>开启后仍可准备草稿。关闭后仍需本人签发，并遵守已有的外发限制。</p>
              {velo?.options && !velo.options.enabled && <p>请先启用 Velo。</p>}
              {velo?.options?.scopeIssue && <p>请先在「视野」核对已变化的来源。</p>}
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="禁止 Velo 外发消息和邮件"
              disabled={!canConfigureVelo(velo)}
              checked={!!velo?.options?.selection.blockOutbound}
              onCheckedChange={(blockOutbound) => void velo?.save({ blockOutbound })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
          <VeloUnavailable velo={velo} />
        </div>
      </section>
      <section className="vl-settings-section">
        <header>
          <h3>基础工作区读写策略</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动放行项目只读与检索</div>
              <p>AI 读取当前项目内非敏感文件或搜索项目内容时自动放行。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="自动放行项目只读与检索"
              disabled={!policy || saving}
              checked={policy?.autoApproveProjectReads ?? false}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveProjectReads: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动放行项目内文件写入</div>
              <p>允许 AI 直接写入当前项目目录内非敏感文件（始终禁止越界路径与受保护密钥文件）。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="自动放行项目内文件写入"
              disabled={!policy || saving}
              checked={policy?.autoApproveProjectWrites ?? false}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveProjectWrites: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">执行本机 Shell 命令前必须确认</div>
              <p>未命中白名单的 Shell 命令均弹出审批卡片供你核对完整命令；命中黑名单将直接拒绝。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="执行本机 Shell 命令前必须确认"
              disabled={!policy || saving}
              checked={policy?.requireConfirmForShell ?? true}
              onCheckedChange={(checked) => void updatePolicy({ requireConfirmForShell: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">当前会话记住已批准操作</div>
              <p>同一对话中批准过的同类操作后续不再重复弹窗，可随时一键清空缓存。</p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <button
                type="button"
                className="vl-modal-pill-btn"
                onClick={() => void handleClearSessionApprovals()}
              >
                <RotateCcw size={13} />
                <span>清空授权缓存</span>
              </button>
              <Switch.Root
                className="switch-root"
                aria-label="当前会话记住已批准操作"
                disabled={!policy || saving}
                checked={policy?.rememberSessionApprovals ?? true}
                onCheckedChange={(checked) => void updatePolicy({ rememberSessionApprovals: checked })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>Shell 命令规则</h3>
          <p>
            支持通配符 <code>*</code>；黑名单优先级最高，即便是串联命令（<code>&amp;&amp;</code> /{" "}
            <code>;</code> / <code>|</code>）也会逐段校验。
          </p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="vl-setting-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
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

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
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
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>敏感文件保护与外部 MCP 边界</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div>
              <div className="vl-setting-label">受保护敏感文件规则</div>
              <p>命中下列文件名或通配符的文件将禁止 AI 自动读取或覆盖写入。</p>
            </div>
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

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动放行只读型外部 MCP 工具</div>
              <p>仅对声明为只读查询的 MCP 工具免确认放行（如检索文档、读取日历列表）。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="自动放行只读型外部 MCP 工具"
              disabled={!policy || saving}
              checked={Boolean(policy?.autoApproveExternalMcpReads)}
              onCheckedChange={(checked) => void updatePolicy({ autoApproveExternalMcpReads: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">外发与写入类 MCP 操作始终要求确认</div>
              <p>开启后，通过 MCP 发送消息或修改外部数据时需逐次确认。Velo 的外发草稿仍需你审阅并签发。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="外发与写入类 MCP 操作始终要求确认"
              disabled={!policy || saving}
              checked={policy?.requireConfirmForExternalWrites !== false}
              onCheckedChange={(checked) => void updatePolicy({ requireConfirmForExternalWrites: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div>
                <div className="vl-setting-label">项目外只读信任目录</div>
                <p>允许 AI 在当前空间外只读参考指定目录（如桌面、下载或公共资料库），严禁写入。</p>
              </div>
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
            {(policy?.trustedExternalReadDirs?.length ?? 0) > 0 && (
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
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
