import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { toUnpackedAsarPath } from "@veloom/shared/AsarPath.js";
import {
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedApiBaseUrl,
  isBlockedCliCommand,
  isBlockedCliProviderId,
} from "@veloom/shared/BlockedProviders.js";
import type {
  AcpProviderId,
  CliAuthStatusResult,
  CliOverrideConfig,
  CliTestResult,
  OfficialCliMetricItem,
  OfficialCliUsageProbe,
  ProviderInfo,
} from "@veloom/shared";
import {
  CURATED_CLI_RECIPES,
  RETIRED_ACP_REGISTRY_IDS,
  type AppBundleBinPaths,
  type DynamicCliAgentRecipe,
  stripAnsiAndControls,
} from "./CliAgentCatalog.js";
import { registryLaunchArgs } from "./CliPackage.js";
import {
  deduplicateProvidersByRealpath,
  resolveBestExecutable,
  runCliAuthStatusProbe,
} from "./CliExecutableDiscovery.js";

const execFileAsync = promisify(execFile);

const AUTH_STATUS_CACHE_TTL_MS = 60_000;
const authStatusCache = new Map<string, { result: CliAuthStatusResult; expiresAt: number }>();
const runtimeForcedNeedsLogin = new Map<string, { detail: string | null; expiresAt: number }>();

export function invalidateCliAuthCache(providerId?: string): void {
  if (providerId) {
    runtimeForcedNeedsLogin.delete(providerId);
    const prefix = `${providerId}::`;
    for (const key of authStatusCache.keys()) {
      if (key.startsWith(prefix)) authStatusCache.delete(key);
    }
  } else {
    runtimeForcedNeedsLogin.clear();
    authStatusCache.clear();
  }
}

export function markCliAuthNeedsLogin(providerId: string, detail?: string | null): void {
  const cleanDetail = detail?.trim().slice(0, 240) || "尚未完成登录授权";
  const expiresAt = Date.now() + AUTH_STATUS_CACHE_TTL_MS;
  runtimeForcedNeedsLogin.set(providerId, { detail: cleanDetail, expiresAt });
  const checkedAt = new Date().toISOString();
  const prefix = `${providerId}::`;
  for (const key of authStatusCache.keys()) {
    if (key.startsWith(prefix)) {
      authStatusCache.set(key, {
        result: { providerId, authStatus: "needs_login", detail: cleanDetail, checkedAt },
        expiresAt,
      });
    }
  }
}

export interface ProviderDef {
  id: AcpProviderId;
  label: string;
  vendor: string;
  description?: string;
  website?: string;
  iconUrl?: string;
  catalogSource: "curated" | "acp_registry";
  protocol: "acp-native" | "acp-adapter";
  command: string;
  fallbackCommand?: string;
  args: string[];
  probeCommand: string;
  versionArgs: string[];
  adapterPackage?: string;
  appBundleBinPaths?: AppBundleBinPaths;
  loginSupported?: boolean;
  interactiveLogin?: boolean;
}

export interface DetectProvidersOptions {
  extraSearchDirs?: string[];
  hiddenProviderIds?: string[];
  dynamicRecipes?: DynamicCliAgentRecipe[];
  onlyInstalledOrAdded?: boolean;
  includeAuthStatus?: boolean;
  extraEnv?: Record<string, string | undefined>;
}

export function expandSearchBinDirs(extraSearchDirs: string[] = []): string[] {
  const dirs: string[] = [];
  for (const raw of extraSearchDirs) {
    const clean = raw?.trim();
    if (!clean) continue;
    dirs.push(join(clean, "node_modules", ".bin"));
    dirs.push(join(clean, "bin"));
    dirs.push(clean);
  }
  const home = homedir();
  dirs.push(
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".cargo", "bin"),
    join(home, "bin")
  );
  return Array.from(new Set(dirs));
}

