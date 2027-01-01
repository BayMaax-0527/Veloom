import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  buildCuratedWithRegistryEnrichment,
  CURATED_CLI_RECIPES,
  type DynamicCliAgentRecipe,
  detectProviders,
  fetchDynamicAcpRegistry,
  getCuratedCliRecipe,
  parseUvToolPackage,
  probeCliAuthStatus,
  readCachedAcpRegistry,
  stripAnsiAndControls,
} from "@veloom/acp-gateway";
import {
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedCliProviderId,
} from "@veloom/shared/BlockedProviders.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import type {
  CliCatalogItem,
  CliCatalogResponse,
  CliInstallEvent,
  CliInstallOption,
  CliInstallRequest,
  CliOverrideConfig,
  ProviderInfo,
} from "@veloom/shared/Types.js";
import { mergeProcessEnv } from "@veloom/shared/WinFsHelpers.js";
import { shell } from "electron";
import { syncProviderAfterLifecycleChange } from "./AcpProviderLaunchSync.js";
import { sanitizeExternalHttpUrl } from "./CrashGuardPolicy.js";
import { isolateCodex } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { buildCliSpawnEnv, electronFetch } from "./MainRuntimeEnv.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { isPrivateOrReservedIp } from "./PublicWebDns.js";
import {
  assertSafeArchiveDownloadUrl,
  atomicReplaceSymlink,
  safeExtractTarGzArchive,
  safeExtractZipArchive,
} from "./SafeArchiveExtract.js";
import { sanitizeRuntimeEnvVars } from "./SecurityRules.js";

