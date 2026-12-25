import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { moveToSystemTrash } from "../../../packages/shared/src/SafeTrash.js";
import { isPrivateOrReservedIp } from "./PublicWebDns.js";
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
  getPinnedRuntimePackageIntegrity,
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
  runtimeIntegrities?: Readonly<Record<string, string>>;
  extractTarGz?: (tgzPath: string, destDir: string) => Promise<void>;
}

const MAX_SPEECH_REDIRECT_HOPS = 5;
const SPEECH_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_SPEECH_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
];
const BLOCKED_SPEECH_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

function isLoopbackRegistryUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Validates that a Speech download / redirect URL uses HTTPS (allowing explicit loopback
 * test fixture origins only) and never targets private, reserved, or metadata hosts/IPs.
 */
export function assertSafeSpeechDownloadUrl(rawUrl: string, allowedLoopbackBaseUrl?: string): string {
  const validated = assertSafeArchiveDownloadUrl(rawUrl, allowedLoopbackBaseUrl);
  const parsed = new URL(validated);
  if (allowedLoopbackBaseUrl && isLoopbackRegistryUrl(allowedLoopbackBaseUrl)) {
    try {
      if (parsed.origin === new URL(allowedLoopbackBaseUrl).origin) {
        return validated;
      }
    } catch {
      // fall through to strict public HTTPS checks
    }
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`安全拦截：语音组件下载地址必须使用 HTTPS（${parsed.protocol}）`);
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  if (!stripped) {
    throw new Error("安全拦截：无效的语音组件下载主机");
  }
  if (isIP(stripped) !== 0) {
    if (isPrivateOrReservedIp(stripped)) {
      throw new Error(`安全拦截：禁止从内网或保留地址下载语音组件（${stripped}）`);
    }
    return validated;
  }
  if (
    BLOCKED_SPEECH_HOSTS.has(stripped) ||
    !stripped.includes(".") ||
    BLOCKED_SPEECH_HOST_SUFFIXES.some((suffix) => stripped.endsWith(suffix))
  ) {
    throw new Error(`安全拦截：禁止从本地或内部主机下载语音组件（${stripped}）`);
  }
  return validated;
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

export function parseIntegrityHash(
  integrity: string | undefined
): { algo: "sha512" | "sha256"; encoding: "base64"; expected: string } | null {
  if (!integrity) return null;
  const firstToken = integrity.trim().split(/\s+/)[0] ?? "";
  if (firstToken.startsWith("sha512-")) {
    const digest = firstToken.slice("sha512-".length);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(digest) && Buffer.from(digest, "base64").length === 64) {
      return { algo: "sha512", encoding: "base64", expected: digest };
    }
  }
  if (firstToken.startsWith("sha256-")) {
    const digest = firstToken.slice("sha256-".length);
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(digest) && Buffer.from(digest, "base64").length === 32) {
      return { algo: "sha256", encoding: "base64", expected: digest };
    }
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
  private readonly customRuntimeIntegrities: Readonly<Record<string, string>> | null;
  private readonly allowUnpinnedLoopbackFixture: boolean;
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
    this.customRuntimeIntegrities = deps?.runtimeIntegrities ?? null;
    this.allowUnpinnedLoopbackFixture = Boolean(
      !deps?.runtimeIntegrities &&
        deps?.modelFiles &&
        deps?.officialMirror &&
        isLoopbackRegistryUrl(deps.officialMirror.npmBaseUrl)
    );
    this.extractTarGz = deps?.extractTarGz ?? safeExtractNpmTarball;
  }

  private resolvePinnedRuntimeIntegrity(packageName: string): string | null {
    if (this.customRuntimeIntegrities) {
      return this.customRuntimeIntegrities[packageName] ?? null;
    }
    return getPinnedRuntimePackageIntegrity(packageName, this.runtimeVersion);
  }

  private async fetchWithSafeRedirects(
    initialUrl: string,
    allowedLoopbackBaseUrl: string | undefined,
    init: { method?: "GET" | "HEAD"; headers?: Record<string, string>; signal: AbortSignal }
  ): Promise<Response> {
    let currentUrl = assertSafeSpeechDownloadUrl(initialUrl, allowedLoopbackBaseUrl);
    for (let hop = 0; hop <= MAX_SPEECH_REDIRECT_HOPS; hop += 1) {
      const res = await this.fetchImpl(currentUrl, {
        method: init.method ?? "GET",
        headers: init.headers,
        redirect: "manual",
        signal: init.signal,
      });
      if (SPEECH_REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`HTTP ${res.status} 重定向缺少目标地址`);
        }
        if (hop === MAX_SPEECH_REDIRECT_HOPS) {
          throw new Error("语音组件下载重定向次数过多，已中止下载");
        }
        const resolvedNext = new URL(location, currentUrl).href;
        currentUrl = assertSafeSpeechDownloadUrl(resolvedNext, allowedLoopbackBaseUrl);
        continue;
      }
      if (res.url) {
        assertSafeSpeechDownloadUrl(res.url, allowedLoopbackBaseUrl);
      }
      return res;
    }
    throw new Error("语音组件下载重定向次数过多，已中止下载");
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
        const res = await this.fetchWithSafeRedirects(
          `${mirror.npmBaseUrl}/sherpa-onnx-node/${this.runtimeVersion}`,
          mirror.npmBaseUrl,
          {
            method: "HEAD",
            signal: controller.signal,
          }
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
  ): Promise<{
    tarballUrl: string;
    integrity: string;
    sourceLabel: string;
    allowedLoopbackBaseUrl?: string;
    sizeHint?: number;
  }> {
    const pinnedIntegrity = this.resolvePinnedRuntimeIntegrity(packageName);
    if (!this.allowUnpinnedLoopbackFixture && (!pinnedIntegrity || !parseIntegrityHash(pinnedIntegrity))) {
      throw new Error(
        `运行时包 ${packageName}@${this.runtimeVersion} 缺少内置强完整性摘要（SHA-512/SHA-256），已拒绝加载原生模块`
      );
    }

    let lastErr: Error | null = null;
    for (const mirror of mirrors) {
      const url = `${mirror.npmBaseUrl.replace(/\/+$/, "")}/${packageName}/${this.runtimeVersion}`;
      try {
        const res = await this.fetchWithSafeRedirects(url, mirror.npmBaseUrl, {
          headers: { Accept: "application/json" },
          signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as {
          dist?: { tarball?: string; integrity?: string; shasum?: string; unpackedSize?: number };
        };
        const rawTarball = json.dist?.tarball;
        if (!rawTarball) throw new Error("官方源元数据缺少 tarball 地址");
        const tarball = assertSafeSpeechDownloadUrl(rawTarball, mirror.npmBaseUrl);

        let verifiedIntegrity: string;
        if (this.allowUnpinnedLoopbackFixture && isLoopbackRegistryUrl(mirror.npmBaseUrl)) {
          const fixtureIntegrity = json.dist?.integrity?.trim();
          if (!parseIntegrityHash(fixtureIntegrity)) {
            throw new Error("官方源元数据缺少强完整性校验哈希（仅接受 SHA-512/SHA-256，已拒绝 SHA-1）");
          }
          verifiedIntegrity = fixtureIntegrity!;
        } else {
          if (
            typeof json.dist?.integrity === "string" &&
            json.dist.integrity.trim() &&
            json.dist.integrity.trim() !== pinnedIntegrity
          ) {
            throw new Error(
              `镜像源返回的 ${packageName} 完整性摘要与内置官方固定摘要不匹配，已拒绝加载原生模块`
            );
          }
          verifiedIntegrity = pinnedIntegrity!;
        }

        return {
          tarballUrl: tarball,
          integrity: verifiedIntegrity,
          sourceLabel: mirror.id === "mirror" ? "npmmirror 镜像" : "npm 官方源",
          allowedLoopbackBaseUrl: isLoopbackRegistryUrl(mirror.npmBaseUrl) ? mirror.npmBaseUrl : undefined,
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
    urls: Array<{ url: string; sourceLabel: string; allowedLoopbackBaseUrl?: string }>;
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
        const integrity = parseIntegrityHash(params.expectedIntegrity);
        if (!params.expectedSha256Hex && !integrity) {
          throw new Error("缺少强下载完整性校验摘要（仅接受 SHA-512/SHA-256），已中止下载");
        }
        const res = await this.fetchWithSafeRedirects(candidate.url, candidate.allowedLoopbackBaseUrl, {
          signal: params.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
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
          const actual = hash.digest("base64");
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
                  urls: [
                    {
                      url: meta.tarballUrl,
                      sourceLabel: meta.sourceLabel,
                      allowedLoopbackBaseUrl: meta.allowedLoopbackBaseUrl,
                    },
                  ],
                  destPath: tgzPath,
                  expectedIntegrity: meta.integrity,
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
          const modelUrls = buildModelCandidateUrls(spec, chosenMirrors).map((entry) => {
            const matchedMirror = chosenMirrors.find(
              (m) =>
                isLoopbackRegistryUrl(m.hfBaseUrl) && entry.url.startsWith(m.hfBaseUrl.replace(/\/+$/, ""))
            );
            return {
              ...entry,
              allowedLoopbackBaseUrl: matchedMirror?.hfBaseUrl,
            };
          });
          const usedSource = await this.streamDownloadFile({
            urls: modelUrls,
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
