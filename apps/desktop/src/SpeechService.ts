import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import type {
  ApiProviderProfile,
  SpeechDownloadSource,
  SpeechEngineMode,
  SpeechInstallProgress,
  SpeechLanguage,
  SpeechPreferences,
  SpeechRuntimeStatus,
  SpeechSessionEvent,
  SpeechStartSessionInput,
  SpeechStartSessionResult,
  SpeechStopSessionResult,
} from "../../../packages/shared/src/Types.js";
import { SpeechInstaller } from "./SpeechInstaller.js";
import { applyGlossaryCorrections, cleanSenseVoiceTranscript, encodePcm16Wav } from "./SpeechManifest.js";
import { veloomLogger } from "./VeloomLogger.js";
import { type WorkerHealthSnapshot, WorkerSupervisor } from "./WorkerSupervisor.js";

const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  engine: "local_sensevoice",
  downloadSource: "auto",
  language: "auto",
  inputDeviceId: null,
  cloudProfileId: null,
  cloudModel: "",
  injectLoomGlossary: true,
};

const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_CLOUD_PCM_BYTES = 16000 * 2 * 300; // 5 minutes @ 16kHz PCM16 mono (~9.6 MB)

export interface CloudTranscribeRequest {
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "defaultModel">;
  wavBuffer: Buffer;
  language: SpeechLanguage;
  modelOverride?: string;
  glossaryTerms?: readonly string[];
  fetchImpl?: typeof fetch;
}

