import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type * as acp from "@agentclientprotocol/sdk";
import type { ProviderInfo } from "../../../packages/shared/src/Types.js";
import {
  invalidateCodexMcpOverrideCache,
  mergeCodexConfigEnv,
  resolveCodexMcpLaunchInfo,
  type CodexMcpServerOverride,
} from "./CodexMcpPathOverrides.js";
import {
  appendUniquePathDirs,
  collectOfficialKeysFromNames,
  computePathsFingerprint,
  inspectMcpConfigObject,
  inspectPluginMcpDir,
  isExistingDir,
  isExistingFile,
  isRecord,
  isSafeSegment,
  type FingerprintTarget,
} from "./StdioMcpPathResolver.js";

const execFileAsync = promisify(execFile);

const LAUNCH_CACHE_TTL_MS = 30_000;
const AGY_PLUGIN_LIST_TIMEOUT_MS = 3_500;
const MAX_SCAN_SUBDIRS = 96;

export interface ProviderFingerprintOptions {
  homeDir?: string;
  codexHome?: string;
  installDir?: string | null;
}

export interface ProviderLaunchContext {
  provider: Pick<ProviderInfo, "id" | "cliPath" | "installDir" | "launchCommand" | "launchArgs">;
  baseEnv: Record<string, string | undefined>;
  extraSearchDirs?: string[];
  homeDir?: string;
}

export interface PreparedProviderLaunch {
  env: Record<string, string | undefined>;
  args: string[];
  extraMcpServers: acp.McpServer[];
  officialToolKeys: ReadonlySet<string>;
  fingerprint: string;
}

interface AdapterResolution {
  codexOverrides?: Record<string, CodexMcpServerOverride>;
  binDirs: string[];
  extraMcpServers: acp.McpServer[];
  officialToolKeys: ReadonlySet<string>;
}

interface AcpProviderLaunchAdapter {
  readonly id: string;
  getFingerprintTargets(providerId: string, opts: ProviderFingerprintOptions): FingerprintTarget[];
  resolveInteractive(ctx: ProviderLaunchContext): Promise<AdapterResolution>;
  invalidate?(): void;
}

interface CacheRecord {
  resolution: AdapterResolution;
  expiresAt: number;
}

const resolutionCache = new Map<string, CacheRecord>();

