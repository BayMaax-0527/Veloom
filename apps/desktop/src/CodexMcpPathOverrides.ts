import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveExecutable } from "../../../packages/acp-gateway/src/Index.js";
import {
  DEFAULT_SYSTEM_BIN_DIRS,
  SENSITIVE_ENV_KEY_RE,
  hasSensitiveEnvKeys,
  isContainedInside,
  isExecutableFile,
  isExistingDir,
  isRecord,
  isSafeSegment,
} from "./StdioMcpPathResolver.js";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 30_000;
const LIST_TIMEOUT_MS = 3_500;

export interface CodexMcpListEntry {
  name: string;
  enabled?: boolean;
  transport?: {
    type?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string> | null;
    env_vars?: string[];
    cwd?: string | null;
  };
  enabled_tools?: string[] | null;
  disabled_tools?: string[] | null;
  startup_timeout_sec?: number | null;
  tool_timeout_sec?: number | null;
}

export interface CodexMcpServerOverride {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  env_vars?: string[];
  enabled_tools?: string[];
  disabled_tools?: string[];
  startup_timeout_sec?: number;
  tool_timeout_sec?: number;
}

interface CacheEntry {
  overrides: Record<string, CodexMcpServerOverride>;
  officialActiveMcpNames: string[];
  expiresAt: number;
}

const overrideCache = new Map<string, CacheEntry>();

export function invalidateCodexMcpOverrideCache(): void {
  overrideCache.clear();
}

async function collectPluginCacheRoots(codexHome: string, serverName: string): Promise<string[]> {
  if (!isSafeSegment(serverName)) return [];
  const cacheRoot = join(codexHome, "plugins", "cache");
  const marketplaces = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  const roots: string[] = [];

  for (const mp of marketplaces) {
    if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
    const pluginRoot = join(cacheRoot, mp.name, serverName);
    if (!(await isExistingDir(pluginRoot))) continue;
    const versions = await readdir(pluginRoot, { withFileTypes: true }).catch(() => []);
    const sorted = versions
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    for (const ver of sorted) {
      roots.push(join(pluginRoot, ver.name));
    }
    roots.push(pluginRoot);
  }
  return roots;
}

async function collectCandidateRoots(
  serverName: string,
  codexHome: string,
  extraSearchDirs: string[]
): Promise<string[]> {
  const raw: string[] = [];
  if (isSafeSegment(serverName)) {
    raw.push(join(codexHome, serverName));
  }
  raw.push(codexHome);
  raw.push(...(await collectPluginCacheRoots(codexHome, serverName)));
  for (const dir of extraSearchDirs) {
    const clean = dir?.trim();
    if (clean && isAbsolute(clean)) raw.push(clean);
  }
  const unique = Array.from(new Set(raw.map((d) => resolve(d))));
  const existing: string[] = [];
  for (const dir of unique) {
    if (await isExistingDir(dir)) existing.push(dir);
  }
  return existing;
}

function buildOverridePayload(
  entry: CodexMcpListEntry,
  resolvedCommand: string,
  resolvedCwd: string | undefined,
  codexHome: string,
  attachCodexHomeEnv: boolean
): CodexMcpServerOverride {
  const transport = entry.transport ?? {};
  const payload: CodexMcpServerOverride = {
    command: resolvedCommand,
  };
  if (Array.isArray(transport.args) && transport.args.length > 0) {
    payload.args = [...transport.args];
  }
  if (resolvedCwd) {
    payload.cwd = resolvedCwd;
  }

  const baseEnv: Record<string, string> = {};
  if (transport.env && typeof transport.env === "object") {
    for (const [k, v] of Object.entries(transport.env)) {
      if (typeof v === "string" && !SENSITIVE_ENV_KEY_RE.test(k)) {
        baseEnv[k] = v;
      }
    }
  }
  if (attachCodexHomeEnv) {
    if (!baseEnv.CODEX_HOME) baseEnv.CODEX_HOME = codexHome;
    if (!baseEnv.CODEX_SQLITE_HOME) baseEnv.CODEX_SQLITE_HOME = codexHome;
  }
  if (Object.keys(baseEnv).length > 0) {
    payload.env = baseEnv;
  }
  if (Array.isArray(transport.env_vars) && transport.env_vars.length > 0) {
    payload.env_vars = [...transport.env_vars];
  }
  if (Array.isArray(entry.enabled_tools)) {
    payload.enabled_tools = [...entry.enabled_tools];
  }
  if (Array.isArray(entry.disabled_tools)) {
    payload.disabled_tools = [...entry.disabled_tools];
  }
  if (typeof entry.startup_timeout_sec === "number" && Number.isFinite(entry.startup_timeout_sec)) {
    payload.startup_timeout_sec = entry.startup_timeout_sec;
  }
  if (typeof entry.tool_timeout_sec === "number" && Number.isFinite(entry.tool_timeout_sec)) {
    payload.tool_timeout_sec = entry.tool_timeout_sec;
  }
  return payload;
}