export function buildCliEnv(
  extraPathDirs?: string | string[] | null,
  extraEnv?: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  const pathKey =
    process.platform === "win32"
      ? (Object.keys(base).find((k) => k.toLowerCase() === "path") ?? "Path")
      : "PATH";
  const extraList = (
    Array.isArray(extraPathDirs) ? extraPathDirs : extraPathDirs ? [extraPathDirs] : []
  ).filter((d) => Boolean(d?.trim()) && isAbsolute(d.trim()));
  const existingPath = base[pathKey] ?? base.PATH ?? "";
  const pathParts = [
    ...extraList,
    ...(existingPath ? existingPath.split(delimiter) : []),
    ...expandSearchBinDirs([]),
  ].filter(Boolean);
  const joinedPath = Array.from(new Set(pathParts)).join(delimiter);
  base[pathKey] = joinedPath;
  if (pathKey !== "PATH") {
    delete base.PATH;
  }
  if (!base.TERM || base.TERM === "dumb") {
    base.TERM = "xterm-256color";
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete base[k];
      else base[k] = v;
    }
  }
  return base;
}

function stripAnsiAndSpinner(raw: string): string {
  const noAnsi = stripAnsiAndControls(raw);
  return noAnsi
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1] ?? "";
    })
    .join("\n");
}

const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

async function runCliSafe(
  executable: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
  try {
    const winCmdBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable);
    if (winCmdBatch && (WIN_CMD_META_RE.test(executable) || args.some((arg) => WIN_CMD_META_RE.test(arg)))) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        error: "unsafe Windows batch argument",
      };
    }
    const cmd = winCmdBatch ? env.ComSpec || env.COMSPEC || process.env.ComSpec || "cmd.exe" : executable;
    const cmdArgs = winCmdBatch ? ["/d", "/c", executable, ...args] : args;
    const { stdout, stderr } = await execFileAsync(cmd, cmdArgs, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
      windowsHide: true,
    });
    return { ok: true, exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      ok: false,
      exitCode: typeof e.code === "number" ? e.code : null,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      error: e.message ? String(e.message) : String(err),
    };
  }
}

async function checkExecutableRegularFile(targetPath: string): Promise<string | null> {
  const candidates: string[] = [];
  if (process.platform === "win32" && !/\.[A-Za-z0-9]{1,8}$/.test(targetPath)) {
    const pathext = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    for (const ext of pathext) candidates.push(`${targetPath}${ext}`, `${targetPath}${ext.toLowerCase()}`);
  }
  candidates.push(targetPath);
  for (const raw of candidates) {
    const candidate = toUnpackedAsarPath(raw);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      if (process.platform !== "win32") await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function resolveExecutable(
  command: string,
  env?: NodeJS.ProcessEnv,
  extraDirs: string[] = []
): Promise<string | null> {
  const clean = command.trim();
  if (!clean) return null;
  if (clean.includes("/") || clean.includes("\\")) {
    return checkExecutableRegularFile(clean);
  }

  const probeEnv = env ?? buildCliEnv(extraDirs);
  const pathVal =
    probeEnv.PATH ??
    (process.platform === "win32"
      ? (Object.entries(probeEnv).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "")
      : "");
  const pathDirs = pathVal
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => Boolean(d) && isAbsolute(d));
  const safeExtraDirs = extraDirs.map((d) => d?.trim() ?? "").filter((d) => Boolean(d) && isAbsolute(d));
  const candidateDirs = Array.from(new Set([...pathDirs, ...safeExtraDirs, ...expandSearchBinDirs([])]));

  for (const dir of candidateDirs) {
    const found = await checkExecutableRegularFile(join(dir, clean));
    if (found) return found;
  }
  return null;
}

async function readVersion(
  executable: string,
  versionArgs: string[] = ["--version"],
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const res = await runCliSafe(executable, versionArgs, 5000, env ?? buildCliEnv());
  const cleaned = stripAnsiAndSpinner(res.stdout || res.stderr).trim();
  const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim().length > 0);
  return firstLine?.trim().slice(0, 80) || "unknown";
}

