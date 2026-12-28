import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { resolveExecutable } from "../../../packages/acp-gateway/src/Index.js";
import {
  DEFAULT_SYSTEM_BIN_DIRS,
  extractJsonArrayFromCliOutput,
  hasSensitiveEnvKeys,
  isExecutableFile,
  isExistingDir,
  isRealPathContainedInside,
  isRecord,
  isSafeSegment,
  resolveStdioCommandFromRoots,
} from "./StdioMcpPathResolver.js";

const execFileAsync = promisify(execFile);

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

export function cleanSpawnEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [process.env, baseEnv, overrides]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

function compareVersionDesc(a: string, b: string): number {
  const aBase = a.split(/[\\/]/).pop() ?? a;
  const bBase = b.split(/[\\/]/).pop() ?? b;
  const aPre = aBase.includes("-");
  const bPre = bBase.includes("-");
  const aCore = aBase.split("-")[0] ?? aBase;
  const bCore = bBase.split("-")[0] ?? bBase;
  if (aCore === bCore && aPre !== bPre) {
    // Stable release ranks above prerelease (e.g., 1.0.0 > 1.0.0-alpha)
    return aPre ? 1 : -1;
  }
  return (
    bCore.localeCompare(aCore, undefined, { numeric: true }) ||
    bBase.localeCompare(aBase, undefined, { numeric: true })
  );
}

async function listSubdirsFollowSymlinks(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const out: string[] = [];
  for (const name of names) {
    const full = join(rootDir, name);
    if (await isExistingDir(full)) out.push(full);
  }
  return out;
}

