import { join } from "node:path";
import type { SpeechDownloadSource, SpeechModelTier, SpeechPreferences } from "@veloom/shared";

export const SHERPA_ONNX_VERSION = "2.0.4";
export const SENSEVOICE_MODEL_ID = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09";
export const PARAFORMER_MODEL_ID = "sherpa-onnx-paraformer-zh-2024-03-09";
export const PUNCT_MODEL_ID = "sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8";
export const SILERO_VAD_REPO = "csukuangfj/vad";

export interface SpeechRegistryMirror {
  id: "official" | "mirror";
  label: string;
  npmBaseUrl: string;
  hfBaseUrl: string;
}

export const SPEECH_REGISTRY_OFFICIAL: SpeechRegistryMirror = {
  id: "official",
  label: "官方直连 (npm + HuggingFace)",
  npmBaseUrl: "https://registry.npmjs.org",
  hfBaseUrl: "https://huggingface.co",
};

export const SPEECH_REGISTRY_MIRROR: SpeechRegistryMirror = {
  id: "mirror",
  label: "国内加速镜像 (npmmirror + HF-Mirror)",
  npmBaseUrl: "https://registry.npmmirror.com",
  hfBaseUrl: "https://hf-mirror.com",
};

export interface SpeechModelFileSpec {
  id:
    | "silero_vad"
    | "punct_ct_transformer"
    | "sensevoice_tokens"
    | "sensevoice_model"
    | "paraformer_tokens"
    | "paraformer_model";
  label: string;
  fileName: string;
  subdir: "vad" | "punct" | "sensevoice" | "paraformer";
  repoId: string;
  sizeBytes: number;
  sha256: string;
  githubFallbackUrl?: string;
}

const SILERO_VAD_SPEC: SpeechModelFileSpec = {
  id: "silero_vad",
  label: "Silero VAD 语音端点检测模型",
  fileName: "silero_vad.onnx",
  subdir: "vad",
  repoId: SILERO_VAD_REPO,
  sizeBytes: 1_807_522,
  sha256: "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28",
  githubFallbackUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
};

/**
 * Official k2-fsa/sherpa-onnx CT-Transformer INT8 bilingual Chinese/English punctuation model
 * (SHA-256 verified bit-for-bit identical to GitHub release punctuation-models archive).
 */
export const PUNCT_CT_TRANSFORMER_SPEC: SpeechModelFileSpec = {
  id: "punct_ct_transformer",
  label: "CT-Transformer 中英离线标点模型",
  fileName: "model.int8.onnx",
  subdir: "punct",
  repoId: `ranger810/${PUNCT_MODEL_ID}`,
  sizeBytes: 75_519_198,
  sha256: "65a3fb9f5ad7bfb96bf69e0dc4481df97f6ee60513c1d94ce981ba6effd524b1",
};

export const OFFICIAL_SPEECH_MODEL_FILES: readonly SpeechModelFileSpec[] = [
  SILERO_VAD_SPEC,
  PUNCT_CT_TRANSFORMER_SPEC,
  {
    id: "sensevoice_tokens",
    label: "SenseVoice 词表",
    fileName: "tokens.txt",
    subdir: "sensevoice",
    repoId: `csukuangfj/${SENSEVOICE_MODEL_ID}`,
    sizeBytes: 315_894,
    sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
  },
  {
    id: "sensevoice_model",
    label: "SenseVoiceSmall INT8 多语种离线识别模型",
    fileName: "model.int8.onnx",
    subdir: "sensevoice",
    repoId: `csukuangfj/${SENSEVOICE_MODEL_ID}`,
    sizeBytes: 237_115_547,
    sha256: "12ca1a2ae7ecf3e0019ef2822307ee0b5cadc9196569e379b4c4026f8205276d",
  },
];

export const PARAFORMER_SPEECH_MODEL_FILES: readonly SpeechModelFileSpec[] = [
  SILERO_VAD_SPEC,
  PUNCT_CT_TRANSFORMER_SPEC,
  {
    id: "paraformer_tokens",
    label: "Paraformer 双语词表",
    fileName: "tokens.txt",
    subdir: "paraformer",
    repoId: `csukuangfj/${PARAFORMER_MODEL_ID}`,
    sizeBytes: 75_354,
    sha256: "6c0e3b35cece259829e6cb5b8d90d13db88f61ea3a2953d11898e4b2bfd7a2e2",
  },
  {
    id: "paraformer_model",
    label: "Paraformer INT8 高精中英双语离线识别模型",
    fileName: "model.int8.onnx",
    subdir: "paraformer",
    repoId: `csukuangfj/${PARAFORMER_MODEL_ID}`,
    sizeBytes: 227_330_205,
    sha256: "90bc03034ae1bef9575f8cc798cd1519c8be8aa9e8b458a033e32017ff4d584c",
  },
];

