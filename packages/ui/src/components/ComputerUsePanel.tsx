import {
  COMPUTER_USE_PLUGIN_ID,
  type ComputerUsePermissionLight,
  type ComputerUseRoutePolicy,
  type ComputerUseStatusSnapshot,
} from "@veloom/shared";
import type { I18nKey } from "@veloom/shared/I18n.js";
import {
  Copy,
  Download,
  ExternalLink,
  FolderSearch,
  MonitorCog,
  OctagonX,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import styles from "./ComputerUsePanel.module.css";

export interface ComputerUsePanelProps {
  mode: "plugin" | "security";
  onNotice?: (text: string, kind?: "info" | "error") => void;
}

const ROUTE_OPTIONS: ReadonlyArray<{
  value: ComputerUseRoutePolicy;
  labelKey: I18nKey;
  descKey: I18nKey;
}> = [
  {
    value: "auto",
    labelKey: "sp.cua.routeAutoLabel",
    descKey: "sp.cua.routeAutoDesc",
  },
  {
    value: "direct_only",
    labelKey: "sp.cua.routeDirectLabel",
    descKey: "sp.cua.routeDirectDesc",
  },
  {
    value: "force_inject",
    labelKey: "sp.cua.routeForceLabel",
    descKey: "sp.cua.routeForceDesc",
  },
];

function lightLabel(
  light: ComputerUsePermissionLight,
  t: (key: I18nKey) => string
): { text: string; cls: string } {
  if (light === "granted") return { text: t("sp.common.granted"), cls: styles.dotOk };
  if (light === "denied") return { text: t("sp.cua.lightDenied"), cls: styles.dotWarn };
  if (light === "unsupported") return { text: t("sp.cua.lightUnsupported"), cls: styles.dotNeutral };
  return { text: t("sp.cua.lightPending"), cls: styles.dotNeutral };
}

export function ComputerUsePanel({ mode, onNotice }: ComputerUsePanelProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const [status, setStatus] = useState<ComputerUseStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const statusSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    try {
      const next = await client.computerUse.getStatus();
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      setStatus(next);
    } catch {
      // ignore if unavailable in detached preview
    } finally {
      if (mountedRef.current && seq === statusSeqRef.current) setLoading(false);
    }
  }, [client.computerUse]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  async function handleRoutePolicy(nextPolicy: ComputerUseRoutePolicy) {
    if (busy || !status || status.routePolicy === nextPolicy) return;
    setBusy(true);
    const seq = ++statusSeqRef.current;
    try {
      const next = await client.computerUse.setRoutePolicy(nextPolicy);
      if (mountedRef.current && seq === statusSeqRef.current) {
        setStatus(next);
        onNotice?.(t("sp.cua.routeUpdated"));
      }
    } catch {
      if (mountedRef.current) onNotice?.(t("sp.cua.routeUpdateFailed"), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleRemoveRule(appKey: string, appName: string) {
    if (busy) return;
    setBusy(true);
    const seq = ++statusSeqRef.current;
    try {
      const next = await client.computerUse.removeAppRule(appKey);
      if (mountedRef.current && seq === statusSeqRef.current) {
        setStatus(next);
        onNotice?.(t("sp.cua.ruleRevoked", { app: appName }));
      }
    } catch {
      if (mountedRef.current) onNotice?.(t("sp.cua.ruleRevokeFailed"), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleInstallRuntime() {
    if (busy) return;
    setBusy(true);
    const seq = ++statusSeqRef.current;
    try {
      const res = await client.computerUse.installRuntime();
      if (!mountedRef.current) return;
      if (seq === statusSeqRef.current) setStatus(res.status);
      if (res.ok) {
        onNotice?.(t("sp.cua.runtimeReadyNotice"));
      } else {
        onNotice?.(res.error || t("sp.cua.runtimeInstallFailedHint"), "error");
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotice?.(err instanceof Error ? err.message : t("sp.cua.runtimeInstallFailed"), "error");
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleOpenPermission(kind: "accessibility" | "screen") {
    if (busy) return;
    setBusy(true);
    try {
      const res = await client.computerUse.openPermissionSettings(kind);
      if (mountedRef.current && res.copiedPath) {
        onNotice?.(t("sp.cua.openPermCopiedNotice"));
      }
    } catch {
      if (mountedRef.current) onNotice?.(t("sp.cua.openPermFailed"), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleCopyHelperPath() {
    const target = status?.helperAppPath;
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target);
      if (mountedRef.current) onNotice?.(t("sp.cua.copyPathNotice"));
    } catch {
      if (mountedRef.current) onNotice?.(t("sp.cua.copyPathFailed"), "error");
    }
  }

  async function handleEmergencyStop() {
    if (busy) return;
    setBusy(true);
    statusSeqRef.current += 1;
    try {
      const res = await client.computerUse.emergencyStop();
      if (!mountedRef.current) return;
      onNotice?.(
        res.abortedCount > 0
          ? t("sp.cua.emergencyStopped", { count: res.abortedCount })
          : t("sp.cua.noActiveSession")
      );
      await refresh();
    } catch {
      if (mountedRef.current) onNotice?.(t("sp.cua.emergencyStopFailed"), "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  if (loading && mode === "security") return null;
  if (mode === "security" && (!status || (!status.installed && status.appRules.length === 0))) {
    return null;
  }

  if (mode === "security" && status) {
    return (
      <section className="vl-settings-section" aria-label={t("sp.cua.securitySectionAria")}>
        <header>
          <h3>{t("sp.cua.securitySectionTitle")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className={styles.securityWrap}>
            <div className={styles.securityNote}>
              <ShieldCheck size={14} />
              <span>
                {t("sp.cua.securityIsolationNote", {
                  shortcut: status.killShortcut || (status.platform === "darwin" ? "⌘⇧Esc" : "Ctrl+Alt+Esc"),
                })}
                {status.killShortcutRegistered === false ? t("sp.cua.killHotkeyUnavailableInline") : ""}
              </span>
            </div>
            {status.appRules.length === 0 ? (
              <div className={styles.empty}>{t("sp.cua.securityEmptyRules")}</div>
            ) : (
              <div className={styles.ruleList}>
                {status.appRules.map((rule) => (
                  <div key={rule.appKey} className={styles.ruleRow}>
                    <div className={styles.ruleInfo}>
                      <span className={styles.ruleName}>{rule.appName}</span>
                      <span
                        className={`${styles.ruleBadge} ${
                          rule.decision === "always_allow" ? styles.ruleBadgeAllow : styles.ruleBadgeDeny
                        }`}
                      >
                        {rule.decision === "always_allow"
                          ? t("sp.cua.decisionAllow")
                          : t("sp.cua.decisionDeny")}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.revokeBtn}
                      disabled={busy}
                      onClick={() => void handleRemoveRule(rule.appKey, rule.appName)}
                    >
                      <Trash2 size={13} />
                      <span>{t("sp.cua.revoke")}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  const accLight = lightLabel(status?.accessibility ?? "unknown", t);
  const screenLight = lightLabel(status?.screenRecording ?? "unknown", t);
  const isMac = (status?.platform ?? "darwin") === "darwin";

  return (
    <div className={styles.panel} data-cua-plugin-id={COMPUTER_USE_PLUGIN_ID}>
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <MonitorCog size={15} />
            <strong>{t("sp.cua.backendCardTitle")}</strong>
          </div>
          <div className={styles.headActions}>
            {status?.activeKillSwitch && (
              <button
                type="button"
                className={styles.dangerBtn}
                disabled={busy}
                onClick={() => void handleEmergencyStop()}
              >
                <OctagonX size={13} />
                <span>{t("sp.cua.emergencyStop")}</span>
              </button>
            )}
            <button type="button" className={styles.ghostBtn} disabled={busy} onClick={() => void refresh()}>
              <RefreshCw size={13} />
              <span>{t("sp.cua.recheck")}</span>
            </button>
          </div>
        </div>
        <div className={styles.kvList}>
          <div className={styles.kvRow}>
            <span>{t("sp.cua.preferredBackend")}</span>
            <strong>{status?.backendLabel ?? "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)"}</strong>
          </div>
          <div className={styles.kvRow}>
            <span>{t("sp.cua.localStatus")}</span>
            <strong>
              {status?.cliPath
                ? status.versionOk
                  ? t("sp.cua.statusReadyVersion", { version: status.cliVersion ?? "" })
                  : t("sp.cua.statusVersionTooLow", {
                      current: status.cliVersion ?? t("sp.cua.unknownVersion"),
                      min: status.minVersion,
                    })
                : t("sp.cua.dshNotFound")}
            </strong>
          </div>
          {status?.dataDirRoot && (
            <div className={styles.kvRow}>
              <span>{t("sp.cua.isolatedDir")}</span>
              <code className={styles.codePath}>{status.dataDirRoot}</code>
            </div>
          )}
        </div>
        {(!status?.cliPath || !status.versionOk) && (
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => void handleInstallRuntime()}
            >
              <Download size={13} />
              <span>{busy ? t("sp.cua.installingRuntime") : t("sp.cua.installRuntimeBtn")}</span>
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy}
              onClick={() =>
                void client.files.openExternalUrl(
                  status?.officialDownloadUrl || "https://github.com/deepseek-ai/deepseek-harness"
                )
              }
            >
              <ExternalLink size={13} />
              <span>{t("sp.cua.officialRepo")}</span>
            </button>
          </div>
        )}
      </div>

      {isMac && (
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <div className={styles.titleRow}>
              <ShieldAlert size={15} />
              <strong>{t("sp.cua.macPermCardTitle")}</strong>
            </div>
            <span className={styles.mutedHint}>{t("sp.cua.autoRecheckHint")}</span>
          </div>
          <div className={styles.mutedHint}>{t("sp.cua.macPermGuide")}</div>
          <div className={styles.lightGrid}>
            <div className={styles.lightItem}>
              <span className={`${styles.dot} ${accLight.cls}`} />
              <div className={styles.lightText}>
                <strong>{t("sp.cua.accessibilityLabel")}</strong>
                <span>{accLight.text}</span>
              </div>
              <button
                type="button"
                className={status?.accessibility === "granted" ? styles.ghostBtn : styles.primaryBtn}
                disabled={busy || !status?.helperAppPath}
                onClick={() => void handleOpenPermission("accessibility")}
              >
                {status?.accessibility === "granted" ? t("sp.cua.openSettings") : t("sp.cua.authorize")}
              </button>
            </div>
            <div className={styles.lightItem}>
              <span className={`${styles.dot} ${screenLight.cls}`} />
              <div className={styles.lightText}>
                <strong>{t("sp.cua.screenRecordingLabel")}</strong>
                <span>{screenLight.text}</span>
              </div>
              <button
                type="button"
                className={status?.screenRecording === "granted" ? styles.ghostBtn : styles.primaryBtn}
                disabled={busy || !status?.helperAppPath}
                onClick={() => void handleOpenPermission("screen")}
              >
                {status?.screenRecording === "granted" ? t("sp.cua.openSettings") : t("sp.cua.authorize")}
              </button>
            </div>
          </div>
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!status?.helperAppPath}
              onClick={() => void handleCopyHelperPath()}
            >
              <Copy size={13} />
              <span>{t("sp.cua.copyHelperPath")}</span>
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!status?.helperAppPath && !status?.cliPath}
              onClick={() => void client.computerUse.revealHelper()}
            >
              <FolderSearch size={13} />
              <span>{t("sp.cua.revealHelperInFinder")}</span>
            </button>
          </div>
        </div>
      )}

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <ShieldCheck size={15} />
            <strong>{t("sp.cua.routeCardTitle")}</strong>
          </div>
        </div>
        <div className={styles.radioList} role="radiogroup" aria-label={t("sp.cua.routeGroupAria")}>
          {ROUTE_OPTIONS.map((opt) => {
            const active = (status?.routePolicy ?? "auto") === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                className={`${styles.radioItem}${active ? ` ${styles.radioItemActive}` : ""}`}
                onClick={() => void handleRoutePolicy(opt.value)}
              >
                <span className={styles.radioLabel}>{t(opt.labelKey)}</span>
                <span className={styles.radioDesc}>{t(opt.descKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.titleRow}>
            <ShieldCheck size={15} />
            <strong>{t("sp.cua.appsCardTitle")}</strong>
          </div>
          <span className={styles.mutedHint}>
            {status?.killShortcutRegistered === false
              ? t("sp.cua.killHotkeyUnavailable")
              : t("sp.cua.killHotkey", {
                  shortcut: status?.killShortcut || (isMac ? "⌘⇧Esc" : "Ctrl+Alt+Esc"),
                })}
          </span>
        </div>
        {!status?.appRules.length ? (
          <div className={styles.empty}>{t("sp.cua.appsEmpty")}</div>
        ) : (
          <div className={styles.ruleList}>
            {status.appRules.map((rule) => (
              <div key={rule.appKey} className={styles.ruleRow}>
                <div className={styles.ruleInfo}>
                  <span className={styles.ruleName}>{rule.appName}</span>
                  <span
                    className={`${styles.ruleBadge} ${
                      rule.decision === "always_allow" ? styles.ruleBadgeAllow : styles.ruleBadgeDeny
                    }`}
                  >
                    {rule.decision === "always_allow" ? t("sp.cua.decisionAllow") : t("sp.cua.decisionDeny")}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.revokeBtn}
                  disabled={busy}
                  onClick={() => void handleRemoveRule(rule.appKey, rule.appName)}
                >
                  <Trash2 size={13} />
                  <span>{t("sp.cua.revoke")}</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
