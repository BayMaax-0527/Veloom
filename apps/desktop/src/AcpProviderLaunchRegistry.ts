import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type * as acp from "@agentclientprotocol/sdk";
import type { ProviderInfo } from "../../../packages/shared/src/Types.js";
import {
  cleanSpawnEnv,
  mergeCodexConfigEnv,
  resolveCodexMcpLaunchInfo,
  type CodexMcpServerOverride,
} from "./CodexMcpPathOverrides.js";
import {
  appendUniquePathDirs,
  collectOfficialKeysFromNames,
  computePathsFingerprint,
  extractJsonArrayFromCliOutput,
  inspectMcpConfigObject,
  inspectPluginMcpDir,
  isExistingDir,
  isExistingFile,
  isRealPathContainedInside,
  isRecord,
  isSafeProviderDotDirId,
  isSafeSegment,
  type FingerprintTarget,
} from "./StdioMcpPathResolver.js";

const execFileAsync = promisify(execFile);

const LAUNCH_CACHE_TTL_MS = 30_000;
const CLI_PLUGIN_LIST_TIMEOUT_MS = 3_500;
const MAX_SCAN_SUBDIRS = 96;
const MAX_CONFIG_JSON_BYTES = 16 * 1024 * 1024;

export interface ProviderFingerprintOptions {
  homeDir?: string;
  codexHome?: string;
  installDir?: string | null;
  cliPath?: string | null;
}

export interface ProviderLaunchContext {
  provider: Pick<ProviderInfo, "id" | "cliPath" | "installDir" | "launchCommand" | "launchArgs">;
  baseEnv: Record<string, string | undefined>;
  projectPath?: string | null;
  extraSearchDirs?: string[];
  homeDir?: string;
}

export interface PreparedProviderLaunch {
  env: Record<string, string | undefined>;
  args: string[];
  extraMcpServers: acp.McpServer[];
  officialToolKeys: ReadonlySet<string>;
  fingerprint: string;
  /** Content-derived digest of effective launch mutations (env overrides, extra MCPs, official keys). */
  effectiveSignature: string;
}

interface AdapterResolution {
  codexOverrides?: Record<string, CodexMcpServerOverride>;
  binDirs: string[];
  extraMcpServers: acp.McpServer[];
  officialToolKeys: ReadonlySet<string>;
  cacheable: boolean;
}

interface AcpProviderLaunchAdapter {
  readonly id: string;
  getFingerprintTargets(providerId: string, opts: ProviderFingerprintOptions): FingerprintTarget[];
  resolveInteractive(ctx: ProviderLaunchContext): Promise<AdapterResolution>;
}

interface ProviderCacheSlot {
  cacheKey: string;
  resolution: AdapterResolution;
  expiresAt: number;
}

const resolutionCacheByProvider = new Map<string, ProviderCacheSlot>();
const providerCacheEpochs = new Map<string, number>();
const inflightResolutions = new Map<string, Promise<AdapterResolution>>();

function getProviderEpoch(providerId: string): number {
  return providerCacheEpochs.get(providerId) ?? 0;
}

function bumpProviderEpoch(providerId?: string): void {
  if (!providerId) {
    for (const id of new Set([
      ...resolutionCacheByProvider.keys(),
      ...providerCacheEpochs.keys(),
      ...adapters.keys(),
    ])) {
      providerCacheEpochs.set(id, getProviderEpoch(id) + 1);
    }
    return;
  }
  providerCacheEpochs.set(providerId, getProviderEpoch(providerId) + 1);
}

async function readJsonSafeBounded(filePath: string, containmentRoot?: string): Promise<unknown | null> {
  try {
    if (containmentRoot && !(await isRealPathContainedInside(containmentRoot, filePath))) return null;
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_CONFIG_JSON_BYTES) return null;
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
  const names = entries
    .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_SCAN_SUBDIRS);
  const dirs: string[] = [];
  for (const name of names) {
    const full = join(rootDir, name);
    if (await isExistingDir(full)) dirs.push(full);
  }
  return dirs;
}