export function resolveSpeechModelTier(preferences?: Partial<SpeechPreferences> | null): SpeechModelTier {
  return preferences?.modelTier === "sensevoice_small" ? "sensevoice_small" : "paraformer_zh_en";
}

export function getSpeechModelFiles(tier: SpeechModelTier): readonly SpeechModelFileSpec[] {
  return tier === "sensevoice_small" ? OFFICIAL_SPEECH_MODEL_FILES : PARAFORMER_SPEECH_MODEL_FILES;
}

export function getSpeechModelId(tier: SpeechModelTier): string {
  return tier === "sensevoice_small" ? SENSEVOICE_MODEL_ID : PARAFORMER_MODEL_ID;
}

export const ESTIMATED_RUNTIME_BYTES = 14_500_000;
export const ESTIMATED_TOTAL_SPEECH_BYTES =
  ESTIMATED_RUNTIME_BYTES + OFFICIAL_SPEECH_MODEL_FILES.reduce((sum, f) => sum + f.sizeBytes, 0);
export const ESTIMATED_PARAFORMER_SPEECH_BYTES =
  ESTIMATED_RUNTIME_BYTES + PARAFORMER_SPEECH_MODEL_FILES.reduce((sum, f) => sum + f.sizeBytes, 0);

const SUPPORTED_PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  "darwin-arm64": "sherpa-onnx-darwin-arm64",
  "darwin-x64": "sherpa-onnx-darwin-x64",
  "win32-x64": "sherpa-onnx-win-x64",
  "win32-arm64": "sherpa-onnx-win-arm64",
  "linux-x64": "sherpa-onnx-linux-x64",
  "linux-arm64": "sherpa-onnx-linux-arm64",
};

/**
 * Pinned official npm registry SHA-512 SRI digests for sherpa-onnx runtime packages
 * at SHERPA_ONNX_VERSION. Mirrors may only serve tarballs matching these pinned digests.
 */
export const OFFICIAL_SPEECH_RUNTIME_INTEGRITIES: Readonly<Record<string, string>> = {
  "sherpa-onnx-node":
    "sha512-VAwp1vsgjFH7k9OyLiAldKujzEGW7fUqXxBLgYfxIA4nQoJL5sHbpuMA+xfT0bo6XIIlOMPQUMTHaVR96++BhA==",
  "sherpa-onnx-darwin-arm64":
    "sha512-s4NckU2HXB+cdWVELMnSGcTEzPUXB4lHGipESIuCWnUdsLWE68YmGuxczykgaWqci5uHFp2Szd19YRcjsSAv4Q==",
  "sherpa-onnx-darwin-x64":
    "sha512-5xy7EAeHETMxumpvH9XVNCu6ObK9SuSdqgYUoU73Ov3POAh7VM0axUGjPrfenRrdfkoomcs2jaTg48NvHama1Q==",
  "sherpa-onnx-win-x64":
    "sha512-Lf1A2KpglbuiGpGDZYmZmsCmo52VzpKJD/3UU2ZGbva1vx2SdrOy6regSTJEJ5+qLS+eyJTYZ6O78gwWNFPR3g==",
  "sherpa-onnx-win-arm64":
    "sha512-kYLuNMj2Gl+smZhqwrxeVa1t+TyM4Q/flcQ05aAWgt9xZp82augzRZCOozrROZ+Ez/z4teI1d92KmNp5tB/lww==",
  "sherpa-onnx-linux-x64":
    "sha512-jN2ZD8zg7WNLJtE9+qBytyQ6okyppEEfnjOZYE2dRQL1fLlfCwpA94y2W1RoF99dI6KxYHanvWILIqs0jsRSBQ==",
  "sherpa-onnx-linux-arm64":
    "sha512-iou2bxfwlEhQ+mx5D44dBL3RtpkZGdPmpFUrNEy2wORZRVJHZKSI4o+GyafWw/IkCpRF9eCGGZtFM0K1Nx6eMA==",
};