export async function resolveCodexMcpPathOverridesFromEntries(
  entries: ReadonlyArray<CodexMcpListEntry>,
  options: {
    codexHome: string;
    env?: Record<string, string | undefined>;
    extraSearchDirs?: string[];
  }
): Promise<Record<string, CodexMcpServerOverride>> {
  const codexHome = resolve(options.codexHome);
  const extraSearchDirs = options.extraSearchDirs ?? [];
  const overrides: Record<string, CodexMcpServerOverride> = {};

  for (const entry of entries) {
    if (!entry || entry.enabled === false) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name || entry.transport?.type !== "stdio") continue;
    // Never risk copying servers that carry secret env values into CODEX_CONFIG logs.
    if (hasSensitiveEnvKeys(entry.transport.env)) continue;

    const rawCmd = typeof entry.transport.command === "string" ? entry.transport.command.trim() : "";
    if (!rawCmd) continue;
    const rawCwd = typeof entry.transport.cwd === "string" && entry.transport.cwd.trim() ? entry.transport.cwd.trim() : null;

    const hasPathSep = rawCmd.includes("/") || rawCmd.includes("\\");
    if (hasPathSep && !isAbsolute(rawCmd)) {
      const roots = await collectCandidateRoots(name, codexHome, extraSearchDirs);
      for (const root of roots) {
        const candidateCmd = resolve(root, rawCmd);
        if (!isContainedInside(root, candidateCmd)) continue;
        if (!(await isExecutableFile(candidateCmd))) continue;

        let resolvedCwd: string | undefined = root;
        if (rawCwd) {
          if (isAbsolute(rawCwd)) {
            resolvedCwd = (await isExistingDir(rawCwd)) ? rawCwd : root;
          } else {
            const candidateCwd = resolve(root, rawCwd);
            resolvedCwd = isContainedInside(root, candidateCwd) && (await isExistingDir(candidateCwd))
              ? candidateCwd
              : root;
          }
        }
        const attachCodexHome = isContainedInside(codexHome, candidateCmd);
        overrides[name] = buildOverridePayload(entry, candidateCmd, resolvedCwd, codexHome, attachCodexHome);
        break;
      }
      continue;
    }

    if (!hasPathSep) {
      // Bare command name (e.g. a CLI MCP in Homebrew / ~/.local/bin / extraPathDirs).
      // Only pin to absolute path when resolved outside bare system directories so
      // Electron-spawned Codex app-server never fails with ENOENT due to stripped PATH.
      const resolvedBin = await resolveExecutable(rawCmd, options.env, extraSearchDirs);
      if (!resolvedBin || !isAbsolute(resolvedBin)) continue;
      const binDir = resolve(resolvedBin, "..");
      if (DEFAULT_SYSTEM_BIN_DIRS.has(binDir)) continue;
      const resolvedCwd = rawCwd && isAbsolute(rawCwd) ? rawCwd : undefined;
      overrides[name] = buildOverridePayload(entry, resolvedBin, resolvedCwd, codexHome, false);
    }
  }

  return overrides;
}

export function mergeCodexConfigEnv(
  existingRaw: string | undefined,
  mcpOverrides: Record<string, CodexMcpServerOverride>
): string | undefined {
  const overrideNames = Object.keys(mcpOverrides);
  if (overrideNames.length === 0) return existingRaw;

  let base: Record<string, unknown> = {};
  if (existingRaw && existingRaw.trim()) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (!isRecord(parsed)) return existingRaw;
      base = { ...parsed };
    } catch {
      // Preserve malformed user CODEX_CONFIG untouched rather than clobbering it.
      return existingRaw;
    }
  }

  const existingMcp = isRecord(base.mcp_servers) ? { ...base.mcp_servers } : {};
  let changed = false;
  for (const [name, spec] of Object.entries(mcpOverrides)) {
    // Respect explicit user overrides in CODEX_CONFIG (nested or dotted form).
    if (name in existingMcp || Object.keys(base).some((k) => k === `mcp_servers.${name}` || k.startsWith(`mcp_servers.${name}.`))) {
      continue;
    }
    existingMcp[name] = spec;
    changed = true;
  }

  if (!changed) return existingRaw;
  return JSON.stringify({ ...base, mcp_servers: existingMcp });
}