function compareVersionDesc(a: string, b: string): number {
  const aBase = a.split(/[\\/]/).pop() ?? a;
  const bBase = b.split(/[\\/]/).pop() ?? b;
  const aPre = aBase.includes("-");
  const bPre = bBase.includes("-");
  const aCore = aBase.split("-")[0] ?? aBase;
  const bCore = bBase.split("-")[0] ?? bBase;
  if (aCore === bCore && aPre !== bPre) return aPre ? 1 : -1;
  return (
    bCore.localeCompare(aCore, undefined, { numeric: true }) ||
    bBase.localeCompare(aBase, undefined, { numeric: true })
  );
}

interface RawCodexPluginEntry {
  name?: string;
  id?: string;
  pluginId?: string;
  enabled?: boolean;
  installed?: boolean;
  path?: string;
  installPath?: string;
}

export function parseEnabledCodexPluginNamesFromOutput(rawStdout: string): Set<string> | null {
  const trimmed = String(rawStdout ?? "").trim();
  let entries: RawCodexPluginEntry[] | null = null;
  // Handle object JSON emitted by modern Codex CLI: { installed: [...], available?: [...] } or { plugins: [...] }
  for (let idx = trimmed.indexOf("{"); idx >= 0; idx = trimmed.indexOf("{", idx + 1)) {
    try {
      const parsed = JSON.parse(trimmed.slice(idx)) as unknown;
      if (isRecord(parsed)) {
        const list = Array.isArray(parsed.installed)
          ? parsed.installed
          : Array.isArray(parsed.plugins)
            ? parsed.plugins
            : null;
        if (list) {
          entries = list as RawCodexPluginEntry[];
          break;
        }
      }
    } catch {
      // continue scanning
    }
  }
  if (!entries) {
    entries = extractJsonArrayFromCliOutput<RawCodexPluginEntry>(trimmed);
  }
  if (!entries) return null;
  const enabled = new Set<string>();
  for (const item of entries) {
    if (!item || item.enabled === false || item.installed === false) continue;
    for (const candidate of [item.name, item.id, item.pluginId]) {
      if (typeof candidate === "string" && candidate.trim()) {
        const clean = candidate.trim().toLowerCase();
        enabled.add(clean);
        const short = clean.split("@")[0];
        if (short) enabled.add(short);
      }
    }
  }
  return enabled;
}

async function readEnabledCodexPluginsFromConfigToml(codexHome: string): Promise<Set<string> | null> {
  try {
    const raw = await readFile(join(codexHome, "config.toml"), "utf8");
    const enabled = new Set<string>();
    let currentPlugin: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const header = line.match(/^\s*\[plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._@-]+))\]\s*$/);
      if (header) {
        currentPlugin = (header[1] || header[2] || header[3] || "").trim().toLowerCase();
        continue;
      }
      if (/^\s*\[/.test(line)) {
        currentPlugin = null;
        continue;
      }
      if (currentPlugin && /^\s*enabled\s*=\s*true\b/i.test(line)) {
        enabled.add(currentPlugin);
        const short = currentPlugin.split("@")[0];
        if (short) enabled.add(short);
      }
    }
    return enabled.size > 0 ? enabled : null;
  } catch {
    return null;
  }
}

async function listEnabledCodexPluginNames(
  codexCommand: string,
  codexHome: string,
  env: Record<string, string | undefined>
): Promise<Set<string> | null> {
  try {
    const cwd = (await isExistingDir(codexHome)) ? codexHome : homedir();
    const { stdout } = await execFileAsync(codexCommand, ["plugin", "list", "--json"], {
      timeout: CLI_PLUGIN_LIST_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      cwd,
      env: cleanSpawnEnv(env, { CODEX_HOME: codexHome }),
    });
    const parsed = parseEnabledCodexPluginNamesFromOutput(String(stdout ?? ""));
    if (parsed) return parsed;
  } catch {
    // Fall back to reading ~/.codex/config.toml enabled plugin sections
  }
  return readEnabledCodexPluginsFromConfigToml(codexHome);
}