export function getPinnedRuntimePackageIntegrity(
  packageName: string,
  version: string = SHERPA_ONNX_VERSION
): string | null {
  if (version !== SHERPA_ONNX_VERSION) return null;
  return OFFICIAL_SPEECH_RUNTIME_INTEGRITIES[packageName] ?? null;
}

export function resolvePlatformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  return SUPPORTED_PLATFORM_PACKAGES[`${platform}-${arch}`] ?? null;
}

export function formatPlatformLabel(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const osName =
    platform === "darwin"
      ? "macOS"
      : platform === "win32"
        ? "Windows"
        : platform === "linux"
          ? "Linux"
          : platform;
  const archName = arch === "arm64" ? "Apple Silicon / ARM64" : arch === "x64" ? "x64" : arch;
  return `${osName} (${archName})`;
}

export interface SpeechInstallPaths {
  rootDir: string;
  tmpDir: string;
  runtimeDir: string;
  nodeModulesDir: string;
  jsPackageDir: string;
  nativePackageDir: string | null;
  modelsDir: string;
  senseVoiceDir: string;
  paraformerDir: string;
  vadDir: string;
  punctDir: string;
  senseVoiceModelPath: string;
  senseVoiceTokensPath: string;
  paraformerModelPath: string;
  paraformerTokensPath: string;
  sileroVadPath: string;
  punctModelPath: string;
  manifestPath: string;
}

export function resolveSpeechPaths(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): SpeechInstallPaths {
  const rootDir = join(dataDir, "speech");
  const tmpDir = join(rootDir, ".tmp");
  const runtimeDir = join(rootDir, "runtime");
  const nodeModulesDir = join(runtimeDir, "node_modules");
  const nativePkg = resolvePlatformPackageName(platform, arch);
  const modelsDir = join(rootDir, "models");
  const senseVoiceDir = join(modelsDir, "sensevoice");
  const paraformerDir = join(modelsDir, "paraformer");
  const vadDir = join(modelsDir, "vad");
  const punctDir = join(modelsDir, "punct");
  return {
    rootDir,
    tmpDir,
    runtimeDir,
    nodeModulesDir,
    jsPackageDir: join(nodeModulesDir, "sherpa-onnx-node"),
    nativePackageDir: nativePkg ? join(nodeModulesDir, nativePkg) : null,
    modelsDir,
    senseVoiceDir,
    paraformerDir,
    vadDir,
    punctDir,
    senseVoiceModelPath: join(senseVoiceDir, "model.int8.onnx"),
    senseVoiceTokensPath: join(senseVoiceDir, "tokens.txt"),
    paraformerModelPath: join(paraformerDir, "model.int8.onnx"),
    paraformerTokensPath: join(paraformerDir, "tokens.txt"),
    sileroVadPath: join(vadDir, "silero_vad.onnx"),
    punctModelPath: join(punctDir, "model.int8.onnx"),
    manifestPath: join(rootDir, "manifest.json"),
  };
}

export function buildModelCandidateUrls(
  spec: SpeechModelFileSpec,
  orderedMirrors: readonly SpeechRegistryMirror[]
): Array<{ url: string; sourceLabel: string }> {
  const urls: Array<{ url: string; sourceLabel: string }> = [];
  for (const mirror of orderedMirrors) {
    const base = mirror.hfBaseUrl.replace(/\/+$/, "");
    urls.push({
      url: `${base}/${spec.repoId}/resolve/main/${spec.fileName}`,
      sourceLabel: mirror.id === "mirror" ? "HF-Mirror 官方镜像" : "HuggingFace 官方源",
    });
  }
  if (spec.githubFallbackUrl) {
    urls.push({
      url: spec.githubFallbackUrl,
      sourceLabel: "GitHub Releases 官方源",
    });
  }
  return urls;
}

export function orderMirrorsByPreference(
  source: SpeechDownloadSource,
  fastest?: "official" | "mirror"
): SpeechRegistryMirror[] {
  if (source === "official") return [SPEECH_REGISTRY_OFFICIAL, SPEECH_REGISTRY_MIRROR];
  if (source === "mirror") return [SPEECH_REGISTRY_MIRROR, SPEECH_REGISTRY_OFFICIAL];
  return fastest === "mirror"
    ? [SPEECH_REGISTRY_MIRROR, SPEECH_REGISTRY_OFFICIAL]
    : [SPEECH_REGISTRY_OFFICIAL, SPEECH_REGISTRY_MIRROR];
}

