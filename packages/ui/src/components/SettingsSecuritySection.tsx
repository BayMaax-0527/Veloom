import * as Switch from "@radix-ui/react-switch";
import type { PermissionPolicy } from "@veloom/shared";
import { ArrowUpRight, ChevronRight, FolderPlus, Plus, RotateCcw, ShieldAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { confirmAction } from "./ConfirmDialog.js";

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
  const { t } = useT();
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
          <span className="vl-rule-empty">{t("sc.sec.noRules")}</span>
        ) : (
          items.map((rule) => (
            <span key={rule} className={`vl-rule-chip${tone === "danger" ? " is-danger" : ""}`}>
              <code>{rule}</code>
              <button
                type="button"
                className="vl-rule-chip-rm"
                data-tooltip={t("sc.sec.removeRule", { rule })}
                aria-label={t("sc.sec.removeRule", { rule })}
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
            if (isImeComposing(e)) return;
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
          <span>{t("sc.common.add")}</span>
        </button>
        {onReset && (
          <button
            type="button"
            className="vl-modal-text-btn"
            disabled={disabled}
            onClick={() => {
              void confirmAction({
                title: t("sc.sec.resetConfirmTitle"),
                description: t("sc.sec.resetConfirmDesc"),
                confirmLabel: t("sc.sec.resetDefaults"),
                tone: "danger",
              }).then((ok) => {
                if (ok) onReset();
              });
            }}
            data-tooltip={t("sc.sec.resetDefaultsTooltip")}
          >
            <RotateCcw size={12} />
            <span>{t("sc.sec.resetDefaults")}</span>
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
    void getVeloomClient()
      .settings.getPermissionPolicy()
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
      const updated = await getVeloomClient().settings.setPermissionPolicy({ ...policy, ...patch });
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
    try {
      const picked = await getVeloomClient().settings.pickDirectory(t("sc.sec.pickTrustedDir"));
      if (!picked) return;
      const current = policy.trustedExternalReadDirs ?? [];
      if (current.includes(picked)) {
        onNotice(t("sc.sec.trustedDirExists"));
        return;
      }
      await updatePolicy({ trustedExternalReadDirs: [...current, picked] }, t("sc.sec.trustedDirAdded"));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleClearSessionApprovals() {
    try {
      const res = await getVeloomClient().settings.clearSessionApprovals();
      onNotice(
        res.clearedSessions > 0
          ? t("sc.sec.clearedSessions", { count: res.clearedSessions })
          : t("sc.sec.noSessionsToClear")
      );
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error));
    }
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

      <section className="vl-settings-section" data-setting-id="security-presets">
        <header>
          <h3>{t("settings.security.coreGroup")}</h3>
          <p className="vl-settings-section-note">{t("sc.sec.coreNote")}</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("sc.sec.legacyAutoTitle")}</div>
              <p>
                {t("sc.sec.legacyAutoSummary", {
                  reads: policy?.autoApproveProjectReads ? t("sc.sec.permAllow") : t("sc.sec.permAsk"),
                  writes: policy?.autoApproveProjectWrites ? t("sc.sec.permAllow") : t("sc.sec.permAsk"),
                  mcp: policy?.autoApproveExternalMcpReads ? t("sc.sec.permAllow") : t("sc.sec.permAsk"),
                })}
              </p>
            </div>
            {policy &&
              (policy.autoApproveExternalMcpReads ||
                policy.autoApproveProjectWrites ||
                policy.autoApproveProjectReads) && (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={saving}
                  onClick={() =>
                    void updatePolicy(
                      {
                        autoApproveProjectReads: false,
                        autoApproveProjectWrites: false,
                        autoApproveExternalMcpReads: false,
                      },
                      t("sc.sec.revokedLegacyNotice")
                    )
                  }
                >
                  {t("sc.sec.revokeLegacyBtn")}
                </button>
              )}
          </div>
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.security.confirmShell")}</div>
              <p>{t("sc.sec.confirmShellDesc")}</p>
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
              <p>{t("sc.sec.rememberSessionDesc")}</p>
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
              <p>{t("sc.sec.confirmMcpWritesDesc")}</p>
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
          <details className="vl-settings-disclosure" data-setting-id="security-shell">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("sc.sec.shellRulesTitle")}</span>
                <span className="vl-disclosure-summary-sub">{t("sc.sec.shellRulesDesc")}</span>
              </div>
              <span className="pill-tag">
                {t("sc.sec.shellRulesCount", { deny: denyCount, allow: allowCount })}
              </span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-setting-label vl-settings-inline-row">
                  <ShieldAlert size={14} />
                  <span>{t("sc.sec.shellDenyLabel")}</span>
                </div>
                <RuleTagEditor
                  items={policy?.shellDenyPatterns ?? []}
                  placeholder={t("sc.sec.shellDenyPlaceholder")}
                  ariaLabel={t("sc.sec.shellDenyAria")}
                  tone="danger"
                  disabled={!policy || saving}
                  onChange={(next) => void updatePolicy({ shellDenyPatterns: next })}
                  onReset={() =>
                    void updatePolicy(
                      { shellDenyPatterns: DEFAULT_SHELL_DENY },
                      t("sc.sec.shellDenyResetNotice")
                    )
                  }
                />
              </div>
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-setting-label">{t("sc.sec.shellAllowLabel")}</div>
                <RuleTagEditor
                  items={policy?.shellAllowPatterns ?? []}
                  placeholder={t("sc.sec.shellAllowPlaceholder")}
                  ariaLabel={t("sc.sec.shellAllowAria")}
                  disabled={!policy || saving}
                  onChange={(next) => void updatePolicy({ shellAllowPatterns: next })}
                  onReset={() =>
                    void updatePolicy(
                      { shellAllowPatterns: DEFAULT_SHELL_ALLOW },
                      t("sc.sec.shellAllowResetNotice")
                    )
                  }
                />
              </div>
            </div>
          </details>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("sc.sec.protectedFilesTitle")}</span>
                <span className="vl-disclosure-summary-sub">{t("sc.sec.protectedFilesDesc")}</span>
              </div>
              <span className="pill-tag">{t("sc.sec.ruleCount", { count: protectedCount })}</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body">
              <RuleTagEditor
                items={policy?.protectedFilePatterns ?? []}
                placeholder={t("sc.sec.protectedFilesPlaceholder")}
                ariaLabel={t("sc.sec.protectedFilesAria")}
                tone="danger"
                disabled={!policy || saving}
                onChange={(next) => void updatePolicy({ protectedFilePatterns: next })}
                onReset={() =>
                  void updatePolicy(
                    { protectedFilePatterns: DEFAULT_PROTECTED_FILES },
                    t("sc.sec.protectedFilesResetNotice")
                  )
                }
              />
            </div>
          </details>

          <details className="vl-settings-disclosure" data-setting-id="security-mcp">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("sc.sec.trustedDirsTitle")}</span>
                <span className="vl-disclosure-summary-sub">{t("sc.sec.trustedDirsDesc")}</span>
              </div>
              <span className="pill-tag">{t("sc.sec.dirCount", { count: trustedCount })}</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body vl-disclosure-stack">
              <div className="vl-settings-inline-spread">
                <span className="vl-disclosure-summary-sub">{t("sc.sec.trustedDirsHint")}</span>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={!policy || saving}
                  onClick={() => void handleAddTrustedDir()}
                >
                  <FolderPlus size={13} />
                  <span>{t("sc.common.addDir")}</span>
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
                        data-tooltip={t("sc.sec.removeTrustedDir", { dir })}
                        aria-label={t("sc.sec.removeTrustedDir", { dir })}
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
                <span className="vl-rule-empty">{t("sc.sec.trustedDirsEmpty")}</span>
              )}
            </div>
          </details>

          {onOpenLoomi && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sc.sec.loomiOutboundTitle", { loomiName })}</div>
                <p>{t("sc.sec.loomiOutboundDesc", { loomiName })}</p>
              </div>
              <button type="button" className="vl-modal-text-btn" onClick={onOpenLoomi}>
                <span>{t("settings.notifications.openLoomi", { name: loomiName })}</span>
                <ArrowUpRight size={12} />
              </button>
            </div>
          )}
        </div>
      </section>
      <div data-setting-id="security-computer-use">
        <ComputerUsePanel mode="security" />
      </div>
    </div>
  );
}