async function collectCodexPluginBinDirs(
  codexHome: string,
  enabledNames: ReadonlySet<string> | null
): Promise<string[]> {
  // Never blindly activate cached/uninstalled plugin bins if CLI failed to confirm enabled set.
  if (!enabledNames || enabledNames.size === 0) return [];
  const dirs: string[] = [];
  const considerPluginDir = async (pluginDir: string) => {
    const pluginName = (pluginDir.split(/[\\/]/).pop() ?? "").toLowerCase();
    if (!pluginName || !enabledNames.has(pluginName)) return;
    const directBin = join(pluginDir, "bin");
    if ((await isExistingDir(directBin)) && (await isRealPathContainedInside(codexHome, directBin))) {
      dirs.push(directBin);
      return;
    }
    const subdirs = (await listChildDirs(pluginDir))
      .filter((d) => {
        const base = (d.split(/[\\/]/).pop() ?? "").toLowerCase();
        return base !== "bin" && base !== "skills" && base !== "assets" && base !== "node_modules";
      })
      .sort(compareVersionDesc);
    if (subdirs.length > 0) {
      const versionBin = join(subdirs[0]!, "bin");
      if ((await isExistingDir(versionBin)) && (await isRealPathContainedInside(codexHome, versionBin))) {
        dirs.push(versionBin);
      }
    }
  };

  const cacheRoot = join(codexHome, "plugins", "cache");
  for (const mpDir of await listChildDirs(cacheRoot)) {
    for (const pluginDir of await listChildDirs(mpDir)) {
      await considerPluginDir(pluginDir);
    }
  }
  for (const directDir of await listChildDirs(join(codexHome, "plugins"))) {
    const base = (directDir.split(/[\\/]/).pop() ?? "").toLowerCase();
    if (base !== "cache") {
      await considerPluginDir(directDir);
    }
  }
  return dirs;
}

