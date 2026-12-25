import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";
import { assertSafeArchiveDownloadUrl, safeExtractTarGzArchive } from "./SafeArchiveExtract.js";
import type {
  SpeechDownloadSource,
  SpeechInstallProgress,
  SpeechModelTier,
  SpeechOfficialSourceInfo,
  SpeechPreferences,
  SpeechRuntimeStatus,
} from "../../../packages/shared/src/Types.js";
import {
  buildModelCandidateUrls,
  ESTIMATED_RUNTIME_BYTES,
  formatPlatformLabel,
  getSpeechModelFiles,
  getSpeechModelId,
  orderMirrorsByPreference,
  resolvePlatformPackageName,
  resolveSpeechModelTier,
  resolveSpeechPaths,
  SHERPA_ONNX_VERSION,
  SPEECH_REGISTRY_MIRROR,
  SPEECH_REGISTRY_OFFICIAL,
  type SpeechModelFileSpec,
  type SpeechRegistryMirror,
} from "./SpeechManifest.js";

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

async function nonEmptyFileExists(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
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
  await safeExtractTarGzArchive(tgzPath, destDir, { stripComponents: 1 });
}

function parseIntegrityHash(
  integrity: string | undefined,
  shasum?: string
):
  | { algo: "sha512" | "sha256"; encoding: "base64"; expected: string }
  | { algo: "sha1"; encoding: "hex"; expected: string }
  | null {
  if (integrity) {
    const firstToken = integrity.trim().split(/\s+/)[0] ?? "";
    if (firstToken.startsWith("sha512-") && firstToken.length > 16) {
      return { algo: "sha512", encoding: "base64", expected: firstToken.slice("sha512-".length) };
    }
    if (firstToken.startsWith("sha256-") && firstToken.length > 16) {
      return { algo: "sha256", encoding: "base64", expected: firstToken.slice("sha256-".length) };
    }
  }
  if (shasum && /^[0-9a-f]{40}$/i.test(shasum.trim())) {
    return { algo: "sha1", encoding: "hex", expected: shasum.trim().toLowerCase() };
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
  private readonly customModelFiles: readonly SpeechModelFileSpec[] | null;
  private readonly runtimeVersion: string;
  private readonly extractTarGz: (tgzPath: string, destDir: string) => Promise<void>;

  private activeController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;
  private activeInstallTier: SpeechModelTier | null = null;
  private progress: SpeechInstallProgress | null = null;
  private lastErrorByTier = new Map<SpeechModelTier, string>();

  constructor(dataDir: string, deps?: SpeechInstallerDeps) {
    this.dataDir = dataDir;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
    this.platform = deps?.platform ?? process.platform;
    this.arch = deps?.arch ?? process.arch;
    this.officialMirror = deps?.officialMirror ?? SPEECH_REGISTRY_OFFICIAL;
    this.cnMirror = deps?.cnMirror ?? SPEECH_REGISTRY_MIRROR;
    this.customModelFiles = deps?.modelFiles ?? null;
    this.runtimeVersion = deps?.runtimeVersion ?? SHERPA_ONNX_VERSION;
    this.extractTarGz = deps?.extractTarGz ?? safeExtractNpmTarball;
  }

  getPaths() {
    return resolveSpeechPaths(this.dataDir, this.platform, this.arch);
  }

  isInstalling(): boolean {
    return Boolean(this.activePromise);
  }

  private resolveModelFileDest(spec: SpeechModelFileSpec): string {
    const paths = this.getPaths();
    if (spec.subdir === "vad") return join(paths.vadDir, spec.fileName);
    if (spec.subdir === "paraformer") return join(paths.paraformerDir, spec.fileName);
    return join(paths.senseVoiceDir, spec.fileName);
  }

  private getFilesForTier(tier: SpeechModelTier): readonly SpeechModelFileSpec[] {
    return this.customModelFiles ?? getSpeechModelFiles(tier);
  }

  private async isRuntimeReady(): Promise<boolean> {
    const paths = this.getPaths();
    if (!paths.nativePackageDir) return false;
    const [jsOk, nativeOk, manifest] = await Promise.all([
      nonEmptyFileExists(join(paths.jsPackageDir, "sherpa-onnx.js")),
      nonEmptyFileExists(join(paths.nativePackageDir, "sherpa-onnx.node")),
      readFile(paths.manifestPath, "utf8")
        .then((raw) => JSON.parse(raw) as SpeechInstalledManifest)
        .catch(() => null),
    ]);
    if (!jsOk || !nativeOk) return false;
    if (manifest?.runtimeVersion && manifest.runtimeVersion !== this.runtimeVersion) return false;
    return true;
  }

  async isTierReady(tier: SpeechModelTier): Promise<boolean> {
    const paths = this.getPaths();
    if (!paths.nativePackageDir) return false;
    const files = this.getFilesForTier(tier);
    const checks = await Promise.all([
      nonEmptyFileExists(join(paths.jsPackageDir, "sherpa-onnx.js")),
      nonEmptyFileExists(join(paths.nativePackageDir, "sherpa-onnx.node")),
      ...files.map((spec) => nonEmptyFileExists(this.resolveModelFileDest(spec))),
    ]);
    return checks.every(Boolean);
  }

  async isReady(tier?: SpeechModelTier): Promise<boolean> {
    if (this.customModelFiles) {
      return this.isTierReady("sensevoice_small");
    }
    if (tier) {
      return this.isTierReady(tier);
    }
    const [paraOk, senseOk] = await Promise.all([
      this.isTierReady("paraformer_zh_en"),
      this.isTierReady("sensevoice_small"),
    ]);
    return paraOk || senseOk;
  }

  async resolveEffectiveTier(preferences?: Partial<SpeechPreferences> | null): Promise<SpeechModelTier> {
    if (this.customModelFiles) return "sensevoice_small";
    if (preferences?.modelTier === "paraformer_zh_en" || preferences?.modelTier === "sensevoice_small") {
      return preferences.modelTier;
    }
    const [paraOk, senseOk] = await Promise.all([
      this.isTierReady("paraformer_zh_en"),
      this.isTierReady("sensevoice_small"),
    ]);
    if (!paraOk && senseOk) return "sensevoice_small";
    return resolveSpeechModelTier(preferences);
  }

  async inspectStatus(
    preferences: SpeechPreferences,
    cloudProfiles: SpeechRuntimeStatus["cloudProfiles"]
  ): Promise<SpeechRuntimeStatus> {
    const paths = this.getPaths();
    const nativePkg = resolvePlatformPackageName(this.platform, this.arch);
    const effectiveTier = await this.resolveEffectiveTier(preferences);
    const tierFiles = this.getFilesForTier(effectiveTier);
    const [jsOk, nativeOk, fileChecks, paraReady, senseReady, installedBytes, manifest] = await Promise.all([
      nonEmptyFileExists(join(paths.jsPackageDir, "sherpa-onnx.js")),
      paths.nativePackageDir
        ? nonEmptyFileExists(join(paths.nativePackageDir, "sherpa-onnx.node"))
        : Promise.resolve(false),
      Promise.all(tierFiles.map((spec) => nonEmptyFileExists(this.resolveModelFileDest(spec)))),
      this.customModelFiles ? Promise.resolve(false) : this.isTierReady("paraformer_zh_en"),
      this.isTierReady("sensevoice_small"),
      getDirectorySizeBytes(paths.rootDir),
      readFile(paths.manifestPath, "utf8")
        .then((raw) => JSON.parse(raw) as SpeechInstalledManifest)
        .catch(() => null),
    ]);

    const installedTiers: SpeechModelTier[] = [];
    if (paraReady) installedTiers.push("paraformer_zh_en");
    if (senseReady) installedTiers.push("sensevoice_small");

    const ready = Boolean(nativePkg && jsOk && nativeOk && fileChecks.every(Boolean));
    const tierError = ready ? null : (this.lastErrorByTier.get(effectiveTier) ?? null);
    const state = this.progress
      ? this.progress.state
      : ready
        ? "ready"
        : tierError
          ? "error"
          : "not_installed";

    const activeModelId = getSpeechModelId(effectiveTier);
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
      ...tierFiles.map((spec, idx) => ({
        id: spec.id,
        label: spec.label,
        version: spec.subdir === "vad" ? "Silero VAD" : activeModelId,
        approxBytes: spec.sizeBytes,
        officialUrl: `${this.officialMirror.hfBaseUrl}/${spec.repoId}/resolve/main/${spec.fileName}`,
        integrityType: "SHA-256" as const,
        installed: Boolean(fileChecks[idx]),
      })),
    ];

    const expectedTotalBytes = ESTIMATED_RUNTIME_BYTES + tierFiles.reduce((sum, f) => sum + f.sizeBytes, 0);

    return {
      state,
      platformSupported: Boolean(nativePkg),
      platformLabel: formatPlatformLabel(this.platform, this.arch),
      runtimeVersion: this.runtimeVersion,
      modelVersion: activeModelId,
      modelTier: effectiveTier,
      installedTiers,
      installedBytes,
      expectedTotalBytes,
      installDir: paths.rootDir,
      activeSourceLabel: this.progress?.sourceLabel ?? manifest?.sourceLabel ?? null,
      sources,
      progress: this.progress,
      error: tierError,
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
        const res = await this.fetchImpl(`${mirror.npmBaseUrl}/sherpa-onnx-node/${this.runtimeVersion}`, {
          method: "HEAD",
          signal: controller.signal,
        });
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
  ): Promise<{
    tarballUrl: string;
    integrity?: string;
    shasum?: string;
    sourceLabel: string;
    sizeHint?: number;
  }> {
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
          dist?: { tarball?: string; integrity?: string; shasum?: string; unpackedSize?: number };
        };
        const rawTarball = json.dist?.tarball;
        if (!rawTarball) throw new Error("官方源元数据缺少 tarball 地址");
        const tarball = assertSafeArchiveDownloadUrl(rawTarball, mirror.npmBaseUrl);
        if (!parseIntegrityHash(json.dist?.integrity, json.dist?.shasum)) {
          throw new Error("官方源元数据缺少完整性校验哈希（integrity/shasum），已拒绝加载原生模块");
        }
        return {
          tarballUrl: tarball,
          integrity: json.dist?.integrity,
          shasum: json.dist?.shasum,
          sourceLabel: mirror.id === "mirror" ? "npmmirror 镜像" : "npm 官方源",
          sizeHint:
            typeof json.dist?.unpackedSize === "number"
              ? Math.round(json.dist.unpackedSize * 0.45)
              : undefined,
        };
      } catch (err) {
        if (signal.aborted) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw new Error(
      `无法从官方源拉取 ${packageName}@${this.runtimeVersion} 元数据：${lastErr?.message ?? "网络不可达"}`
    );
  }

  private async streamDownloadFile(params: {
    urls: Array<{ url: string; sourceLabel: string }>;
    destPath: string;
    expectedSha256Hex?: string;
    expectedIntegrity?: string;
    expectedShasum?: string;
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
        const integrity = parseIntegrityHash(params.expectedIntegrity, params.expectedShasum);
        if (!params.expectedSha256Hex && !integrity) {
          throw new Error("缺少下载文件完整性校验摘要，已中止下载");
        }
        const hash = params.expectedSha256Hex ? createHash("sha256") : createHash(integrity!.algo);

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
          await reader.cancel().catch(() => {});
          // Keep an error sink attached while destroying so async stream errors never crash main
          const sinkErr = () => {};
          out.on("error", sinkErr);
          out.off("error", onStreamError);
          await new Promise<void>((resClose) => {
            if (out.closed || out.destroyed) {
              resClose();
              return;
            }
            out.once("close", resClose);
            out.destroy();
          });
          await rm(partPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
          if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
          throw err;
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore already released lock
          }
        }

        if (params.expectedSha256Hex && hash) {
          const actual = hash.digest("hex");
          if (actual.toLowerCase() !== params.expectedSha256Hex.toLowerCase()) {
            await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
            if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
            throw new Error(`SHA-256 校验未通过（文件可能损坏或被篡改）`);
          }
        } else if (integrity && hash) {
          const actual =
            integrity.encoding === "hex" ? hash.digest("hex").toLowerCase() : hash.digest("base64");
          if (actual !== integrity.expected) {
            await rm(partPath, { force: true }); // iron-rule-3-allow: atomic-temp
            if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
            throw new Error(`${integrity.algo.toUpperCase()} 完整性校验未通过`);
          }
        }

        await rm(params.destPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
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
    onProgress?: (progress: SpeechInstallProgress) => void,
    tier?: SpeechModelTier
  ): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
    const targetTier: SpeechModelTier = this.customModelFiles
      ? "sensevoice_small"
      : (tier ?? "paraformer_zh_en");
    if (this.activePromise) {
      if (this.activeInstallTier && this.activeInstallTier !== targetTier) {
        return {
          ok: false,
          error: "已有其他语音包正在下载中，请稍候完成或先取消当前下载。",
        };
      }
      await this.activePromise;
      return {
        ok: await this.isTierReady(targetTier),
        error: this.lastErrorByTier.get(targetTier),
      };
    }

    const nativePkg = resolvePlatformPackageName(this.platform, this.arch);
    if (!nativePkg) {
      const msg = `当前平台 ${formatPlatformLabel(this.platform, this.arch)} 暂不支持离线语音运行时，可切换为「云端直连 API」模式。`;
      this.lastErrorByTier.set(targetTier, msg);
      return { ok: false, error: msg };
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.activeInstallTier = targetTier;
    this.lastErrorByTier.delete(targetTier);
    const paths = this.getPaths();
    const tierFiles = this.getFilesForTier(targetTier);
    const runtimeAlreadyReady = await this.isRuntimeReady();
    const missingFiles = (
      await Promise.all(
        tierFiles.map(async (spec) => ({
          spec,
          exists: await nonEmptyFileExists(this.resolveModelFileDest(spec)),
        }))
      )
    )
      .filter((x) => !x.exists)
      .map((x) => x.spec);
    const expectedTotal =
      (runtimeAlreadyReady ? 0 : ESTIMATED_RUNTIME_BYTES) +
      missingFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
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
        await mkdir(paths.paraformerDir, { recursive: true });
        await mkdir(paths.vadDir, { recursive: true });

        emit({ state: "downloading", currentItem: "正在检测最快官方下载源…" }, true);
        const fastest = source === "auto" ? await this.probeFastestMirror(controller.signal) : undefined;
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
            ? orderMirrorsByPreference("mirror").map((m) =>
                m.id === "mirror" ? this.cnMirror : this.officialMirror
              )
            : orderMirrorsByPreference("official").map((m) =>
                m.id === "mirror" ? this.cnMirror : this.officialMirror
              );
        const activeLabel = chosenMirrors[0].label;

        // 1. Download & extract official sherpa-onnx-node JS + platform native binary packages (skip if valid)
        if (!runtimeAlreadyReady) {
          const runtimePkgs: Array<{ name: string; destDir: string }> = [
            { name: "sherpa-onnx-node", destDir: paths.jsPackageDir },
            { name: nativePkg, destDir: paths.nativePackageDir! },
          ];

          for (const pkg of runtimePkgs) {
            emit(
              {
                state: "downloading",
                currentItem: `正在获取 ${pkg.name}@${this.runtimeVersion}…`,
                sourceLabel: activeLabel,
              },
              true
            );
            const tgzPath = join(paths.tmpDir, `${pkg.name}-${this.runtimeVersion}.tgz`);
            let usedSourceLabel = activeLabel;
            let pkgErr: Error | null = null;
            for (const mirror of chosenMirrors) {
              if (controller.signal.aborted) throw new DOMException("下载已取消", "AbortError");
              try {
                const meta = await this.fetchNpmPackageMeta(pkg.name, [mirror], controller.signal);
                usedSourceLabel = await this.streamDownloadFile({
                  urls: [{ url: meta.tarballUrl, sourceLabel: meta.sourceLabel }],
                  destPath: tgzPath,
                  expectedIntegrity: meta.integrity,
                  expectedShasum: meta.shasum,
                  signal: controller.signal,
                  onChunk: (delta, srcLabel) => {
                    downloadedTotal += delta;
                    emit({
                      state: "downloading",
                      currentItem: `正在下载运行时 ${pkg.name}`,
                      sourceLabel: srcLabel,
                    });
                  },
                });
                pkgErr = null;
                break;
              } catch (err) {
                if (controller.signal.aborted) throw err;
                pkgErr = err instanceof Error ? err : new Error(String(err));
              }
            }
            if (pkgErr) throw pkgErr;
            emit(
              {
                state: "extracting",
                currentItem: `正在解压并校验 ${pkg.name}…`,
                sourceLabel: usedSourceLabel,
              },
              true
            );
            await this.extractTarGz(tgzPath, pkg.destDir);
            await rm(tgzPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
          }
        }

        // 2. Download & SHA-256 verify official Silero VAD + selected tier models (skip already valid files)
        for (const spec of missingFiles) {
          const destPath = this.resolveModelFileDest(spec);
          const tmpFile = join(paths.tmpDir, spec.fileName);
          emit(
            { state: "downloading", currentItem: `正在下载 ${spec.label}…`, sourceLabel: activeLabel },
            true
          );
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
          await rm(destPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
          await rename(tmpFile, destPath);
        }

        const manifest: SpeechInstalledManifest = {
          version: 2,
          runtimeVersion: this.runtimeVersion,
          modelId: getSpeechModelId(targetTier),
          platformPackage: nativePkg,
          sourceLabel: activeLabel,
          installedAt: new Date().toISOString(),
        };
        await writeFile(paths.manifestPath, JSON.stringify(manifest, null, 2), "utf8");
        await rm(paths.tmpDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp

        emit({ state: "ready", currentItem: "本地离线语音引擎已就绪", sourceLabel: activeLabel }, true);
        this.progress = null;
        this.lastErrorByTier.delete(targetTier);
        result = { ok: true };
      } catch (err) {
        await rm(paths.tmpDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        const isAbort = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
        if (isAbort) {
          this.progress = null;
          this.lastErrorByTier.delete(targetTier);
          result = { ok: false, canceled: true };
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.lastErrorByTier.set(targetTier, msg);
          emit({ state: "error", currentItem: "下载未完成", error: msg }, true);
          this.progress = null;
          result = { ok: false, error: msg };
        }
      } finally {
        this.activeController = null;
        this.activeInstallTier = null;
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
    this.lastErrorByTier.clear();
    return { ok: true, freedBytes };
  }
}