async function listCodexMcpEntries(
  codexPath: string,
  env: Record<string, string | undefined>
): Promise<CodexMcpListEntry[]> {
  try {
    const { stdout } = await execFileAsync(codexPath, ["mcp", "list", "--json"], {
      timeout: LIST_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    const raw = String(stdout ?? "").trim();
    const start = raw.indexOf("[");
    if (start < 0) return [];
    const parsed = JSON.parse(raw.slice(start));
    return Array.isArray(parsed) ? (parsed as CodexMcpListEntry[]) : [];
  } catch {
    return [];
  }
}

export async function collectActiveOfficialCodexMcpNames(
  entries: ReadonlyArray<CodexMcpListEntry>,
  overrides: Readonly<Record<string, CodexMcpServerOverride>>,
  options: {
    env?: Record<string, string | undefined>;
    extraSearchDirs?: string[];
  } = {}
): Promise<string[]> {
  const active: string[] = [];
  for (const entry of entries) {
    if (!entry || entry.enabled === false) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) continue;
    const transportType = entry.transport?.type;
    if (transportType !== "stdio") {
      active.push(name);
      continue;
    }
    if (name in overrides) {
      active.push(name);
      continue;
    }
    const rawCmd = typeof entry.transport?.command === "string" ? entry.transport.command.trim() : "";
    if (!rawCmd) continue;
    const hasPathSep = rawCmd.includes("/") || rawCmd.includes("\\");
    if (hasPathSep && isAbsolute(rawCmd)) {
      if (await isExecutableFile(rawCmd)) active.push(name);
      continue;
    }
    if (!hasPathSep) {
      const resolvedBin = await resolveExecutable(rawCmd, options.env, options.extraSearchDirs);
      if (resolvedBin) active.push(name);
    }
  }
  return active;
}

export interface CodexMcpLaunchInfo {
  env: Record<string, string | undefined>;
  overrides: Record<string, CodexMcpServerOverride>;
  officialActiveMcpNames: string[];
}

export async function resolveCodexMcpLaunchInfo(
  baseEnv: Record<string, string | undefined>,
  options: {
    codexPath: string;
    codexHome?: string;
    extraSearchDirs?: string[];
  }
): Promise<CodexMcpLaunchInfo> {
  const codexHome = resolve(
    options.codexHome || baseEnv.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex")
  );
  const extraSearchDirs = options.extraSearchDirs ?? [];
  const cacheKey = `${options.codexPath}::${codexHome}::${extraSearchDirs.join(",")}`;
  const cached = overrideCache.get(cacheKey);
  let overrides: Record<string, CodexMcpServerOverride>;
  let officialActiveMcpNames: string[];

  if (cached && cached.expiresAt > Date.now()) {
    overrides = cached.overrides;
    officialActiveMcpNames = cached.officialActiveMcpNames;
  } else {
    const entries = await listCodexMcpEntries(options.codexPath, baseEnv);
    overrides = await resolveCodexMcpPathOverridesFromEntries(entries, {
      codexHome,
      env: baseEnv,
      extraSearchDirs,
    });
    officialActiveMcpNames = await collectActiveOfficialCodexMcpNames(entries, overrides, {
      env: baseEnv,
      extraSearchDirs,
    });
    overrideCache.set(cacheKey, {
      overrides,
      officialActiveMcpNames,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }

  const mergedConfig = mergeCodexConfigEnv(baseEnv.CODEX_CONFIG ?? process.env.CODEX_CONFIG, overrides);
  const env =
    mergedConfig === undefined
      ? baseEnv
      : {
          ...baseEnv,
          CODEX_CONFIG: mergedConfig,
        };
  return { env, overrides, officialActiveMcpNames };
}

export async function withCodexMcpPathOverrides(
  baseEnv: Record<string, string | undefined>,
  options: {
    codexPath: string;
    codexHome?: string;
    extraSearchDirs?: string[];
  }
): Promise<Record<string, string | undefined>> {
  const info = await resolveCodexMcpLaunchInfo(baseEnv, options);
  return info.env;
}