export function getProviderDefinitions(
  appRoot?: string,
  cliOverrides?: Record<string, CliOverrideConfig>,
  dynamicRecipes?: DynamicCliAgentRecipe[]
): ProviderDef[] {
  const root = appRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const defs: ProviderDef[] = [];
  const seen = new Set<string>();

  for (const recipe of CURATED_CLI_RECIPES) {
    const bin =
      recipe.adapterBin && process.platform === "win32" ? `${recipe.adapterBin}.cmd` : recipe.adapterBin;
    const localAdapter = bin ? toUnpackedAsarPath(join(root, "node_modules", ".bin", bin)) : null;
    defs.push({
      id: recipe.id,
      label: recipe.label,
      vendor: recipe.vendor,
      description: recipe.description,
      website: recipe.website,
      catalogSource: "curated",
      protocol: recipe.protocol,
      command: localAdapter ?? recipe.launchCommand,
      fallbackCommand: localAdapter ? recipe.launchCommand : undefined,
      args: [...recipe.launchArgs],
      probeCommand: recipe.probeCommand,
      versionArgs: [...recipe.versionArgs],
      adapterPackage: recipe.adapterPackage,
      appBundleBinPaths: recipe.appBundleBinPaths,
      loginSupported: true,
      interactiveLogin: Boolean(
        recipe.loginCommands?.length &&
          !recipe.loginCommands.some((c) => !c.interactive) &&
          !recipe.preferAcpAuthenticate
      ),
    });
    seen.add(recipe.id);
  }

  if (Array.isArray(dynamicRecipes)) {
    for (const dyn of dynamicRecipes) {
      if (!dyn?.id || seen.has(dyn.id)) continue;
      if (
        RETIRED_ACP_REGISTRY_IDS.has(dyn.id.toLowerCase()) ||
        isBlockedCliProviderId(dyn.id) ||
        isBlockedCliProviderId(dyn.label) ||
        isBlockedApiBaseUrl(dyn.website) ||
        isBlockedApiBaseUrl(dyn.repository) ||
        isBlockedCliCommand(dyn.launchCommand, dyn.launchArgs) ||
        isBlockedCliCommand(dyn.probeCommand)
      ) {
        continue;
      }
      const override = cliOverrides?.[dyn.id];
      const command = override?.launchCommand || override?.binaryCmd || dyn.launchCommand;
      const args = registryLaunchArgs(dyn.id, override?.launchArgs ?? dyn.launchArgs);
      const probeCommand = override?.binaryCmd || dyn.probeCommand;
      if (isBlockedCliCommand(command, args) || isBlockedCliCommand(probeCommand)) continue;
      defs.push({
        id: dyn.id,
        label: override?.label || dyn.label,
        vendor: override?.vendor || dyn.vendor,
        description: override?.description || dyn.description,
        website: override?.website || dyn.website || undefined,
        iconUrl: override?.iconUrl || dyn.iconUrl || undefined,
        catalogSource: "acp_registry",
        protocol: dyn.protocol,
        command,
        fallbackCommand: dyn.probeCommand !== dyn.launchCommand ? dyn.probeCommand : undefined,
        args,
        probeCommand,
        versionArgs: ["--version"],
        loginSupported: true,
      });
      seen.add(dyn.id);
    }
  }

  if (cliOverrides && typeof cliOverrides === "object") {
    for (const [id, ov] of Object.entries(cliOverrides)) {
      if (
        !id ||
        seen.has(id) ||
        !ov ||
        RETIRED_ACP_REGISTRY_IDS.has(id.toLowerCase()) ||
        isBlockedCliProviderId(id) ||
        isBlockedCliProviderId(ov.label) ||
        isBlockedApiBaseUrl(ov.website)
      ) {
        continue;
      }
      if (!ov.cliPath && !ov.launchCommand && !ov.addedByUser) continue;
      const probeCmd = ov.cliPath || ov.binaryCmd || ov.launchCommand || id;
      const launchCmd = ov.launchCommand || probeCmd;
      const launchArgs =
        ov.catalogSource === "acp_registry" ? registryLaunchArgs(id, ov.launchArgs) : (ov.launchArgs ?? []);
      if (isBlockedCliCommand(probeCmd, launchArgs) || isBlockedCliCommand(launchCmd, launchArgs)) {
        continue;
      }
      defs.push({
        id,
        label: ov.label || id,
        vendor: ov.vendor || "ACP Agent",
        description: ov.description,
        website: ov.website,
        iconUrl: ov.iconUrl,
        catalogSource: ov.catalogSource || "acp_registry",
        protocol: ov.protocol || "acp-native",
        command: launchCmd,
        fallbackCommand: ov.binaryCmd || undefined,
        args: launchArgs,
        probeCommand: probeCmd,
        versionArgs: ["--version"],
        loginSupported: true,
      });
      seen.add(id);
    }
  }

  return defs;
}