async function collectPluginCacheRoots(codexHome: string, serverName: string): Promise<string[]> {
  if (!isSafeSegment(serverName)) return [];
  const roots: string[] = [];
  const directPlugin = join(codexHome, "plugins", serverName);
  if ((await isExistingDir(directPlugin)) && (await isRealPathContainedInside(codexHome, directPlugin))) {
    roots.push(directPlugin);
  }
  const cacheRoot = join(codexHome, "plugins", "cache");
  for (const mpDir of await listSubdirsFollowSymlinks(cacheRoot)) {
    const pluginRoot = join(mpDir, serverName);
    if (!(await isExistingDir(pluginRoot))) continue;
    const subdirs = await listSubdirsFollowSymlinks(pluginRoot);
    const hasDirectBin = subdirs.some((d) => (d.split(/[\\/]/).pop() ?? "").toLowerCase() === "bin");
    if (hasDirectBin) {
      roots.push(pluginRoot);
    }
    const versionDirs = subdirs
      .filter((d) => {
        const base = (d.split(/[\\/]/).pop() ?? "").toLowerCase();
        return base !== "bin" && base !== "skills" && base !== "assets" && base !== "node_modules";
      })
      .sort(compareVersionDesc);
    for (const ver of versionDirs) {
      roots.push(ver);
    }
    if (!hasDirectBin) {
      roots.push(pluginRoot);
    }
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
  resolvedArgs: string[] | undefined,
  resolvedCwd: string | undefined,
  codexHome: string,
  attachCodexHomeEnv: boolean
): CodexMcpServerOverride {
  const transport = entry.transport ?? {};
  const payload: CodexMcpServerOverride = {
    command: resolvedCommand,
  };
  const finalArgs = resolvedArgs && resolvedArgs.length > 0 ? resolvedArgs : transport.args;
  if (Array.isArray(finalArgs) && finalArgs.length > 0) {
    payload.args = [...finalArgs];
  }
  if (resolvedCwd) {
    payload.cwd = resolvedCwd;
  }

  const baseEnv: Record<string, string> = {};
  if (transport.env && typeof transport.env === "object") {
    for (const [k, v] of Object.entries(transport.env)) {
      if (typeof v === "string") {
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
  const overrides: Record<string, CodexMcpServerOverride> = Object.create(null);

  for (const entry of entries) {
    if (!entry || entry.enabled === false) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name || name.toLowerCase() === "veloom-workspace" || entry.transport?.type !== "stdio") continue;
    // Never risk copying servers that carry secret env values into CODEX_CONFIG logs.
    if (hasSensitiveEnvKeys(entry.transport.env)) continue;

    const rawCmd = typeof entry.transport.command === "string" ? entry.transport.command.trim() : "";
    if (!rawCmd) continue;
    const rawArgs = Array.isArray(entry.transport.args)
      ? entry.transport.args.filter((a): a is string => typeof a === "string")
      : [];
    const rawCwd =
      typeof entry.transport.cwd === "string" && entry.transport.cwd.trim()
        ? entry.transport.cwd.trim()
        : null;

    const hasPathSep = rawCmd.includes("/") || rawCmd.includes("\\");
    if (hasPathSep && !isAbsolute(rawCmd)) {
      const roots = await collectCandidateRoots(name, codexHome, extraSearchDirs);
      const resolution = await resolveStdioCommandFromRoots({
        rawCommand: rawCmd,
        rawArgs,
        rawCwd,
        candidateRoots: roots,
        env: options.env,
        extraSearchDirs,
      });
      if (!resolution.healthy || !resolution.command) continue;
      const attachCodexHome = await isRealPathContainedInside(codexHome, resolution.command);
      overrides[name] = buildOverridePayload(
        entry,
        resolution.command,
        resolution.args,
        resolution.cwd,
        codexHome,
        attachCodexHome
      );
      continue;
    }

    if (!hasPathSep) {
      const roots = await collectCandidateRoots(name, codexHome, extraSearchDirs);
      const resolution = await resolveStdioCommandFromRoots({
        rawCommand: rawCmd,
        rawArgs,
        rawCwd,
        candidateRoots: roots,
        env: options.env,
        extraSearchDirs,
      });
      if (!resolution.healthy || !resolution.command || !isAbsolute(resolution.command)) continue;
      const binDir = resolve(resolution.command, "..");
      const needsBarePin = !DEFAULT_SYSTEM_BIN_DIRS.has(binDir);
      if (!needsBarePin && !resolution.repaired) continue;
      const attachCodexHome = await isRealPathContainedInside(codexHome, resolution.command);
      overrides[name] = buildOverridePayload(
        entry,
        resolution.command,
        resolution.args,
        resolution.cwd,
        codexHome,
        attachCodexHome
      );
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

  const existingMcp: Record<string, unknown> = Object.create(null);
  if (isRecord(base.mcp_servers)) {
    for (const [k, v] of Object.entries(base.mcp_servers)) {
      if (Object.hasOwn(base.mcp_servers, k)) existingMcp[k] = v;
    }
  }
  let changed = false;
  for (const [name, spec] of Object.entries(mcpOverrides)) {
    if (
      Object.hasOwn(existingMcp, name) ||
      Object.keys(base).some((k) => k === `mcp_servers.${name}` || k.startsWith(`mcp_servers.${name}.`))
    ) {
      continue;
    }
    existingMcp[name] = spec;
    changed = true;
  }

  if (!changed) return existingRaw;
  return JSON.stringify({ ...base, mcp_servers: { ...existingMcp } });
}

async function listCodexMcpEntries(
  codexPath: string,
  codexHome: string,
  env: Record<string, string | undefined>
): Promise<{ ok: boolean; entries: CodexMcpListEntry[] }> {
  try {
    const cwd = (await isExistingDir(codexHome)) ? codexHome : homedir();
    const spawnEnv = cleanSpawnEnv(env, { CODEX_HOME: codexHome });
    const launch = resolveSafeSpawnCommand(codexPath, ["mcp", "list", "--json"], spawnEnv);
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      timeout: LIST_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      cwd,
      env: spawnEnv,
      windowsHide: true,
    });
    const parsed = extractJsonArrayFromCliOutput<CodexMcpListEntry>(String(stdout ?? ""));
    if (!parsed) return { ok: false, entries: [] };
    return { ok: true, entries: parsed };
  } catch {
    return { ok: false, entries: [] };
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
    if (!name || name.toLowerCase() === "veloom-workspace") continue;
    const transportType = entry.transport?.type;
    if (transportType !== "stdio") {
      active.push(name);
      continue;
    }
    if (Object.hasOwn(overrides, name)) {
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
  ok: boolean;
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
  const listed = await listCodexMcpEntries(options.codexPath, codexHome, baseEnv);
  if (!listed.ok) {
    return { ok: false, overrides: {}, officialActiveMcpNames: [] };
  }
  const overrides = await resolveCodexMcpPathOverridesFromEntries(listed.entries, {
    codexHome,
    env: baseEnv,
    extraSearchDirs,
  });
  const officialActiveMcpNames = await collectActiveOfficialCodexMcpNames(listed.entries, overrides, {
    env: baseEnv,
    extraSearchDirs,
  });
  return { ok: true, overrides, officialActiveMcpNames };
}