function resolveCodexHome(
  opts: ProviderFingerprintOptions,
  env?: Record<string, string | undefined>
): string {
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
    let codexOverrides: Record<string, CodexMcpServerOverride> | undefined;
    let binDirs: string[] = [];
    let cacheable = true;

    const codexCmd = ctx.provider.cliPath || ctx.provider.launchCommand;
    if (codexCmd) {
      const [info, enabledPluginNames] = await Promise.all([
        resolveCodexMcpLaunchInfo(ctx.baseEnv, {
          codexPath: codexCmd,
          codexHome,
          extraSearchDirs: ctx.extraSearchDirs,
        }),
        listEnabledCodexPluginNames(codexCmd, codexHome, ctx.baseEnv),
      ]);
      codexOverrides = info.overrides;
      officialNames.push(...info.officialActiveMcpNames);
      if (!info.ok) cacheable = false;
      binDirs = await collectCodexPluginBinDirs(codexHome, enabledPluginNames);
    }

    return {
      codexOverrides,
      binDirs,
      extraMcpServers: [],
      officialToolKeys: collectOfficialKeysFromNames(officialNames),
      cacheable,
    };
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
      timeout: CLI_PLUGIN_LIST_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: cleanSpawnEnv(env),
    });
    return extractJsonArrayFromCliOutput<RawAgyPluginListEntry>(String(stdout ?? ""));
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
      // Metadata-only stat (mtime/size) to detect `agy plugin enable/disable` without reading secrets.
      { path: join(home, ".gemini", "config", "config.json"), scanDepth: 0 },
      { path: join(home, ".gemini", "config", "mcp_config.json"), scanDepth: 0 },
      { path: join(home, ".gemini", "antigravity-cli", "bin"), scanDepth: 1 },
      { path: join(home, ".gemini", "antigravity-cli", "plugin_bin"), scanDepth: 1 },
      { path: join(home, ".gemini", "antigravity-cli", "settings.json"), scanDepth: 0 },
    ];
  },
  async resolveInteractive(ctx) {
    const home = ctx.homeDir ?? homedir();
    const geminiRoot = join(home, ".gemini");
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const agyCliBin = join(geminiRoot, "antigravity-cli", "bin");
    if ((await isExistingDir(agyCliBin)) && (await isRealPathContainedInside(geminiRoot, agyCliBin))) {
      binDirs.push(agyCliBin);
    }
    const pluginBinRoot = join(geminiRoot, "antigravity-cli", "plugin_bin");

    const agyCmd = ctx.provider.cliPath || ctx.provider.launchCommand;
    const cliPlugins = agyCmd ? await listAgyPluginsViaCli(agyCmd, ctx.baseEnv) : null;
    const cacheable = cliPlugins !== null || !agyCmd;

    if (cliPlugins) {
      for (const entry of cliPlugins) {
        if (!entry || entry.enabled === false) continue;
        const pluginName = typeof entry.name === "string" ? entry.name.trim() : "";
        const pluginDir = typeof entry.path === "string" ? entry.path.trim() : "";
        let hasNativeBinary = false;
        if (pluginName && isSafeSegment(pluginName)) {
          const perPluginBin = join(pluginBinRoot, pluginName);
          if (
            (await isExistingDir(perPluginBin)) &&
            (await isRealPathContainedInside(pluginBinRoot, perPluginBin))
          ) {
            binDirs.push(perPluginBin);
            hasNativeBinary = true;
          }
        }
        let inspectedOfficialCount = 0;
        if (pluginDir && isAbsolute(pluginDir) && (await isExistingDir(pluginDir))) {
          const inspected = await inspectPluginMcpDir(pluginDir, {
            hostSupportsPlaceholders: true,
            env: ctx.baseEnv,
            extraSearchDirs: ctx.extraSearchDirs,
          });
          inspectedOfficialCount = inspected.officialNames.length;
          officialNames.push(...inspected.officialNames);
          repairedServers.push(...inspected.repairedServers);
          binDirs.push(...inspected.binDirs);
          if (inspected.binDirs.length > 0 || (await isExistingFile(join(pluginDir, "binaries.json")))) {
            hasNativeBinary = true;
          }
        }
        if (Array.isArray(entry.mcpServers) && entry.mcpServers.length > 0) {
          for (const srvName of entry.mcpServers) {
            if (typeof srvName === "string" && srvName.trim()) officialNames.push(srvName.trim());
          }
        }
        if (
          pluginName &&
          (hasNativeBinary ||
            inspectedOfficialCount > 0 ||
            (Array.isArray(entry.mcpServers) && entry.mcpServers.length > 0))
        ) {
          officialNames.push(pluginName);
        }
      }
    } else {
      // Safe degraded fallback when `agy plugin list --json` times out or is unavailable:
      // never activate or inject plugins from `~/.gemini/config/plugins/` because disabled state
      // is unknown; only inspect explicit top-level user MCP config files below.
    }

    const configFiles = [
      { file: join(geminiRoot, "config", "mcp_config.json"), baseDir: join(geminiRoot, "config") },
      {
        file: join(geminiRoot, "antigravity-cli", "settings.json"),
        baseDir: join(geminiRoot, "antigravity-cli"),
      },
    ];
    for (const { file, baseDir } of configFiles) {
      const doc = extractOnlyMcpServersDoc(await readJsonSafeBounded(file, geminiRoot));
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir,
        strictWrapper: true,
        hostSupportsPlaceholders: true,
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
      cacheable,
    };
  },
};

