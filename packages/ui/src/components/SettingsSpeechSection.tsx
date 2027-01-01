import type {
  AppPreferences,
  AppPreferencesPatch,
  SpeechDownloadSource,
  SpeechEngineMode,
  SpeechInstallProgress,
  SpeechLanguage,
  SpeechMicrophonePermission,
  SpeechModelTier,
  SpeechRuntimeStatus,
} from "@veloom/shared";
import type { I18nKey } from "@veloom/shared/I18n.js";
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Cloud,
  Cpu,
  Download,
  Loader2,
  Mic,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { confirmAction } from "./ConfirmDialog.js";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Index.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { formatSpeechBytes } from "./SpeechVoiceBar.js";

interface SettingsSpeechSectionProps {
  embedded?: boolean;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenApiProviders?: () => void;
  onNotice?: (message: string | null) => void;
}

const LANGUAGE_OPTIONS: ReadonlyArray<{
  value: SpeechLanguage;
  label?: string;
  labelKey?: I18nKey;
}> = [
  { value: "auto", labelKey: "sp.speech.langAuto" },
  { value: "zh", labelKey: "sp.speech.langZh" },
  { value: "en", label: "English" },
  { value: "yue", labelKey: "sp.speech.langYue" },
  { value: "ja", labelKey: "sp.speech.langJa" },
  { value: "ko", label: "한국어" },
];

