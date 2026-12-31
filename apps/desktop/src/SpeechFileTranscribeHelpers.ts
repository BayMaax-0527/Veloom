import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveMacPluginHelperExecutable } from "@veloom/shared/AsarPath.js";
import type {
  ApiProviderProfile,
  SpeechLanguage,
  SpeechModelTier,
  SpeechPreferences,
  SpeechTranscribeFileResult,
  SpeechTranscriptSegment,
} from "@veloom/shared/Types.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import {
  joinTranscriptParts,
  loadAudioFileAsPcm16Mono16k,
  removeTempSpeechPcmFile,
  transcribePcmWithCloudApi,
} from "./SpeechAudioFile.js";
import type { SpeechInstaller } from "./SpeechInstaller.js";
import { applyGlossaryCorrections, cleanAsrTranscript } from "./SpeechManifest.js";

const FILE_WORKER_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_FORCE_KILL_MS = 1_500;

export function buildSpeechWorkerEnv(
  nativePackageDir: string,
  baseEnv: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string | undefined> {
  const env = mergeProcessEnv(baseEnv, { ELECTRON_RUN_AS_NODE: "1" }, platform);
  if (platform === "darwin") {
    env.DYLD_LIBRARY_PATH = [nativePackageDir, env.DYLD_LIBRARY_PATH].filter(Boolean).join(":");
  } else if (platform === "linux") {
    env.LD_LIBRARY_PATH = [nativePackageDir, env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  } else if (platform === "win32") {
    const currentPath = readEnvPath(env, platform);
    setSingleEnvPath(env, joinUniquePathDirs([nativePackageDir, currentPath], platform), platform);
  }
  return env;
}

export function terminateChildProcess(child: ChildProcess | null, forceKillMs = DEFAULT_FORCE_KILL_MS): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const safeForceMs = Math.max(10, forceKillMs);
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, safeForceMs);
  forceTimer.unref?.();
  child.once("exit", () => clearTimeout(forceTimer));
  try {
    child.kill("SIGTERM");
  } catch {
    clearTimeout(forceTimer);
  }
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  resetTimeout: () => void;
  onProgress?: (ratio: number, segmentsDone: number) => void;
}

export interface FileWorkerRuntimePaths {
  runtimeDir: string;
  nativePackageDir: string;
  paraformerModelPath: string;
  paraformerTokensPath: string;
  senseVoiceModelPath: string;
  senseVoiceTokensPath: string;
  sileroVadPath: string;
  punctModelPath?: string;
}

/**
 * Dedicated background ASR worker client for offline audio file transcription.
 * Isolated from live dictation's worker so long meeting recordings never starve
 * `finish_session`, transfers PCM via temp file path (avoiding 150 MB stdin JSON lines),
 * and terminates cleanly on `AbortSignal` without disrupting live dictation.
 */
export class SpeechFileWorkerClient {
  private worker: ChildProcess | null = null;
  private workerReady = false;
  private workerLanguage: SpeechLanguage | null = null;
  private workerTier: SpeechModelTier | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private rpcSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();

  constructor(
    private readonly getWorkerScriptPath: () => string,
    private readonly getForceKillMs: () => number
  ) {}

