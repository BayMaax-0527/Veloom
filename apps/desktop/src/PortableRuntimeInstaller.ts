import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type {
  PortableRuntimeProgress,
  PortableRuntimeSource,
  PortableRuntimeStatus,
} from "@veloom/shared/Types.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { syncPortableOfficeKit } from "./PortableOfficeKit.js";
import {
  buildIsolatedPythonEnv,
  buildPinnedCoreConstraintsText,
  buildUvDownloadCandidates,
  ESTIMATED_PORTABLE_RUNTIME_BYTES,
  formatRuntimePlatformLabel,
  isSafePythonPackageSpec,
  PORTABLE_CORE_PACKAGES,
  PORTABLE_PIP_HARDENING_FLAGS,
  PORTABLE_PYTHON_VERSION,
  PYTHON_STANDALONE_CN_MIRROR,
  resolvePortableRuntimePaths,
  resolvePypiIndexUrls,
  resolveUvPlatformArtifact,
  UV_VERSION,
  type UvPlatformArtifact,
} from "./PortableRuntimeManifest.js";
import {
  assertSafeArchiveDownloadUrl,
  safeExtractTarGzArchive,
  safeExtractZipArchive,
} from "./SafeArchiveExtract.js";
import { getDirectorySizeBytes } from "./SpeechInstaller.js";
import { atomicReplaceFile } from "./SpeechInstallerHelpers.js";

const execFileAsync = promisify(execFile);
const MAX_ARCHIVE_REDIRECT_HOPS = 5;
const ARCHIVE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface PortableRuntimeManifestRecord {
  version: number;
  status?: "ready" | "installing";
  uvVersion: string;
  pythonVersion: string;
  sourceLabel: string;
  packages: string[];
  installedAt: string;
  installedBytes?: number;
}

