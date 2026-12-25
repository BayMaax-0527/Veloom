import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import type { ApiProviderProfile, SpeechLanguage } from "@veloom/shared/Types.js";
import { decodeWavToPcm16Mono16k, encodePcm16Wav } from "./SpeechManifest.js";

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

const execFileAsync = promisify(execFile);

/**
 * Crash-safe incremental WAV writer for Markdown live dictation.
 * Keeps RIFF/data chunk sizes patched periodically so even unexpected process exit
 * leaves a playable local WAV recording inside `.assets/`.
 */
export class IncrementalWavRecorder {
  readonly filePath: string;
  private handle: FileHandle | null = null;
  private dataBytes = 0;
  private lastHeaderSyncBytes = 0;
  private closed = false;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(filePath: string, handle: FileHandle) {
    this.filePath = filePath;
    this.handle = handle;
  }

  static async create(filePath: string): Promise<IncrementalWavRecorder> {
    await mkdir(dirname(filePath), { recursive: true });
    const handle = await open(filePath, "w+");
    const emptyHeader = encodePcm16Wav(Buffer.alloc(0), 16000, 1);
    await handle.write(emptyHeader, 0, 44, 0);
    return new IncrementalWavRecorder(filePath, handle);
  }

  appendPcm16(pcmBuf: Buffer): void {
    if (this.closed || pcmBuf.byteLength === 0) return;
    const copy = Buffer.from(pcmBuf);
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.closed || !this.handle) return;
        const pos = 44 + this.dataBytes;
        await this.handle.write(copy, 0, copy.byteLength, pos);
        this.dataBytes += copy.byteLength;
        // Patch WAV header every ~64 KB (~2 seconds of 16kHz PCM16) for crash resilience
        if (this.dataBytes - this.lastHeaderSyncBytes >= 64_000) {
          await this.syncHeader();
        }
      })
      .catch(() => {});
  }

  private async syncHeader(): Promise<void> {
    if (!this.handle) return;
    const sizes = Buffer.alloc(4);
    sizes.writeUInt32LE(36 + this.dataBytes, 0);
    await this.handle.write(sizes, 0, 4, 4);
    sizes.writeUInt32LE(this.dataBytes, 0);
    await this.handle.write(sizes, 0, 4, 40);
    this.lastHeaderSyncBytes = this.dataBytes;
  }

  async finalize(): Promise<{ filePath: string; bytesWritten: number; durationSec: number }> {
    await this.writeChain;
    this.closed = true;
    if (this.handle) {
      try {
        await this.syncHeader();
      } finally {
        await this.handle.close().catch(() => {});
        this.handle = null;
      }
    }
    return {
      filePath: this.filePath,
      bytesWritten: this.dataBytes,
      durationSec: Math.round((this.dataBytes / (16000 * 2)) * 10) / 10,
    };
  }
}

export const TRANSCRIBABLE_AUDIO_EXTS = new Set([
  ".wav",
  ".m4a",
  ".mp3",
  ".ogg",
  ".aac",
  ".flac",
  ".webm",
  ".mp4",
  ".caf",
]);

/**
 * Decodes a local audio file (.wav natively; .m4a/.mp3/.ogg/.aac/.flac via afconvert or ffmpeg)
 * into 16kHz mono PCM16 samples ready for offline ASR inference.
 */
export async function loadAudioFileAsPcm16Mono16k(
  audioPath: string
): Promise<{ pcm16: Int16Array; durationSec: number }> {
  const ext = extname(audioPath).toLowerCase();
  if (ext === ".wav") {
    const raw = await readFile(audioPath);
    const decoded = decodeWavToPcm16Mono16k(raw);
    if (decoded) {
      return { pcm16: decoded.pcm16, durationSec: decoded.durationSec };
    }
  }

  const tmpOut = join(tmpdir(), `veloom-audio-${randomUUID()}.wav`);
  try {
    let converted = false;
    if (process.platform === "darwin") {
      try {
        await execFileAsync(
          "/usr/bin/afconvert",
          ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", audioPath, tmpOut],
          { timeout: 60_000 }
        );
        converted = true;
      } catch {
        converted = false;
      }
    }
    if (!converted) {
      try {
        await execFileAsync(
          "ffmpeg",
          ["-y", "-i", audioPath, "-ac", "1", "-ar", "16000", "-f", "wav", "-acodec", "pcm_s16le", tmpOut],
          { timeout: 90_000 }
        );
        converted = true;
      } catch {
        converted = false;
      }
    }
    if (!converted) {
      throw new Error(
        `无法解码音频文件 "${ext}"：请使用 WAV 格式，或确保系统已安装 ffmpeg（macOS 原生支持 .wav/.m4a/.mp3/.aac）。`
      );
    }
    const wavBuf = await readFile(tmpOut);
    const decoded = decodeWavToPcm16Mono16k(wavBuf);
    if (!decoded) {
      throw new Error("转换后的 WAV 音频格式异常，无法解析 PCM 数据。");
    }
    return { pcm16: decoded.pcm16, durationSec: decoded.durationSec };
  } finally {
    await rm(tmpOut, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
  }
}