  private touchIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pendingRpcs.size === 0) this.dispose();
    }, FILE_WORKER_IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  private isStdinWritable(child: ChildProcess | null): child is ChildProcess {
    return Boolean(
      child?.stdin &&
        !child.killed &&
        child.exitCode === null &&
        !child.stdin.destroyed &&
        child.stdin.writable
    );
  }

  private resetFields(reason: string): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.worker = null;
    this.workerReady = false;
    this.workerLanguage = null;
    this.workerTier = null;
    for (const pending of this.pendingRpcs.values()) pending.reject(new Error(reason));
    this.pendingRpcs.clear();
  }

  dispose(): void {
    const child = this.worker;
    this.resetFields("离线文件转写进程已关闭");
    terminateChildProcess(child, this.getForceKillMs());
  }

  private sendRpc(
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    onProgress?: (ratio: number, segmentsDone: number) => void
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      return Promise.reject(new Error("音频转写已取消"));
    }
    const child = this.worker;
    if (!this.isStdinWritable(child)) {
      return Promise.reject(new Error("离线文件转写进程未运行"));
    }
    const id = this.rpcSeq++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const armTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          this.pendingRpcs.delete(id);
          this.dispose();
          reject(new Error("本地音频文件转写超时"));
        }, timeoutMs);
        timer.unref?.();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingRpcs.delete(id);
        // Kill the isolated file worker so aborted inference immediately frees CPU.
        this.dispose();
        reject(new Error("音频转写已取消"));
      };
      armTimer();
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingRpcs.set(id, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        resetTimeout: () => {
          if (!settled) armTimer();
        },
        onProgress,
      });
      try {
        child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`, (writeErr) => {
          if (writeErr) {
            const pending = this.pendingRpcs.get(id);
            if (pending) {
              this.pendingRpcs.delete(id);
              pending.reject(new Error(`向离线转写进程发送数据失败（${writeErr.message}）`));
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

  private async ensureReady(
    paths: FileWorkerRuntimePaths,
    language: SpeechLanguage,
    tier: SpeechModelTier,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) throw new Error("音频转写已取消");
    if (
      this.worker &&
      this.workerReady &&
      !this.worker.killed &&
      this.worker.exitCode === null &&
      this.workerLanguage === language &&
      this.workerTier === tier
    ) {
      this.touchIdleTimer();
      return;
    }
    this.dispose();

    const modelKind: "paraformer" | "sensevoice" = tier === "paraformer_zh_en" ? "paraformer" : "sensevoice";
    const modelPath = modelKind === "paraformer" ? paths.paraformerModelPath : paths.senseVoiceModelPath;
    const tokensPath = modelKind === "paraformer" ? paths.paraformerTokensPath : paths.senseVoiceTokensPath;

    const child = spawn(resolveMacPluginHelperExecutable(process.execPath), [this.getWorkerScriptPath()], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSpeechWorkerEnv(paths.nativePackageDir),
      windowsHide: true,
    });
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
      this.resetFields(`离线文件转写进程异常退出（${reason}）`);
    };
    child.on("error", (err) => failWorker(err.message));
    child.stdin?.on("error", (err) => failWorker(err.message));
    child.on("exit", (code) => {
      const reason = stderrTail.length > 0 ? stderrTail.join(" | ") : `退出码 ${code ?? "unknown"}`;
      failWorker(reason);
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
      if (msg.type === "progress" && typeof msg.reqId === "number") {
        const pending = this.pendingRpcs.get(msg.reqId);
        if (!pending) return;
        pending.resetTimeout();
        const ratio = typeof msg.ratio === "number" && Number.isFinite(msg.ratio) ? msg.ratio : 0;
        const segmentsDone = typeof msg.segmentsDone === "number" ? msg.segmentsDone : 0;
        pending.onProgress?.(Math.max(0, Math.min(1, ratio)), segmentsDone);
        return;
      }
      if (msg.type === "response" && typeof msg.id === "number") {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        this.pendingRpcs.delete(msg.id);
        if (msg.ok) pending.resolve(msg);
        else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "本地音频离线转写失败"));
      }
    });

    try {
      await this.sendRpc(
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
        40_000,
        signal
      );
      if (this.worker !== child) {
        throw new Error("离线文件转写进程已关闭");
      }
      this.workerReady = true;
      this.workerLanguage = language;
      this.workerTier = tier;
      this.touchIdleTimer();
    } catch (err) {
      if (this.worker === child) this.dispose();
      throw err;
    }
  }

  async transcribePcm(params: {
    paths: FileWorkerRuntimePaths;
    pcm16: Int16Array;
    language: SpeechLanguage;
    tier: SpeechModelTier;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress?: (ratio: number, segmentsDone: number) => void;
  }): Promise<Record<string, unknown>> {
    if (params.signal?.aborted) {
      throw new Error("音频转写已取消");
    }
    await this.ensureReady(params.paths, params.language, params.tier, params.signal);
    const pcmBuf = Buffer.from(params.pcm16.buffer, params.pcm16.byteOffset, params.pcm16.byteLength);
    const tmpPcmPath = join(tmpdir(), `veloom-asr-pcm-${randomUUID()}.pcm`);
    try {
      await writeFile(tmpPcmPath, pcmBuf, { mode: 0o600 });
      if (params.signal?.aborted) {
        throw new Error("音频转写已取消");
      }
      const res = await this.sendRpc(
        { type: "transcribe_pcm", pcm16FilePath: tmpPcmPath },
        params.timeoutMs ?? 120_000,
        params.signal,
        params.onProgress
      );
      this.touchIdleTimer();
      return res;
    } finally {
      await removeTempSpeechPcmFile(tmpPcmPath);
    }
  }
}

export function makeTranscribeError(error: string, durationSec?: number): SpeechTranscribeFileResult {
  return durationSec === undefined
    ? { ok: false, text: "", segments: [], error }
    : { ok: false, text: "", segments: [], durationSec, error };
}

export async function raceAbortableTranscribe(
  queued: Promise<SpeechTranscribeFileResult>,
  signal?: AbortSignal
): Promise<SpeechTranscribeFileResult> {
  if (!signal) return queued;
  return await new Promise<SpeechTranscribeFileResult>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(makeTranscribeError("音频转写已取消"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void queued.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(makeTranscribeError(err instanceof Error ? err.message : String(err)));
      }
    );
  });
}

export async function executeAudioFileTranscription(params: {
  filePath: string;
  prefs: SpeechPreferences;
  language: SpeechLanguage;
  signal?: AbortSignal;
  onProgress?: (update: {
    phase: "decoding" | "transcribing";
    percent: number;
    segmentsDone?: number;
  }) => void;
  installer: SpeechInstaller;
  fileWorker: SpeechFileWorkerClient;
  glossaryTerms: () => string[];
  pickCloudProfile: () => Promise<ApiProviderProfile | null>;
  fetchImpl: typeof fetch;
}): Promise<SpeechTranscribeFileResult> {
  const { filePath, prefs, language, signal, onProgress } = params;
  if (signal?.aborted) return makeTranscribeError("音频转写已取消");

  onProgress?.({ phase: "decoding", percent: 5 });
  let decoded: { pcm16: Int16Array; durationSec: number };
  try {
    decoded = await loadAudioFileAsPcm16Mono16k(filePath, { signal });
  } catch (err) {
    if (signal?.aborted) return makeTranscribeError("音频转写已取消");
    return makeTranscribeError(err instanceof Error ? err.message : String(err));
  }
  const durationSec = Math.round(decoded.durationSec * 10) / 10;
  if (signal?.aborted) return makeTranscribeError("音频转写已取消", durationSec);
  onProgress?.({ phase: "transcribing", percent: 15, segmentsDone: 0 });

  // Strictly respect user's engine preference: NEVER silently upload private local audio to cloud APIs when offline mode is selected.
  if (prefs.engine === "local_sensevoice") {
    const glossaryTerms = prefs.injectLoomGlossary ? params.glossaryTerms() : [];
    const effectiveTier = await params.installer.resolveEffectiveTier(prefs);
    if (!(await params.installer.isTierReady(effectiveTier))) {
      return makeTranscribeError(
        "离线语音包尚未下载（当前为本地离线隐私模式，不会自动上传音频至云端），请前往「设置 → 语音输入」下载离线模型包。",
        durationSec
      );
    }
    const paths = params.installer.getPaths();
    if (!paths.nativePackageDir) {
      return makeTranscribeError("当前操作系统暂不支持离线语音运行时", durationSec);
    }
    try {
      const kind: "paraformer" | "sensevoice" =
        effectiveTier === "paraformer_zh_en" ? "paraformer" : "sensevoice";
      const res = await params.fileWorker.transcribePcm({
        paths: {
          runtimeDir: paths.runtimeDir,
          nativePackageDir: paths.nativePackageDir,
          paraformerModelPath: paths.paraformerModelPath,
          paraformerTokensPath: paths.paraformerTokensPath,
          senseVoiceModelPath: paths.senseVoiceModelPath,
          senseVoiceTokensPath: paths.senseVoiceTokensPath,
          sileroVadPath: paths.sileroVadPath,
          punctModelPath: paths.punctModelPath,
        },
        pcm16: decoded.pcm16,
        language,
        tier: effectiveTier,
        signal,
        onProgress: (ratio, segmentsDone) => {
          const percent = Math.min(95, Math.max(15, Math.round(15 + ratio * 80)));
          onProgress?.({ phase: "transcribing", percent, segmentsDone });
        },
      });
      const rawSegs = Array.isArray(res.segments)
        ? (res.segments as Array<{ startSec?: number; endSec?: number; text?: string }>)
        : [];
      const segments: SpeechTranscriptSegment[] = rawSegs
        .map((s) => ({
          startSec: typeof s.startSec === "number" ? s.startSec : 0,
          endSec: typeof s.endSec === "number" ? s.endSec : 0,
          text: applyGlossaryCorrections(cleanAsrTranscript(s.text ?? "", kind), glossaryTerms),
        }))
        .filter((s) => s.text.length > 0);
      return {
        ok: true,
        text: joinTranscriptParts(segments.map((s) => s.text)),
        segments,
        durationSec,
        engine: `local:${effectiveTier}`,
      };
    } catch (err) {
      if (signal?.aborted) return makeTranscribeError("音频转写已取消", durationSec);
      return makeTranscribeError(err instanceof Error ? err.message : "本地音频离线转写失败", durationSec);
    }
  }

  const chosen = await params.pickCloudProfile();
  if (!chosen) {
    return makeTranscribeError(
      "未配置可用的云端语音 API（OpenAI / Gemini），请在「设置 → 模型与用量」配置，或切换为本地离线语音。",
      durationSec
    );
  }
  try {
    const cloudRes = await transcribePcmWithCloudApi({
      profile: chosen,
      pcm16: decoded.pcm16,
      language,
      modelOverride: prefs.cloudModel,
      fetchImpl: params.fetchImpl,
      signal,
    });
    return {
      ok: true,
      text: cloudRes.text,
      segments: cloudRes.segments,
      durationSec,
      engine: "cloud_api",
    };
  } catch (err) {
    if (signal?.aborted) return makeTranscribeError("音频转写已取消", durationSec);
    return makeTranscribeError(err instanceof Error ? err.message : "云端音频转写失败", durationSec);
  }
}