export function SettingsSpeechSection({
  embedded = false,
  preferences,
  onUpdatePreferences,
  onOpenApiProviders,
  onNotice,
}: SettingsSpeechSectionProps) {
  const { t } = useT();
  const speechPref = preferences.speech ?? {
    engine: "local_sensevoice" as SpeechEngineMode,
    downloadSource: "auto" as SpeechDownloadSource,
    language: "auto" as SpeechLanguage,
    inputDeviceId: null,
    cloudProfileId: null,
    cloudModel: "",
    injectLoomGlossary: true,
  };

  const [status, setStatus] = useState<SpeechRuntimeStatus | null>(null);
  const [progress, setProgress] = useState<SpeechInstallProgress | null>(null);
  const [busyAction, setBusyAction] = useState<"install" | "uninstall" | null>(null);
  const [micPermission, setMicPermission] = useState<SpeechMicrophonePermission>("unknown");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [cloudModelDraft, setCloudModelDraft] = useState(speechPref.cloudModel ?? "");

  const [testingMic, setTestingMic] = useState(false);
  const [micTestError, setMicTestError] = useState<string | null>(null);
  const meterFillRef = useRef<HTMLDivElement | null>(null);
  const testStreamRef = useRef<MediaStream | null>(null);
  const testCtxRef = useRef<AudioContext | null>(null);
  const testRafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const statusSeqRef = useRef(0);
  const busyActionRef = useRef<"install" | "uninstall" | null>(null);
  busyActionRef.current = busyAction;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCloudModelDraft(speechPref.cloudModel ?? "");
  }, [speechPref.cloudModel]);

  const loadStatus = useCallback(async () => {
    const getStatus = tryGetVeloomClient()?.speech?.getStatus;
    if (typeof getStatus !== "function") return;
    const seq = ++statusSeqRef.current;
    try {
      const next = await getStatus();
      if (!mountedRef.current || seq !== statusSeqRef.current) return;
      setStatus(next);
      if (
        next.progress &&
        (next.state === "downloading" || next.state === "extracting" || next.state === "verifying")
      ) {
        setProgress(next.progress);
      } else if (busyActionRef.current !== "install" || next.state === "ready" || next.state === "error") {
        setProgress(null);
      }
    } catch {
      // ignore
    }
  }, []);

  const loadMicInfo = useCallback(async (requestPermission = false) => {
    try {
      const checkMicPermission = tryGetVeloomClient()?.speech?.checkMicPermission;
      if (typeof checkMicPermission === "function") {
        const perm = await checkMicPermission(requestPermission);
        if (mountedRef.current) setMicPermission(perm.status);
      }
      if (navigator.mediaDevices?.enumerateDevices) {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (mountedRef.current) setDevices(list.filter((d) => d.kind === "audioinput"));
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadMicInfo(false);
    const onInstallProgress = tryGetVeloomClient()?.speech?.onInstallProgress;
    if (typeof onInstallProgress !== "function") return;
    return onInstallProgress((evt) => {
      if (!mountedRef.current) return;
      statusSeqRef.current += 1;
      setProgress(evt);
      if (evt.state === "ready" || evt.state === "error" || evt.state === "not_installed") {
        void loadStatus();
      }
    });
  }, [loadStatus, loadMicInfo]);

  const micTestMountedRef = useRef(true);
  const micTestEpochRef = useRef(0);

  const stopMicTest = useCallback(() => {
    micTestEpochRef.current += 1;
    if (testRafRef.current !== null) {
      window.cancelAnimationFrame(testRafRef.current);
      testRafRef.current = null;
    }
    if (testCtxRef.current) {
      void testCtxRef.current.close().catch(() => {});
      testCtxRef.current = null;
    }
    if (testStreamRef.current) {
      for (const track of testStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      testStreamRef.current = null;
    }
    if (meterFillRef.current) {
      meterFillRef.current.style.width = "0%";
    }
    setTestingMic(false);
  }, []);

  useEffect(() => {
    micTestMountedRef.current = true;
    return () => {
      micTestMountedRef.current = false;
      stopMicTest();
    };
  }, [stopMicTest]);

  async function handleStartMicTest() {
    if (testingMic) {
      stopMicTest();
      return;
    }
    const myEpoch = ++micTestEpochRef.current;
    const isStale = () => !micTestMountedRef.current || micTestEpochRef.current !== myEpoch;
    setMicTestError(null);
    let openedStream: MediaStream | null = null;
    let createdCtx: AudioContext | null = null;
    try {
      const checkMicPermission = tryGetVeloomClient()?.speech?.checkMicPermission;
      if (typeof checkMicPermission === "function") {
        const perm = await checkMicPermission(true);
        if (isStale()) return;
        setMicPermission(perm.status);
        if (!perm.granted) {
          setMicTestError(t("sp.speech.micPermDeniedErr"));
          return;
        }
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: speechPref.inputDeviceId ? { deviceId: { ideal: speechPref.inputDeviceId } } : true,
        video: false,
      });
      openedStream = stream;
      if (isStale()) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      await loadMicInfo(false);
      if (isStale()) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      createdCtx = ctx;
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      if (isStale()) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        void ctx.close().catch(() => {});
        return;
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      testStreamRef.current = stream;
      testCtxRef.current = ctx;
      openedStream = null;
      createdCtx = null;
      setTestingMic(true);

      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        if (!testCtxRef.current) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) {
          const v = (data[i]! - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        const pct = Math.min(100, Math.round(rms * 380));
        if (meterFillRef.current) {
          meterFillRef.current.style.width = `${pct}%`;
        }
        testRafRef.current = window.requestAnimationFrame(tick);
      };
      testRafRef.current = window.requestAnimationFrame(tick);
    } catch (err) {
      if (openedStream) {
        for (const t of openedStream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
      }
      if (createdCtx) void createdCtx.close().catch(() => {});
      stopMicTest();
      if (micTestMountedRef.current) {
        setMicTestError(err instanceof Error ? err.message : t("sp.speech.micOpenFailed"));
      }
    }
  }

  async function patchSpeech(patch: Partial<AppPreferences["speech"] & object>) {
    try {
      await onUpdatePreferences({ speech: patch });
      void loadStatus();
    } catch (err) {
      onNotice?.(formatIpcError(err, t("sp.speech.saveFailed")));
    }
  }

  const activeTier: SpeechModelTier = speechPref.modelTier ?? status?.modelTier ?? "paraformer_zh_en";

  async function handleInstall() {
    if (busyAction) return;
    busyActionRef.current = "install";
    setBusyAction("install");
    statusSeqRef.current += 1;
    try {
      const res = await getVeloomClient().speech.install(speechPref.downloadSource, activeTier);
      if (!mountedRef.current) return;
      statusSeqRef.current += 1;
      if (res.status) setStatus(res.status);
      if (res.ok) {
        setProgress(null);
        onNotice?.(t("sp.speech.installSuccess"));
      } else if (res.canceled) {
        setProgress(null);
        onNotice?.(t("sp.speech.installCanceled"));
      } else {
        onNotice?.(res.error || t("sp.speech.installFailed"));
      }
    } catch (err) {
      if (mountedRef.current) onNotice?.(formatIpcError(err, t("sp.speech.installFailed")));
    } finally {
      busyActionRef.current = null;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleUninstall() {
    if (busyAction) return;
    const ok = await confirmAction({
      title: t("sp.speech.uninstallConfirmTitle"),
      description: t("sp.speech.uninstallConfirmDesc"),
      confirmLabel: t("sp.speech.uninstall"),
      tone: "danger",
    });
    if (!ok) return;
    busyActionRef.current = "uninstall";
    setBusyAction("uninstall");
    statusSeqRef.current += 1;
    try {
      const res = await getVeloomClient().speech.uninstall();
      if (!mountedRef.current) return;
      statusSeqRef.current += 1;
      if (res.status) setStatus(res.status);
      setProgress(null);
      if (res.ok) {
        onNotice?.(t("sp.speech.uninstallSuccess"));
      } else {
        onNotice?.(res.error || t("sp.speech.uninstallFailed"));
      }
    } catch (err) {
      if (mountedRef.current) onNotice?.(formatIpcError(err, t("sp.speech.uninstallFailed")));
    } finally {
      busyActionRef.current = null;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  const isDownloading =
    busyAction === "install" ||
    progress?.state === "downloading" ||
    progress?.state === "extracting" ||
    progress?.state === "verifying";

  const isInstalled = status?.state === "ready";
  const cloudProfiles = status?.cloudProfiles ?? [];
  const speechSources = status?.sources ?? [];
  const selectedCloudProfile =
    cloudProfiles.find((p) => p.id === speechPref.cloudProfileId) ?? cloudProfiles[0] ?? null;

  const permLabel =
    micPermission === "granted"
      ? t("sp.common.granted")
      : micPermission === "denied" || micPermission === "restricted"
        ? t("sp.speech.permDenied")
        : t("sp.speech.permOnFirstRecord");

  const speechContent = (
    <section className="vl-settings-section" data-setting-id="chat-speech">
      <header>
        <h3>{embedded ? t("sp.speech.titleVoiceInput") : t("sp.speech.titleEngineAndMic")}</h3>
        {speechPref.engine === "cloud_api" && onOpenApiProviders && (
          <button type="button" className="vl-modal-text-btn" onClick={onOpenApiProviders}>
            <span>{t("sp.speech.goToProviders")}</span>
            <ArrowUpRight size={12} />
          </button>
        )}
      </header>
      <div className="vl-settings-list">
        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">{t("sp.speech.modeLabel")}</div>
            <p>
              {speechPref.engine === "local_sensevoice"
                ? t("sp.speech.modeLocalDesc")
                : t("sp.speech.modeCloudDesc")}
            </p>
          </div>
          <div className="vl-segmented" role="tablist" aria-label={t("sp.speech.modeTabsAria")}>
            <button
              type="button"
              role="tab"
              aria-selected={speechPref.engine === "local_sensevoice"}
              className="vl-segmented-tab"
              onClick={() => void patchSpeech({ engine: "local_sensevoice" })}
            >
              <Cpu size={13} />
              <span>{t("sp.speech.modeLocal")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={speechPref.engine === "cloud_api"}
              className="vl-segmented-tab"
              onClick={() => void patchSpeech({ engine: "cloud_api" })}
            >
              <Cloud size={13} />
              <span>{t("sp.speech.modeCloud")}</span>
            </button>
          </div>
        </div>

        {speechPref.engine === "local_sensevoice" ? (
          <>
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sp.speech.tierLabel")}</div>
                <p>{t("sp.speech.tierDesc")}</p>
              </div>
              <div className="vl-segmented" role="tablist" aria-label={t("sp.speech.tierTabsAria")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTier === "paraformer_zh_en"}
                  className="vl-segmented-tab"
                  disabled={isDownloading}
                  onClick={() => void patchSpeech({ modelTier: "paraformer_zh_en" })}
                >
                  <span>{t("sp.speech.tierParaformer")}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTier === "sensevoice_small"}
                  className="vl-segmented-tab"
                  disabled={isDownloading}
                  onClick={() => void patchSpeech({ modelTier: "sensevoice_small" })}
                >
                  <span>{t("sp.speech.tierSenseVoice")}</span>
                </button>
              </div>
            </div>

            <div className="vl-settings-row">
              <div className="vl-settings-flex-fill">
                <div className="vl-setting-label vl-settings-inline-row">
                  <span>{t("sp.speech.packStatusLabel")}</span>
                  {isInstalled && (
                    <span className="vl-speech-badge is-ready">
                      <CheckCircle2 size={11} />
                      {t("common.ready")} · {formatSpeechBytes(status.installedBytes)}
                    </span>
                  )}
                </div>
                <p>
                  {status?.platformSupported === false
                    ? t("sp.speech.platformUnsupported", { platform: status.platformLabel })
                    : isInstalled
                      ? t("sp.speech.installedDesc", {
                          source: status.activeSourceLabel || t("sp.speech.officialVerified"),
                        })
                      : t("sp.speech.notDownloadedDesc", {
                          size: formatSpeechBytes(status?.expectedTotalBytes ?? 255 * 1024 * 1024),
                        })}
                </p>

                {isDownloading && progress && (
                  <div className="vl-speech-progress-block">
                    <div className="vl-speech-progress-meta">
                      <span className="vl-speech-progress-item">{progress.currentItem}</span>
                      <span className="vl-speech-progress-nums">
                        {progress.percent}%
                        {progress.totalBytes > 0 &&
                          ` · ${formatSpeechBytes(progress.downloadedBytes)} / ${formatSpeechBytes(progress.totalBytes)}`}
                        {progress.speedBytesPerSec > 0 &&
                          ` · ${formatSpeechBytes(progress.speedBytesPerSec)}/s`}
                      </span>
                    </div>
                    <div className="vl-speech-progress-track">
                      <div
                        className="vl-speech-progress-fill"
                        style={{ width: `${Math.max(3, Math.min(100, progress.percent))}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="vl-settings-inline-actions">
                {isDownloading ? (
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    onClick={() => void getVeloomClient().speech.cancelInstall()}
                  >
                    <X size={13} />
                    <span>{t("sp.common.cancelDownload")}</span>
                  </button>
                ) : isInstalled ? (
                  <button
                    type="button"
                    className="vl-modal-text-btn is-danger"
                    disabled={busyAction !== null}
                    onClick={() => void handleUninstall()}
                  >
                    {busyAction === "uninstall" ? (
                      <Loader2 size={12} className="vl-speech-spin" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    <span>{t("sp.speech.uninstall")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="vl-modal-pill-btn is-primary"
                    disabled={busyAction !== null || status?.platformSupported === false}
                    onClick={() => void handleInstall()}
                  >
                    <Download size={13} />
                    <span>{t("sp.speech.downloadInstall")}</span>
                  </button>
                )}
              </div>
            </div>

            <details className="vl-settings-disclosure">
              <summary>
                <div className="vl-disclosure-summary-copy">
                  <span className="vl-setting-label">{t("sp.speech.sourceDisclosureLabel")}</span>
                  <span className="vl-disclosure-summary-sub">
                    {t("sp.speech.currentSource", {
                      source:
                        speechPref.downloadSource === "official"
                          ? t("sp.speech.sourceOfficial")
                          : speechPref.downloadSource === "mirror"
                            ? t("sp.speech.sourceMirror")
                            : t("sp.speech.sourceAuto"),
                    })}
                    {speechSources.length > 0
                      ? ` · ${t("sp.speech.sourceComponentsCount", { count: speechSources.length })}`
                      : ""}
                  </span>
                </div>
                <ChevronRight size={14} />
              </summary>
              <div className="vl-disclosure-body vl-disclosure-stack">
                <div className="vl-settings-row vl-settings-row-flush">
                  <div>
                    <div className="vl-setting-label">{t("sp.speech.officialDownloadSource")}</div>
                    <p>{t("sp.speech.checksumDesc")}</p>
                  </div>
                  <div
                    className="vl-segmented"
                    role="tablist"
                    aria-label={t("sp.speech.officialDownloadSource")}
                  >
                    {(
                      [
                        { id: "auto", labelKey: "sp.speech.sourceAuto" },
                        { id: "official", labelKey: "sp.speech.sourceOfficial" },
                        { id: "mirror", labelKey: "sp.speech.sourceMirror" },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={speechPref.downloadSource === item.id}
                        className="vl-segmented-tab"
                        disabled={isDownloading}
                        onClick={() => void patchSpeech({ downloadSource: item.id })}
                      >
                        <span>{t(item.labelKey)}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {speechSources.length > 0 && (
                  <div
                    className="vl-speech-manifest-list"
                    role="region"
                    aria-label={t("sp.speech.manifestListAria")}
                  >
                    {speechSources.map((src) => (
                      <div className="vl-speech-manifest-item" key={src.id}>
                        <div className="vl-speech-manifest-info">
                          <span className="vl-speech-manifest-name">
                            {src.label} · {src.version}
                          </span>
                          <span className="vl-speech-manifest-url" title={src.officialUrl}>
                            {src.officialUrl}
                          </span>
                        </div>
                        <div className="vl-speech-manifest-badges">
                          <span className="vl-speech-badge">
                            <ShieldCheck size={10} />
                            {src.integrityType}
                          </span>
                          <span className="vl-speech-badge">{formatSpeechBytes(src.approxBytes)}</span>
                          {src.installed && (
                            <span className="vl-speech-badge is-ready">{t("sp.speech.installed")}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          </>
        ) : (
          <>
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sp.speech.cloudChannelLabel")}</div>
                <p>
                  {cloudProfiles.length > 0
                    ? t("sp.speech.cloudChannelDesc")
                    : t("sp.speech.cloudChannelEmptyDesc")}
                </p>
              </div>
              <Select
                className="vl-settings-select"
                aria-label={t("sp.speech.cloudProfileAria")}
                disabled={cloudProfiles.length === 0}
                value={selectedCloudProfile?.id ?? ""}
                onChange={(e) => void patchSpeech({ cloudProfileId: e.target.value || null })}
              >
                {cloudProfiles.length > 0 ? (
                  cloudProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.protocol === "openai" ? "OpenAI" : "Gemini"})
                    </option>
                  ))
                ) : (
                  <option value="">{t("sp.speech.noCloudProfile")}</option>
                )}
              </Select>
            </div>

            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sp.speech.cloudModelLabel")}</div>
                <p>{t("sp.speech.cloudModelDesc")}</p>
              </div>
              <input
                type="text"
                className="vl-speech-input-pill"
                aria-label={t("sp.speech.cloudModelAria")}
                placeholder={selectedCloudProfile?.defaultModel || "gpt-transcribe / gemini-3.8-flash"}
                value={cloudModelDraft}
                onChange={(e) => setCloudModelDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = cloudModelDraft.trim();
                  if (trimmed !== (speechPref.cloudModel ?? "")) {
                    void patchSpeech({ cloudModel: trimmed });
                  }
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          </>
        )}

        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">{t("sp.speech.languageLabel")}</div>
            <p>{t("sp.speech.languageDesc")}</p>
          </div>
          <Select
            className="vl-settings-select"
            aria-label={t("sp.speech.languageAria")}
            value={speechPref.language}
            onChange={(e) => void patchSpeech({ language: e.target.value as SpeechLanguage })}
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.labelKey ? t(opt.labelKey) : opt.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="vl-settings-row">
          <div className="vl-settings-flex-fill">
            <div className="vl-setting-label">{t("sp.speech.micTestLabel")}</div>
            <p>
              {micTestError ||
                (testingMic
                  ? t("sp.speech.micSpeakHint")
                  : t("sp.speech.micPermStatus", { status: permLabel }))}
            </p>
            {testingMic && (
              <div className="vl-speech-mic-meter-wrap" role="img" aria-label={t("sp.speech.micLevelAria")}>
                <Volume2 size={13} className="vl-settings-muted-icon" />
                <div className="vl-speech-mic-meter-track">
                  <div ref={meterFillRef} className="vl-speech-mic-meter-fill" />
                </div>
              </div>
            )}
          </div>
          <div className="vl-settings-inline-actions">
            <Select
              className="vl-settings-select"
              aria-label={t("sp.speech.micDeviceAria")}
              value={speechPref.inputDeviceId ?? ""}
              onChange={(e) => void patchSpeech({ inputDeviceId: e.target.value || null })}
            >
              <option value="">{t("sp.speech.micSystemDefault")}</option>
              {devices.map((dev, idx) => (
                <option key={dev.deviceId || idx} value={dev.deviceId}>
                  {dev.label || t("sp.speech.micFallback", { index: idx + 1 })}
                </option>
              ))}
            </Select>
            <button
              type="button"
              className="vl-modal-pill-btn is-icon"
              data-tooltip={t("sp.speech.refreshMics")}
              aria-label={t("sp.speech.refreshMics")}
              onClick={() => void loadMicInfo(false)}
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              className={`vl-modal-pill-btn${testingMic ? " is-primary" : ""}`}
              onClick={() => void handleStartMicTest()}
            >
              <Mic size={13} />
              <span>{testingMic ? t("common.stop") : t("sp.speech.test")}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );

  if (embedded) return speechContent;

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("sp.speech.titleVoiceInput")}</h2>
      </header>
      {speechContent}
    </div>
  );
}
