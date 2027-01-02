import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import type {
  ApiProviderProfile,
  SpeechDownloadSource,
  SpeechEngineMode,
  SpeechInstallProgress,
  SpeechLanguage,
  SpeechModelTier,
  SpeechPreferences,
  SpeechRuntimeStatus,
  SpeechSessionEvent,
  SpeechStartSessionInput,
  SpeechStartSessionResult,
  SpeechStopSessionResult,
  SpeechTranscribeFileResult,
} from "@veloom/shared";
import { resolveMacPluginHelperExecutable, toUnpackedAsarPath } from "@veloom/shared/AsarPath.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  type CloudTranscribeRequest,
  IncrementalWavRecorder,
  joinTranscriptParts,
  transcribeWithCloudApi,
} from "./SpeechAudioFile.js";

export { type CloudTranscribeRequest, transcribeWithCloudApi };

import {
  buildSpeechWorkerEnv,
  executeAudioFileTranscription,
  makeTranscribeError,
  raceAbortableTranscribe,
  SpeechFileWorkerClient,
  terminateChildProcess,
} from "./SpeechFileTranscribeHelpers.js";
import { SpeechInstaller } from "./SpeechInstaller.js";
import { applyGlossaryCorrections, cleanAsrTranscript, encodePcm16Wav } from "./SpeechManifest.js";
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
const WORKER_FORCE_KILL_MS = 1_500;
const MAX_CLOUD_PCM_BYTES = 16000 * 2 * 300; // 5 minutes @ 16kHz PCM16 mono (~9.6 MB)

export const SPEECH_EVENT_CANCELLED_PREFIX = "__veloom_speech_cancelled__:";
export const SPEECH_EVENT_PREEMPTED = `${SPEECH_EVENT_CANCELLED_PREFIX}preempted`;
export const SPEECH_EVENT_CANCELLED = `${SPEECH_EVENT_CANCELLED_PREFIX}cancelled`;

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface ActiveSpeechSession {
  id: string;
  engine: SpeechEngineMode;
  language: SpeechLanguage;
  modelKind: "paraformer" | "sensevoice";
  startedAt: number;
  finishing: boolean;
  glossaryTerms: string[];
  committedSegments: string[];
  cloudPcmChunks: Buffer[];
  cloudPcmBytes: number;
  cloudProfile?: ApiProviderProfile;
  cloudModel?: string;
  wavRecorder?: IncrementalWavRecorder;
  recordedAudioPath?: string;
  recordedRelativePath?: string;
}

export interface SpeechServiceHost {
  glossary?: () => string[];
  appRoot: string;
  dataDir: string;
  fetchImpl: typeof fetch;
  workerScriptPath?: string;
  forceKillTimeoutMs?: number;
  getPreferences: () => SpeechPreferences;
  listApiProfiles: () => Promise<ApiProviderProfile[]>;
  emitInstallProgress: (progress: SpeechInstallProgress) => void;
  emitSessionEvent: (event: SpeechSessionEvent) => void;
}

export class SpeechService {
  private readonly host: SpeechServiceHost;
  readonly installer: SpeechInstaller;
  private readonly fileWorker: SpeechFileWorkerClient;

  private worker: ChildProcess | null = null;
  private workerLanguage: SpeechLanguage | null = null;
  private workerTargetLanguage: SpeechLanguage | null = null;
  private workerTier: SpeechModelTier | null = null;
  private workerTargetTier: SpeechModelTier | null = null;
  private lastRequestedLanguage: SpeechLanguage = "auto";
  private lastRequestedTier: SpeechModelTier = "paraformer_zh_en";
  private workerReady = false;
  private workerInitPromise: Promise<void> | null = null;
  private workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private rpcSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private activeSession: ActiveSpeechSession | null = null;
  private startSessionLock: Promise<unknown> = Promise.resolve();
  private transcribeQueue: Promise<unknown> = Promise.resolve();
  private supervisor: WorkerSupervisor;