/**
 * Wraps raw 16-bit signed little-endian mono PCM into a standard RIFF WAVE buffer.
 */
export function encodePcm16Wav(pcm16: Buffer | Int16Array, sampleRate = 16000, numChannels = 1): Buffer {
  const pcmBytes =
    pcm16 instanceof Int16Array ? Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength) : pcm16;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBytes.byteLength;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBytes]);
}

/**
 * Strips SenseVoice special metadata tokens (e.g., <|zh|>, <|NEUTRAL|>, <|Speech|>, <|withitn|>)
 * and normalizes surrounding whitespace while preserving Chinese & English punctuation.
 */
export function cleanSenseVoiceTranscript(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/<\|[^|>]{1,32}\|>/g, "")
    .replace(/\u2581/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([，。！？；：、,.!?;:])/g, "$1")
    .replace(/([，。！？；：、])\s+/g, "$1")
    .trim();
}

/**
 * Conservative, deterministic terminology casing normalization using Loom glossary entries.
 * Only normalizes ASCII/alphanumeric terms (e.g., Veloom, OKR, HRBP, DWS, Q3) at word boundaries
 * so Chinese prose is never corrupted.
 */
export function applyGlossaryCorrections(text: string, terms: readonly string[]): string {
  if (!text || terms.length === 0) return text;
  let result = text;
  const seen = new Set<string>();
  const asciiTerms = terms
    .map((t) => t.trim())
    .filter((t) => /^[A-Za-z][A-Za-z0-9._-]{1,31}$/.test(t))
    .filter((t) => {
      const key = t.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.length - a.length);

  for (const term of asciiTerms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "gi");
    result = result.replace(re, term);
  }
  return result;
}

function isCjkIdeograph(code: number): boolean {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
}

/**
 * Normalizes Paraformer / SenseVoice transcripts: strips metadata tags, collapses
 * Paraformer CJK inter-character spaces without stripping spaces between English words.
 */
