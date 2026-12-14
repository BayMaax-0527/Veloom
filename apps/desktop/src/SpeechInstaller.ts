import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";
import type {
  SpeechDownloadSource,
  SpeechInstallProgress,
  SpeechOfficialSourceInfo,
  SpeechPreferences,
  SpeechRuntimeStatus,
} from "../../../packages/shared/src/Types.js";
import {
  buildModelCandidateUrls,
  ESTIMATED_RUNTIME_BYTES,
  ESTIMATED_TOTAL_SPEECH_BYTES,
  formatPlatformLabel,
  OFFICIAL_SPEECH_MODEL_FILES,
  orderMirrorsByPreference,
  resolvePlatformPackageName,
  resolveSpeechPaths,
  SENSEVOICE_MODEL_ID,
  SHERPA_ONNX_VERSION,
  SPEECH_REGISTRY_MIRROR,
  SPEECH_REGISTRY_OFFICIAL,
  type SpeechModelFileSpec,
  type SpeechRegistryMirror,
} from "./SpeechManifest.js";

const execFileAsync = promisify(execFile);

export interface SpeechInstalledManifest {
  version: number;
  runtimeVersion: string;
  modelId: string;
  platformPackage: string;
  sourceLabel: string;
  installedAt: string;
}

export interface SpeechInstallerDeps {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  officialMirror?: SpeechRegistryMirror;
  cnMirror?: SpeechRegistryMirror;
  modelFiles?: readonly SpeechModelFileSpec[];
  runtimeVersion?: string;
  extractTarGz?: (tgzPath: string, destDir: string) => Promise<void>;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function getDirectorySizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    if (!info.isDirectory()) return info.size;
    const entries = await readdir(targetPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const full = join(targetPath, entry.name);
      if (entry.isDirectory()) total += await getDirectorySizeBytes(full);
      else if (entry.isFile()) {
        const s = await stat(full).catch(() => null);
        if (s) total += s.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export async function safeExtractNpmTarball(tgzPath: string, destDir: string): Promise<void> {
  // Verify tarball entries contain no path traversal or absolute paths before extraction
  const { stdout } = await execFileAsync("tar", ["-tzf", tgzPath], {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const norm = line.replaceAll("\\", "/");
    if (norm.startsWith("/") || norm.split("/").some((seg) => seg === "..")) {
      throw new Error(`压缩包包含不安全路径条目：${line}`);
    }
  }
  await rm(destDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  await mkdir(destDir, { recursive: true });
  await execFileAsync("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", destDir], {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function parseIntegrityHash(integrity: string | undefined): { algo: "sha512" | "sha256"; expectedBase64: string } | null {
  if (!integrity) return null;
  const trimmed = integrity.trim();
  if (trimmed.startsWith("sha512-")) {
    return { algo: "sha512", expectedBase64: trimmed.slice("sha512-".length) };
  }
  if (trimmed.startsWith("sha256-")) {
    return { algo: "sha256", expectedBase64: trimmed.slice("sha256-".length) };
  }
  return null;
}

export class SpeechInstaller {
  private readonly dataDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly officialMirror: SpeechRegistryMirror;
  private readonly cnMirror: SpeechRegistryMirror;
  private readonly modelFiles: readonly SpeechModelFileSpec[];
  private readonly runtimeVersion: string;
  private readonly extractTarGz: (tgzPath: string, destDir: string) => Promise<void>;

  private activeController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;
  private progress: SpeechInstallProgress | null = null;
  private lastError: string | null = null;

  constructor(dataDir: string, deps?: SpeechInstallerDeps) {
    this.dataDir = dataDir;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
    this.platform = deps?.platform ?? process.platform;
    this.arch = deps?.arch ?? process.arch;
    this.officialMirror = deps?.officialMirror ?? SPEECH_REGISTRY_OFFICIAL;
    this.cnMirror = deps?.cnMirror ?? SPEECH_REGISTRY_MIRROR;
    this.modelFiles = deps?.modelFiles ?? OFFICIAL_SPEECH_MODEL_FILES;
    this.runtimeVersion = deps?.runtimeVersion ?? SHERPA_ONNX_VERSION;
    this.extractTarGz = deps?.extractTarGz ?? safeExtractNpmTarball;
  }

  getPaths() {
    return resolveSpeechPaths(this.dataDir, this.platform, this.arch);
  }

  isInstalling(): boolean {
    return Boolean(this.activePromise);
  }

  async isReady(): Promise<boolean> {
    const paths = this.getPaths();
    if (!paths.nativePackageDir) return false;
    const checks = await Promise.all([
      fileExists(join(paths.jsPackageDir, "sherpa-onnx.js")),
      fileExists(join(paths.nativePackageDir, "sherpa-onnx.node")),
      fileExists(paths.senseVoiceModelPath),
      fileExists(paths.senseVoiceTokensPath),
      fileExists(paths.sileroVadPath),
    ]);
    return checks.every(Boolean);
  }

  async inspectStatus(
    preferences: SpeechPreferences,
    cloudProfiles: SpeechRuntimeStatus["cloudProfiles"]
  ): Promise<SpeechRuntimeStatus> {
    const paths = this.getPaths();
    const nativePkg = resolvePlatformPackageName(this.platform, this.arch);
    const [jsOk, nativeOk, vadOk, tokensOk, modelOk, installedBytes, manifest] = await Promise.all([
      fileExists(join(paths.jsPackageDir, "sherpa-onnx.js")),
      paths.nativePackageDir ? fileExists(join(paths.nativePackageDir, "sherpa-onnx.node")) : Promise.resolve(false),
      fileExists(paths.sileroVadPath),
      fileExists(paths.senseVoiceTokensPath),
      fileExists(paths.senseVoiceModelPath),
      getDirectorySizeBytes(paths.rootDir),
      readFile(paths.manifestPath, "utf8")
        .then((raw) => JSON.parse(raw) as SpeechInstalledManifest)
        .catch(() => null),
    ]);

    const ready = Boolean(nativePkg && jsOk && nativeOk && vadOk && tokensOk && modelOk);
    const state = this.progress
      ? this.progress.state
      : ready
        ? "ready"
        : this.lastError
          ? "error"
          : "not_installed";

    const sources: SpeechOfficialSourceInfo[] = [
      {
        id: "runtime",
        label: `sherpa-onnx-node${nativePkg ? ` + ${nativePkg}` : ""}`,
        version: this.runtimeVersion,
        approxBytes: ESTIMATED_RUNTIME_BYTES,
        officialUrl: `${this.officialMirror.npmBaseUrl}/sherpa-onnx-node/${this.runtimeVersion}`,
        integrityType: "SHA-512",
        installed: jsOk && nativeOk,
      },
      ...this.modelFiles.map((spec) => ({
        id: spec.id,
        label: spec.label,
        version: spec.subdir === "vad" ? "Silero VAD" : SENSEVOICE_MODEL_ID,
        approxBytes: spec.sizeBytes,
        officialUrl: `${this.officialMirror.hfBaseUrl}/${spec.repoId}/resolve/main/${spec.fileName}`,
        integrityType: "SHA-256" as const,
        installed:
          spec.id === "silero_vad" ? vadOk : spec.id === "sensevoice_tokens" ? tokensOk : modelOk,
      })),
    ];

    return {
      state,
      platformSupported: Boolean(nativePkg),
      platformLabel: formatPlatformLabel(this.platform, this.arch),
      runtimeVersion: this.runtimeVersion,
      modelVersion: SENSEVOICE_MODEL_ID,
      installedBytes,
      expectedTotalBytes: ESTIMATED_TOTAL_SPEECH_BYTES,
      installDir: paths.rootDir,
      activeSourceLabel: this.progress?.sourceLabel ?? manifest?.sourceLabel ?? null,
      sources,
      progress: this.progress,
      error: this.lastError,
      cloudProfiles,
      preferences,
    };
  }

  private async probeFastestMirror(signal: AbortSignal): Promise<"official" | "mirror"> {
    const probeOne = async (mirror: SpeechRegistryMirror): Promise<"official" | "mirror"> => {
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 3200);
      try {
        const res = await this.fetchImpl(
          `${mirror.npmBaseUrl}/sherpa-onnx-node/${this.runtimeVersion}`,
          { method: "HEAD", signal: controller.signal }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return mirror.id;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onParentAbort);
      }
    };
    try {
      return await Promise.any([probeOne(this.officialMirror), probeOne(this.cnMirror)]);
    } catch {
      return "official";
    }
  }

  private async fetchNpmPackageMeta(
    packageName: string,
    mirrors: readonly SpeechRegistryMirror[],
    signal: AbortSignal
  ): Promise<{ tarballUrl: string; integrity?: string; sourceLabel: string; sizeHint?: number }> {
    let lastErr: Error | null = null;
    for (const mirror of mirrors) {
      const url = `${mirror.npmBaseUrl.replace(/\/+$/, "")}/${packageName}/${this.runtimeVersion}`;
      try {
        const res = await this.fetchImpl(url, {
          headers: { Accept: "application/json" },
          signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as {
          dist?: { tarball?: string; integrity?: string; unpackedSize?: number };
        };
        const tarball = json.dist?.tarball;
        if (!tarball) throw new Error("官方源元数据缺少 tarball 地址");
        return {
          tarballUrl: tarball,
          integrity: json.dist?.integrity,
          sourceLabel: mirror.id === "mirror" ? "npmmirror 镜像" : "npm 官方源",
          sizeHint: typeof json.dist?.unpackedSize === "number" ? Math.round(json.dist.unpackedSize * 0.45) : undefined,
        };
      } catch (err) {
        if (signal.aborted) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw new Error(`无法从官方源拉取 ${packageName}@${this.runtimeVersion} 元数据：${lastErr?.message ?? "网络不可达"}`);
  }

  private async streamDownloadFile(params: {
    urls: Array<{ url: string; sourceLabel: string }>;
    destPath: string;
    expectedSha256Hex?: string;
    expectedIntegrity?: string;
    signal: AbortSignal;
    onChunk: (deltaBytes: number, sourceLabel: string) => void;
  }): Promise<string> {
    let lastErr: Error | null = null;
    for (const candidate of params.urls) {
      if (params.signal.aborted) throw new DOMException("下载已取消", "AbortError");
      let attemptBytes = 0;
      const partPath = `${params.destPath}.part`;
      await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
      try {
        const res = await this.fetchImpl(candidate.url, {
          redirect: "follow",
          signal: params.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
        }
        const integrity = parseIntegrityHash(params.expectedIntegrity);
        const hash = params.expectedSha256Hex
          ? createHash("sha256")
          : integrity
            ? createHash(integrity.algo)
            : null;

        let streamErr: Error | null = null;
        const out = createWriteStream(partPath);
        const onStreamError = (err: Error) => {
          streamErr = err;
        };
        out.on("error", onStreamError);
        const reader = res.body.getReader();
        try {
          while (true) {
            if (streamErr) throw streamErr;
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (streamErr) throw streamErr;
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            hash?.update(buf);
            attemptBytes += buf.byteLength;
            if (!out.write(buf)) {
              await new Promise<void>((resolveWrite, rejectWrite) => {
                const cleanup = () => {
                  out.off("drain", onDrain);
                  out.off("error", onWriteErr);
                };
                const onDrain = () => {
                  cleanup();
                  resolveWrite();
                };
                const onWriteErr = (err: Error) => {
                  cleanup();
                  rejectWrite(err);
                };
                out.once("drain", onDrain);
                out.once("error", onWriteErr);
              });
            }
            params.onChunk(buf.byteLength, candidate.sourceLabel);
          }
          if (streamErr) throw streamErr;
          await new Promise<void>((resolveEnd, rejectEnd) => {
            const cleanup = () => {
              out.off("finish", onFinish);
              out.off("error", onEndErr);
            };
            const onFinish = () => {
              cleanup();
              resolveEnd();
            };
            const onEndErr = (err: Error) => {
              cleanup();
              rejectEnd(err);
            };
            out.once("finish", onFinish);
            out.once("error", onEndErr);
            out.end();
          });
          out.off("error", onStreamError);
        } catch (err) {
          out.off("error", onStreamError);
          out.destroy();
          await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
          if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
          throw err;
        }

        if (params.expectedSha256Hex && hash) {
          const actual = hash.digest("hex");
          if (actual.toLowerCase() !== params.expectedSha256Hex.toLowerCase()) {
            await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
            if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
            throw new Error(`SHA-256 校验未通过（文件可能损坏或被篡改）`);
          }
        } else if (integrity && hash) {
          const actualB64 = hash.digest("base64");
          if (actualB64 !== integrity.expectedBase64) {
            await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
            if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
            throw new Error(`${integrity.algo.toUpperCase()} 完整性校验未通过`);
          }
        }

        await rename(partPath, params.destPath);
        return candidate.sourceLabel;
      } catch (err) {
        if (params.signal.aborted) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw new Error(`下载失败：${lastErr?.message ?? "所有官方源均不可用"}`);
  }

  async install(
    source: SpeechDownloadSource,
    onProgress?: (progress: SpeechInstallProgress) => void
  ): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
    if (this.activePromise) {
      await this.activePromise;
      return { ok: await this.isReady(), error: this.lastError ?? undefined };
    }

    const nativePkg = resolvePlatformPackageName(this.platform, this.arch);
    if (!nativePkg) {
      const msg = `当前平台 ${formatPlatformLabel(this.platform, this.arch)} 暂不支持离线语音运行时，可切换为「云端直连 API」模式。`;
      this.lastError = msg;
      return { ok: false, error: msg };
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.lastError = null;
    const paths = this.getPaths();
    const expectedTotal =
      ESTIMATED_RUNTIME_BYTES + this.modelFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    let downloadedTotal = 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;

    const emit = (patch: Partial<SpeechInstallProgress>, force = false) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < 120) return;
      lastEmitAt = now;
      const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
      const safeDownloaded = Math.max(0, downloadedTotal);
      const next: SpeechInstallProgress = {
        state: patch.state ?? this.progress?.state ?? "downloading",
        currentItem: patch.currentItem ?? this.progress?.currentItem ?? "",
        downloadedBytes: safeDownloaded,
        totalBytes: expectedTotal,
        percent: Math.max(0, Math.min(99, Math.round((safeDownloaded / Math.max(1, expectedTotal)) * 100))),
        speedBytesPerSec: Math.round(safeDownloaded / elapsedSec),
        sourceLabel: patch.sourceLabel ?? this.progress?.sourceLabel,
        error: patch.error ?? null,
      };
      if (next.state === "ready") next.percent = 100;
      this.progress = next;
      onProgress?.(next);
    };

    let result: { ok: boolean; canceled?: boolean; error?: string } = { ok: false };

    this.activePromise = (async () => {
      try {
        await mkdir(paths.tmpDir, { recursive: true });
        await mkdir(paths.nodeModulesDir, { recursive: true });
        await mkdir(paths.senseVoiceDir, { recursive: true });
        await mkdir(paths.vadDir, { recursive: true });

        emit({ state: "downloading", currentItem: "正在检测最快官方下载源…" }, true);
        const fastest =
          source === "auto" ? await this.probeFastestMirror(controller.signal) : undefined;
        const mirrors =
          source === "official"
            ? [this.officialMirror, this.cnMirror]
            : source === "mirror"
              ? [this.cnMirror, this.officialMirror]
              : fastest === "mirror"
                ? [this.cnMirror, this.officialMirror]
                : [this.officialMirror, this.cnMirror];

        const chosenMirrors =
          mirrors[0].id === "mirror"
            ? orderMirrorsByPreference("mirror").map((m) => (m.id === "mirror" ? this.cnMirror : this.officialMirror))
            : orderMirrorsByPreference("official").map((m) => (m.id === "mirror" ? this.cnMirror : this.officialMirror));
        const activeLabel = chosenMirrors[0].label;

        // 1. Download & extract official sherpa-onnx-node JS + platform native binary packages
        const runtimePkgs: Array<{ name: string; destDir: string }> = [
          { name: "sherpa-onnx-node", destDir: paths.jsPackageDir },
          { name: nativePkg, destDir: paths.nativePackageDir! },
        ];

        for (const pkg of runtimePkgs) {
          emit({ state: "downloading", currentItem: `正在获取 ${pkg.name}@${this.runtimeVersion}…`, sourceLabel: activeLabel }, true);
          const meta = await this.fetchNpmPackageMeta(pkg.name, chosenMirrors, controller.signal);
          const tgzPath = join(paths.tmpDir, `${pkg.name}-${this.runtimeVersion}.tgz`);
          await this.streamDownloadFile({
            urls: [{ url: meta.tarballUrl, sourceLabel: meta.sourceLabel }],
            destPath: tgzPath,
            expectedIntegrity: meta.integrity,
            signal: controller.signal,
            onChunk: (delta, srcLabel) => {
              downloadedTotal += delta;
              emit({ state: "downloading", currentItem: `正在下载运行时 ${pkg.name}`, sourceLabel: srcLabel });
            },
          });
          emit({ state: "extracting", currentItem: `正在解压并校验 ${pkg.name}…`, sourceLabel: meta.sourceLabel }, true);
          await this.extractTarGz(tgzPath, pkg.destDir);
          await rm(tgzPath, { force: true }); // iron-rule-3-allow: atomic-temp
        }

        // 2. Download & SHA-256 verify official Silero VAD + SenseVoiceSmall INT8 models
        for (const spec of this.modelFiles) {
          const destPath =
            spec.subdir === "vad"
              ? join(paths.vadDir, spec.fileName)
              : join(paths.senseVoiceDir, spec.fileName);
          const tmpFile = join(paths.tmpDir, spec.fileName);
          emit({ state: "downloading", currentItem: `正在下载 ${spec.label}…`, sourceLabel: activeLabel }, true);
          const usedSource = await this.streamDownloadFile({
            urls: buildModelCandidateUrls(spec, chosenMirrors),
            destPath: tmpFile,
            expectedSha256Hex: spec.sha256,
            signal: controller.signal,
            onChunk: (delta, srcLabel) => {
              downloadedTotal += delta;
              emit({ state: "downloading", currentItem: `正在下载 ${spec.label}`, sourceLabel: srcLabel });
            },
          });
          emit({ state: "verifying", currentItem: `校验通过：${spec.label}`, sourceLabel: usedSource }, true);
          await rename(tmpFile, destPath);
        }

        const manifest: SpeechInstalledManifest = {
          version: 1,
          runtimeVersion: this.runtimeVersion,
          modelId: SENSEVOICE_MODEL_ID,
          platformPackage: nativePkg,
          sourceLabel: activeLabel,
          installedAt: new Date().toISOString(),
        };
        await writeFile(paths.manifestPath, JSON.stringify(manifest, null, 2), "utf8");
        await rm(paths.tmpDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp

        emit({ state: "ready", currentItem: "本地离线语音引擎已就绪", sourceLabel: activeLabel }, true);
        this.progress = null;
        this.lastError = null;
        result = { ok: true };
      } catch (err) {
        await rm(paths.tmpDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        const isAbort = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          this.progress = null;
          this.lastError = null;
          result = { ok: false, canceled: true };
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = msg;
          emit({ state: "error", currentItem: "下载未完成", error: msg }, true);
          this.progress = null;
          result = { ok: false, error: msg };
        }
      } finally {
        this.activeController = null;
        this.activePromise = null;
      }
    })();

    await this.activePromise;
    return result;
  }

  cancel(): void {
    this.activeController?.abort();
  }

  async uninstall(): Promise<{ ok: boolean; freedBytes: number }> {
    this.cancel();
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
    const paths = this.getPaths();
    const freedBytes = await getDirectorySizeBytes(paths.rootDir);
    await moveToSystemTrash(paths.rootDir);
    this.progress = null;
    this.lastError = null;
    return { ok: true, freedBytes };
  }
}
