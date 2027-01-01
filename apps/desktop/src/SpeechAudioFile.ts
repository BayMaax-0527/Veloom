import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readFile, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { assertAllowedApiRequest } from "@veloom/shared/BlockedProviders.js";
import { createPlatformAdapter, platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import type { ApiProviderProfile, SpeechLanguage, SpeechTranscriptSegment } from "@veloom/shared/Types.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  resolveSafeSpawnCommand,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import { decodeWavToPcm16Mono16k, encodePcm16Wav } from "./SpeechManifest.js";

export function joinTranscriptParts(parts: readonly string[]): string {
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

const MAX_AUDIO_FILE_BYTES = 150 * 1024 * 1024;
const MAX_VIDEO_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_AUDIO_DURATION_SEC = 3600;
const PCM_SAMPLE_RATE = 16000;
// 7.5 min @ 16kHz PCM16 mono = 14.4 MB WAV (safely below OpenAI's 25 MB multipart limit)
export const OPENAI_CLOUD_CHUNK_MAX_SEC = 450;
// 6 min @ 16kHz PCM16 mono = 11.52 MB WAV -> ~15.36 MB base64 (safely below Gemini's 20 MB inlineData limit)
export const GEMINI_CLOUD_CHUNK_MAX_SEC = 360;

export interface CloudTranscribeRequest {
  profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "defaultModel" | "headers">;
  wavBuffer: Buffer;
  language: SpeechLanguage;
  modelOverride?: string;
  glossaryTerms?: readonly string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  maxChunkSec?: number;
}

export interface PcmCloudChunk {
  pcm16: Int16Array;
  startSec: number;
  endSec: number;
}

function getCloudChunkMaxSec(protocol: ApiProviderProfile["protocol"], overrideSec?: number): number {
  if (typeof overrideSec === "number" && Number.isFinite(overrideSec) && overrideSec >= 5) {
    return Math.min(MAX_AUDIO_DURATION_SEC, Math.floor(overrideSec));
  }
  return protocol === "gemini" ? GEMINI_CLOUD_CHUNK_MAX_SEC : OPENAI_CLOUD_CHUNK_MAX_SEC;
}

/**
 * Splits a 16kHz mono PCM16 buffer into contiguous chunks whose encoded WAV stays safely
 * below cloud provider payload ceilings, preferring a quiet boundary near the chunk end.
 */
export function splitPcm16ForCloudChunks(
  pcm16: Int16Array,
  maxChunkSec: number,
  sampleRate = PCM_SAMPLE_RATE
): PcmCloudChunk[] {
  if (pcm16.length === 0) return [];
  const safeMaxSamples = Math.max(sampleRate * 5, Math.floor(maxChunkSec * sampleRate));
  if (pcm16.length <= safeMaxSamples) {
    return [
      {
        pcm16,
        startSec: 0,
        endSec: Math.round((pcm16.length / sampleRate) * 10) / 10,
      },
    ];
  }
  const chunks: PcmCloudChunk[] = [];
  const searchWindowSamples = Math.min(Math.floor(sampleRate * 5), Math.floor(safeMaxSamples * 0.2));
  const frameSamples = Math.max(160, Math.floor(sampleRate * 0.05)); // 50ms RMS frame
  let start = 0;
  while (start < pcm16.length) {
    const hardEnd = Math.min(pcm16.length, start + safeMaxSamples);
    let cut = hardEnd;
    if (hardEnd < pcm16.length && searchWindowSamples >= frameSamples * 2) {
      const searchStart = Math.max(start + Math.floor(safeMaxSamples * 0.5), hardEnd - searchWindowSamples);
      let maxEnergy = 0;
      let bestEnergy = Number.POSITIVE_INFINITY;
      let bestPos = hardEnd;
      for (let pos = searchStart; pos + frameSamples <= hardEnd; pos += frameSamples) {
        let energy = 0;
        for (let i = pos; i < pos + frameSamples; i += 1) {
          const s = pcm16[i]!;
          energy += s * s;
        }
        maxEnergy = Math.max(maxEnergy, energy);
        if (energy < bestEnergy) {
          bestEnergy = energy;
          bestPos = pos + Math.floor(frameSamples / 2);
        }
      }
      if (bestEnergy < maxEnergy && bestPos > start && bestPos <= hardEnd) {
        cut = bestPos;
      }
    }
    chunks.push({
      pcm16: pcm16.subarray(start, cut),
      startSec: Math.round((start / sampleRate) * 10) / 10,
      endSec: Math.round((cut / sampleRate) * 10) / 10,
    });
    start = cut;
  }
  return chunks;
}

async function transcribeSingleWavWithCloudApi(req: CloudTranscribeRequest): Promise<string> {
  req.signal?.throwIfAborted();
  const fetcher = req.fetchImpl ?? fetch;
  const glossary = (req.glossaryTerms ?? []).filter(Boolean).slice(0, 24);
  const timeoutSignal = AbortSignal.timeout(90_000);
  const combinedSignal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
  if (req.profile.protocol === "openai-compatible") {
    const base = (req.profile.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const endpoint = `${base}/audio/transcriptions`;
    const resolvedModel = req.modelOverride?.trim() || "whisper-1";
    assertAllowedApiRequest({
      protocol: req.profile.protocol,
      baseUrl: endpoint,
      modelId: resolvedModel,
      headers: req.profile.headers,
    });
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(req.wavBuffer)], { type: "audio/wav" }), "recording.wav");
    form.append("model", resolvedModel);
    if (req.language && req.language !== "auto") {
      form.append("language", req.language === "yue" ? "zh" : req.language);
    }
    const basePunctHint = req.language === "en" ? "Use natural punctuation." : "请使用自然标点输出转写正文。";
    const whisperPrompt =
      glossary.length > 0 ? `${basePunctHint} 常用术语与专有名词：${glossary.join("、")}` : basePunctHint;
    form.append("prompt", whisperPrompt);
    const res = await fetcher(endpoint, {
      method: "POST",
      headers: {
        ...(req.profile.headers ?? {}),
        Authorization: `Bearer ${req.profile.apiKey}`,
      },
      body: form,
      signal: combinedSignal,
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
    const rawModel = req.modelOverride?.trim() || req.profile.defaultModel || "gemini-3.8-flash";
    const resolvedModel = rawModel.replace(/^models\//i, "");
    const endpoint = `${base}/models/${encodeURIComponent(resolvedModel)}:generateContent`;
    assertAllowedApiRequest({
      protocol: req.profile.protocol,
      baseUrl: endpoint,
      modelId: resolvedModel,
      headers: req.profile.headers,
    });
    const langHint =
      req.language && req.language !== "auto" ? `目标语言偏好：${req.language}。` : "支持中英混合自然识别。";
    const glossaryHint =
      glossary.length > 0 ? `参考专有名词（仅在发音匹配时使用准确拼写）：${glossary.join("、")}。` : "";
    const instruction = `请将这段语音准确转写为文字，添加自然标点，不要添加任何解释、前缀、翻译或总结，仅输出转写正文。${langHint}${glossaryHint}`;

    const res = await fetcher(endpoint, {
      method: "POST",
      headers: {
        ...(req.profile.headers ?? {}),
        "Content-Type": "application/json",
        "x-goog-api-key": req.profile.apiKey,
      },
      signal: combinedSignal,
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

export async function transcribePcmWithCloudApi(
  req: Omit<CloudTranscribeRequest, "wavBuffer"> & { pcm16: Int16Array }
): Promise<{ text: string; segments: SpeechTranscriptSegment[] }> {
  req.signal?.throwIfAborted();
  const maxChunkSec = getCloudChunkMaxSec(req.profile.protocol, req.maxChunkSec);
  const chunks = splitPcm16ForCloudChunks(req.pcm16, maxChunkSec, PCM_SAMPLE_RATE);
  const parts: SpeechTranscriptSegment[] = [];
  const stop = new AbortController();
  const signal = req.signal ? AbortSignal.any([req.signal, stop.signal]) : stop.signal;
  let next = 0;
  async function send() {
    while (next < chunks.length) {
      signal.throwIfAborted();
      const index = next++;
      const chunk = chunks[index]!;
      const wavBuffer = encodePcm16Wav(chunk.pcm16, PCM_SAMPLE_RATE, 1);
      try {
        const text = (await transcribeSingleWavWithCloudApi({ ...req, signal, wavBuffer })).trim();
        if (text) parts[index] = { startSec: chunk.startSec, endSec: chunk.endSec, text };
      } catch (error) {
        stop.abort(error);
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, chunks.length) }, () => send()));
  signal.throwIfAborted();
  const segments = parts.filter(Boolean);
  return {
    text: joinTranscriptParts(segments.map((s) => s.text)),
    segments,
  };
}

export async function transcribeWithCloudApi(req: CloudTranscribeRequest): Promise<string> {
  req.signal?.throwIfAborted();
  const maxChunkSec = getCloudChunkMaxSec(req.profile.protocol, req.maxChunkSec);
  const maxWavBytes = maxChunkSec * PCM_SAMPLE_RATE * 2 + 44;
  if (req.wavBuffer.byteLength > maxWavBytes) {
    const decoded = decodeWavToPcm16Mono16k(req.wavBuffer);
    if (decoded) {
      if (decoded.pcm16.length > maxChunkSec * PCM_SAMPLE_RATE) {
        const res = await transcribePcmWithCloudApi({
          profile: req.profile,
          pcm16: decoded.pcm16,
          language: req.language,
          modelOverride: req.modelOverride,
          glossaryTerms: req.glossaryTerms,
          fetchImpl: req.fetchImpl,
          signal: req.signal,
          maxChunkSec,
        });
        return res.text;
      }
      const downsampledWav = encodePcm16Wav(decoded.pcm16, PCM_SAMPLE_RATE, 1);
      return transcribeSingleWavWithCloudApi({ ...req, wavBuffer: downsampledWav });
    }
  }
  return transcribeSingleWavWithCloudApi(req);
}

const execFileAsync = promisify(execFile);

async function writeAllAt(handle: FileHandle, buf: Buffer, startPos: number): Promise<void> {
  let written = 0;
  while (written < buf.byteLength) {
    const res = await handle.write(buf, written, buf.byteLength - written, startPos + written);
    if (res.bytesWritten <= 0) {
      throw new Error("Short write while flushing WAV recording");
    }
    written += res.bytesWritten;
  }
}

/**
 * Crash-safe incremental WAV writer for Markdown live dictation.
 * Opens exclusively ("wx+") so existing user files can never be truncated/overwritten,
 * and keeps RIFF/data chunk sizes patched periodically for crash resilience.
 */
export class IncrementalWavRecorder {
  readonly filePath: string;
  private handle: FileHandle | null = null;
  private dataBytes = 0;
  private lastHeaderSyncBytes = 0;
  private closed = false;
  private writeError: Error | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(filePath: string, handle: FileHandle) {
    this.filePath = filePath;
    this.handle = handle;
  }

  static async create(filePath: string): Promise<IncrementalWavRecorder> {
    await mkdir(dirname(filePath), { recursive: true });
    let target = filePath;
    let handle: FileHandle | null = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      try {
        handle = await open(target, "wx+");
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        const ext = extname(filePath) || ".wav";
        const stem = basename(filePath, ext);
        target = join(dirname(filePath), `${stem}_${attempt + 2}${ext}`);
      }
    }
    if (!handle) {
      throw new Error("Unable to allocate a unique WAV recording path.");
    }
    try {
      const emptyHeader = encodePcm16Wav(Buffer.alloc(0), 16000, 1);
      await writeAllAt(handle, emptyHeader, 0);
      return new IncrementalWavRecorder(target, handle);
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
  }

  appendPcm16(pcmBuf: Buffer): void {
    if (this.closed || this.writeError || pcmBuf.byteLength === 0) return;
    const copy = Buffer.from(pcmBuf);
    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.handle || this.writeError) return;
        const pos = 44 + this.dataBytes;
        await writeAllAt(this.handle, copy, pos);
        this.dataBytes += copy.byteLength;
        // Patch WAV header every ~64 KB (~2 seconds of 16kHz PCM16) for crash resilience
        if (this.dataBytes - this.lastHeaderSyncBytes >= 64_000) {
          await this.syncHeader();
        }
      })
      .catch((err) => {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      });
  }

  private async syncHeader(): Promise<void> {
    if (!this.handle) return;
    const sizes = Buffer.alloc(4);
    sizes.writeUInt32LE(36 + this.dataBytes, 0);
    await writeAllAt(this.handle, sizes, 4);
    sizes.writeUInt32LE(this.dataBytes, 0);
    await writeAllAt(this.handle, sizes, 40);
    this.lastHeaderSyncBytes = this.dataBytes;
  }

  async finalize(): Promise<{
    filePath: string;
    bytesWritten: number;
    durationSec: number;
    writeError?: string;
  }> {
    this.closed = true;
    await this.writeChain;
    if (this.handle) {
      try {
        if (!this.writeError) await this.syncHeader();
      } catch (err) {
        this.writeError = err instanceof Error ? err : new Error(String(err));
      } finally {
        await this.handle.close().catch(() => {});
        this.handle = null;
      }
    }
    return {
      filePath: this.filePath,
      bytesWritten: this.dataBytes,
      durationSec: Math.round((this.dataBytes / (16000 * 2)) * 10) / 10,
      ...(this.writeError ? { writeError: this.writeError.message } : {}),
    };
  }
}

export const VIDEO_CONTAINER_EXTS = new Set([".mp4", ".mov", ".m4v", ".ogv", ".webm"]);

export const TRANSCRIBABLE_AUDIO_EXTS = new Set([
  ".wav",
  ".m4a",
  ".mp3",
  ".ogg",
  ".aac",
  ".flac",
  ".webm",
  ".mp4",
  ".mov",
  ".m4v",
  ".ogv",
  ".caf",
]);

export interface ResolveFfmpegOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  accessImpl?: (candidate: string) => Promise<void>;
  whichImpl?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>;
}

export async function resolveFfmpegBinary(
  extraSearchDirs: readonly string[] = [],
  options?: ResolveFfmpegOptions
): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? homedir();
  const adapter =
    platform === process.platform && env === process.env && home === homedir()
      ? platformAdapter
      : createPlatformAdapter(platform, env, home);
  const checkAccess =
    options?.accessImpl ??
    (async (candidate: string) => {
      await access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    });

  const platformDirs =
    platform === "win32"
      ? [
          "C:\\Program Files\\ffmpeg\\bin",
          "C:\\ffmpeg\\bin",
          env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "",
          env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "ffmpeg", "bin") : "",
          env.ProgramData ? join(env.ProgramData, "chocolatey", "bin") : "",
          join(home, "scoop", "shims"),
        ]
      : platform === "darwin"
        ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
        : ["/usr/local/bin", "/usr/bin", "/snap/bin"];

  const envPathDirs = readEnvPath(env, platform)
    .split(adapter.pathDelimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  const searchDirs = Array.from(
    new Set([...extraSearchDirs, ...adapter.extraSystemBinDirs(), ...platformDirs, ...envPathDirs])
  ).filter(Boolean);

  const binNames = platform === "win32" ? ["ffmpeg.exe", "ffmpeg.cmd", "ffmpeg"] : ["ffmpeg"];
  for (const dir of searchDirs) {
    for (const binName of binNames) {
      const candidate =
        platform === "win32" ? `${dir.replace(/[\\/]+$/, "")}\\${binName}` : join(dir, binName);
      try {
        await checkAccess(candidate);
        return candidate;
      } catch {
        // try next candidate
      }
    }
  }

  const probeEnv = mergeProcessEnv(env, {}, platform);
  setSingleEnvPath(probeEnv, joinUniquePathDirs(searchDirs, platform), platform);
  if (options?.whichImpl) {
    return options.whichImpl(adapter.whichCommand, ["ffmpeg"], probeEnv).catch(() => null);
  }
  try {
    const { stdout } = await execFileAsync(adapter.whichCommand, ["ffmpeg"], {
      timeout: 2500,
      env: probeEnv,
      windowsHide: true,
    });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    return found || null;
  } catch {
    return null;
  }
}

export function buildFfmpegTranscodeLaunch(
  ffmpegBin: string,
  audioPath: string,
  tmpOut: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; isWinBatch: boolean } {
  const ffmpegArgs = [
    "-nostdin",
    "-y",
    "-protocol_whitelist",
    "file",
    "-i",
    audioPath,
    "-vn",
    "-t",
    String(MAX_AUDIO_DURATION_SEC),
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "wav",
    "-acodec",
    "pcm_s16le",
    tmpOut,
  ];
  return resolveSafeSpawnCommand(ffmpegBin, ffmpegArgs, env, platform);
}

export interface LoadAudioFileOptions {
  extraPathDirs?: string[];
  ffmpegPath?: string;
  signal?: AbortSignal;
}

/**
 * Decodes a local audio file (.wav natively; .m4a/.mp3/.ogg/.aac/.flac via afconvert or ffmpeg)
 * into 16kHz mono PCM16 samples ready for offline ASR inference.
 */
export async function loadAudioFileAsPcm16Mono16k(
  audioPath: string,
  options?: LoadAudioFileOptions
): Promise<{ pcm16: Int16Array; durationSec: number }> {
  options?.signal?.throwIfAborted();
  const info = await stat(audioPath);
  const ext = extname(audioPath).toLowerCase();
  const isVideoContainer = VIDEO_CONTAINER_EXTS.has(ext);
  const maxInputBytes = isVideoContainer ? MAX_VIDEO_FILE_BYTES : MAX_AUDIO_FILE_BYTES;
  if (info.size > maxInputBytes) {
    const limitLabel = isVideoContainer ? "2 GB" : "150 MB";
    throw new Error(
      `音视频文件超过 ${limitLabel} 转写上限（当前 ${Math.round(info.size / (1024 * 1024))} MB），请分段后重试。`
    );
  }
  if (ext === ".wav") {
    options?.signal?.throwIfAborted();
    const raw = await readFile(audioPath, { signal: options?.signal });
    const decoded = decodeWavToPcm16Mono16k(raw);
    if (decoded) {
      const maxSamples = MAX_AUDIO_DURATION_SEC * 16000;
      const pcm16 = decoded.pcm16.length > maxSamples ? decoded.pcm16.subarray(0, maxSamples) : decoded.pcm16;
      return { pcm16, durationSec: Math.min(decoded.durationSec, MAX_AUDIO_DURATION_SEC) };
    }
  }

  const tmpOut = join(tmpdir(), `veloom-audio-${randomUUID()}.wav`);
  try {
    let converted = false;
    if (process.platform === "darwin") {
      options?.signal?.throwIfAborted();
      try {
        await execFileAsync(
          "/usr/bin/afconvert",
          ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", audioPath, tmpOut],
          { timeout: 60_000, signal: options?.signal }
        );
        converted = true;
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        converted = false;
      }
    }
    if (!converted) {
      options?.signal?.throwIfAborted();
      const ffmpegBin =
        options?.ffmpegPath?.trim() || (await resolveFfmpegBinary(options?.extraPathDirs ?? [])) || "ffmpeg";
      options?.signal?.throwIfAborted();
      const ffmpegEnv = mergeProcessEnv(process.env, {});
      setSingleEnvPath(
        ffmpegEnv,
        joinUniquePathDirs([
          ...(options?.extraPathDirs ?? []),
          ...platformAdapter.extraSystemBinDirs(),
          readEnvPath(process.env),
        ])
      );
      try {
        const launch = buildFfmpegTranscodeLaunch(ffmpegBin, audioPath, tmpOut, ffmpegEnv);
        await execFileAsync(launch.command, launch.args, {
          timeout: 90_000,
          env: ffmpegEnv,
          signal: options?.signal,
          windowsHide: true,
        });
        converted = true;
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        converted = false;
      }
    }
    if (!converted) {
      throw new Error(
        `无法解码音视频文件 "${ext}"：请使用常见音视频格式，或确保系统已安装 ffmpeg（macOS 原生支持 .wav/.m4a/.mp3/.aac/.mp4/.mov）。`
      );
    }
    options?.signal?.throwIfAborted();
    const outInfo = await stat(tmpOut);
    if (outInfo.size > MAX_AUDIO_FILE_BYTES) {
      throw new Error(
        `提取出的音频轨超过 150 MB 转写上限（当前 ${Math.round(outInfo.size / (1024 * 1024))} MB），请分段后重试。`
      );
    }
    const wavBuf = await readFile(tmpOut, { signal: options?.signal });
    const decoded = decodeWavToPcm16Mono16k(wavBuf);
    if (!decoded) {
      throw new Error("转换后的 WAV 音频格式异常，无法解析 PCM 数据。");
    }
    const maxSamples = MAX_AUDIO_DURATION_SEC * 16000;
    const pcm16 = decoded.pcm16.length > maxSamples ? decoded.pcm16.subarray(0, maxSamples) : decoded.pcm16;
    return { pcm16, durationSec: Math.min(decoded.durationSec, MAX_AUDIO_DURATION_SEC) };
  } finally {
    await rm(tmpOut, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}

export async function removeTempSpeechPcmFile(tmpPath: string): Promise<void> {
  await rm(tmpPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
}