export function cleanAsrTranscript(
  raw: string,
  modelKind: "paraformer" | "sensevoice" = "sensevoice"
): string {
  const base = cleanSenseVoiceTranscript(raw);
  if (!base || modelKind !== "paraformer") return base;
  let out = "";
  for (let i = 0; i < base.length; i += 1) {
    const ch = base[i]!;
    if (ch === " ") {
      const prevCode = out.length > 0 ? out.charCodeAt(out.length - 1) : 0;
      let nextIdx = i + 1;
      while (nextIdx < base.length && base[nextIdx] === " ") nextIdx += 1;
      const nextCode = nextIdx < base.length ? base.charCodeAt(nextIdx) : 0;
      if (isCjkIdeograph(prevCode) && isCjkIdeograph(nextCode)) {
        i = nextIdx - 1;
        continue;
      }
    }
    out += ch;
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

/**
 * Normalizes punctuation inserted by CT-Transformer across Chinese, mixed ZH/EN, and
 * pure English utterances. For pure Latin text (no CJK characters), converts full-width
 * Chinese punctuation to crisp ASCII punctuation with proper spacing.
 */
export function normalizePunctuatedTranscript(
  raw: string,
  options?: { stripTrailingPeriod?: boolean }
): string {
  let text = cleanSenseVoiceTranscript(raw);
  if (!text) return "";
  let hasCjk = false;
  for (let i = 0; i < text.length; i += 1) {
    if (isCjkIdeograph(text.charCodeAt(i))) {
      hasCjk = true;
      break;
    }
  }
  if (!hasCjk) {
    text = text
      .replace(/，/g, ", ")
      .replace(/。/g, ". ")
      .replace(/？/g, "? ")
      .replace(/！/g, "! ")
      .replace(/、/g, ", ")
      .replace(/；/g, "; ")
      .replace(/：/g, ": ")
      .replace(/\s+([,.!?;:])/g, "$1")
      .replace(/([,.!?;:])(?=[A-Za-z0-9])/g, "$1 ")
      .replace(/\s{2,}/g, " ")
      .trim();
  } else {
    text = text
      .replace(/[，、]{2,}/g, "，")
      .replace(/[。]{2,}/g, "。")
      .replace(/[，、]([。？！])/g, "$1")
      .replace(/([。？！])[，、]/g, "$1");
  }
  if (options?.stripTrailingPeriod) {
    text = text.replace(/[。.]$/, "").trim();
  }
  return text;
}

/**
 * Pure Node RIFF WAVE decoder -> 16kHz mono PCM16 Int16Array
 * (supports 16/24/32-bit signed PCM, 32-bit IEEE float, and WAVE_FORMAT_EXTENSIBLE 0xFFFE).
 */
export function decodeWavToPcm16Mono16k(
  wavBuf: Buffer
): { pcm16: Int16Array; sampleRate: number; durationSec: number } | null {
  if (wavBuf.byteLength < 44) return null;
  if (wavBuf.subarray(0, 4).toString("ascii") !== "RIFF") return null;
  if (wavBuf.subarray(8, 12).toString("ascii") !== "WAVE") return null;

  let audioFormat = 0;
  let extSubFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wavBuf.byteLength) {
    const id = wavBuf.subarray(offset, offset + 4).toString("ascii");
    const size = wavBuf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (bodyStart + size > wavBuf.byteLength && id !== "data") break;
    if (id === "fmt " && size >= 16) {
      audioFormat = wavBuf.readUInt16LE(bodyStart);
      numChannels = wavBuf.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuf.readUInt32LE(bodyStart + 4);
      bitsPerSample = wavBuf.readUInt16LE(bodyStart + 14);
      if (audioFormat === 0xfffe && size >= 40 && bodyStart + 26 <= wavBuf.byteLength) {
        extSubFormat = wavBuf.readUInt16LE(bodyStart + 24);
      }
    } else if (id === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(size, wavBuf.byteLength - bodyStart);
      break;
    }
    offset = bodyStart + size + (size % 2);
  }

  if (
    dataOffset < 0 ||
    dataSize <= 0 ||
    numChannels < 1 ||
    numChannels > 8 ||
    sampleRate < 8000 ||
    sampleRate > 192000
  ) {
    return null;
  }

  const effectiveFormat = audioFormat === 0xfffe ? extSubFormat : audioFormat;
  const bytesPerSample = bitsPerSample / 8;
  const isPcmInt =
    effectiveFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const isIeeeFloat = effectiveFormat === 3 && bitsPerSample === 32;
  if (!isPcmInt && !isIeeeFloat) {
    return null;
  }
  const frameBytes = numChannels * bytesPerSample;
  const totalFrames = Math.floor(dataSize / frameBytes);
  if (totalFrames <= 0) return null;

  const monoFloat = new Float32Array(totalFrames);
  for (let i = 0; i < totalFrames; i += 1) {
    let acc = 0;
    const framePos = dataOffset + i * frameBytes;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const pos = framePos + ch * bytesPerSample;
      let sample: number;
      if (effectiveFormat === 3) {
        sample = wavBuf.readFloatLE(pos);
      } else if (bitsPerSample === 16) {
        sample = wavBuf.readInt16LE(pos) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = wavBuf[pos]!;
        const b1 = wavBuf[pos + 1]!;
        const b2 = wavBuf[pos + 2]!;
        const signed24 = ((b2 << 24) | (b1 << 16) | (b0 << 8)) >> 8;
        sample = signed24 / 8388608;
      } else {
        sample = wavBuf.readInt32LE(pos) / 2147483648;
      }
      acc += sample;
    }
    monoFloat[i] = acc / numChannels;
  }

  const durationSec = totalFrames / sampleRate;
  const targetRate = 16000;
  if (sampleRate === targetRate) {
    const out = new Int16Array(totalFrames);
    for (let i = 0; i < totalFrames; i += 1) {
      const c = Math.max(-1, Math.min(1, monoFloat[i]!));
      out[i] = c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
    }
    return { pcm16: out, sampleRate: targetRate, durationSec };
  }

  const ratio = sampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(totalFrames / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = monoFloat[idx] ?? 0;
    const s1 = monoFloat[Math.min(idx + 1, totalFrames - 1)] ?? s0;
    const c = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
  }
  return { pcm16: out, sampleRate: targetRate, durationSec };
}