  constructor(host: SpeechServiceHost) {
    this.host = host;
    this.installer = new SpeechInstaller(host.dataDir, { fetchImpl: host.fetchImpl });
    this.fileWorker = new SpeechFileWorkerClient(
      () =>
        this.host.workerScriptPath ??
        toUnpackedAsarPath(join(this.host.appRoot, "dist", "desktop", "speech-worker.cjs")),
      () => this.host.forceKillTimeoutMs ?? WORKER_FORCE_KILL_MS
    );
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
        if (await this.installer.isReady(this.lastRequestedTier)) {
          await this.ensureWorkerReady(this.lastRequestedLanguage, this.lastRequestedTier);
        }
      },
      onPermanentFault: (reason) => {
        veloomLogger.error("speech-worker", "离线语音推理子进程崩溃达阈值，已触发熔断保护", { reason });
        const session = this.activeSession;
        if (session?.engine === "local_sensevoice" && !session.finishing) {
          this.activeSession = null;
          void this.cleanupSessionWav(session.wavRecorder, session.recordedAudioPath, false);
          this.host.emitSessionEvent({
            type: "error",
            sessionId: session.id,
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

  async install(source?: SpeechDownloadSource, modelTier?: SpeechModelTier) {
    const prefs = this.resolvePreferences();
    const targetSource = source ?? prefs.downloadSource;
    const targetTier = modelTier ?? (await this.installer.resolveEffectiveTier(prefs));
    // Dispose running workers BEFORE installing so native binaries are never locked (Windows EBUSY).
    this.disposeWorker();
    this.fileWorker.dispose();
    const res = await this.installer.install(
      targetSource,
      (progress) => {
        this.host.emitInstallProgress(progress);
      },
      targetTier
    );
    this.resetWorkerSupervisor();
    const status = await this.getStatus();
    return { ...res, status };
  }

  cancelInstall(): void {
    this.installer.cancel();
  }

  async uninstall() {
    this.disposeWorker();
    this.fileWorker.dispose();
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
    this.workerIdleTimer.unref();
  }

  private isWorkerStdinWritable(child: ChildProcess | null): child is ChildProcess {
    return Boolean(
      child?.stdin &&
        !child.killed &&
        child.exitCode === null &&
        !child.stdin.destroyed &&
        child.stdin.writable
    );
  }

  private pickCloudProfile(
    profiles: ApiProviderProfile[],
    preferredId: string | null
  ): ApiProviderProfile | null {
    if (preferredId) {
      return profiles.find((p) => p.id === preferredId) ?? null;
    }
    return profiles[0] ?? null;
  }

  private async cleanupSessionWav(
    wavRecorder: IncrementalWavRecorder | undefined,
    fallbackPath: string | undefined,
    alwaysTrash: boolean
  ): Promise<void> {
    if (!wavRecorder) return;
    const info = await wavRecorder.finalize().catch(() => null);
    const target = info?.filePath ?? fallbackPath ?? wavRecorder.filePath;
    if (target && (alwaysTrash || (info !== null && info.bytesWritten === 0))) {
      await moveToSystemTrash(target).catch(() => {});
    }
  }

  private sendWorkerRpc(
    payload: Record<string, unknown>,
    timeoutMs = 45_000
  ): Promise<Record<string, unknown>> {
    const child = this.worker;
    if (!this.isWorkerStdinWritable(child)) {
      return Promise.reject(new Error("本地语音推理进程未运行"));
    }
    const id = this.rpcSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error("本地语音推理响应超时"));
        if (this.worker === child) {
          this.supervisor.reportCrash("本地语音推理响应超时");
          this.disposeWorker();
        }
      }, timeoutMs);
      timer.unref?.();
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

  private resetWorkerFields(rejectReason: string): void {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;
    }
    this.worker = null;
    this.workerReady = false;
    this.workerLanguage = null;
    this.workerTargetLanguage = null;
    this.workerTier = null;
    this.workerTargetTier = null;
    for (const pending of this.pendingRpcs.values()) pending.reject(new Error(rejectReason));
    this.pendingRpcs.clear();
  }

  private makeStopResult(
    session: ActiveSpeechSession,
    recordedPath: string | undefined,
    durationMs: number,
    patch: Partial<SpeechStopSessionResult> & { ok: boolean; text: string }
  ): SpeechStopSessionResult {
    return {
      ...patch,
      durationMs,
      recordedAudioPath: recordedPath ?? session.recordedAudioPath,
      recordedRelativePath: session.recordedRelativePath,
    };
  }

  private disposeWorker(): void {
    const child = this.worker;
    this.workerInitPromise = null;
    this.resetWorkerFields("语音推理进程已关闭");
    terminateChildProcess(child, this.host.forceKillTimeoutMs ?? WORKER_FORCE_KILL_MS);
  }

  private async ensureWorkerReady(language: SpeechLanguage, tier: SpeechModelTier): Promise<void> {
    if (this.supervisor.getSnapshot().circuitOpen) {
      throw new Error("本地语音引擎连续异常已触发熔断保护，请检查语音包或重新安装后重试");
    }
    this.lastRequestedLanguage = language;
    this.lastRequestedTier = tier;
    if (
      this.worker &&
      this.workerReady &&
      !this.worker.killed &&
      this.worker.exitCode === null &&
      this.workerLanguage === language &&
      this.workerTier === tier
    ) {
      this.touchWorkerIdleTimer();
      return;
    }
    if (this.workerInitPromise) {
      if (this.workerTargetLanguage === language && this.workerTargetTier === tier) {
        await this.workerInitPromise;
        return;
      }
      this.disposeWorker();
    } else if (this.worker && (this.workerLanguage !== language || this.workerTier !== tier)) {
      this.disposeWorker();
    }

    const paths = this.installer.getPaths();
    if (!paths.nativePackageDir) {
      throw new Error("当前操作系统暂不支持离线语音运行时");
    }

    this.workerTargetLanguage = language;
    this.workerTargetTier = tier;
    const modelKind: "paraformer" | "sensevoice" = tier === "paraformer_zh_en" ? "paraformer" : "sensevoice";
    const modelPath = modelKind === "paraformer" ? paths.paraformerModelPath : paths.senseVoiceModelPath;
    const tokensPath = modelKind === "paraformer" ? paths.paraformerTokensPath : paths.senseVoiceTokensPath;
    let spawnedChild: ChildProcess | null = null;
    const initPromise = (async () => {
      const workerScript =
        this.host.workerScriptPath ??
        toUnpackedAsarPath(join(this.host.appRoot, "dist", "desktop", "speech-worker.cjs"));
      const env = buildSpeechWorkerEnv(paths.nativePackageDir!);

      const child = spawn(resolveMacPluginHelperExecutable(process.execPath), [workerScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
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
        this.resetWorkerFields(`本地语音引擎异常退出（${reason}）`);
        const interruptedSession =
          this.activeSession?.engine === "local_sensevoice" && !this.activeSession.finishing
            ? this.activeSession
            : null;
        // Report unexpected crashes during BOTH init and ready phases so corrupted/OOMing models
        // trip the WorkerSupervisor circuit breaker. Intentional disposeWorker() clears `this.worker`
        // before killing, so it never enters this branch.
        this.supervisor.reportCrash(reason);
        if (interruptedSession && this.activeSession === interruptedSession) {
          this.activeSession = null;
          void this.cleanupSessionWav(
            interruptedSession.wavRecorder,
            interruptedSession.recordedAudioPath,
            false
          );
          this.host.emitSessionEvent({
            type: "error",
            sessionId: interruptedSession.id,
            error: `本地语音引擎异常中断，正在自动恢复，请重新开始录音（${reason}）`,
          });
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
            cleanAsrTranscript(msg.text, session.modelKind),
            session.glossaryTerms
          );
          if (!corrected) return;
          session.committedSegments.push(corrected);
          const offsetSec =
            typeof msg.offsetSec === "number" && Number.isFinite(msg.offsetSec)
              ? msg.offsetSec
              : Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
          this.host.emitSessionEvent({ type: "segment", sessionId: session.id, text: corrected, offsetSec });
          return;
        }
        if (msg.type === "partial" && typeof msg.sessionId === "string" && typeof msg.text === "string") {
          const session = this.activeSession;
          if (!session || session.id !== msg.sessionId) return;
          const corrected = applyGlossaryCorrections(
            cleanAsrTranscript(msg.text, session.modelKind),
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
          modelPath,
          tokensPath,
          vadModelPath: paths.sileroVadPath,
          punctModelPath: paths.punctModelPath,
          language,
          modelKind,
        },
        40_000
      );
      if (this.worker !== child) {
        throw new Error("语音推理进程已关闭");
      }
      this.workerReady = true;
      this.workerLanguage = language;
      this.workerTier = tier;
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
    const run = () => this.startSessionInternal(input);
    const next = this.startSessionLock.then(run, run);
    this.startSessionLock = next.catch(() => {});
    return next;
  }

  private async startSessionInternal(input?: SpeechStartSessionInput): Promise<SpeechStartSessionResult> {
    if (this.activeSession) {
      await this.cancelSession(this.activeSession.id, "preempted").catch(() => {});
    }
    const prefs = this.resolvePreferences();
    const engine = input?.engine ?? prefs.engine;
    const language = input?.language ?? prefs.language;
    // Honor injectLoomGlossary strictly and keep Loom terms strictly local (never send to third-party cloud ASR).
    const glossaryTerms =
      engine === "local_sensevoice" && prefs.injectLoomGlossary ? (this.host.glossary?.() ?? []) : [];

    const createRecorderIfNeeded = async (): Promise<{
      wavRecorder?: IncrementalWavRecorder;
      recordedAudioPath?: string;
      recordedRelativePath?: string;
    }> => {
      if (!input?.recordAudioPath || !input?.projectRoot) return {};
      const targetPath = await resolveProjectPath(input.projectRoot, input.recordAudioPath, true);
      const wavRecorder = await IncrementalWavRecorder.create(targetPath);
      return {
        wavRecorder,
        recordedAudioPath: wavRecorder.filePath,
        recordedRelativePath: relative(input.projectRoot, wavRecorder.filePath).replaceAll("\\", "/"),
      };
    };

    if (engine === "local_sensevoice") {
      const effectiveTier = await this.installer.resolveEffectiveTier(prefs);
      if (!(await this.installer.isTierReady(effectiveTier))) {
        return {
          ok: false,
          needsInstall: true,
          error: "离线语音包尚未下载，请先从官方源一键下载（约 240 MB）。",
        };
      }
      let rec: Awaited<ReturnType<typeof createRecorderIfNeeded>> = {};
      try {
        await this.ensureWorkerReady(language, effectiveTier);
        const sessionId = randomUUID();
        await this.sendWorkerRpc({ type: "start_session", sessionId, language }, 10_000);
        rec = await createRecorderIfNeeded();
        this.activeSession = {
          id: sessionId,
          engine,
          language,
          modelKind: effectiveTier === "paraformer_zh_en" ? "paraformer" : "sensevoice",
          startedAt: Date.now(),
          finishing: false,
          glossaryTerms,
          committedSegments: [],
          cloudPcmChunks: [],
          cloudPcmBytes: 0,
          ...rec,
        };
        return {
          ok: true,
          sessionId,
          engine,
          recordedAudioPath: rec.recordedAudioPath,
          recordedRelativePath: rec.recordedRelativePath,
        };
      } catch (err) {
        await this.cleanupSessionWav(rec.wavRecorder, rec.recordedAudioPath, true);
        return {
          ok: false,
          error: err instanceof Error ? err.message : "启动本地语音引擎失败",
        };
      }
    }

    const profiles = await this.listCompatibleCloudProfiles();
    const chosen = this.pickCloudProfile(profiles, prefs.cloudProfileId);
    if (!chosen) {
      return {
        ok: false,
        error: prefs.cloudProfileId
          ? "所选云端语音 API 配置不可用、已禁用或缺少凭证，已拒绝自动切换至其他供应商；请检查「设置 → 语音」或改用本地离线语音。"
          : "未找到可用的 OpenAI 或 Gemini 直连 API 配置，请先在「设置 → 模型与用量」配置，或改用本地离线语音。",
      };
    }

    const rec = await createRecorderIfNeeded();
    const sessionId = randomUUID();
    this.activeSession = {
      id: sessionId,
      engine: "cloud_api",
      language,
      modelKind: "sensevoice",
      startedAt: Date.now(),
      finishing: false,
      glossaryTerms,
      committedSegments: [],
      cloudPcmChunks: [],
      cloudPcmBytes: 0,
      cloudProfile: chosen,
      cloudModel: prefs.cloudModel,
      ...rec,
    };
    return {
      ok: true,
      sessionId,
      engine: "cloud_api",
      recordedAudioPath: rec.recordedAudioPath,
      recordedRelativePath: rec.recordedRelativePath,
    };
  }

  pushAudioChunk(sessionId: string, pcm16Base64: string): { ok: boolean } {
    const session = this.activeSession;
    if (!session || session.id !== sessionId || session.finishing || !pcm16Base64) return { ok: false };

    if (session.wavRecorder) {
      session.wavRecorder.appendPcm16(Buffer.from(pcm16Base64, "base64"));
    }

    if (session.engine === "local_sensevoice") {
      const child = this.worker;
      if (!this.isWorkerStdinWritable(child) || child.stdin!.writableLength > 4 * 1024 * 1024) {
        return { ok: false };
      }
      try {
        child.stdin!.write(`${JSON.stringify({ type: "audio_chunk", sessionId, pcm16Base64 })}\n`);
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

    const recordedInfo = session.wavRecorder ? await session.wavRecorder.finalize().catch(() => null) : null;

    if (session.engine === "local_sensevoice") {
      try {
        const res = await this.sendWorkerRpc({ type: "finish_session", sessionId }, 30_000);
        this.touchWorkerIdleTimer();
        // When worker already emitted flushed/tail segments via "segment" events, committedSegments
        // already includes them (preventing duplicate text while ensuring live dictation received them).
        const alreadyEmitted = res.emittedSegments === true;
        const extraRaw: string[] = alreadyEmitted
          ? []
          : Array.isArray(res.segments)
            ? res.segments.filter((s): s is string => typeof s === "string")
            : typeof res.text === "string" && res.text
              ? [res.text]
              : [];
        const extraCorrected = extraRaw
          .map((raw) =>
            applyGlossaryCorrections(cleanAsrTranscript(raw, session.modelKind), session.glossaryTerms)
          )
          .filter(Boolean);
        const text = joinTranscriptParts([...session.committedSegments, ...extraCorrected]);
        this.host.emitSessionEvent({ type: "final", sessionId, text });
        return this.makeStopResult(session, recordedInfo?.filePath, durationMs, {
          ok: true,
          text,
          rawText: text,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "离线转写失败";
        return this.makeStopResult(session, recordedInfo?.filePath, durationMs, {
          ok: false,
          text: joinTranscriptParts(session.committedSegments),
          error: msg,
        });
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
        return this.makeStopResult(session, recordedInfo?.filePath, durationMs, { ok: true, text: "" });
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
      return this.makeStopResult(session, recordedInfo?.filePath, durationMs, { ok: true, text, rawText });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "云端语音转写失败";
      this.host.emitSessionEvent({ type: "error", sessionId, error: msg });
      return this.makeStopResult(session, recordedInfo?.filePath, durationMs, {
        ok: false,
        text: "",
        error: msg,
      });
    }
  }

  async cancelSession(
    sessionId: string,
    reason: "user" | "preempted" | "external" = "user"
  ): Promise<{ ok: boolean }> {
    const session = this.activeSession;
    if (!session || session.id !== sessionId) return { ok: true };
    this.activeSession = null;
    await this.cleanupSessionWav(session.wavRecorder, session.recordedAudioPath, reason !== "external");
    if (session.engine === "local_sensevoice" && this.worker && !this.worker.killed) {
      await this.sendWorkerRpc({ type: "cancel_session", sessionId }, 5_000).catch(() => {});
    }
    this.host.emitSessionEvent({
      type: "status",
      sessionId: session.id,
      message: reason === "preempted" ? SPEECH_EVENT_PREEMPTED : SPEECH_EVENT_CANCELLED,
    });
    return { ok: true };
  }

  async transcribeAudioFile(
    filePath: string,
    opts?: {
      offlineOnly?: boolean;
      language?: SpeechLanguage;
      signal?: AbortSignal;
      onProgress?: (update: {
        phase: "decoding" | "transcribing";
        percent: number;
        segmentsDone?: number;
      }) => void;
    }
  ): Promise<SpeechTranscribeFileResult> {
    const signal = opts?.signal;
    if (signal?.aborted) return makeTranscribeError("音频转写已取消");
    const run = () => {
      if (signal?.aborted) return Promise.resolve(makeTranscribeError("音频转写已取消"));
      const prefs = this.resolvePreferences();
      if (opts?.offlineOnly && prefs.engine === "cloud_api")
        return Promise.resolve(makeTranscribeError("本轮仅允许本机转写，请使用本机离线语音模型。"));
      return executeAudioFileTranscription({
        filePath,
        prefs,
        language: opts?.language ?? prefs.language,
        signal,
        onProgress: opts?.onProgress,
        installer: this.installer,
        fileWorker: this.fileWorker,
        glossaryTerms: () => this.host.glossary?.() ?? [],
        pickCloudProfile: async () =>
          this.pickCloudProfile(await this.listCompatibleCloudProfiles(), prefs.cloudProfileId),
        fetchImpl: this.host.fetchImpl,
      });
    };
    const queued = this.transcribeQueue.then(run, run);
    this.transcribeQueue = queued.catch(() => {});
    return raceAbortableTranscribe(queued, signal);
  }

  async cancelActiveSessions(reason: "user" | "preempted" | "external" = "external"): Promise<void> {
    const currentId = this.activeSession?.id;
    if (currentId) {
      await this.cancelSession(currentId, reason).catch(() => {});
    }
  }

  dispose(): void {
    this.supervisor.stop();
    this.installer.cancel();
    const session = this.activeSession;
    this.activeSession = null;
    if (session?.wavRecorder) {
      void session.wavRecorder.finalize().catch(() => {});
    }
    this.disposeWorker();
    this.fileWorker.dispose();
  }
}