function isClaudePluginDisabledInSettings(
  pluginKey: string,
  enabledPluginsMap: Record<string, unknown> | null
): boolean {
  if (!enabledPluginsMap) return false;
  if (Object.hasOwn(enabledPluginsMap, pluginKey) && enabledPluginsMap[pluginKey] === false) {
    return true;
  }
  const short = pluginKey.split("@")[0];
  if (short && Object.hasOwn(enabledPluginsMap, short) && enabledPluginsMap[short] === false) {
    return true;
  }
  return false;
}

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
    const claudeDir = join(home, ".claude");
    const pluginsRoot = join(claudeDir, "plugins");
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const settingsRaw = await readJsonSafeBounded(join(claudeDir, "settings.json"), claudeDir);
    const enabledPluginsMap =
      isRecord(settingsRaw) && isRecord(settingsRaw.enabledPlugins) ? settingsRaw.enabledPlugins : null;

    const normalizedProjectPath = ctx.projectPath ? resolve(ctx.projectPath) : null;
    const installedDoc = await readJsonSafeBounded(join(pluginsRoot, "installed_plugins.json"), pluginsRoot);
    if (isRecord(installedDoc)) {
      const pluginMap = isRecord(installedDoc.plugins) ? installedDoc.plugins : installedDoc;
      for (const [pluginKey, val] of Object.entries(pluginMap)) {
        if (!Object.hasOwn(pluginMap, pluginKey)) continue;
        if (isClaudePluginDisabledInSettings(pluginKey, enabledPluginsMap)) continue;
        const records = Array.isArray(val) ? val : isRecord(val) ? [val] : [];
        const applicable = records.filter((r): r is Record<string, unknown> => {
          if (!isRecord(r) || r.enabled === false) return false;
          if (typeof r.installPath !== "string" || !r.installPath.trim()) return false;
          const scope = typeof r.scope === "string" ? r.scope.trim().toLowerCase() : "user";
          if (scope === "user" || !scope) return true;
          if (
            (scope === "project" || scope === "local") &&
            typeof r.projectPath === "string" &&
            normalizedProjectPath
          ) {
            return resolve(r.projectPath) === normalizedProjectPath;
          }
          return false;
        });
        const chosen = applicable[applicable.length - 1];
        if (!chosen) continue;
        const installPath = String(chosen.installPath).trim();
        if (!isAbsolute(installPath) || !(await isExistingDir(installPath))) continue;
        // Require plugin installPath to reside within ~/.claude/plugins to block arbitrary host dir injection.
        if (!(await isRealPathContainedInside(pluginsRoot, installPath))) continue;
        const inspected = await inspectPluginMcpDir(installPath, {
          hostSupportsPlaceholders: true,
          env: ctx.baseEnv,
          extraSearchDirs: ctx.extraSearchDirs,
        });
        officialNames.push(...inspected.officialNames);
        repairedServers.push(...inspected.repairedServers);
        binDirs.push(...inspected.binDirs);
      }
    }

    // Read ONLY `mcpServers` keys from ~/.claude.json and ~/.claude/settings.json (never touch auth fields).
    const claudeConfigs: Array<{ doc: Record<string, unknown> | null; baseDir: string }> = [
      {
        doc: extractOnlyMcpServersDoc(await readJsonSafeBounded(join(home, ".claude.json"), home)),
        baseDir: home,
      },
      {
        doc: extractOnlyMcpServersDoc(settingsRaw),
        baseDir: claudeDir,
      },
    ];
    for (const { doc, baseDir } of claudeConfigs) {
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir,
        strictWrapper: true,
        hostSupportsPlaceholders: true,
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
      cacheable: true,
    };
  },
};