export async function probeCliAuthStatus(
  provider: Pick<ProviderInfo, "id" | "cliPath" | "cliInstalled">,
  extraEnv?: Record<string, string | undefined>,
  forceRefresh = false
): Promise<CliAuthStatusResult> {
  const checkedAt = new Date().toISOString();
  if (isBlockedCliProviderId(provider.id) || isBlockedCliCommand(provider.cliPath)) {
    return {
      providerId: provider.id,
      authStatus: "unknown",
      detail: BLOCKED_CLAUDE_POLICY_REASON,
      checkedAt,
    };
  }
  if (!provider.cliInstalled || !provider.cliPath) {
    return { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt };
  }
  if (forceRefresh) {
    runtimeForcedNeedsLogin.delete(provider.id);
  } else {
    const forced = runtimeForcedNeedsLogin.get(provider.id);
    if (forced && forced.expiresAt > Date.now()) {
      return { providerId: provider.id, authStatus: "needs_login", detail: forced.detail, checkedAt };
    }
  }
  const cacheKey = `${provider.id}::${provider.cliPath}`;
  if (!forceRefresh) {
    const cached = authStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
  }
  const env = buildCliEnv(dirname(provider.cliPath), extraEnv);
  const { result, cacheable } = await runCliAuthStatusProbe({
    provider,
    env,
    forceRefresh,
    checkedAt,
    runCliSafe,
    stripAnsiAndSpinner,
  });
  if (cacheable) {
    authStatusCache.set(cacheKey, { result, expiresAt: Date.now() + AUTH_STATUS_CACHE_TTL_MS });
  }
  return result;
}

