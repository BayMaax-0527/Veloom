import { join } from "node:path";
import type { SpeechDownloadSource } from "../../../packages/shared/src/Types.js";

export const SHERPA_ONNX_VERSION = "2.0.4";
export const SENSEVOICE_MODEL_ID = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09";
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
  id: "silero_vad" | "sensevoice_tokens" | "sensevoice_model";
  label: string;
  fileName: string;
  subdir: "vad" | "sensevoice";
  repoId: string;
  sizeBytes: number;
  sha256: string;
  githubFallbackUrl?: string;
}

export const OFFICIAL_SPEECH_MODEL_FILES: readonly SpeechModelFileSpec[] = [
  {
    id: "silero_vad",
    label: "Silero VAD 语音端点检测模型",
    fileName: "silero_vad.onnx",
    subdir: "vad",
    repoId: SILERO_VAD_REPO,
    sizeBytes: 1_807_522,
    sha256: "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28",
    githubFallbackUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
  },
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

export const ESTIMATED_RUNTIME_BYTES = 14_500_000;
export const ESTIMATED_TOTAL_SPEECH_BYTES =
  ESTIMATED_RUNTIME_BYTES + OFFICIAL_SPEECH_MODEL_FILES.reduce((sum, f) => sum + f.sizeBytes, 0);

const SUPPORTED_PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  "darwin-arm64": "sherpa-onnx-darwin-arm64",
  "darwin-x64": "sherpa-onnx-darwin-x64",
  "win32-x64": "sherpa-onnx-win-x64",
  "win32-arm64": "sherpa-onnx-win-arm64",
  "linux-x64": "sherpa-onnx-linux-x64",
  "linux-arm64": "sherpa-onnx-linux-arm64",
};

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
  vadDir: string;
  senseVoiceModelPath: string;
  senseVoiceTokensPath: string;
  sileroVadPath: string;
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
  const vadDir = join(modelsDir, "vad");
  return {
    rootDir,
    tmpDir,
    runtimeDir,
    nodeModulesDir,
    jsPackageDir: join(nodeModulesDir, "sherpa-onnx-node"),
    nativePackageDir: nativePkg ? join(nodeModulesDir, nativePkg) : null,
    modelsDir,
    senseVoiceDir,
    vadDir,
    senseVoiceModelPath: join(senseVoiceDir, "model.int8.onnx"),
    senseVoiceTokensPath: join(senseVoiceDir, "tokens.txt"),
    sileroVadPath: join(vadDir, "silero_vad.onnx"),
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
