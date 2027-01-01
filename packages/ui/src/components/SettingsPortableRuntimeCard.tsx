import type { PortableRuntimeProgress, PortableRuntimeSource, PortableRuntimeStatus } from "@veloom/shared";
import { CheckCircle2, ChevronRight, Download, Loader2, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { formatSpeechBytes } from "./SpeechVoiceBar.js";

interface SettingsPortableRuntimeCardProps {
  onNotice?: (message: string | null) => void;
  onRuntimeChanged?: () => void;
}

export function SettingsPortableRuntimeCard({
  onNotice,
  onRuntimeChanged,
}: SettingsPortableRuntimeCardProps) {
  const { t } = useT();
  const [status, setStatus] = useState<PortableRuntimeStatus | null>(null);
  const [progress, setProgress] = useState<PortableRuntimeProgress | null>(null);
  const [source, setSource] = useState<PortableRuntimeSource>("auto");
  const [busy, setBusy] = useState<"install" | "uninstall" | null>(null);
  const mountedRef = useRef(true);
  const statusSeqRef = useRef(0);
  const onRuntimeChangedRef = useRef(onRuntimeChanged);
  onRuntimeChangedRef.current = onRuntimeChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    const getStatus = tryGetVeloomClient()?.portableRuntime?.getStatus;
    if (typeof getStatus !== "function") return;
    const seq = ++statusSeqRef.current;
    try {
      const next = await getStatus();
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      setStatus(next);
      if (
        next.progress &&
        next.state !== "ready" &&
        next.state !== "not_installed" &&
        next.state !== "error"
      ) {
        setProgress(next.progress);
      } else {
        setProgress(null);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const onInstallProgress = tryGetVeloomClient()?.portableRuntime?.onInstallProgress;
    if (typeof onInstallProgress !== "function") return;
    return onInstallProgress((evt) => {
      if (!mountedRef.current) return;
      statusSeqRef.current += 1;
      setProgress(evt);
      if (evt.state === "ready" || evt.state === "error" || evt.state === "not_installed") {
        void loadStatus();
        if (evt.state === "ready" || evt.state === "not_installed") {
          onRuntimeChangedRef.current?.();
        }
      }
    });
  }, [loadStatus]);

  async function handleInstall() {
    const installFn = tryGetVeloomClient()?.portableRuntime?.install;
    if (busy || typeof installFn !== "function") return;
    setBusy("install");
    try {
      const res = await installFn(source);
      if (res.status) setStatus(res.status);
      if (res.ok) {
        setProgress(null);
        onNotice?.(t("sc.net.pyInstallOk"));
        onRuntimeChanged?.();
      } else if (res.canceled) {
        setProgress(null);
        onNotice?.(t("sc.net.pyInstallCanceled"));
      } else {
        onNotice?.(res.error || t("sc.net.pyInstallFailed"));
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.net.pyInstallFailed")));
    } finally {
      setBusy(null);
    }
  }

  async function handleUninstall() {
    const uninstallFn = tryGetVeloomClient()?.portableRuntime?.uninstall;
    if (busy || typeof uninstallFn !== "function") return;
    const ok = await confirmAction({
      title: t("sc.net.pyUninstallConfirmTitle"),
      description: t("sc.net.pyUninstallConfirmDesc"),
      confirmLabel: t("sc.net.pyUninstall"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy("uninstall");
    try {
      const res = await uninstallFn();
      if (res.status) setStatus(res.status);
      setProgress(null);
      if (res.ok) {
        onNotice?.(t("sc.net.pyUninstallOk"));
        onRuntimeChanged?.();
      } else {
        onNotice?.(res.error || t("sc.net.pyUninstallFailed"));
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sc.net.pyUninstallFailed")));
    } finally {
      setBusy(null);
    }
  }

  const isInstalling =
    busy === "install" ||
    progress?.state === "downloading" ||
    progress?.state === "installing_python" ||
    progress?.state === "installing_packages" ||
    progress?.state === "verifying";
  const isReady = status?.state === "ready";
  const pkgs = status?.installedPackages?.length ? status.installedPackages : (status?.corePackages ?? []);

  return (
    <>
      <div className="vl-settings-row">
        <div className="vl-settings-flex-fill">
          <div className="vl-setting-label vl-settings-inline-row">
            <span>{t("sc.net.pyTitle")}</span>
            {isReady && (
              <span className="vl-speech-badge is-ready">
                <CheckCircle2 size={11} />
                {t("common.ready")} · {formatSpeechBytes(status.installedBytes)}
              </span>
            )}
          </div>
          <p>
            {status?.platformSupported === false
              ? t("sc.net.pyUnsupported", { platform: status.platformLabel })
              : isReady
                ? t("sc.net.pyInstalledDesc", {
                    python: status.pythonVersion,
                    uv: status.uvVersion,
                  })
                : t("sc.net.pyNotInstalledDesc", {
                    size: formatSpeechBytes(status?.expectedTotalBytes ?? 165 * 1024 * 1024),
                  })}
          </p>

          {isInstalling && progress && (
            <div className="vl-speech-progress-block">
              <div className="vl-speech-progress-meta">
                <span className="vl-speech-progress-item">{progress.currentItem}</span>
                <span className="vl-speech-progress-nums">
                  {progress.percent}%
                  {progress.speedBytesPerSec > 0 &&
                    progress.state === "downloading" &&
                    ` · ${formatSpeechBytes(progress.speedBytesPerSec)}/s`}
                </span>
              </div>
              <div className="vl-speech-progress-track">
                <div
                  className="vl-speech-progress-fill"
                  style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
                />
              </div>
            </div>
          )}

          {!isInstalling && status?.state === "error" && status.error && (
            <div role="alert" className="vl-settings-status-line is-err">
              {status.error}
            </div>
          )}
        </div>

        <div className="vl-settings-inline-actions">
          {isInstalling ? (
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => void tryGetVeloomClient()?.portableRuntime?.cancelInstall?.()}
            >
              <X size={13} />
              <span>{t("sp.common.cancelDownload")}</span>
            </button>
          ) : isReady ? (
            <button
              type="button"
              className="vl-modal-text-btn is-danger"
              disabled={busy !== null}
              onClick={() => void handleUninstall()}
            >
              {busy === "uninstall" ? <Loader2 size={12} className="vl-speech-spin" /> : <Trash2 size={12} />}
              <span>{t("sc.net.pyUninstall")}</span>
            </button>
          ) : (
            <button
              type="button"
              className="vl-modal-pill-btn is-primary"
              disabled={busy !== null || status?.platformSupported === false}
              onClick={() => void handleInstall()}
            >
              <Download size={13} />
              <span>{t("sc.net.pyEnable")}</span>
            </button>
          )}
        </div>
      </div>

      <details className="vl-settings-disclosure">
        <summary>
          <div className="vl-disclosure-summary-copy">
            <span className="vl-setting-label">{t("sc.net.pyDetailTitle")}</span>
            <span className="vl-disclosure-summary-sub">
              {t("sc.net.pyDetailSub", { count: pkgs.length })}
            </span>
          </div>
          <ChevronRight size={14} />
        </summary>
        <div className="vl-disclosure-body vl-disclosure-stack">
          <div className="vl-settings-row vl-settings-row-flush">
            <div>
              <div className="vl-setting-label">{t("sc.net.pySourceLabel")}</div>
              <p>{t("sc.net.pySourceDesc")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("sc.net.pySourceLabel")}>
              {(
                [
                  { id: "auto", labelKey: "sp.speech.sourceAuto" },
                  { id: "mirror", labelKey: "sp.speech.sourceMirror" },
                  { id: "official", labelKey: "sp.speech.sourceOfficial" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={source === item.id}
                  className="vl-segmented-tab"
                  disabled={isInstalling}
                  onClick={() => setSource(item.id)}
                >
                  <span>{t(item.labelKey)}</span>
                </button>
              ))}
            </div>
          </div>
          {pkgs.length > 0 && (
            <div className="vl-settings-row vl-settings-row-flush vl-settings-row-col">
              <div className="vl-setting-label">{t("sc.net.pyCorePackagesLabel")}</div>
              <p>{pkgs.join(" · ")}</p>
            </div>
          )}
        </div>
      </details>
    </>
  );
}