export interface PortableRuntimeInstallerDeps {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  artifactOverride?: UvPlatformArtifact | null;
  officialBaseUrl?: string;
  mirrorBaseUrl?: string;
  resolveProxyEnv?: (targetUrl: string) => Promise<Record<string, string>>;
  runUv?: (
    uvBin: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal
  ) => Promise<{ stdout: string; stderr: string }>;
  runPython?: (
    pythonBin: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal
  ) => Promise<{ stdout: string; stderr: string }>;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function defaultRunBinary(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, [...args], {
    env,
    signal,
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

async function locateExtractedUvBinary(extractDir: string, binaryName: string): Promise<string | null> {
  const direct = join(extractDir, binaryName);
  if (await fileExists(direct)) return direct;
  const entries = await readdir(extractDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = join(extractDir, entry.name, binaryName);
    if (await fileExists(nested)) return nested;
  }
  return null;
}

export class PortableRuntimeInstaller {
  private readonly dataDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly artifactOverride?: UvPlatformArtifact | null;
  private readonly officialBaseUrl?: string;
  private readonly mirrorBaseUrl?: string;
  private readonly resolveProxyEnv?: (targetUrl: string) => Promise<Record<string, string>>;
  private readonly runUv: NonNullable<PortableRuntimeInstallerDeps["runUv"]>;
  private readonly runPython: NonNullable<PortableRuntimeInstallerDeps["runPython"]>;

  private activeController: AbortController | null = null;
  private activePromise: Promise<void> | null = null;
  private readonly extraControllers = new Set<AbortController>();
  private readonly extraPromises = new Set<Promise<unknown>>();
  private extraInstallQueue: Promise<unknown> = Promise.resolve();
  private manifestWriteQueue: Promise<void> = Promise.resolve();
  private cachedInstalledBytes: number | null = null;
  private progress: PortableRuntimeProgress | null = null;
  private lastError: string | null = null;

  constructor(dataDir: string, deps?: PortableRuntimeInstallerDeps) {
    this.dataDir = dataDir;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
    this.platform = deps?.platform ?? process.platform;
    this.arch = deps?.arch ?? process.arch;
    this.artifactOverride = deps?.artifactOverride;
    this.officialBaseUrl = deps?.officialBaseUrl;
    this.mirrorBaseUrl = deps?.mirrorBaseUrl;
    this.resolveProxyEnv = deps?.resolveProxyEnv;
    this.runUv = deps?.runUv ?? defaultRunBinary;
    this.runPython = deps?.runPython ?? defaultRunBinary;
  }

  private async buildEnvWithProxy(targetUrl: string): Promise<NodeJS.ProcessEnv> {
    const paths = this.getPaths();
    const proxyEnv = this.resolveProxyEnv ? await this.resolveProxyEnv(targetUrl).catch(() => ({})) : {};
    return buildIsolatedPythonEnv(paths, process.env, proxyEnv, this.platform);
  }

  private async writeManifestAtomic(manifest: PortableRuntimeManifestRecord): Promise<void> {
    await this.updateManifestAtomic(() => manifest);
  }

  private async updateManifestAtomic(
    mutator: (current: PortableRuntimeManifestRecord | null) => PortableRuntimeManifestRecord | null
  ): Promise<void> {
    const paths = this.getPaths();
    const run = async () => {
      const current = await readFile(paths.manifestPath, "utf8")
        .then((raw) => JSON.parse(raw) as PortableRuntimeManifestRecord)
        .catch(() => null);
      const next = mutator(current);
      if (!next) return;
      const tmp = `${paths.manifestPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
        await atomicReplaceFile(tmp, paths.manifestPath, this.platform);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        throw err;
      }
    };
    this.manifestWriteQueue = this.manifestWriteQueue.then(run, run);
    await this.manifestWriteQueue;
  }

  private async fetchArchiveWithSafeRedirects(
    initialUrl: string,
    expectedBase: string | undefined,
    signal: AbortSignal
  ): Promise<Response> {
    let currentUrl = assertSafeArchiveDownloadUrl(initialUrl, expectedBase);
    for (let hop = 0; hop <= MAX_ARCHIVE_REDIRECT_HOPS; hop += 1) {
      const res = await this.fetchImpl(currentUrl, { redirect: "manual", signal });
      if (ARCHIVE_REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) throw new Error(`HTTP ${res.status} 重定向缺少目标地址`);
        if (hop === MAX_ARCHIVE_REDIRECT_HOPS) throw new Error("uv 安装包下载重定向次数过多，已中止安装");
        currentUrl = assertSafeArchiveDownloadUrl(new URL(location, currentUrl).href, expectedBase);
        continue;
      }
      if (res.url) {
        assertSafeArchiveDownloadUrl(res.url, expectedBase);
      }
      return res;
    }
    throw new Error("uv 安装包下载重定向次数过多，已中止安装");
  }

  getPaths() {
    return resolvePortableRuntimePaths(this.dataDir, this.platform);
  }

  private getArtifact(): UvPlatformArtifact | null {
    if (this.artifactOverride !== undefined) return this.artifactOverride;
    return resolveUvPlatformArtifact(this.platform, this.arch);
  }

  async isReady(): Promise<boolean> {
    const paths = this.getPaths();
    const [uvOk, pyOk, manifestRaw] = await Promise.all([
      fileExists(paths.uvBinaryPath),
      fileExists(paths.venvPythonPath),
      readFile(paths.manifestPath, "utf8").catch(() => null),
    ]);
    if (!uvOk || !pyOk || !manifestRaw) return false;
    try {
      const manifest = JSON.parse(manifestRaw) as Partial<PortableRuntimeManifestRecord>;
      if (manifest.version !== 1) return false;
      if (
        typeof manifest.pythonVersion === "string" &&
        manifest.pythonVersion.trim() &&
        manifest.pythonVersion.trim() !== PORTABLE_PYTHON_VERSION
      ) {
        return false;
      }
      if (manifest.status && manifest.status !== "ready") return false;
      if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) return false;
      if (!PORTABLE_CORE_PACKAGES.every((pkg) => manifest.packages!.includes(pkg))) return false;
      return true;
    } catch {
      return false;
    }
  }

  async inspectStatus(): Promise<PortableRuntimeStatus> {
    const paths = this.getPaths();
    const artifact = this.getArtifact();
    const [ready, manifest] = await Promise.all([
      this.isReady(),
      readFile(paths.manifestPath, "utf8")
        .then((raw) => JSON.parse(raw) as PortableRuntimeManifestRecord)
        .catch(() => null),
    ]);
    let installedBytes = 0;
    if (ready) {
      if (this.cachedInstalledBytes !== null) {
        installedBytes = this.cachedInstalledBytes;
      } else if (typeof manifest?.installedBytes === "number" && manifest.installedBytes > 0) {
        installedBytes = manifest.installedBytes;
        this.cachedInstalledBytes = installedBytes;
      } else {
        installedBytes = await getDirectorySizeBytes(paths.rootDir);
        this.cachedInstalledBytes = installedBytes;
      }
    } else {
      this.cachedInstalledBytes = null;
    }

    const state = this.progress
      ? this.progress.state
      : ready
        ? "ready"
        : this.lastError
          ? "error"
          : "not_installed";

    return {
      state,
      platformSupported: Boolean(artifact),
      platformLabel: formatRuntimePlatformLabel(this.platform, this.arch),
      uvVersion: manifest?.uvVersion ?? UV_VERSION,
      pythonVersion: manifest?.pythonVersion ?? PORTABLE_PYTHON_VERSION,
      installDir: paths.rootDir,
      installedBytes,
      expectedTotalBytes: ESTIMATED_PORTABLE_RUNTIME_BYTES,
      activeSourceLabel: this.progress?.sourceLabel ?? manifest?.sourceLabel ?? null,
      corePackages: [...PORTABLE_CORE_PACKAGES],
      installedPackages: manifest?.packages ?? [],
      progress: this.progress,
      error: this.lastError,
    };
  }

  private async downloadVerifiedArchive(params: {
    candidates: Array<{ url: string; sourceLabel: string; expectedBase?: string }>;
    destPath: string;
    expectedSha256: string;
    maxBytes: number;
    signal: AbortSignal;
    onChunk: (delta: number, sourceLabel: string) => void;
  }): Promise<string> {
    let lastErr: Error | null = null;
    for (const candidate of params.candidates) {
      if (params.signal.aborted) throw new DOMException("下载已取消", "AbortError");
      const partPath = `${params.destPath}.part`;
      let attemptBytes = 0;
      await rm(partPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
      try {
        const res = await this.fetchArchiveWithSafeRedirects(
          candidate.url,
          candidate.expectedBase,
          params.signal
        );
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const declaredLen = Number(res.headers.get("content-length") ?? "0");
        if (Number.isFinite(declaredLen) && declaredLen > params.maxBytes) {
          await res.body.cancel().catch(() => {});
          throw new Error("uv 安装包体积超过安全上限，已中止下载");
        }
        const hash = createHash("sha256");
        const out = createWriteStream(partPath);
        let streamErr: Error | null = null;
        const onStreamErr = (err: Error) => {
          streamErr = err;
        };
        out.on("error", onStreamErr);
        const reader = res.body.getReader();
        try {
          while (true) {
            if (streamErr) throw streamErr;
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            attemptBytes += buf.byteLength;
            if (attemptBytes > params.maxBytes) {
              throw new Error("uv 安装包下载体积超过安全上限，已中止下载");
            }
            hash.update(buf);
            if (!out.write(buf)) {
              await new Promise<void>((resDrain, rejDrain) => {
                const cleanup = () => {
                  out.off("drain", onDrain);
                  out.off("error", onDrainErr);
                };
                const onDrain = () => {
                  cleanup();
                  resDrain();
                };
                const onDrainErr = (err: Error) => {
                  cleanup();
                  rejDrain(err);
                };
                out.once("drain", onDrain);
                out.once("error", onDrainErr);
              });
            }
            params.onChunk(buf.byteLength, candidate.sourceLabel);
          }
          if (streamErr) throw streamErr;
          await new Promise<void>((resEnd, rejEnd) => {
            const cleanup = () => {
              out.off("finish", onFinish);
              out.off("error", onEndErr);
            };
            const onFinish = () => {
              cleanup();
              resEnd();
            };
            const onEndErr = (err: Error) => {
              cleanup();
              rejEnd(err);
            };
            out.once("finish", onFinish);
            out.once("error", onEndErr);
            out.end();
          });
          out.off("error", onStreamErr);
        } catch (err) {
          await reader.cancel().catch(() => {});
          out.on("error", () => {});
          out.off("error", onStreamErr);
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
            // ignore
          }
        }
        const digest = hash.digest("hex").toLowerCase();
        if (digest !== params.expectedSha256.toLowerCase()) {
          await rm(partPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
          if (attemptBytes > 0) params.onChunk(-attemptBytes, candidate.sourceLabel);
          throw new Error("uv 安装包 SHA-256 校验未通过，已中止安装");
        }
        await atomicReplaceFile(partPath, params.destPath, this.platform);
        return candidate.sourceLabel;
      } catch (err) {
        if (params.signal.aborted) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw new Error(`下载 uv 失败：${lastErr?.message ?? "网络不可达"}`);
  }

  async install(
    source: PortableRuntimeSource = "auto",
    onProgress?: (progress: PortableRuntimeProgress) => void
  ): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
    if (this.activePromise) {
      await this.activePromise;
      return { ok: await this.isReady(), error: this.lastError ?? undefined };
    }
    const artifact = this.getArtifact();
    if (!artifact) {
      const msg = `当前平台 ${formatRuntimePlatformLabel(this.platform, this.arch)} 暂不支持便携 Python 运行时。`;
      this.lastError = msg;
      return { ok: false, error: msg };
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.lastError = null;
    const paths = this.getPaths();
    const startedAt = Date.now();
    let downloadedBytes = 0;

    const emit = (patch: Partial<PortableRuntimeProgress>) => {
      const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
      const next: PortableRuntimeProgress = {
        state: patch.state ?? this.progress?.state ?? "downloading",
        currentItem: patch.currentItem ?? this.progress?.currentItem ?? "",
        percent: Math.max(0, Math.min(100, patch.percent ?? this.progress?.percent ?? 0)),
        downloadedBytes: Math.max(0, downloadedBytes),
        totalBytes: artifact.approxBytes,
        speedBytesPerSec: Math.round(Math.max(0, downloadedBytes) / elapsedSec),
        sourceLabel: patch.sourceLabel ?? this.progress?.sourceLabel,
        error: patch.error ?? null,
      };
      this.progress = next;
      onProgress?.(next);
    };

    let result: { ok: boolean; canceled?: boolean; error?: string } = { ok: false };

    this.activePromise = (async () => {
      try {
        await mkdir(paths.tmpDir, { recursive: true });
        await mkdir(paths.uvBinDir, { recursive: true });
        await mkdir(paths.pythonDir, { recursive: true });
        await mkdir(paths.cacheDir, { recursive: true });

        // Step 1: Download & SHA-256 verify single-binary uv
        emit({ state: "downloading", currentItem: `正在下载 uv ${UV_VERSION}…`, percent: 5 });
        const archivePath = join(paths.tmpDir, artifact.archiveName);
        const candidates = buildUvDownloadCandidates(
          artifact,
          source,
          this.officialBaseUrl,
          this.mirrorBaseUrl
        );
        const usedSource = await this.downloadVerifiedArchive({
          candidates,
          destPath: archivePath,
          expectedSha256: artifact.sha256,
          maxBytes: Math.max(128 * 1024 * 1024, artifact.approxBytes * 4),
          signal: controller.signal,
          onChunk: (delta, srcLabel) => {
            downloadedBytes += delta;
            const pct = Math.min(
              24,
              5 + Math.round((downloadedBytes / Math.max(1, artifact.approxBytes)) * 19)
            );
            emit({
              state: "downloading",
              currentItem: `正在下载 uv ${UV_VERSION}`,
              percent: pct,
              sourceLabel: srcLabel,
            });
          },
        });

        const extractDir = join(paths.tmpDir, "uv-extract");
        await rm(extractDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
        if (artifact.archiveKind === "tar.gz") {
          await safeExtractTarGzArchive(archivePath, extractDir);
        } else {
          await safeExtractZipArchive(archivePath, extractDir, { preserveExecutableMode: true });
        }
        const extractedBin = await locateExtractedUvBinary(extractDir, artifact.binaryName);
        if (!extractedBin) {
          throw new Error(`解压后未找到 ${artifact.binaryName} 可执行文件`);
        }
        if (await fileExists(paths.uvBinaryPath)) {
          await moveToSystemTrash(paths.uvBinaryPath).catch(() => {});
        }
        await renameWithWinRetry(extractedBin, paths.uvBinaryPath);
        if (this.platform !== "win32") {
          await chmod(paths.uvBinaryPath, 0o755);
        }
        await rm(archivePath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        await rm(extractDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp

        // Step 2: Install standalone Python 3.12 via uv (isolated, never touches system Python)
        emit({
          state: "installing_python",
          currentItem: `正在安装独立 Python ${PORTABLE_PYTHON_VERSION}…`,
          percent: 32,
          sourceLabel: usedSource,
        });
        const baseEnv = await this.buildEnvWithProxy("https://github.com");
        const pythonMirrorEnv =
          source !== "official"
            ? { ...baseEnv, UV_PYTHON_INSTALL_MIRROR: PYTHON_STANDALONE_CN_MIRROR }
            : baseEnv;
        try {
          await this.runUv(
            paths.uvBinaryPath,
            ["python", "install", PORTABLE_PYTHON_VERSION],
            pythonMirrorEnv,
            controller.signal
          );
        } catch (err) {
          if (controller.signal.aborted || source === "official") throw err;
          // Automatic fallback to official python-build-standalone source
          await this.runUv(
            paths.uvBinaryPath,
            ["python", "install", PORTABLE_PYTHON_VERSION],
            baseEnv,
            controller.signal
          );
        }

        emit({
          state: "installing_python",
          currentItem: "正在创建隔离虚拟环境 (venv)…",
          percent: 48,
          sourceLabel: usedSource,
        });
        // Invalidate any previous manifest BEFORE clearing venv so an interrupted/failed
        // reinstall can never leave an old manifest.json paired with an empty/corrupt venv.
        this.cachedInstalledBytes = null;
        await rename(paths.manifestPath, join(paths.tmpDir, "manifest.prev.json")).catch(async () => {
          await moveToSystemTrash(paths.manifestPath).catch(() => {});
        });
        await moveToSystemTrash(paths.venvDir).catch(() => {});
        await this.runUv(
          paths.uvBinaryPath,
          ["venv", paths.venvDir, "--python", PORTABLE_PYTHON_VERSION],
          baseEnv,
          controller.signal
        );

        // Step 3: Install Swiss-army-knife core packages with mirror fallback
        emit({
          state: "installing_packages",
          currentItem: `正在安装 ${PORTABLE_CORE_PACKAGES.length} 个核心分析包…`,
          percent: 60,
          sourceLabel: usedSource,
        });
        await this.installPackagesIntoVenv([...PORTABLE_CORE_PACKAGES], source, baseEnv, controller.signal);

        await syncPortableOfficeKit(paths, this.platform);
        // Step 4: Self-verify isolated Python imports
        emit({
          state: "verifying",
          currentItem: "正在执行隔离环境自检…",
          percent: 92,
          sourceLabel: usedSource,
        });
        await this.runPython(
          paths.venvPythonPath,
          [
            "-c",
            "import veloom_office_kit, duckdb, pandas, openpyxl, pdfplumber, pypdf, docx, pptx, PIL, matplotlib; print('VELOOM_PY_OK')",
          ],
          baseEnv,
          controller.signal
        );

        await rm(paths.tmpDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
        const totalBytes = await getDirectorySizeBytes(paths.rootDir);
        this.cachedInstalledBytes = totalBytes;
        const manifest: PortableRuntimeManifestRecord = {
          version: 1,
          status: "ready",
          uvVersion: UV_VERSION,
          pythonVersion: PORTABLE_PYTHON_VERSION,
          sourceLabel: usedSource,
          packages: [...PORTABLE_CORE_PACKAGES],
          installedAt: new Date().toISOString(),
          installedBytes: totalBytes,
        };
        await this.writeManifestAtomic(manifest);

        emit({ state: "ready", currentItem: "便携分析运行时已就绪", percent: 100, sourceLabel: usedSource });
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
          emit({ state: "error", currentItem: "安装未完成", error: msg });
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

  async installExtraPackages(
    packages: readonly string[],
    source: PortableRuntimeSource = "auto",
    signal?: AbortSignal
  ): Promise<{ ok: boolean; installed: string[]; error?: string }> {
    if (this.activePromise) {
      return { ok: false, installed: [], error: "便携分析运行时正在安装或修复中，请稍后再试。" };
    }
    if (!(await this.isReady())) {
      return { ok: false, installed: [], error: "便携分析运行时尚未安装，请先在设置中一键启用。" };
    }
    const clean = packages.map((p) => p.trim()).filter(Boolean);
    if (clean.length === 0) return { ok: false, installed: [], error: "未指定要安装的包名。" };
    for (const pkg of clean) {
      if (!isSafePythonPackageSpec(pkg)) {
        return { ok: false, installed: [], error: `非法或不安全的 Python 包名：${pkg}` };
      }
    }
    const paths = this.getPaths();
    const controller = new AbortController();
    this.extraControllers.add(controller);
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const executeQueuedInstall = async (): Promise<{
      ok: boolean;
      installed: string[];
      error?: string;
    }> => {
      if (combinedSignal.aborted) {
        return { ok: false, installed: [], error: "安装已取消" };
      }
      if (this.activePromise) {
        return { ok: false, installed: [], error: "便携分析运行时正在安装或修复中，请稍后再试。" };
      }
      if (!(await this.isReady())) {
        return { ok: false, installed: [], error: "便携分析运行时尚未安装，请先在设置中一键启用。" };
      }
      const env = await this.buildEnvWithProxy("https://pypi.org/simple");
      try {
        await this.installPackagesIntoVenv(clean, source, env, combinedSignal);
        const totalBytes = await getDirectorySizeBytes(paths.rootDir);
        this.cachedInstalledBytes = totalBytes;
        await this.updateManifestAtomic((manifest) => {
          if (!manifest) return null;
          return {
            ...manifest,
            packages: Array.from(new Set([...manifest.packages, ...clean])),
            installedBytes: totalBytes,
          };
        });
        return { ok: true, installed: clean };
      } catch (err) {
        return {
          ok: false,
          installed: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
    // Serialize extra package installs & manifest read-modify-writes so concurrent calls
    // never race `uv pip install` or overwrite each other's `manifest.packages`.
    const task = this.extraInstallQueue.then(executeQueuedInstall, executeQueuedInstall).finally(() => {
      this.extraControllers.delete(controller);
    });
    this.extraInstallQueue = task.catch(() => {});
    this.extraPromises.add(task);
    try {
      return await task;
    } finally {
      this.extraPromises.delete(task);
    }
  }

  private async installPackagesIntoVenv(
    packages: readonly string[],
    source: PortableRuntimeSource,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal
  ): Promise<void> {
    const paths = this.getPaths();
    const indices = resolvePypiIndexUrls(source);
    await mkdir(paths.tmpDir, { recursive: true });
    const constraintsPath = join(paths.tmpDir, `core-constraints-${randomUUID().slice(0, 8)}.txt`);
    await writeFile(constraintsPath, buildPinnedCoreConstraintsText(), "utf8");
    let lastErr: Error | null = null;
    try {
      for (const indexUrl of indices) {
        if (signal.aborted) throw new DOMException("安装已取消", "AbortError");
        try {
          const safeIndex = assertSafeArchiveDownloadUrl(indexUrl);
          await this.runUv(
            paths.uvBinaryPath,
            [
              "pip",
              "install",
              "--python",
              paths.venvPythonPath,
              "--index-url",
              safeIndex,
              ...PORTABLE_PIP_HARDENING_FLAGS,
              "--constraint",
              constraintsPath,
              ...packages,
            ],
            env,
            signal
          );
          return;
        } catch (err) {
          if (signal.aborted) throw err;
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
      }
      throw new Error(`安装 Python 分析包失败：${lastErr?.message ?? "PyPI 源不可达"}`);
    } finally {
      await rm(constraintsPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  }

  cancel(): void {
    this.activeController?.abort();
    for (const c of this.extraControllers) c.abort();
  }

  async uninstall(): Promise<{ ok: boolean; freedBytes: number }> {
    this.cancel();
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
    if (this.extraPromises.size > 0) {
      await Promise.allSettled([...this.extraPromises]);
    }
    const paths = this.getPaths();
    const freedBytes = this.cachedInstalledBytes ?? (await getDirectorySizeBytes(paths.rootDir));
    await moveToSystemTrash(paths.rootDir);
    this.cachedInstalledBytes = null;
    this.progress = null;
    this.lastError = null;
    return { ok: true, freedBytes };
  }
}
