import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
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
import type {
  AppPreferences,
  AppPreferencesPatch,
  SpeechDownloadSource,
  SpeechEngineMode,
  SpeechInstallProgress,
  SpeechLanguage,
  SpeechMicrophonePermission,
  SpeechRuntimeStatus,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { formatSpeechBytes } from "./SpeechVoiceBar.js";

interface SettingsSpeechSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenApiProviders?: () => void;
  onNotice?: (message: string | null) => void;
}

const LANGUAGE_OPTIONS: ReadonlyArray<{ value: SpeechLanguage; label: string }> = [
  { value: "auto", label: "自动检测（中英混合）" },
  { value: "zh", label: "中文（普通话）" },
  { value: "en", label: "English" },
  { value: "yue", label: "粤语" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
];

export function SettingsSpeechSection({
  preferences,
  onUpdatePreferences,
  onOpenApiProviders,
  onNotice,
}: SettingsSpeechSectionProps) {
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

  useEffect(() => {
    setCloudModelDraft(speechPref.cloudModel ?? "");
  }, [speechPref.cloudModel]);

  const loadStatus = useCallback(async () => {
    if (typeof window.veloom?.speech?.getStatus !== "function") return;
    try {
      const next = await window.veloom.speech.getStatus();
      setStatus(next);
      if (
        next.progress &&
        (next.state === "downloading" || next.state === "extracting" || next.state === "verifying")
      ) {
        setProgress(next.progress);
      } else {
        setProgress(null);
      }
    } catch {
      // ignore
    }
  }, []);

  const loadMicInfo = useCallback(async (requestPermission = false) => {
    try {
      if (typeof window.veloom?.speech?.checkMicPermission === "function") {
        const perm = await window.veloom.speech.checkMicPermission(requestPermission);
        setMicPermission(perm.status);
      }
      if (navigator.mediaDevices?.enumerateDevices) {
        const list = await navigator.mediaDevices.enumerateDevices();
        setDevices(list.filter((d) => d.kind === "audioinput"));
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadMicInfo(false);
    if (typeof window.veloom?.speech?.onInstallProgress !== "function") return;
    return window.veloom.speech.onInstallProgress((evt) => {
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
      if (typeof window.veloom?.speech?.checkMicPermission === "function") {
        const perm = await window.veloom.speech.checkMicPermission(true);
        if (isStale()) return;
        setMicPermission(perm.status);
        if (!perm.granted) {
          setMicTestError("未获得麦克风权限，请在系统设置「隐私与安全性 → 麦克风」中允许 Veloom。");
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
        setMicTestError(err instanceof Error ? err.message : "无法打开麦克风设备");
      }
    }
  }

  async function patchSpeech(patch: Partial<AppPreferences["speech"] & object>) {
    try {
      await onUpdatePreferences({ speech: patch });
      void loadStatus();
    } catch (err) {
      onNotice?.(formatIpcError(err, "保存语音设置失败"));
    }
  }

  async function handleInstall() {
    if (busyAction) return;
    setBusyAction("install");
    try {
      const res = await window.veloom.speech.install(speechPref.downloadSource);
      if (res.status) setStatus(res.status);
      if (res.ok) {
        setProgress(null);
        onNotice?.("官方离线语音包已下载并校验完成");
      } else if (res.canceled) {
        setProgress(null);
        onNotice?.("已取消语音包下载");
      } else {
        onNotice?.(res.error || "离线语音包下载失败");
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, "离线语音包下载失败"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUninstall() {
    if (busyAction) return;
    setBusyAction("uninstall");
    try {
      const res = await window.veloom.speech.uninstall();
      if (res.status) setStatus(res.status);
      setProgress(null);
      if (res.ok) {
        onNotice?.("已卸载离线语音包并释放本地磁盘空间");
      } else {
        onNotice?.(res.error || "卸载失败");
      }
    } catch (err) {
      onNotice?.(formatIpcError(err, "卸载失败"));
    } finally {
      setBusyAction(null);
    }
  }

  const isDownloading =
    busyAction === "install" ||
    progress?.state === "downloading" ||
    progress?.state === "extracting" ||
    progress?.state === "verifying";

  const isInstalled = status?.state === "ready";
  const selectedCloudProfile =
    status?.cloudProfiles.find((p) => p.id === speechPref.cloudProfileId) ?? status?.cloudProfiles[0] ?? null;

  const permLabel =
    micPermission === "granted"
      ? "已授权"
      : micPermission === "denied" || micPermission === "restricted"
        ? "未授权（需在系统设置中开启）"
        : "首次录音时请求";

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>语音输入</h2>
        <p>
          所有语音运行时与模型均不随安装包分发，按需从官方源直连下载并自动校验完整性，也可免下载直连已有云端
          API。
        </p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>识别引擎</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">转写模式</div>
              <p>
                {speechPref.engine === "local_sensevoice"
                  ? "使用本机离线引擎（SenseVoiceSmall + Silero VAD），语音数据不离机"
                  : "免下载本地模型，直接复用已配置的 OpenAI / Gemini API 进行云端转写"}
              </p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="语音转写模式">
              <button
                type="button"
                role="tab"
                aria-selected={speechPref.engine === "local_sensevoice"}
                className="vl-segmented-tab"
                onClick={() => void patchSpeech({ engine: "local_sensevoice" })}
              >
                <Cpu size={13} />
                <span>本地离线</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={speechPref.engine === "cloud_api"}
                className="vl-segmented-tab"
                onClick={() => void patchSpeech({ engine: "cloud_api" })}
              >
                <Cloud size={13} />
                <span>云端直连</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">识别语言</div>
              <p>默认自动识别中英文混说，也可锁定单一语种提升专词准确率</p>
            </div>
            <select
              className="vl-settings-select"
              aria-label="语音识别语言"
              value={speechPref.language}
              onChange={(e) => void patchSpeech({ language: e.target.value as SpeechLanguage })}
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>官方离线语音包（按需下载）</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">官方下载源</div>
              <p>全部组件均校验官方 npm SHA-512 或 HuggingFace SHA-256 摘要，校验不通过立即中止</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="官方下载源">
              {(
                [
                  { id: "auto", label: "自动择优" },
                  { id: "official", label: "官方直连" },
                  { id: "mirror", label: "国内镜像" },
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
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="vl-setting-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span>离线语音包状态</span>
                {isInstalled && (
                  <span className="vl-speech-badge is-ready">
                    <CheckCircle2 size={11} />
                    已就绪 · {formatSpeechBytes(status.installedBytes)}
                  </span>
                )}
              </div>
              <p>
                {status?.platformSupported === false
                  ? `当前平台（${status.platformLabel}）暂不支持官方预编译离线运行时，请切换为云端直连模式`
                  : isInstalled
                    ? `已安装至本机数据目录（${status.activeSourceLabel || "官方源校验通过"}），不占用应用安装包体积`
                    : `尚未下载 · 预计下载约 ${formatSpeechBytes(status?.expectedTotalBytes ?? 255 * 1024 * 1024)}（按需存放于用户数据目录）`}
              </p>

              {isDownloading && progress && (
                <div className="vl-speech-progress-block" style={{ marginTop: 10 }}>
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

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
              {isDownloading ? (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  onClick={() => void window.veloom.speech.cancelInstall()}
                >
                  <X size={13} />
                  <span>取消下载</span>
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
                  <span>卸载并释放空间</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary"
                  disabled={busyAction !== null || status?.platformSupported === false}
                  onClick={() => void handleInstall()}
                >
                  <Download size={13} />
                  <span>从官方源下载</span>
                </button>
              )}
            </div>
          </div>

          {status && status.sources.length > 0 && (
            <div className="vl-speech-manifest-list" aria-label="官方组件来源清单">
              {status.sources.map((src) => (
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
                    {src.installed && <span className="vl-speech-badge is-ready">已安装</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {speechPref.engine === "cloud_api" && (
        <section className="vl-settings-section">
          <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <h3>云端直连配置</h3>
            {onOpenApiProviders && (
              <button type="button" className="vl-modal-text-btn" onClick={onOpenApiProviders}>
                <span>前往模型服务</span>
                <ArrowUpRight size={12} />
              </button>
            )}
          </header>
          <div className="vl-settings-list">
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">复用 API 配置文件</div>
                <p>
                  {status && status.cloudProfiles.length > 0
                    ? "自动复用你在「模型服务 → 直连 API」中已启用的 OpenAI / Gemini 密钥，无需重复填写"
                    : "尚未检测到可用的 OpenAI 或 Gemini API 配置，请先在「模型服务 → 直连 API」添加"}
                </p>
              </div>
              <select
                className="vl-settings-select"
                aria-label="云端语音 API 配置"
                disabled={!status || status.cloudProfiles.length === 0}
                value={selectedCloudProfile?.id ?? ""}
                onChange={(e) => void patchSpeech({ cloudProfileId: e.target.value || null })}
              >
                {status && status.cloudProfiles.length > 0 ? (
                  status.cloudProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.protocol === "openai" ? "OpenAI" : "Gemini"})
                    </option>
                  ))
                ) : (
                  <option value="">暂无可用配置</option>
                )}
              </select>
            </div>

            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">转写模型（可选）</div>
                <p>留空则使用默认模型（OpenAI 默认 whisper-1，Gemini 默认当前配置模型）</p>
              </div>
              <input
                type="text"
                className="vl-speech-input-pill"
                aria-label="云端转写模型"
                placeholder={selectedCloudProfile?.defaultModel || "whisper-1 / gemini-2.5-flash"}
                value={cloudModelDraft}
                onChange={(e) => setCloudModelDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = cloudModelDraft.trim();
                  if (trimmed !== (speechPref.cloudModel ?? "")) {
                    void patchSpeech({ cloudModel: trimmed });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          </div>
        </section>
      )}

      <section className="vl-settings-section">
        <header>
          <h3>麦克风与权限</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">输入设备</div>
              <p>系统麦克风权限：{permLabel}</p>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <select
                className="vl-settings-select"
                aria-label="麦克风输入设备"
                value={speechPref.inputDeviceId ?? ""}
                onChange={(e) => void patchSpeech({ inputDeviceId: e.target.value || null })}
              >
                <option value="">跟随系统默认麦克风</option>
                {devices.map((dev, idx) => (
                  <option key={dev.deviceId || idx} value={dev.deviceId}>
                    {dev.label || `麦克风 ${idx + 1}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="vl-modal-pill-btn is-icon"
                data-tooltip="刷新麦克风列表"
                aria-label="刷新麦克风列表"
                onClick={() => void loadMicInfo(false)}
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="vl-setting-label">麦克风电平测试</div>
              <p>
                {micTestError ||
                  (testingMic ? "请对着麦克风说话，观察下方实时音量条" : "检测当前麦克风是否能正常采集声音")}
              </p>
              {testingMic && (
                <div className="vl-speech-mic-meter-wrap" aria-label="麦克风实时音量">
                  <Volume2 size={13} style={{ color: "var(--vl-muted)", flexShrink: 0 }} />
                  <div className="vl-speech-mic-meter-track">
                    <div ref={meterFillRef} className="vl-speech-mic-meter-fill" />
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              className={`vl-modal-pill-btn${testingMic ? " is-primary" : ""}`}
              onClick={() => void handleStartMicTest()}
            >
              <Mic size={13} />
              <span>{testingMic ? "停止测试" : "测试麦克风"}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