export async function transcribeWithCloudApi(req: CloudTranscribeRequest): Promise<string> {
  const fetcher = req.fetchImpl ?? fetch;
  const glossary = (req.glossaryTerms ?? []).filter(Boolean).slice(0, 24);
  if (req.profile.protocol === "openai-compatible") {
    const base = (req.profile.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const endpoint = `${base}/audio/transcriptions`;
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(req.wavBuffer)], { type: "audio/wav" }), "recording.wav");
    form.append("model", req.modelOverride?.trim() || "whisper-1");
    if (req.language && req.language !== "auto") {
      form.append("language", req.language === "yue" ? "zh" : req.language);
    }
    if (glossary.length > 0) {
      form.append("prompt", `常用术语与专有名词：${glossary.join("、")}`);
    }
    const res = await fetcher(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${req.profile.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`云端语音转写失败 (HTTP ${res.status})${errText ? `：${errText.slice(0, 180)}` : ""}`);
    }
    const data = (await res.json()) as { text?: string };
    return (data.text ?? "").trim();
  }

  if (req.profile.protocol === "gemini") {
    const base = (req.profile.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      ""
    );
    const model = req.modelOverride?.trim() || req.profile.defaultModel || "gemini-3.8-flash";
    const endpoint = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const langHint =
      req.language && req.language !== "auto" ? `目标语言偏好：${req.language}。` : "支持中英混合自然识别。";
    const glossaryHint =
      glossary.length > 0 ? `参考专有名词（仅在发音匹配时使用准确拼写）：${glossary.join("、")}。` : "";
    const instruction = `请将这段语音准确转写为文字，添加自然标点，不要添加任何解释、前缀、翻译或总结，仅输出转写正文。${langHint}${glossaryHint}`;

    const res = await fetcher(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": req.profile.apiKey,
      },
      signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType: "audio/wav",
                  data: req.wavBuffer.toString("base64"),
                },
              },
              { text: instruction },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Gemini 语音转写失败 (HTTP ${res.status})${errText ? `：${errText.slice(0, 180)}` : ""}`
      );
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    return text;
  }

  throw new Error(
    `当前 API 协议（${req.profile.protocol}）暂不支持云端音频转写，请选择 OpenAI / Gemini 或本地离线引擎`
  );
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface ActiveSpeechSession {
  id: string;
  engine: SpeechEngineMode;
  language: SpeechLanguage;
  startedAt: number;
  finishing: boolean;
  glossaryTerms: string[];
  committedSegments: string[];
  cloudPcmChunks: Buffer[];
  cloudPcmBytes: number;
  cloudProfile?: ApiProviderProfile;
  cloudModel?: string;
}

export interface SpeechServiceHost {
  glossary?: () => string[];
  appRoot: string;
  dataDir: string;
  fetchImpl: typeof fetch;
  getPreferences: () => SpeechPreferences;
  listApiProfiles: () => Promise<ApiProviderProfile[]>;
  emitInstallProgress: (progress: SpeechInstallProgress) => void;
  emitSessionEvent: (event: SpeechSessionEvent) => void;
}

function joinTranscriptParts(parts: readonly string[]): string {
  let out = "";
  for (const raw of parts) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!out) {
      out = piece;
      continue;
    }
    const needsSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(piece);
    out += needsSpace ? ` ${piece}` : piece;
  }
  return out;
}

export class SpeechService {
  private readonly host: SpeechServiceHost;
  readonly installer: SpeechInstaller;

  private worker: ChildProcess | null = null;
  private workerLanguage: SpeechLanguage | null = null;
  private workerTargetLanguage: SpeechLanguage | null = null;
  private lastRequestedLanguage: SpeechLanguage = "auto";
  private workerReady = false;
  private workerInitPromise: Promise<void> | null = null;
  private workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private rpcSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private activeSession: ActiveSpeechSession | null = null;
  private supervisor: WorkerSupervisor;

  constructor(host: SpeechServiceHost) {
    this.host = host;
    this.installer = new SpeechInstaller(host.dataDir, { fetchImpl: host.fetchImpl });
    this.supervisor = this.createSupervisor();
  }

  private createSupervisor(): WorkerSupervisor {
    return new WorkerSupervisor({
      name: "SpeechWorker",
      baseDelayMs: 500,
      maxDelayMs: 5_000,
      maxRestarts: 3,
      windowMs: 120_000,
      isFatalFault: (reason) =>
        reason.includes("暂不支持离线语音运行时") ||
        /ENOENT|MODULE_NOT_FOUND|Cannot find module/i.test(reason),
      restart: async () => {
        if (await this.installer.isReady()) {
          await this.ensureWorkerReady(this.lastRequestedLanguage);
        }
      },
      onPermanentFault: (reason) => {
        veloomLogger.error("speech-worker", "离线语音推理子进程崩溃达阈值，已触发熔断保护", { reason });
        if (this.activeSession?.engine === "local_sensevoice") {
          this.host.emitSessionEvent({
            type: "error",
            sessionId: this.activeSession.id,
            error: `本地语音引擎已进入熔断保护（${reason}）`,
          });
        }
      },
    });
  }

  getWorkerHealth(): WorkerHealthSnapshot {
    return this.supervisor.getSnapshot();
  }

  resetWorkerSupervisor(): void {
    this.supervisor.stop();
    this.supervisor = this.createSupervisor();
  }

  reportWorkerCrash(reason: string): WorkerHealthSnapshot {
    this.supervisor.reportCrash(reason);
    return this.supervisor.getSnapshot();
  }

  private resolvePreferences(): SpeechPreferences {
    return { ...DEFAULT_SPEECH_PREFERENCES, ...(this.host.getPreferences() ?? {}) };
  }

  private async listCompatibleCloudProfiles(): Promise<ApiProviderProfile[]> {
    const profiles = await this.host.listApiProfiles().catch(() => []);
    return profiles.filter(
      (p) =>
        p.enabled &&
        !p.credentialsUnavailable &&
        Boolean(p.apiKey?.trim()) &&
        (p.protocol === "openai-compatible" || p.protocol === "gemini")
    );
  }

  async getStatus(): Promise<SpeechRuntimeStatus> {
    const prefs = this.resolvePreferences();
    const profiles = await this.listCompatibleCloudProfiles();
    const cloudProfiles = profiles.map((p) => ({
      id: p.id,
      name: p.name,
      protocol: (p.protocol === "openai-compatible" ? "openai" : "gemini") as "openai" | "gemini",
      defaultModel: p.protocol === "openai-compatible" ? "whisper-1" : p.defaultModel || "gemini-3.8-flash",
    }));
    return this.installer.inspectStatus(prefs, cloudProfiles);
  }

  async install(source?: SpeechDownloadSource) {
    const prefs = this.resolvePreferences();
    const targetSource = source ?? prefs.downloadSource;
    const res = await this.installer.install(targetSource, (progress) => {
      this.host.emitInstallProgress(progress);
    });
    this.resetWorkerSupervisor();
    const status = await this.getStatus();
    return { ...res, status };
  }

  cancelInstall(): void {
    this.installer.cancel();
  }

  async uninstall() {
    this.disposeWorker();
    this.resetWorkerSupervisor();
    const res = await this.installer.uninstall();
    const status = await this.getStatus();
    return { ...res, status };
  }

  private touchWorkerIdleTimer(): void {
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = setTimeout(() => {
      if (!this.activeSession) {
        this.disposeWorker();
      }
    }, WORKER_IDLE_TIMEOUT_MS);
  }

  private sendWorkerRpc(
    payload: Record<string, unknown>,
    timeoutMs = 45_000
  ): Promise<Record<string, unknown>> {
    const child = this.worker;
    if (
      !child ||
      !child.stdin ||
      child.killed ||
      child.exitCode !== null ||
      child.stdin.destroyed ||
      !child.stdin.writable
    ) {
      return Promise.reject(new Error("本地语音推理进程未运行"));
    }
    const id = this.rpcSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error("本地语音推理响应超时"));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`, (writeErr) => {
          if (writeErr) {
            const pending = this.pendingRpcs.get(id);
            if (pending) {
              this.pendingRpcs.delete(id);
              pending.reject(new Error(`向语音推理进程发送数据失败（${writeErr.message}）`));
            }
          }
        });
      } catch (err) {
        const pending = this.pendingRpcs.get(id);
        if (pending) {
          this.pendingRpcs.delete(id);
          pending.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private disposeWorker(): void {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;
    }
    const child = this.worker;
    this.worker = null;
    this.workerReady = false;
    this.workerLanguage = null;
    this.workerTargetLanguage = null;
    this.workerInitPromise = null;
    for (const pending of this.pendingRpcs.values()) {
      pending.reject(new Error("语音推理进程已关闭"));
    }
    this.pendingRpcs.clear();
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }

  private async ensureWorkerReady(language: SpeechLanguage): Promise<void> {
    if (this.supervisor.getSnapshot().circuitOpen) {
      throw new Error("本地语音引擎连续异常已触发熔断保护，请检查语音包或重新安装后重试");
    }
    this.lastRequestedLanguage = language;
    if (
      this.worker &&
      this.workerReady &&
      !this.worker.killed &&
      this.worker.exitCode === null &&
      this.workerLanguage === language
    ) {
      this.touchWorkerIdleTimer();
      return;
    }
    if (this.workerInitPromise) {
      if (this.workerTargetLanguage === language) {
        await this.workerInitPromise;
        return;
      }
      this.disposeWorker();
    } else if (this.worker && this.workerLanguage !== language) {
      this.disposeWorker();
    }

    const paths = this.installer.getPaths();
    if (!paths.nativePackageDir) {
      throw new Error("当前操作系统暂不支持离线语音运行时");
    }

    this.workerTargetLanguage = language;
    let spawnedChild: ChildProcess | null = null;
    const initPromise = (async () => {
      const workerScript = join(this.host.appRoot, "dist", "desktop", "speech-worker.cjs");
      const env: Record<string, string | undefined> = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      };
      if (process.platform === "darwin") {
        env.DYLD_LIBRARY_PATH = [paths.nativePackageDir!, process.env.DYLD_LIBRARY_PATH]
          .filter(Boolean)
          .join(":");
      } else if (process.platform === "linux") {
        env.LD_LIBRARY_PATH = [paths.nativePackageDir!, process.env.LD_LIBRARY_PATH]
          .filter(Boolean)
          .join(":");
      } else if (process.platform === "win32") {
        env.PATH = [paths.nativePackageDir!, process.env.PATH].filter(Boolean).join(delimiter);
      }

      const child = spawn(process.execPath, [workerScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
      spawnedChild = child;
      this.worker = child;

      const stderrTail: string[] = [];
      child.stderr?.on("data", (chunk: Buffer) => {
        const line = chunk.toString("utf8").trim();
        if (line) {
          stderrTail.push(line);
          if (stderrTail.length > 8) stderrTail.shift();
        }
      });

      const failWorker = (reason: string) => {
        if (this.worker !== child) return;
        const wasReady = this.workerReady;
        this.worker = null;
        this.workerReady = false;
        this.workerLanguage = null;
        this.workerTargetLanguage = null;
        for (const pending of this.pendingRpcs.values()) {
          pending.reject(new Error(`本地语音引擎异常退出（${reason}）`));
        }
        this.pendingRpcs.clear();
        if (wasReady) {
          this.supervisor.reportCrash(reason);
        }
      };

      child.on("error", (err) => {
        failWorker(err.message);
      });
      child.stdin?.on("error", (err) => {
        failWorker(err.message);
      });

      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "response" && typeof msg.id === "number") {
          const pending = this.pendingRpcs.get(msg.id);
          if (!pending) return;
          this.pendingRpcs.delete(msg.id);
          if (msg.ok) pending.resolve(msg);
          else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "本地语音推理失败"));
          return;
        }
        if (msg.type === "segment" && typeof msg.sessionId === "string" && typeof msg.text === "string") {
          const session = this.activeSession;
          if (!session || session.id !== msg.sessionId) return;
          const corrected = applyGlossaryCorrections(
            cleanSenseVoiceTranscript(msg.text),
            session.glossaryTerms
          );
          if (!corrected) return;
          session.committedSegments.push(corrected);
          this.host.emitSessionEvent({ type: "segment", sessionId: session.id, text: corrected });
          return;
        }
        if (msg.type === "partial" && typeof msg.sessionId === "string" && typeof msg.text === "string") {
          const session = this.activeSession;
          if (!session || session.id !== msg.sessionId) return;
          const corrected = applyGlossaryCorrections(
            cleanSenseVoiceTranscript(msg.text),
            session.glossaryTerms
          );
          if (!corrected) return;
          this.host.emitSessionEvent({ type: "partial", sessionId: session.id, text: corrected });
          return;
        }
        if (msg.type === "error" && typeof msg.sessionId === "string" && typeof msg.error === "string") {
          this.host.emitSessionEvent({ type: "error", sessionId: msg.sessionId, error: msg.error });
        }
      });

      child.on("exit", (code) => {
        const reason = stderrTail.length > 0 ? stderrTail.join(" | ") : `退出码 ${code ?? "unknown"}`;
        failWorker(reason);
      });

      await this.sendWorkerRpc(
        {
          type: "init",
          runtimeDir: paths.runtimeDir,
          modelPath: paths.senseVoiceModelPath,
          tokensPath: paths.senseVoiceTokensPath,
          vadModelPath: paths.sileroVadPath,
          language,
        },
        40_000
      );
      if (this.worker !== child) {
        throw new Error("语音推理进程已关闭");
      }
      this.workerReady = true;
      this.workerLanguage = language;
      this.supervisor.markRunning();
      this.touchWorkerIdleTimer();
    })();
    this.workerInitPromise = initPromise;

    try {
      await initPromise;
    } catch (err) {
      if (spawnedChild && this.worker === spawnedChild) {
        this.disposeWorker();
      }
      throw err;
    } finally {
      if (this.workerInitPromise === initPromise) {
        this.workerInitPromise = null;
      }
    }
  }

  async startSession(input?: SpeechStartSessionInput): Promise<SpeechStartSessionResult> {
    if (this.activeSession) {
      await this.cancelSession(this.activeSession.id).catch(() => {});
    }
    const prefs = this.resolvePreferences();
    const engine = input?.engine ?? prefs.engine;
    const language = input?.language ?? prefs.language;
    // Honor injectLoomGlossary strictly and keep Loom terms strictly local (never send to third-party cloud ASR).
    const glossaryTerms =
      engine === "local_sensevoice" && prefs.injectLoomGlossary ? (this.host.glossary?.() ?? []) : [];

    if (engine === "local_sensevoice") {
      if (!(await this.installer.isReady())) {
        return {
          ok: false,
          needsInstall: true,
          error: "离线语音包尚未下载，请先从官方源一键下载（约 240 MB）。",
        };
      }
      try {
        await this.ensureWorkerReady(language);
        const sessionId = randomUUID();
        await this.sendWorkerRpc({ type: "start_session", sessionId, language }, 10_000);
        this.activeSession = {
          id: sessionId,
          engine,
          language,
          startedAt: Date.now(),
          finishing: false,
          glossaryTerms,
          committedSegments: [],
          cloudPcmChunks: [],
          cloudPcmBytes: 0,
        };
        return { ok: true, sessionId, engine };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "启动本地语音引擎失败",
        };
      }
    }

    // Cloud API mode: reuse existing OpenAI or Gemini API profile
    const profiles = await this.listCompatibleCloudProfiles();
    const chosen =
      (prefs.cloudProfileId ? profiles.find((p) => p.id === prefs.cloudProfileId) : null) ??
      profiles[0] ??
      null;
    if (!chosen) {
      return {
        ok: false,
        error: "未找到可用的 OpenAI 或 Gemini 直连 API 配置，请先在「模型与引擎」配置，或改用本地离线语音。",
      };
    }

    const sessionId = randomUUID();
    this.activeSession = {
      id: sessionId,
      engine: "cloud_api",
      language,
      startedAt: Date.now(),
      finishing: false,
      glossaryTerms,
      committedSegments: [],
      cloudPcmChunks: [],
      cloudPcmBytes: 0,
      cloudProfile: chosen,
      cloudModel: prefs.cloudModel,
    };
    return { ok: true, sessionId, engine: "cloud_api" };
  }

  pushAudioChunk(sessionId: string, pcm16Base64: string): { ok: boolean } {
    const session = this.activeSession;
    if (!session || session.id !== sessionId || session.finishing || !pcm16Base64) return { ok: false };

    if (session.engine === "local_sensevoice") {
      const child = this.worker;
      if (
        !child ||
        !child.stdin ||
        child.killed ||
        child.exitCode !== null ||
        child.stdin.destroyed ||
        !child.stdin.writable
      ) {
        return { ok: false };
      }
      if (child.stdin.writableLength > 4 * 1024 * 1024) {
        return { ok: false };
      }
      try {
        child.stdin.write(`${JSON.stringify({ type: "audio_chunk", sessionId, pcm16Base64 })}\n`);
      } catch {
        return { ok: false };
      }
      this.touchWorkerIdleTimer();
      return { ok: true };
    }

    const buf = Buffer.from(pcm16Base64, "base64");
    if (buf.byteLength === 0 || session.cloudPcmBytes >= MAX_CLOUD_PCM_BYTES) {
      return { ok: true };
    }
    const remaining = MAX_CLOUD_PCM_BYTES - session.cloudPcmBytes;
    const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
    session.cloudPcmChunks.push(slice);
    session.cloudPcmBytes += slice.byteLength;
    return { ok: true };
  }

  async stopSession(sessionId: string): Promise<SpeechStopSessionResult> {
    const session = this.activeSession;
    if (!session || session.id !== sessionId || session.finishing) {
      return { ok: false, text: "", error: "录音会话已结束" };
    }
    session.finishing = true;
    const durationMs = Date.now() - session.startedAt;

    if (session.engine === "local_sensevoice") {
      try {
        const res = await this.sendWorkerRpc({ type: "finish_session", sessionId }, 30_000);
        this.touchWorkerIdleTimer();
        const extraRaw: string[] = Array.isArray(res.segments)
          ? res.segments.filter((s): s is string => typeof s === "string")
          : typeof res.text === "string" && res.text
            ? [res.text]
            : [];
        const extraCorrected = extraRaw
          .map((raw) => applyGlossaryCorrections(cleanSenseVoiceTranscript(raw), session.glossaryTerms))
          .filter(Boolean);
        const allParts = [...session.committedSegments, ...extraCorrected];
        const text = joinTranscriptParts(allParts);
        this.host.emitSessionEvent({ type: "final", sessionId, text });
        return { ok: true, text, rawText: text, durationMs };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "离线转写失败";
        return { ok: false, text: joinTranscriptParts(session.committedSegments), error: msg, durationMs };
      } finally {
        if (this.activeSession?.id === sessionId) {
          this.activeSession = null;
        }
      }
    }

    // Cloud API finish
    this.activeSession = null;
    try {
      if (session.cloudPcmBytes < 1600) {
        return { ok: true, text: "", durationMs };
      }
      this.host.emitSessionEvent({ type: "status", sessionId, message: "正在云端转写…" });
      const wav = encodePcm16Wav(Buffer.concat(session.cloudPcmChunks, session.cloudPcmBytes), 16000, 1);
      const rawText = await transcribeWithCloudApi({
        profile: session.cloudProfile!,
        wavBuffer: wav,
        language: session.language,
        modelOverride: session.cloudModel,
        glossaryTerms: session.glossaryTerms,
        fetchImpl: this.host.fetchImpl,
      });
      const text = applyGlossaryCorrections(rawText, session.glossaryTerms);
      this.host.emitSessionEvent({ type: "final", sessionId, text });
      return { ok: true, text, rawText, durationMs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "云端语音转写失败";
      this.host.emitSessionEvent({ type: "error", sessionId, error: msg });
      return { ok: false, text: "", error: msg, durationMs };
    }
  }

  async cancelSession(sessionId: string): Promise<{ ok: boolean }> {
    const session = this.activeSession;
    if (!session || session.id !== sessionId) return { ok: true };
    this.activeSession = null;
    if (session.engine === "local_sensevoice" && this.worker && !this.worker.killed) {
      await this.sendWorkerRpc({ type: "cancel_session", sessionId }, 5_000).catch(() => {});
    }
    return { ok: true };
  }

  dispose(): void {
    this.supervisor.stop();
    this.installer.cancel();
    this.activeSession = null;
    this.disposeWorker();
  }
}