export async function detectProviders(
  appRoot?: string,
  cliOverrides?: Record<string, CliOverrideConfig>,
  options: DetectProvidersOptions = {}
): Promise<ProviderInfo[]> {
  const defs = getProviderDefinitions(appRoot, cliOverrides, options.dynamicRecipes);
  const hiddenSet = new Set(options.hiddenProviderIds ?? []);
  const globalExtraBins = expandSearchBinDirs(options.extraSearchDirs ?? []);
  const baseEnv = buildCliEnv(globalExtraBins, options.extraEnv);

  const detected = await Promise.all(
    defs.map(async (def): Promise<ProviderInfo> => {
      const ov = cliOverrides?.[def.id];
      const perExtraDirs: string[] = [];
      if (ov?.installDir) {
        perExtraDirs.push(
          join(ov.installDir, "node_modules", ".bin"),
          join(ov.installDir, "bin"),
          join(ov.installDir, def.id),
          ov.installDir
        );
      }
      if (options.extraSearchDirs) {
        for (const baseDir of options.extraSearchDirs) {
          perExtraDirs.push(join(baseDir, def.id));
        }
      }
      const searchDirs = Array.from(new Set([...perExtraDirs, ...globalExtraBins]));
      const env = perExtraDirs.length > 0 ? buildCliEnv(searchDirs, options.extraEnv) : baseEnv;

      const overridePath = ov?.cliPath?.trim() || null;
      const defaultBinDirs = expandSearchBinDirs([]);
      let cliPath: string | null = null;
      let cliVersion: string | null = null;
      if (overridePath) {
        cliPath = await resolveExecutable(overridePath, env, searchDirs);
        cliVersion = cliPath ? await readVersion(cliPath, def.versionArgs, env) : null;
      } else {
        const best = await resolveBestExecutable({
          command: def.probeCommand,
          versionArgs: def.versionArgs,
          env,
          extraDirs: searchDirs,
          defaultBinDirs,
          appBundleBinPaths: def.appBundleBinPaths,
          checkExecutable: checkExecutableRegularFile,
          readVersion,
        });
        cliPath = best.path;
        cliVersion = best.version;
      }

      let launchPath: string | null = null;
      if (def.protocol === "acp-native") {
        if (overridePath) {
          launchPath = cliPath;
        } else if (ov?.launchCommand) {
          launchPath = await resolveExecutable(ov.launchCommand, env, searchDirs);
        } else if (def.command === def.probeCommand && cliPath) {
          // Always launch the exact winning binary selected during probe (e.g. Desktop App v2 over stale PATH v1).
          launchPath = cliPath;
        } else {
          launchPath =
            (await resolveExecutable(def.command, env, searchDirs)) ||
            (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand, env, searchDirs) : null) ||
            cliPath;
        }
      } else {
        // Adapter-based ACP provider: look in custom install dirs, veloom cli-runtime, appRoot node_modules, and global PATH
        launchPath =
          (ov?.launchCommand ? await resolveExecutable(ov.launchCommand, env, searchDirs) : null) ||
          (await resolveExecutable(def.command, env, searchDirs)) ||
          (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand, env, searchDirs) : null);
      }

      const resolvedCliPath = cliPath ? await realpath(cliPath).catch(() => cliPath) : null;
      const resolvedLaunchPath = launchPath ? await realpath(launchPath).catch(() => launchPath) : null;
      const effectiveArgs = def.catalogSource === "curated" ? (ov?.launchArgs ?? def.args) : def.args;
      if (
        (cliPath && isBlockedCliCommand(cliPath, effectiveArgs, resolvedCliPath)) ||
        (launchPath && isBlockedCliCommand(launchPath, effectiveArgs, resolvedLaunchPath))
      ) {
        cliPath = null;
        cliVersion = null;
        launchPath = null;
      }

      const hidden = hiddenSet.has(def.id);
      const managedByVeloom = Boolean(ov?.installDir || ov?.addedByUser);

      const info: ProviderInfo = {
        id: def.id,
        label: def.label,
        vendor: def.vendor,
        protocol: def.protocol,
        kind: "acp",
        cliInstalled: Boolean(cliPath),
        cliPath,
        cliVersion,
        adapterAvailable: Boolean(launchPath),
        launchCommand: launchPath,
        launchArgs: effectiveArgs,
        ready: Boolean(cliPath && launchPath),
        hidden,
        managedByVeloom,
        installDir: ov?.installDir ?? null,
        catalogSource: def.catalogSource,
        website: def.website ?? null,
        iconUrl: def.iconUrl ?? null,
        description: def.description ?? null,
        adapterPackage: def.adapterPackage ?? null,
        canAutoInstallAdapter: Boolean(def.adapterPackage && cliPath && !launchPath),
        loginSupported: def.loginSupported !== false,
        interactiveLogin: Boolean(def.interactiveLogin),
      };

      if (options.includeAuthStatus && info.cliInstalled && !hidden) {
        const auth = await probeCliAuthStatus(info, options.extraEnv);
        info.authStatus = auth.authStatus;
        info.authDetail = auth.detail;
        if (auth.authStatus === "needs_login") {
          info.ready = false;
        }
      }

      return info;
    })
  );

  const deduped = await deduplicateProvidersByRealpath(detected, cliOverrides);

  if (options.onlyInstalledOrAdded) {
    return deduped.filter((p) => p.cliInstalled || Boolean(cliOverrides?.[p.id]?.addedByUser));
  }
  return deduped;
}