async function readJsonSafeNoSecrets(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractOnlyMcpServersDoc(doc: unknown): Record<string, unknown> | null {
  if (!isRecord(doc)) return null;
  if (isRecord(doc.mcpServers)) return { mcpServers: doc.mcpServers };
  if (isRecord(doc.mcp_servers)) return { mcp_servers: doc.mcp_servers };
  return null;
}

function dedupeMcpServers(servers: ReadonlyArray<acp.McpServer>): acp.McpServer[] {
  const seen = new Set<string>();
  const out: acp.McpServer[] = [];
  for (const srv of servers) {
    const key = srv.name.trim().toLowerCase();
    if (!key || key === "veloom-workspace" || seen.has(key)) continue;
    seen.add(key);
    out.push(srv);
  }
  return out;
}

async function listChildDirs(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .slice(0, MAX_SCAN_SUBDIRS)
    .map((entry) => join(rootDir, entry.name));
}

async function collectCodexPluginDirs(codexHome: string): Promise<string[]> {
  const dirs: string[] = [];
  const cacheRoot = join(codexHome, "plugins", "cache");
  for (const mpDir of await listChildDirs(cacheRoot)) {
    for (const pluginDir of await listChildDirs(mpDir)) {
      const versions = await listChildDirs(pluginDir);
      if (versions.length > 0) {
        versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        dirs.push(versions[0]);
      } else {
        dirs.push(pluginDir);
      }
    }
  }
  for (const directDir of await listChildDirs(join(codexHome, "plugins"))) {
    if (!directDir.endsWith("/cache") && !directDir.endsWith("\\cache")) {
      dirs.push(directDir);
    }
  }
  return dirs;
}

function resolveCodexHome(opts: ProviderFingerprintOptions, env?: Record<string, string | undefined>): string {
  const home = opts.homeDir ?? homedir();
  return resolve(opts.codexHome || env?.CODEX_HOME || process.env.CODEX_HOME || join(home, ".codex"));
}

const codexAdapter: AcpProviderLaunchAdapter = {
  id: "codex",
  getFingerprintTargets(_providerId, opts) {
    const codexHome = resolveCodexHome(opts);
    return [
      { path: join(codexHome, "config.toml"), scanDepth: 0 },
      { path: join(codexHome, "computer-use"), scanDepth: 1 },
      { path: join(codexHome, "plugins"), scanDepth: 1 },
      { path: join(codexHome, "plugins", "cache"), scanDepth: 2 },
    ];
  },
  async resolveInteractive(ctx) {
    const home = ctx.homeDir ?? homedir();
    const codexHome = resolveCodexHome({ homeDir: home }, ctx.baseEnv);
    const officialNames: string[] = [];
    const binDirs: string[] = [];
    let codexOverrides: Record<string, CodexMcpServerOverride> | undefined;

    if (ctx.provider.cliPath) {
      const info = await resolveCodexMcpLaunchInfo(ctx.baseEnv, {
        codexPath: ctx.provider.cliPath,
        codexHome,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      codexOverrides = info.overrides;
      officialNames.push(...info.officialActiveMcpNames);
    }

    const pluginDirs = await collectCodexPluginDirs(codexHome);
    for (const dir of pluginDirs) {
      const binDir = join(dir, "bin");
      if (await isExistingDir(binDir)) binDirs.push(binDir);
    }

    return {
      codexOverrides,
      binDirs,
      extraMcpServers: [],
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
    };
  },
  invalidate() {
    invalidateCodexMcpOverrideCache();
  },
};

interface RawAgyPluginListEntry {
  name?: string;
  enabled?: boolean;
  path?: string;
  mcpServers?: string[];
}

async function listAgyPluginsViaCli(
  agyCommand: string,
  env: Record<string, string | undefined>
): Promise<RawAgyPluginListEntry[] | null> {
  try {
    const { stdout } = await execFileAsync(agyCommand, ["plugin", "list", "--json"], {
      timeout: AGY_PLUGIN_LIST_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    const raw = String(stdout ?? "").trim();
    const start = raw.indexOf("[");
    if (start < 0) return null;
    const parsed = JSON.parse(raw.slice(start));
    return Array.isArray(parsed) ? (parsed as RawAgyPluginListEntry[]) : null;
  } catch {
    return null;
  }
}

const antigravityAdapter: AcpProviderLaunchAdapter = {
  id: "antigravity",
  getFingerprintTargets(_providerId, opts) {
    const home = opts.homeDir ?? homedir();
    return [
      { path: join(home, ".gemini", "config", "plugins"), scanDepth: 2 },
      // Metadata-only stat (mtime/size) to detect `agy plugin enable/disable` without reading file contents.
      { path: join(home, ".gemini", "config", "config.json"), scanDepth: 0 },
      { path: join(home, ".gemini", "config", "mcp_config.json"), scanDepth: 0 },
      { path: join(home, ".gemini", "antigravity-cli", "plugin_bin"), scanDepth: 1 },
      { path: join(home, ".gemini", "antigravity-cli", "settings.json"), scanDepth: 0 },
      { path: join(home, ".gemini", "extensions"), scanDepth: 2 },
    ];
  },
  async resolveInteractive(ctx) {
    const home = ctx.homeDir ?? homedir();
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const agyCliBin = join(home, ".gemini", "antigravity-cli", "bin");
    if (await isExistingDir(agyCliBin)) binDirs.push(agyCliBin);
    const pluginBinRoot = join(home, ".gemini", "antigravity-cli", "plugin_bin");

    const agyCmd = ctx.provider.cliPath || ctx.provider.launchCommand;
    const cliPlugins = agyCmd ? await listAgyPluginsViaCli(agyCmd, ctx.baseEnv) : null;

    if (cliPlugins) {
      for (const entry of cliPlugins) {
        if (!entry || entry.enabled === false) continue;
        const pluginName = typeof entry.name === "string" ? entry.name.trim() : "";
        if (Array.isArray(entry.mcpServers)) {
          for (const srvName of entry.mcpServers) {
            if (typeof srvName === "string" && srvName.trim()) officialNames.push(srvName.trim());
          }
        }
        const pluginDir = typeof entry.path === "string" ? entry.path.trim() : "";
        let hasNativeBinary = false;
        if (pluginName && isSafeSegment(pluginName)) {
          const perPluginBin = join(pluginBinRoot, pluginName);
          if (await isExistingDir(perPluginBin)) {
            binDirs.push(perPluginBin);
            hasNativeBinary = true;
          }
        }
        if (pluginDir && isAbsolute(pluginDir) && (await isExistingDir(pluginDir))) {
          const inspected = await inspectPluginMcpDir(pluginDir, {
            env: ctx.baseEnv,
            extraSearchDirs: ctx.extraSearchDirs,
          });
          officialNames.push(...inspected.officialNames);
          repairedServers.push(...inspected.repairedServers);
          binDirs.push(...inspected.binDirs);
          if (inspected.binDirs.length > 0 || (await isExistingFile(join(pluginDir, "binaries.json")))) {
            hasNativeBinary = true;
          }
          if (pluginName && (hasNativeBinary || inspected.officialNames.length > 0)) {
            officialNames.push(pluginName);
          }
        } else if (pluginName && hasNativeBinary) {
          officialNames.push(pluginName);
        }
      }
    } else {
      // Zero-subprocess fallback when `agy plugin list --json` is unavailable or times out.
      const pluginsRoot = join(home, ".gemini", "config", "plugins");
      for (const pluginDir of await listChildDirs(pluginsRoot)) {
        const pluginName = pluginDir.split(/[\\/]/).pop() ?? "";
        const inspected = await inspectPluginMcpDir(pluginDir, {
          env: ctx.baseEnv,
          extraSearchDirs: ctx.extraSearchDirs,
        });
        officialNames.push(...inspected.officialNames);
        repairedServers.push(...inspected.repairedServers);
        binDirs.push(...inspected.binDirs);
        const perPluginBin = pluginName && isSafeSegment(pluginName) ? join(pluginBinRoot, pluginName) : "";
        const hasPluginBin = Boolean(perPluginBin && (await isExistingDir(perPluginBin)));
        if (hasPluginBin) binDirs.push(perPluginBin);
        if (
          pluginName &&
          (hasPluginBin ||
            inspected.binDirs.length > 0 ||
            inspected.officialNames.length > 0 ||
            (await isExistingFile(join(pluginDir, "binaries.json"))))
        ) {
          officialNames.push(pluginName);
        }
      }
    }

    const configFiles = [
      { file: join(home, ".gemini", "config", "mcp_config.json"), baseDir: join(home, ".gemini", "config") },
      { file: join(home, ".gemini", "antigravity-cli", "settings.json"), baseDir: join(home, ".gemini", "antigravity-cli") },
    ];
    for (const { file, baseDir } of configFiles) {
      const doc = extractOnlyMcpServersDoc(await readJsonSafeNoSecrets(file));
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir,
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
    }

    for (const extDir of await listChildDirs(join(home, ".gemini", "extensions"))) {
      const inspected = await inspectPluginMcpDir(extDir, {
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
      binDirs.push(...inspected.binDirs);
    }

    return {
      binDirs,
      extraMcpServers: dedupeMcpServers(repairedServers),
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
    };
  },
};

const claudeAdapter: AcpProviderLaunchAdapter = {
  id: "claude",
  getFingerprintTargets(_providerId, opts) {
    const home = opts.homeDir ?? homedir();
    return [
      { path: join(home, ".claude", "plugins", "installed_plugins.json"), scanDepth: 0 },
      { path: join(home, ".claude", "plugins"), scanDepth: 2 },
      { path: join(home, ".claude", "settings.json"), scanDepth: 0 },
      { path: join(home, ".claude.json"), scanDepth: 0 },
    ];
  },
  async resolveInteractive(ctx) {
    const home = ctx.homeDir ?? homedir();
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const installedDoc = await readJsonSafeNoSecrets(join(home, ".claude", "plugins", "installed_plugins.json"));
    if (isRecord(installedDoc)) {
      const pluginMap = isRecord(installedDoc.plugins) ? installedDoc.plugins : installedDoc;
      for (const val of Object.values(pluginMap)) {
        const records = Array.isArray(val) ? val : isRecord(val) ? [val] : [];
        const latest = records.find(
          (r): r is Record<string, unknown> => isRecord(r) && typeof r.installPath === "string" && r.installPath.trim().length > 0
        );
        if (!latest || latest.enabled === false) continue;
        const installPath = String(latest.installPath).trim();
        if (!isAbsolute(installPath) || !(await isExistingDir(installPath))) continue;
        const inspected = await inspectPluginMcpDir(installPath, {
          env: ctx.baseEnv,
          extraSearchDirs: ctx.extraSearchDirs,
        });
        officialNames.push(...inspected.officialNames);
        repairedServers.push(...inspected.repairedServers);
        binDirs.push(...inspected.binDirs);
      }
    }

    // Read ONLY `mcpServers` keys from ~/.claude.json and ~/.claude/settings.json (never touch auth fields).
    const claudeConfigFiles = [
      { file: join(home, ".claude.json"), baseDir: home },
      { file: join(home, ".claude", "settings.json"), baseDir: join(home, ".claude") },
    ];
    for (const { file, baseDir } of claudeConfigFiles) {
      const doc = extractOnlyMcpServersDoc(await readJsonSafeNoSecrets(file));
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir,
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
    }

    return {
      binDirs,
      extraMcpServers: dedupeMcpServers(repairedServers),
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
    };
  },
};

const geminiAdapter: AcpProviderLaunchAdapter = {
  id: "gemini",
  getFingerprintTargets(_providerId, opts) {
    const home = opts.homeDir ?? homedir();
    return [
      { path: join(home, ".gemini", "extensions"), scanDepth: 2 },
      { path: join(home, ".gemini", "settings.json"), scanDepth: 0 },
    ];
  },
  async resolveInteractive(ctx) {
    const home = ctx.homeDir ?? homedir();
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    for (const extDir of await listChildDirs(join(home, ".gemini", "extensions"))) {
      const inspected = await inspectPluginMcpDir(extDir, {
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
      binDirs.push(...inspected.binDirs);
    }

    const settingsDoc = extractOnlyMcpServersDoc(
      await readJsonSafeNoSecrets(join(home, ".gemini", "settings.json"))
    );
    if (settingsDoc) {
      const inspected = await inspectMcpConfigObject(settingsDoc, {
        baseDir: join(home, ".gemini"),
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
    }

    return {
      binDirs,
      extraMcpServers: dedupeMcpServers(repairedServers),
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
    };
  },
};

const genericFallbackAdapter: AcpProviderLaunchAdapter = {
  id: "*",
  getFingerprintTargets(providerId, opts) {
    if (!isSafeSegment(providerId)) return [];
    const home = opts.homeDir ?? homedir();
    const dotDir = join(home, `.${providerId}`);
    const targets: FingerprintTarget[] = [
      { path: join(dotDir, "mcp.json"), scanDepth: 0 },
      { path: join(dotDir, ".mcp.json"), scanDepth: 0 },
      { path: join(dotDir, "settings.json"), scanDepth: 0 },
      { path: join(dotDir, "config.json"), scanDepth: 0 },
      { path: join(dotDir, "plugins"), scanDepth: 2 },
      { path: join(dotDir, "extensions"), scanDepth: 2 },
    ];
    if (opts.installDir && isAbsolute(opts.installDir)) {
      targets.push({ path: join(opts.installDir, "plugins"), scanDepth: 1 });
    }
    return targets;
  },
  async resolveInteractive(ctx) {
    const providerId = ctx.provider.id;
    if (!isSafeSegment(providerId)) {
      return { binDirs: [], extraMcpServers: [], officialToolKeys: new Set() };
    }
    const home = ctx.homeDir ?? homedir();
    const dotDir = join(home, `.${providerId}`);
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const dotBin = join(dotDir, "bin");
    if (await isExistingDir(dotBin)) binDirs.push(dotBin);

    const topFiles = [
      join(dotDir, "mcp.json"),
      join(dotDir, ".mcp.json"),
      join(dotDir, "settings.json"),
      join(dotDir, "config.json"),
    ];
    for (const file of topFiles) {
      const raw = await readJsonSafeNoSecrets(file);
      const doc = file.endsWith("mcp.json") ? raw : extractOnlyMcpServersDoc(raw);
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir: dotDir,
        pluginRoot: dotDir,
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
    }

    const pluginContainers = [
      join(dotDir, "plugins"),
      join(dotDir, "extensions"),
      ...(ctx.provider.installDir && isAbsolute(ctx.provider.installDir)
        ? [join(ctx.provider.installDir, "plugins")]
        : []),
    ];
    for (const container of pluginContainers) {
      for (const dir of await listChildDirs(container)) {
        const inspected = await inspectPluginMcpDir(dir, {
          env: ctx.baseEnv,
          extraSearchDirs: ctx.extraSearchDirs,
        });
        officialNames.push(...inspected.officialNames);
        repairedServers.push(...inspected.repairedServers);
        binDirs.push(...inspected.binDirs);
      }
    }

    return {
      binDirs,
      extraMcpServers: dedupeMcpServers(repairedServers),
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
    };
  },
};

const adapters = new Map<string, AcpProviderLaunchAdapter>([
  [codexAdapter.id, codexAdapter],
  [antigravityAdapter.id, antigravityAdapter],
  [claudeAdapter.id, claudeAdapter],
  [geminiAdapter.id, geminiAdapter],
]);

function getAdapter(providerId: string): AcpProviderLaunchAdapter {
  return adapters.get(providerId) ?? genericFallbackAdapter;
}

export function invalidateProviderLaunchCache(providerId?: string): void {
  if (!providerId) {
    resolutionCache.clear();
    for (const adapter of adapters.values()) {
      adapter.invalidate?.();
    }
    return;
  }
  const prefix = `${providerId}::`;
  for (const key of [...resolutionCache.keys()]) {
    if (key.startsWith(prefix)) resolutionCache.delete(key);
  }
  adapters.get(providerId)?.invalidate?.();
}

export async function computeProviderLaunchFingerprint(
  providerId: string,
  options: ProviderFingerprintOptions = {}
): Promise<string> {
  const adapter = getAdapter(providerId);
  const targets = adapter.getFingerprintTargets(providerId, options);
  if (targets.length === 0) return "";
  return computePathsFingerprint(targets);
}

function applyAdapterResolution(
  ctx: ProviderLaunchContext,
  resolution: AdapterResolution,
  fingerprint: string
): PreparedProviderLaunch {
  let env = appendUniquePathDirs(ctx.baseEnv, resolution.binDirs);
  if (resolution.codexOverrides && Object.keys(resolution.codexOverrides).length > 0) {
    const mergedConfig = mergeCodexConfigEnv(
      env.CODEX_CONFIG ?? process.env.CODEX_CONFIG,
      resolution.codexOverrides
    );
    if (mergedConfig !== undefined) {
      env = {
        ...env,
        CODEX_CONFIG: mergedConfig,
      };
    }
  }
  return {
    env,
    args: [...ctx.provider.launchArgs],
    extraMcpServers: resolution.extraMcpServers,
    officialToolKeys: resolution.officialToolKeys,
    fingerprint,
  };
}

/**
 * Prepares an interactive ACP launch for any provider (curated or dynamic ACP Registry):
 * - Computes a fast disk fingerprint of the provider's native plugin/MCP configs
 * - Auto-repairs broken relative/placeholder stdio MCP paths without writing to disk
 * - Appends provider-scoped plugin `bin/` directories to child `PATH`
 * - Collects active official/native tool keys for official-first MCP precedence
 * Fail-open: any unexpected error falls back cleanly to unmodified `baseEnv`.
 */
export async function prepareInteractiveProviderLaunch(
  ctx: ProviderLaunchContext
): Promise<PreparedProviderLaunch> {
  const fingerprintOptions: ProviderFingerprintOptions = {
    homeDir: ctx.homeDir,
    codexHome: ctx.baseEnv.CODEX_HOME,
    installDir: ctx.provider.installDir,
  };
  const fingerprint = await computeProviderLaunchFingerprint(ctx.provider.id, fingerprintOptions).catch(() => "");
  const extraDirsKey = (ctx.extraSearchDirs ?? []).join(",");
  const cacheKey = `${ctx.provider.id}::${ctx.provider.cliPath ?? ""}::${ctx.provider.installDir ?? ""}::${fingerprint}::${extraDirsKey}`;
  const cached = resolutionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return applyAdapterResolution(ctx, cached.resolution, fingerprint);
  }

  try {
    const adapter = getAdapter(ctx.provider.id);
    const resolution = await adapter.resolveInteractive(ctx);
    resolutionCache.set(cacheKey, {
      resolution,
      expiresAt: Date.now() + LAUNCH_CACHE_TTL_MS,
    });
    return applyAdapterResolution(ctx, resolution, fingerprint);
  } catch {
    return {
      env: ctx.baseEnv,
      args: [...ctx.provider.launchArgs],
      extraMcpServers: [],
      officialToolKeys: new Set(),
      fingerprint,
    };
  }
}