const SAFE_CLI_PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_PACKAGE_ARG_RE = /^[a-zA-Z0-9@][a-zA-Z0-9@._/:+-]{0,213}$/;
const MAX_CLI_DOWNLOAD_REDIRECTS = 5;
const CLI_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_CLI_DOWNLOAD_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);
const BLOCKED_CLI_DOWNLOAD_SUFFIXES = [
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

export function assertSafeCliArchiveDownloadUrl(rawUrl: string): string {
  const validated = assertSafeArchiveDownloadUrl(rawUrl) || rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(validated);
  } catch {
    throw new Error(`无效的预编译包下载地址：${rawUrl.slice(0, 120)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`安全拦截：预编译包下载地址必须使用 HTTPS（${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：拒绝包含内嵌凭据的下载地址");
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  const stripped = host.replace(/^\[|\]$/g, "");
  if (!stripped) throw new Error("安全拦截：无效的下载主机");
  if (isIP(stripped) !== 0) {
    if (isPrivateOrReservedIp(stripped)) {
      throw new Error(`安全拦截：禁止从内网或保留地址下载预编译包（${stripped}）`);
    }
    return parsed.href;
  }
  if (
    BLOCKED_CLI_DOWNLOAD_HOSTS.has(stripped) ||
    !stripped.includes(".") ||
    BLOCKED_CLI_DOWNLOAD_SUFFIXES.some((suffix) => stripped.endsWith(suffix))
  ) {
    throw new Error(`安全拦截：禁止从本地或内部主机下载预编译包（${stripped}）`);
  }
  return parsed.href;
}

export function assertSafeCliPackageArg(pkg: string, label: string): string {
  if (label === "uvx") {
    const parsed = parseUvToolPackage(pkg);
    if (!parsed) throw new Error("非法的 uvx 包名或版本");
    return parsed.spec;
  }
  const trimmed = pkg.trim();
  if (!trimmed || trimmed.startsWith("-") || !SAFE_PACKAGE_ARG_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`非法的 ${label} 包名：${pkg}`);
  }
  return trimmed;
}

export function assertSafeCliProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  if (!SAFE_CLI_PROVIDER_ID_RE.test(trimmed)) {
    throw new Error(`非法的 CLI 代理标识：${providerId}`);
  }
  return trimmed;
}

interface RunningInstall {
  child?: ChildProcess;
  abortController: AbortController;
  canceled: boolean;
}

export class CliAgentInstaller {
  private readonly running = new Map<string, RunningInstall>();
  private cachedDynamicRecipes: DynamicCliAgentRecipe[] = [];

  constructor(
    private readonly rt: MainRuntime,
    private readonly onEvent: (event: CliInstallEvent) => void,
    private readonly fetchImpl: typeof fetch = electronFetch
  ) {}

  getDefaultCustomInstallDir(): string {
    return join(this.rt.dataDir, "cli-runtime");
  }

  getRegistryCachePath(): string {
    return join(this.rt.dataDir, "acp-registry-cache.json");
  }

  getSearchDirs(): string[] {
    const dirs: string[] = [];
    const customDir = this.rt.cachedPreferences.cliInstallDir?.trim();
    if (customDir) dirs.push(customDir);
    dirs.push(this.getDefaultCustomInstallDir());
    dirs.push(...managedConnectorSearchDirs(this.rt.dataDir));
    dirs.push(join(homedir(), ".local", "share", "veloom", "cli-agents"));
    dirs.push(...(this.rt.cachedPreferences.runtimeEnv?.extraPathDirs ?? []));
    return Array.from(new Set(dirs));
  }

  private getCliSpawnEnv(cliPath?: string | null) {
    const customVars = sanitizeRuntimeEnvVars(this.rt.cachedPreferences.runtimeEnv?.customVars);
    const baseEnv = Object.keys(customVars).length > 0 ? { ...process.env, ...customVars } : process.env;
    return buildCliSpawnEnv(cliPath, this.getSearchDirs(), undefined, { baseEnv });
  }

  async loadCachedDynamicRecipes(): Promise<DynamicCliAgentRecipe[]> {
    if (this.cachedDynamicRecipes.length > 0) return this.cachedDynamicRecipes;
    const cached = await readCachedAcpRegistry(this.getRegistryCachePath());
    if (cached?.agents?.length) {
      const preservedLegacyIds = new Set(Object.keys(this.rt.cachedPreferences.cliOverrides ?? {}));
      const { dynamicRecipes } = buildCuratedWithRegistryEnrichment(
        cached.agents,
        undefined,
        preservedLegacyIds
      );
      this.cachedDynamicRecipes = dynamicRecipes;
    }
    return this.cachedDynamicRecipes;
  }

  async getCatalog(forceRefresh = false): Promise<CliCatalogResponse> {
    const registry = await fetchDynamicAcpRegistry({
      cachePath: this.getRegistryCachePath(),
      forceRefresh,
      fetchImpl: this.fetchImpl,
    });
    const preservedLegacyIds = new Set(Object.keys(this.rt.cachedPreferences.cliOverrides ?? {}));
    const { curatedInstallExtras, curatedIconUrls, dynamicRecipes } = buildCuratedWithRegistryEnrichment(
      registry.agents,
      undefined,
      preservedLegacyIds
    );
    this.cachedDynamicRecipes = dynamicRecipes;

    const detected = (
      await detectProviders(this.rt.appRoot, this.rt.cachedPreferences.cliOverrides, {
        extraSearchDirs: this.getSearchDirs(),
        hiddenProviderIds: this.rt.cachedPreferences.hiddenCliProviders,
        dynamicRecipes,
        onlyInstalledOrAdded: false,
        includeAuthStatus: true,
        extraEnv: this.getCliSpawnEnv(null),
      })
    ).map((p) => isolateCodex(p, this.rt.appRoot, this.rt.cachedPreferences.codexSessionIsolation, true));
    const byId = new Map<string, ProviderInfo>(detected.map((p) => [p.id, p]));
    const items: CliCatalogItem[] = [];

    for (const recipe of CURATED_CLI_RECIPES) {
      const info = byId.get(recipe.id);
      const extraOptions = curatedInstallExtras.get(recipe.id) ?? [];
      const promoteRegistry =
        extraOptions.some((o) => o.defaultSelected) &&
        (recipe.id === "antigravity" || Boolean(recipe.preferRegistryDistribution));
      const installOptions = promoteRegistry
        ? [...extraOptions, ...recipe.installOptions.map((o) => ({ ...o, defaultSelected: false }))]
        : [...recipe.installOptions, ...extraOptions];
      items.push({
        id: recipe.id,
        label: recipe.label,
        vendor: recipe.vendor,
        description: recipe.description,
        source: "curated",
        protocol: recipe.protocol,
        version: info?.cliVersion ?? null,
        website: recipe.website,
        iconUrl: curatedIconUrls.get(recipe.id) ?? info?.iconUrl ?? null,
        repository: recipe.repository ?? null,
        installed: Boolean(info?.cliInstalled),
        ready: Boolean(info?.ready),
        hidden: Boolean(info?.hidden),
        cliPath: info?.cliPath ?? null,
        adapterAvailable: Boolean(info?.adapterAvailable),
        adapterPackage: recipe.adapterPackage ?? null,
        authStatus: info?.authStatus ?? "unknown",
        authDetail: info?.authDetail ?? null,
        installDir: info?.installDir ?? null,
        installOptions,
        loginHint: recipe.loginHint ?? null,
        loginSupported: true,
        interactiveLogin: Boolean(
          recipe.loginCommands?.length &&
            !recipe.loginCommands.some((c) => !c.interactive) &&
            !recipe.preferAcpAuthenticate
        ),
        launchArgs: recipe.launchArgs,
      });
    }

    for (const dyn of dynamicRecipes) {
      if (!byId.has(dyn.id)) continue;
      const info = byId.get(dyn.id);
      items.push({
        id: dyn.id,
        label: dyn.label,
        vendor: dyn.vendor,
        description: dyn.description,
        source: "acp_registry",
        protocol: dyn.protocol,
        version: info?.cliVersion ?? dyn.version,
        website: dyn.website,
        iconUrl: dyn.iconUrl ?? info?.iconUrl ?? null,
        repository: dyn.repository,
        installed: Boolean(info?.cliInstalled),
        ready: Boolean(info?.ready),
        hidden: Boolean(info?.hidden),
        cliPath: info?.cliPath ?? null,
        adapterAvailable: Boolean(info?.adapterAvailable),
        adapterPackage: null,
        authStatus: info?.authStatus ?? "unknown",
        authDetail: info?.authDetail ?? null,
        installDir: info?.installDir ?? null,
        installOptions: dyn.installOptions,
        loginHint: "安装后点击“登录授权”将自动通过 ACP 协议或官方 CLI 完成授权",
        loginSupported: true,
        launchArgs: dyn.launchArgs,
      });
    }

    return {
      items,
      registryStatus: registry.status,
      registryUpdatedAt: registry.updatedAt,
      registryAgentCount: registry.agents.length,
      defaultCustomInstallDir: this.getDefaultCustomInstallDir(),
      currentInstallDir: this.rt.cachedPreferences.cliInstallDir,
      error: registry.error,
    };
  }

  cancelInstall(providerId: string): { ok: boolean } {
    const active = this.running.get(providerId);
    if (!active) return { ok: false };
    active.canceled = true;
    active.abortController.abort();
    if (active.child && active.child.exitCode === null && active.child.signalCode === null) {
      const child = active.child;
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 600).unref();
      } catch {
        // ignore
      }
    }
    this.running.delete(providerId);
    this.onEvent({ providerId, phase: "canceled", message: "已取消安装" });
    return { ok: true };
  }

  disposeAll(): void {
    for (const id of [...this.running.keys()]) {
      this.cancelInstall(id);
    }
  }

  async installAdapter(
    providerId: string
  ): Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }> {
    if (isBlockedCliProviderId(providerId)) {
      return { ok: false, error: BLOCKED_CLAUDE_POLICY_REASON };
    }
    const recipe = getCuratedCliRecipe(providerId);
    if (!recipe?.adapterPackage) {
      return { ok: false, error: `引擎 ${providerId} 无需额外 ACP 适配器` };
    }
    if (this.running.has(providerId)) {
      return { ok: false, error: "该引擎正在安装中，请稍候" };
    }
    const controller = new AbortController();
    const entry: RunningInstall = { abortController: controller, canceled: false };
    this.running.set(providerId, entry);
    try {
      const targetDir = this.rt.cachedPreferences.cliInstallDir?.trim() || this.getDefaultCustomInstallDir();
      await mkdir(targetDir, { recursive: true });
      this.onEvent({
        providerId,
        phase: "adapter",
        message: `正在安装官方 ACP 适配器 ${recipe.adapterPackage}…`,
      });
      await this.runSpawned(
        providerId,
        entry,
        "npm",
        [
          "install",
          "--prefix",
          targetDir,
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          recipe.adapterPackage,
        ],
        this.getCliSpawnEnv(null)
      );
      return await this.finalizeInstalledProvider(providerId, {
        installDir: targetDir,
        addedByUser: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!entry.canceled) {
        this.onEvent({ providerId, phase: "error", error: msg });
      }
      return { ok: false, error: msg };
    } finally {
      if (this.running.get(providerId) === entry) {
        this.running.delete(providerId);
      }
    }
  }

  async installCli(
    req: CliInstallRequest
  ): Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }> {
    const providerId = req.providerId.trim();
    if (!providerId) return { ok: false, error: "未指定要安装的 CLI 引擎" };
    if (isBlockedCliProviderId(providerId)) {
      return { ok: false, error: BLOCKED_CLAUDE_POLICY_REASON };
    }
    if (this.running.has(providerId)) {
      return { ok: false, error: "该引擎正在安装中，请稍候" };
    }

    // Reserve synchronously BEFORE any await so concurrent install clicks cannot race
    const controller = new AbortController();
    const entry: RunningInstall = { abortController: controller, canceled: false };
    this.running.set(providerId, entry);

    try {
      const catalog = await this.getCatalog(false);
      if (entry.canceled) return { ok: false, error: "已取消安装" };
      const item = catalog.items.find((i) => i.id === providerId);
      if (!item) {
        return { ok: false, error: `目录中未找到 CLI 引擎：${providerId}` };
      }

      const option: CliInstallOption | undefined =
        (req.installOptionId ? item.installOptions.find((o) => o.id === req.installOptionId) : undefined) ||
        item.installOptions.find((o) => o.defaultSelected) ||
        item.installOptions[0];

      if (!option) {
        return { ok: false, error: `${item.label} 暂未提供自动化安装方式` };
      }

      if (option.kind === "manual") {
        const safeUrl = option.manualUrl ? sanitizeExternalHttpUrl(option.manualUrl) : null;
        if (safeUrl?.startsWith("https://")) {
          await shell.openExternal(safeUrl).catch(() => {});
        }
        return {
          ok: false,
          error: `已为您打开 ${item.label} 官方安装指引页面，请在完成后点击“刷新探测”`,
        };
      }

      const useCustomDir = req.scope === "custom" && option.supportsCustomDir;
      const customDir = useCustomDir
        ? req.customDir?.trim() ||
          this.rt.cachedPreferences.cliInstallDir?.trim() ||
          this.getDefaultCustomInstallDir()
        : null;

      if (useCustomDir && customDir && customDir !== this.rt.cachedPreferences.cliInstallDir) {
        const updatedPrefs = await this.rt.configStore.setAppPreferences({ cliInstallDir: customDir });
        this.rt.cachedPreferences = updatedPrefs;
      }

      const env = this.getCliSpawnEnv(null);
      const overridePatch: CliOverrideConfig = {
        addedByUser: true,
        label: item.label,
        vendor: item.vendor,
        protocol: item.protocol,
        catalogSource: item.source,
        website: item.website ?? undefined,
        iconUrl: item.iconUrl ?? undefined,
        description: item.description,
        launchArgs: item.source === "acp_registry" ? (option.binaryArgs ?? item.launchArgs) : item.launchArgs,
        ...(customDir ? { installDir: customDir } : {}),
      };
      if (item.source === "acp_registry" && option.kind !== "binary_archive" && option.binaryCmd) {
        overridePatch.binaryCmd = option.binaryCmd;
        // A previous managed archive stores absolute paths which otherwise win over the new package.
        const previous = this.rt.cachedPreferences.cliOverrides?.[providerId];
        if (
          previous?.catalogSource === "acp_registry" &&
          previous.installDir &&
          previous.cliPath &&
          previous.cliPath === previous.launchCommand &&
          basename(previous.cliPath) === previous.binaryCmd
        ) {
          const prevSubdir = join(previous.installDir, providerId);
          const resolvedPrevSubdir = await realpath(prevSubdir).catch(() => resolve(prevSubdir));
          if (
            isContainedPath(previous.cliPath, prevSubdir) ||
            isContainedPath(previous.cliPath, resolvedPrevSubdir)
          ) {
            overridePatch.cliPath = undefined;
            overridePatch.launchCommand = undefined;
            overridePatch.installDir = customDir ?? undefined;
          }
        }
      }

      this.onEvent({
        providerId,
        phase: "starting",
        message: customDir ? `准备安装 ${item.label} 至 ${customDir}…` : `准备全局安装 ${item.label}…`,
      });

      if (option.kind === "npm_global" || option.kind === "npm_dir") {
        const pkgs = [option.packageName, option.adapterPackage]
          .filter((p): p is string => Boolean(p?.trim()))
          .map((p) => assertSafeCliPackageArg(p, "npm"));
        if (pkgs.length === 0) throw new Error("缺少 npm 包名");
        if (customDir) {
          await mkdir(customDir, { recursive: true });
          this.onEvent({
            providerId,
            phase: "installing",
            message: `正在执行 npm install --prefix "${customDir}" ${pkgs.join(" ")}…`,
          });
          await this.runSpawned(
            providerId,
            entry,
            "npm",
            ["install", "--prefix", customDir, "--ignore-scripts", "--no-audit", "--no-fund", ...pkgs],
            env
          );
        } else {
          this.onEvent({
            providerId,
            phase: "installing",
            message: `正在全局执行 npm install -g ${pkgs.join(" ")}…`,
          });
          try {
            await this.runSpawned(
              providerId,
              entry,
              "npm",
              ["install", "-g", "--ignore-scripts", "--no-audit", "--no-fund", ...pkgs],
              env
            );
          } catch (npmErr) {
            const rawErr = npmErr instanceof Error ? npmErr.message : String(npmErr);
            if (/EACCES|permission denied/i.test(rawErr)) {
              throw new Error(
                "全局 npm 目录权限不足（EACCES）。请切换为“自定义安装目录”（如 Veloom 托管目录）后重试，或修复 npm 全局目录权限。"
              );
            }
            throw npmErr;
          }
        }
        overridePatch.npxPackage = option.packageName;
      } else if (option.kind === "brew") {
        const brewPkg = assertSafeCliPackageArg(option.packageName || providerId, "Homebrew");
        const brewArgs = option.commandPreview.includes("--cask")
          ? ["install", "--cask", brewPkg]
          : ["install", brewPkg];
        this.onEvent({
          providerId,
          phase: "installing",
          message: `正在执行 brew ${brewArgs.join(" ")}…`,
        });
        await this.runSpawned(providerId, entry, "brew", brewArgs, env);
        if (option.adapterPackage) {
          await this.installAdapterBestEffort(providerId, entry, option.adapterPackage, env, overridePatch);
        }
      } else if (option.kind === "script") {
        throw new Error(
          "出于供应链安全策略，已禁止直接通过 bash 管道执行未校验的远程安装脚本，请改用已校验的包管理器或手动安装。"
        );
      } else if (option.kind === "binary_archive") {
        if (
          !option.binaryArchiveUrl ||
          !option.binaryArchiveUrl.startsWith("https://") ||
          !option.binaryCmd
        ) {
          throw new Error("预编译二进制配置不完整");
        }
        const baseTargetDir = customDir ?? join(homedir(), ".local", "share", "veloom", "cli-agents");
        const installedBinPath = await this.installBinaryArchive(
          providerId,
          option,
          baseTargetDir,
          !customDir,
          controller.signal
        );
        const curated = getCuratedCliRecipe(providerId);
        const binName = basename(installedBinPath);
        const isAdapterOnly = Boolean(
          curated?.adapterPackage && binName !== curated.id && /acp/i.test(binName)
        );
        if (!isAdapterOnly) {
          overridePatch.cliPath = installedBinPath;
        }
        overridePatch.launchCommand = installedBinPath;
        overridePatch.installDir = await realpath(baseTargetDir).catch(() => baseTargetDir);
        overridePatch.binaryCmd = binName;
        if (option.binaryArgs?.length) {
          overridePatch.launchArgs = option.binaryArgs;
        }
      } else if (option.kind === "uvx") {
        if (!option.packageName) throw new Error("缺少 uvx 包名");
        const uvPkg = assertSafeCliPackageArg(option.packageName, "uvx");
        this.onEvent({
          providerId,
          phase: "installing",
          message: `正在执行 uv tool install ${uvPkg}…`,
        });
        await this.runSpawned(providerId, entry, "uv", ["tool", "install", uvPkg], env);
        overridePatch.uvxPackage = uvPkg;
      }

      if (entry.canceled) {
        return { ok: false, error: "已取消安装" };
      }

      return await this.finalizeInstalledProvider(providerId, overridePatch);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!entry.canceled) {
        this.onEvent({ providerId, phase: "error", error: msg });
      }
      return { ok: false, error: msg };
    } finally {
      if (this.running.get(providerId) === entry) {
        this.running.delete(providerId);
      }
    }
  }

  private async installAdapterBestEffort(
    providerId: string,
    entry: RunningInstall,
    adapterPackage: string,
    env: Record<string, string | undefined>,
    overridePatch: CliOverrideConfig
  ): Promise<void> {
    const safeAdapterPkg = assertSafeCliPackageArg(adapterPackage, "npm");
    this.onEvent({
      providerId,
      phase: "adapter",
      message: `正在补齐官方 ACP 适配器 ${safeAdapterPkg}…`,
    });
    try {
      await this.runSpawned(
        providerId,
        entry,
        "npm",
        ["install", "-g", "--ignore-scripts", "--no-audit", "--no-fund", safeAdapterPkg],
        env
      );
    } catch {
      const fallbackDir =
        this.rt.cachedPreferences.cliInstallDir?.trim() || this.getDefaultCustomInstallDir();
      await mkdir(fallbackDir, { recursive: true });
      await this.runSpawned(
        providerId,
        entry,
        "npm",
        ["install", "--prefix", fallbackDir, "--ignore-scripts", "--no-audit", "--no-fund", safeAdapterPkg],
        env
      );
      overridePatch.installDir = fallbackDir;
    }
  }

  private async fetchArchiveWithSafeRedirects(initialUrl: string, signal: AbortSignal): Promise<Response> {
    let currentUrl = assertSafeCliArchiveDownloadUrl(initialUrl);
    for (let hop = 0; hop <= MAX_CLI_DOWNLOAD_REDIRECTS; hop += 1) {
      const response = await this.fetchImpl(currentUrl, { redirect: "manual", signal });
      if (CLI_REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`预编译包重定向响应缺少 Location 头（HTTP ${response.status}）`);
        }
        if (hop === MAX_CLI_DOWNLOAD_REDIRECTS) {
          throw new Error("预编译包下载重定向次数过多，已中止安装");
        }
        currentUrl = assertSafeCliArchiveDownloadUrl(new URL(location, currentUrl).href);
        continue;
      }
      if (response.url) {
        assertSafeCliArchiveDownloadUrl(response.url);
      }
      return response;
    }
    throw new Error("预编译包下载重定向次数过多，已中止安装");
  }

  private async installBinaryArchive(
    providerId: string,
    option: CliInstallOption,
    baseTargetDir: string,
    linkIntoLocalBin: boolean,
    signal: AbortSignal
  ): Promise<string> {
    const safeProviderId = assertSafeCliProviderId(providerId);
    const expectedSha = option.binarySha256?.trim().toLowerCase() ?? "";
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error("预编译包缺少有效的 64 位 SHA-256 校验值，已拒绝安装以保障供应链安全");
    }

    const resolvedBase = resolve(baseTargetDir);
    const targetDir = resolve(resolvedBase, safeProviderId);
    if (!isContainedPath(targetDir, resolvedBase) || targetDir === resolvedBase) {
      throw new Error(`安装目标目录越界：${safeProviderId}`);
    }
    await mkdir(targetDir, { recursive: true });
    const realBase = await realpath(resolvedBase);
    const realTargetDir = await realpath(targetDir);
    if (!isContainedPath(realTargetDir, realBase) || realTargetDir === realBase) {
      throw new Error(`安装目标目录符号链接越界：${safeProviderId}`);
    }
    this.onEvent({
      providerId: safeProviderId,
      phase: "installing",
      message: `正在下载官方预编译包…`,
    });

    const safeArchiveUrl = assertSafeCliArchiveDownloadUrl(option.binaryArchiveUrl!);
    const response = await this.fetchArchiveWithSafeRedirects(safeArchiveUrl, signal);
    if (!response.ok) {
      throw new Error(`下载预编译包失败：HTTP ${response.status}`);
    }
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength < 64 || /^\s*<(?:!doctype|html)\b/i.test(buf.subarray(0, 64).toString("utf8"))) {
      throw new Error("下载的预编译包内容异常（非二进制归档）");
    }
    const actualSha = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(
        `SHA-256 校验失败（预期 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`
      );
    }
    this.onEvent({
      providerId: safeProviderId,
      phase: "installing",
      logChunk: `SHA-256 校验通过 (${actualSha.slice(0, 16)}…)\n`,
    });

    const urlPath = new URL(safeArchiveUrl).pathname.toLowerCase();
    const archiveExt = urlPath.endsWith(".zip")
      ? ".zip"
      : urlPath.endsWith(".tar.gz") || urlPath.endsWith(".tgz")
        ? ".tar.gz"
        : "";
    const archivePath = join(realTargetDir, `archive${archiveExt || ".bin"}`);
    await writeFile(archivePath, buf);

    this.onEvent({
      providerId: safeProviderId,
      phase: "installing",
      message: "正在解压并配置可执行文件…",
    });

    if (archiveExt === ".zip") {
      await safeExtractZipArchive(archivePath, realTargetDir, { preserveExecutableMode: true });
      await unlink(archivePath).catch(() => {}); // iron-rule-3-allow: atomic-temp
    } else if (archiveExt === ".tar.gz") {
      await safeExtractTarGzArchive(archivePath, realTargetDir, { mergeIntoDest: true });
      await unlink(archivePath).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }

    const cleanCmd = option.binaryCmd!.trim().replace(/^\.\//, "");
    if (
      !cleanCmd ||
      isAbsolute(cleanCmd) ||
      cleanCmd.startsWith("\\") ||
      /^[a-zA-Z]:/.test(cleanCmd) ||
      cleanCmd.split(/[/\\]/).some((seg) => seg === ".." || seg === "")
    ) {
      throw new Error(`非法的预编译可执行路径：${option.binaryCmd}`);
    }
    const directCandidate = resolve(realTargetDir, cleanCmd);
    if (!isContainedPath(directCandidate, realTargetDir)) {
      throw new Error(`预编译可执行路径越界：${option.binaryCmd}`);
    }
    let resolvedBin = (await this.isExistingFilePath(directCandidate))
      ? directCandidate
      : await this.findFileByName(realTargetDir, basename(cleanCmd));
    if (!resolvedBin) {
      if (!archiveExt) {
        resolvedBin = archivePath;
      } else {
        throw new Error(`解压后未找到可执行文件：${cleanCmd}`);
      }
    }
    const realResolvedBin = await realpath(resolvedBin);
    if (!isContainedPath(realResolvedBin, realTargetDir)) {
      throw new Error(`可执行文件符号链接越界：${option.binaryCmd}`);
    }
    const safeBinName = basename(realResolvedBin);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(safeBinName)) {
      throw new Error(`非法的预编译可执行文件名：${safeBinName}`);
    }
    await chmod(realResolvedBin, 0o755).catch(() => {});

    if (linkIntoLocalBin) {
      const localBinDir = join(homedir(), ".local", "bin");
      await mkdir(localBinDir, { recursive: true }).catch(() => {});
      const linkPath = join(localBinDir, safeBinName);
      if (process.platform === "win32") {
        await atomicReplaceSymlink(realResolvedBin, linkPath).catch(() => {});
      } else {
        await atomicReplaceSymlink(realResolvedBin, linkPath);
      }
    }

    return realResolvedBin;
  }

  private async isExistingFilePath(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile();
    } catch {
      return false;
    }
  }

  private async findFileByName(dir: string, targetName: string, depth = 0): Promise<string | null> {
    if (depth > 3) return null;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isFile() && e.name === targetName) return full;
        if (e.isDirectory()) {
          const found = await this.findFileByName(full, targetName, depth + 1);
          if (found) return found;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private async finalizeInstalledProvider(
    providerId: string,
    overridePatch: CliOverrideConfig
  ): Promise<{ ok: boolean; provider?: ProviderInfo; error?: string }> {
    this.onEvent({
      providerId,
      phase: "verifying",
      message: "正在验证安装结果与登录状态…",
    });

    const updatedPrefs = await this.rt.configStore.setHiddenCliProvider(providerId, false, overridePatch);
    this.rt.cachedPreferences = updatedPrefs;
    this.rt.providerConfigCache.delete(providerId);

    const dynamicRecipes = await this.loadCachedDynamicRecipes();
    const detected = (
      await detectProviders(this.rt.appRoot, this.rt.cachedPreferences.cliOverrides, {
        extraSearchDirs: this.getSearchDirs(),
        hiddenProviderIds: this.rt.cachedPreferences.hiddenCliProviders,
        dynamicRecipes,
        onlyInstalledOrAdded: false,
        includeAuthStatus: false,
        extraEnv: this.getCliSpawnEnv(null),
      })
    ).map((p) => isolateCodex(p, this.rt.appRoot, this.rt.cachedPreferences.codexSessionIsolation, true));
    const provider = detected.find((p) => p.id === providerId);
    if (!provider || !provider.cliInstalled) {
      const msg = "安装命令已结束，但暂未探测到可执行文件，请检查 PATH 或手动指定 CLI 路径";
      this.onEvent({ providerId, phase: "error", error: msg });
      return { ok: false, provider, error: msg };
    }

    const auth = await probeCliAuthStatus(provider, this.getCliSpawnEnv(provider.cliPath), true);
    provider.authStatus = auth.authStatus;
    provider.authDetail = auth.detail;

    syncProviderAfterLifecycleChange(this.rt, providerId);

    this.onEvent({
      providerId,
      phase: "done",
      message: `${provider.label} 安装完成`,
      provider,
    });
    return { ok: true, provider };
  }

  private runSpawned(
    providerId: string,
    entry: RunningInstall,
    command: string,
    args: string[],
    env: Record<string, string | undefined>,
    stdinText?: string
  ): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      try {
        assertAllowedCliProvider({ providerId, command, args });
      } catch (err) {
        rejectPromise(err);
        return;
      }
      const childEnv = mergeProcessEnv(process.env, env);
      const winCmdBatch =
        process.platform === "win32" &&
        (/\.(?:cmd|bat)$/i.test(command) || /^(?:npm|npx|pnpm|yarn)$/i.test(command));
      const winMetaRe = /[\r\n\0&|<>^%!"]/;
      if (winCmdBatch && (winMetaRe.test(command) || args.some((arg) => winMetaRe.test(arg)))) {
        rejectPromise(new Error(`不安全的 Windows 批处理参数，已拒绝启动 ${command}`));
        return;
      }
      const spawnCmd = winCmdBatch
        ? childEnv.ComSpec || childEnv.COMSPEC || process.env.ComSpec || "cmd.exe"
        : command;
      const spawnArgs = winCmdBatch ? ["/d", "/c", command, ...args] : args;
      const child = spawn(spawnCmd, spawnArgs, {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      entry.child = child;
      let tailLog = "";

      const emitChunk = (buf: Buffer | string) => {
        const text = stripAnsiAndControls(String(buf));
        if (!text) return;
        tailLog = (tailLog + text).slice(-2400);
        this.onEvent({ providerId, phase: "installing", logChunk: text });
      };

      child.stdout?.on("data", emitChunk);
      child.stderr?.on("data", emitChunk);
      child.stdin?.on("error", () => {});

      if (stdinText !== undefined) {
        child.stdin?.write(stdinText);
      }
      child.stdin?.end();

      child.on("error", (err) => {
        rejectPromise(new Error(`无法启动 ${command}：${err.message}`));
      });
      child.once("close", (code, signal) => {
        if (entry.canceled) {
          rejectPromise(new Error("已取消安装"));
          return;
        }
        if (code === 0) {
          resolvePromise();
        } else {
          const reason = tailLog.trim().split(/\r?\n/).slice(-3).join(" | ");
          rejectPromise(new Error(reason || `${command} 退出异常 (${signal ?? code})`));
        }
      });
    });
  }
}