export async function testSingleCliProvider(
  providerId: AcpProviderId,
  appRoot?: string,
  customPath?: string | null,
  extraEnv?: Record<string, string | undefined>,
  options: {
    cliOverrides?: Record<string, CliOverrideConfig>;
    extraSearchDirs?: string[];
    dynamicRecipes?: DynamicCliAgentRecipe[];
  } = {}
): Promise<CliTestResult> {
  const started = Date.now();
  const trimmedCustom = customPath?.trim() || null;
  const resolvedCustom = trimmedCustom ? await realpath(trimmedCustom).catch(() => trimmedCustom) : null;
  if (isBlockedCliProviderId(providerId) || isBlockedCliCommand(trimmedCustom, [], resolvedCustom)) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: BLOCKED_CLAUDE_POLICY_REASON,
    };
  }
  const def = getProviderDefinitions(appRoot, options.cliOverrides, options.dynamicRecipes).find(
    (d) => d.id === providerId
  );
  if (!def) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: `未知的 CLI 引擎：${providerId}`,
    };
  }
  const searchDirs = expandSearchBinDirs([
    ...(trimmedCustom?.includes("/") || trimmedCustom?.includes("\\") ? [dirname(trimmedCustom)] : []),
    ...(options.cliOverrides?.[providerId]?.installDir ? [options.cliOverrides[providerId].installDir!] : []),
    ...(options.extraSearchDirs ?? []),
  ]);
  const env = buildCliEnv(searchDirs, extraEnv);
  let cliPath: string | null = null;
  if (trimmedCustom) {
    cliPath = await resolveExecutable(trimmedCustom, env, searchDirs);
  } else {
    const best = await resolveBestExecutable({
      command: def.probeCommand,
      versionArgs: def.versionArgs,
      env,
      extraDirs: searchDirs,
      defaultBinDirs: expandSearchBinDirs([]),
      appBundleBinPaths: def.appBundleBinPaths,
      checkExecutable: checkExecutableRegularFile,
      readVersion,
    });
    cliPath = best.path;
  }
  if (!cliPath) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: trimmedCustom
        ? `指定路径不存在或不可执行：${trimmedCustom}`
        : `未在系统 PATH、应用内置路径或自定义目录中检测到 ${def.probeCommand}`,
    };
  }
  const resolvedCliPath = await realpath(cliPath).catch(() => cliPath);
  if (isBlockedCliCommand(cliPath, def.args, resolvedCliPath)) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: BLOCKED_CLAUDE_POLICY_REASON,
    };
  }
  const launchCommand =
    def.protocol === "acp-native" && (trimmedCustom || def.command === def.probeCommand)
      ? cliPath
      : (await resolveExecutable(def.command, env, searchDirs)) ||
        (def.fallbackCommand ? await resolveExecutable(def.fallbackCommand, env, searchDirs) : null) ||
        (def.protocol === "acp-native" ? cliPath : null);
  const resolvedLaunchPath = launchCommand ? await realpath(launchCommand).catch(() => launchCommand) : null;
  if (launchCommand && isBlockedCliCommand(launchCommand, def.args, resolvedLaunchPath)) {
    return {
      ok: false,
      providerId,
      cliPath: null,
      launchCommand: null,
      version: null,
      latencyMs: Date.now() - started,
      error: BLOCKED_CLAUDE_POLICY_REASON,
    };
  }

  const verRes = await runCliSafe(cliPath, def.versionArgs, 6000, env);
  const cleaned = stripAnsiAndSpinner(verRes.stdout || verRes.stderr).trim();
  const version =
    cleaned
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim()
      .slice(0, 80) || null;

  if (!verRes.ok && !version) {
    return {
      ok: false,
      providerId,
      cliPath,
      launchCommand,
      version: null,
      latencyMs: Date.now() - started,
      error: verRes.error || `执行 ${cliPath} ${def.versionArgs.join(" ")} 失败`,
    };
  }
  if (!launchCommand) {
    return {
      ok: false,
      providerId,
      cliPath,
      launchCommand: null,
      version,
      latencyMs: Date.now() - started,
      error: `已检测到 CLI (${version ?? cliPath})，但缺少 ACP 适配启动器 (${def.adapterPackage ?? def.command})`,
    };
  }
  return {
    ok: true,
    providerId,
    cliPath,
    launchCommand,
    version,
    latencyMs: Date.now() - started,
  };
}

/**
 * Strictly compliant CLI usage & status probe.
 * Executes ONLY documented official CLI subcommands (`--version`, `agy models`,
 * `agy conversations list --limit 0`, `codex login status`, `codex doctor --json --summary`).
 * Never inspects auth tokens, never proxies traffic, and never calls private endpoints.
 */