const genericFallbackAdapter: AcpProviderLaunchAdapter = {
  id: "*",
  getFingerprintTargets(providerId, opts) {
    if (!isSafeProviderDotDirId(providerId)) return [];
    const home = opts.homeDir ?? homedir();
    const dotDir = join(home, `.${providerId}`);
    const targets: FingerprintTarget[] = [
      { path: join(dotDir, "bin"), scanDepth: 1 },
      { path: join(dotDir, "mcp.json"), scanDepth: 0 },
      { path: join(dotDir, ".mcp.json"), scanDepth: 0 },
      { path: join(dotDir, "settings.json"), scanDepth: 0 },
      { path: join(dotDir, "config.json"), scanDepth: 0 },
      { path: join(dotDir, "plugins"), scanDepth: 2 },
      { path: join(dotDir, "extensions"), scanDepth: 2 },
    ];
    if (opts.installDir && isAbsolute(opts.installDir)) {
      targets.push({ path: join(opts.installDir, providerId, "plugins"), scanDepth: 2 });
    }
    return targets;
  },
  async resolveInteractive(ctx) {
    const providerId = ctx.provider.id;
    if (!isSafeProviderDotDirId(providerId)) {
      return { binDirs: [], extraMcpServers: [], officialToolKeys: new Set(), cacheable: true };
    }
    const home = ctx.homeDir ?? homedir();
    const dotDir = join(home, `.${providerId}`);
    const officialNames: string[] = [];
    const repairedServers: acp.McpServer[] = [];
    const binDirs: string[] = [];

    const dotBin = join(dotDir, "bin");
    if ((await isExistingDir(dotBin)) && (await isRealPathContainedInside(dotDir, dotBin))) {
      binDirs.push(dotBin);
    }

    const topFiles = [
      { path: join(dotDir, "mcp.json"), strictWrapper: false },
      { path: join(dotDir, ".mcp.json"), strictWrapper: false },
      { path: join(dotDir, "settings.json"), strictWrapper: true },
      { path: join(dotDir, "config.json"), strictWrapper: true },
    ];
    for (const { path: file, strictWrapper } of topFiles) {
      const raw = await readJsonSafeBounded(file, dotDir);
      const doc = strictWrapper ? extractOnlyMcpServersDoc(raw) : raw;
      if (!doc) continue;
      const inspected = await inspectMcpConfigObject(doc, {
        baseDir: dotDir,
        pluginRoot: dotDir,
        strictWrapper,
        env: ctx.baseEnv,
        extraSearchDirs: ctx.extraSearchDirs,
      });
      officialNames.push(...inspected.officialNames);
      repairedServers.push(...inspected.repairedServers);
    }

    // Scope installDir plugins strictly per providerId so shared cli-runtime dirs never bleed across vendors.
    const pluginContainers = [
      { dir: join(dotDir, "plugins"), root: dotDir },
      { dir: join(dotDir, "extensions"), root: dotDir },
      ...(ctx.provider.installDir && isAbsolute(ctx.provider.installDir)
        ? [
            {
              dir: join(ctx.provider.installDir, providerId, "plugins"),
              root: join(ctx.provider.installDir, providerId),
            },
          ]
        : []),
    ];
    for (const { dir: container, root } of pluginContainers) {
      for (const dir of await listChildDirs(container)) {
        if (!(await isRealPathContainedInside(root, dir))) continue;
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
      cacheable: true,
    };
  },
};

const adapters = new Map<string, AcpProviderLaunchAdapter>([
  [codexAdapter.id, codexAdapter],
  [antigravityAdapter.id, antigravityAdapter],
  [claudeAdapter.id, claudeAdapter],
]);

function getAdapter(providerId: string): AcpProviderLaunchAdapter {
  return adapters.get(providerId) ?? genericFallbackAdapter;
}

export function invalidateProviderLaunchCache(providerId?: string): void {
  if (!providerId) {
    resolutionCacheByProvider.clear();
    bumpProviderEpoch();
    return;
  }
  resolutionCacheByProvider.delete(providerId);
  bumpProviderEpoch(providerId);
}

export async function computeProviderLaunchFingerprint(
  providerId: string,
  options: ProviderFingerprintOptions = {}
): Promise<string> {
  const adapter = getAdapter(providerId);
  const targets = [...adapter.getFingerprintTargets(providerId, options)];
  if (options.cliPath && isAbsolute(options.cliPath) && (await isExistingFile(options.cliPath))) {
    targets.push({ path: options.cliPath, scanDepth: 0 });
  }
  if (targets.length === 0) return "";
  return computePathsFingerprint(targets);
}

function computeEffectiveLaunchSignature(resolution: AdapterResolution): string {
  const payload = {
    binDirs: [...resolution.binDirs].sort(),
    codexOverrides: resolution.codexOverrides
      ? Object.keys(resolution.codexOverrides)
          .sort()
          .map((k) => [k, resolution.codexOverrides![k]])
      : [],
    extraMcpServers: resolution.extraMcpServers,
    officialToolKeys: [...resolution.officialToolKeys].sort(),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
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
    effectiveSignature: computeEffectiveLaunchSignature(resolution),
  };
}

/**
 * Prepares an interactive ACP launch for any provider (curated or dynamic ACP Registry):
 * - Computes a fast disk fingerprint of the provider's native plugin/MCP configs
 * - Auto-repairs broken relative stdio MCP paths in memory without writing to disk
 * - Appends containment-verified provider-scoped plugin `bin/` dirs to child `PATH`
 * - Computes an effective launch signature so volatile runtime metadata writes never trigger false restarts
 */
export async function prepareInteractiveProviderLaunch(
  ctx: ProviderLaunchContext
): Promise<PreparedProviderLaunch> {
  const fingerprintOptions: ProviderFingerprintOptions = {
    homeDir: ctx.homeDir,
    codexHome: ctx.baseEnv.CODEX_HOME,
    installDir: ctx.provider.installDir,
    cliPath: ctx.provider.cliPath,
  };
  const fingerprint = await computeProviderLaunchFingerprint(ctx.provider.id, fingerprintOptions).catch(
    () => ""
  );
  const homeKey = ctx.homeDir ? resolve(ctx.homeDir) : "";
  const codexHomeKey = ctx.baseEnv.CODEX_HOME ? resolve(ctx.baseEnv.CODEX_HOME) : "";
  const projectKey = ctx.projectPath ? resolve(ctx.projectPath) : "";
  const extraDirsKey = (ctx.extraSearchDirs ?? []).join(",");
  const cacheKey = `${ctx.provider.id}::${ctx.provider.cliPath ?? ""}::${ctx.provider.installDir ?? ""}::${homeKey}::${codexHomeKey}::${projectKey}::${extraDirsKey}::${fingerprint}`;

  const cached = resolutionCacheByProvider.get(ctx.provider.id);
  if (cached && cached.cacheKey === cacheKey && cached.expiresAt > Date.now()) {
    return applyAdapterResolution(ctx, cached.resolution, fingerprint);
  }

  const startEpoch = getProviderEpoch(ctx.provider.id);
  const inflightKey = `${startEpoch}::${cacheKey}`;
  const existingFlight = inflightResolutions.get(inflightKey);
  if (existingFlight) {
    try {
      const resolution = await existingFlight;
      return applyAdapterResolution(ctx, resolution, fingerprint);
    } catch {
      return {
        env: ctx.baseEnv,
        args: [...ctx.provider.launchArgs],
        extraMcpServers: [],
        officialToolKeys: new Set(),
        fingerprint,
        effectiveSignature: "fallback",
      };
    }
  }

  const adapter = getAdapter(ctx.provider.id);
  const flight = adapter.resolveInteractive(ctx);
  inflightResolutions.set(inflightKey, flight);
  try {
    const resolution = await flight;
    if (resolution.cacheable && getProviderEpoch(ctx.provider.id) === startEpoch) {
      resolutionCacheByProvider.set(ctx.provider.id, {
        cacheKey,
        resolution,
        expiresAt: Date.now() + LAUNCH_CACHE_TTL_MS,
      });
    }
    return applyAdapterResolution(ctx, resolution, fingerprint);
  } catch {
    return {
      env: ctx.baseEnv,
      args: [...ctx.provider.launchArgs],
      extraMcpServers: [],
      officialToolKeys: new Set(),
      fingerprint,
      effectiveSignature: "fallback",
    };
  } finally {
    inflightResolutions.delete(inflightKey);
  }
}