export async function probeOfficialCliUsage(
  appRoot?: string,
  cliOverrides?: Record<string, CliOverrideConfig>,
  extraEnv?: Record<string, string | undefined>,
  options: DetectProvidersOptions = {}
): Promise<OfficialCliUsageProbe[]> {
  const providers = await detectProviders(appRoot, cliOverrides, {
    ...options,
    onlyInstalledOrAdded: true,
    extraEnv,
  });

  return Promise.all(
    providers
      .filter((p) => !p.hidden)
      .map(async (provider): Promise<OfficialCliUsageProbe> => {
        const started = Date.now();
        const probedAt = new Date().toISOString();
        const providerId = provider.id as AcpProviderId;
        const base: OfficialCliUsageProbe = {
          providerId,
          label: provider.label,
          vendor: provider.vendor,
          installed: provider.cliInstalled,
          ready: provider.ready,
          cliPath: provider.cliPath,
          version: provider.cliVersion,
          latencyMs: 0,
          authStatus: null,
          modelsCount: null,
          availableModels: [],
          savedConversations: null,
          diskUsage: null,
          healthStatus: "unknown",
          healthSummary: null,
          metrics: [],
          commandsExecuted: [],
          probedAt,
        };

        if (!provider.cliInstalled || !provider.cliPath) {
          base.latencyMs = Date.now() - started;
          base.healthSummary = "本机未安装该官方 CLI";
          return base;
        }

        const cliPath = provider.cliPath;
        const env = buildCliEnv(dirname(cliPath), extraEnv);

        if (providerId === "antigravity") {
          base.commandsExecuted = ["agy --version", "agy conversations list --limit 0", "agy models"];
          const [convRes, modelsRes] = await Promise.all([
            runCliSafe(cliPath, ["conversations", "list", "--limit", "0"], 8000, env),
            runCliSafe(cliPath, ["models"], 10000, env),
          ]);

          const convText = stripAnsiAndSpinner(convRes.stdout || convRes.stderr);
          const convMatch = /Saved conversations:\s*(\d+)\s*\(total\s*([^)]+)\)/i.exec(convText);
          if (convMatch) {
            base.savedConversations = Number(convMatch[1]);
            base.diskUsage = convMatch[2].trim();
          }

          const modelsText = stripAnsiAndSpinner(modelsRes.stdout || "");
          const modelLines = modelsText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => /^[a-z0-9][a-z0-9._-]{2,}\s+\S/i.test(l) && !/^Fetching/i.test(l));
          const modelIds = modelLines.map((l) => l.split(/\s+/)[0]).filter(Boolean);
          if (modelIds.length > 0) {
            base.availableModels = modelIds;
            base.modelsCount = modelIds.length;
            base.authStatus = `已就绪 · 可用 ${modelIds.length} 个官方模型`;
            base.healthStatus = "ok";
            base.healthSummary = "官方 CLI 正常响应";
          } else if (convRes.ok) {
            base.authStatus = "CLI 已就绪（模型列表未返回）";
            base.healthStatus = "warn";
            base.healthSummary = "本地会话查询正常，模型列表拉取超时或未登录";
          } else {
            base.healthStatus = "warn";
            base.healthSummary = convRes.error || modelsRes.error || "部分官方 CLI 命令未返回数据";
          }

          const metrics: OfficialCliMetricItem[] = [];
          if (base.version) metrics.push({ label: "CLI 版本", value: base.version });
          if (base.savedConversations !== null) {
            metrics.push({ label: "CLI 本地会话", value: `${base.savedConversations} 个` });
          }
          if (base.diskUsage) {
            metrics.push({ label: "本地会话存储", value: base.diskUsage });
          }
          if (base.modelsCount !== null) {
            metrics.push({ label: "官方可用模型", value: `${base.modelsCount} 个` });
          }
          base.metrics = metrics;
          base.latencyMs = Date.now() - started;
          return base;
        }

        if (providerId === "codex") {
          base.commandsExecuted = ["codex --version", "codex login status", "codex doctor --json --summary"];
          const [loginRes, doctorRes] = await Promise.all([
            runCliSafe(cliPath, ["login", "status"], 6000, env),
            runCliSafe(cliPath, ["doctor", "--json", "--summary"], 12000, env),
          ]);

          const loginLine = stripAnsiAndSpinner(loginRes.stdout || loginRes.stderr)
            .trim()
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0);
          if (loginLine) {
            base.authStatus = loginLine.trim();
          }

          const metrics: OfficialCliMetricItem[] = [];
          if (base.version) metrics.push({ label: "CLI 版本", value: base.version });
          if (base.authStatus) metrics.push({ label: "登录状态", value: base.authStatus });

          const rawJson = (doctorRes.stdout || "").trim();
          const jsonStart = rawJson.indexOf("{");
          if (jsonStart >= 0) {
            try {
              const parsed = JSON.parse(rawJson.slice(jsonStart)) as {
                overallStatus?: string;
                checks?: Record<
                  string,
                  {
                    status?: string;
                    summary?: string;
                    details?: Record<string, string>;
                  }
                >;
              };
              const checks = parsed.checks ?? {};
              const checkList = Object.values(checks);
              const okCount = checkList.filter((c) => c.status === "ok").length;
              const warnCount = checkList.filter((c) => c.status === "warning" || c.status === "warn").length;
              const failCount = checkList.filter((c) => c.status === "fail" || c.status === "error").length;

              if (failCount > 0 || warnCount > 0) {
                base.healthStatus = "warn";
              } else if (okCount > 0) {
                base.healthStatus = "ok";
              }
              const parts: string[] = [`${okCount} 项通过`];
              if (warnCount > 0) parts.push(`${warnCount} 项提示`);
              if (failCount > 0) parts.push(`${failCount} 项异常`);
              base.healthSummary = `doctor 体检：${parts.join(" · ")}`;

              const parity = checks["state.rollout_db_parity"]?.details;
              if (parity) {
                const totalRows = Number(parity["rollout DB rows"]);
                const activeRows = parity["rollout DB active rows"];
                const archivedRows = parity["rollout DB archived rows"];
                const sources = parity["rollout DB sources"];
                if (Number.isFinite(totalRows)) {
                  base.savedConversations = totalRows;
                  metrics.push({
                    label: "CLI 线程归档",
                    value:
                      activeRows !== undefined && archivedRows !== undefined
                        ? `${totalRows} 条（活跃 ${activeRows} / 归档 ${archivedRows}）`
                        : `${totalRows} 条`,
                  });
                }
                if (sources) {
                  metrics.push({ label: "来源分布", value: sources });
                }
              }
              const diskAvail = checks["system.disk"]?.details?.["CODEX_HOME available"];
              if (diskAvail) {
                metrics.push({ label: "可用磁盘空间", value: diskAvail });
              }
            } catch {
              base.healthStatus = loginRes.ok ? "ok" : "warn";
              base.healthSummary = "已获取登录状态（doctor 输出非 JSON）";
            }
          } else {
            base.healthStatus = loginRes.ok ? "ok" : "warn";
            base.healthSummary = loginRes.ok ? "登录状态正常" : "无法获取 doctor 报告";
          }

          base.metrics = metrics;
          base.latencyMs = Date.now() - started;
          return base;
        }

        const binName = basename(cliPath) || providerId;
        base.commandsExecuted = [`${binName} --version`];
        const authCheck = await probeCliAuthStatus(provider, extraEnv);
        if (authCheck.detail) {
          base.authStatus = authCheck.detail;
        }
        base.healthStatus = provider.ready ? "ok" : "warn";
        base.healthSummary = provider.ready
          ? "官方 CLI 与 ACP 引擎均已就绪"
          : "已检测到 CLI，缺少 ACP 启动器";
        base.metrics = [
          ...(base.version ? [{ label: "CLI 版本", value: base.version }] : []),
          ...(base.authStatus ? [{ label: "登录状态", value: base.authStatus }] : []),
          { label: "ACP 就绪状态", value: provider.ready ? "已就绪" : "缺少适配器" },
        ];
        base.latencyMs = Date.now() - started;
        return base;
      })
  );
}
