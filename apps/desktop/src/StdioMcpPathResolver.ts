import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { resolveExecutable } from "../../../packages/acp-gateway/src/Index.js";

export const SENSITIVE_ENV_KEY_RE = /(?:token|secret|key|pass|pwd|auth|cookie|credential|private)/i;
export const DEFAULT_SYSTEM_BIN_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

const PLUGIN_ROOT_PLACEHOLDER_RE = /\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT|EXTENSION_PATH|extensionPath)\}/g;
const MAX_FINGERPRINT_ENTRIES_PER_DIR = 128;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSafeSegment(segment: string): boolean {
  return Boolean(segment) && segment !== "." && segment !== ".." && !segment.includes("/") && !segment.includes("\\");
}

export function isContainedInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function hasSensitiveEnvKeys(env: Record<string, string> | null | undefined): boolean {
  if (!env || typeof env !== "object") return false;
  return Object.keys(env).some((key) => SENSITIVE_ENV_KEY_RE.test(key));
}

export async function isExecutableFile(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.X_OK);
    const info = await stat(targetPath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function isExistingFile(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function isExistingDir(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function isRealPathContainedInside(root: string, target: string): Promise<boolean> {
  if (!isContainedInside(root, target)) return false;
  const [realRoot, realTarget] = await Promise.all([
    realpath(root).catch(() => null),
    realpath(target).catch(() => null),
  ]);
  if (!realRoot || !realTarget) return false;
  return isContainedInside(realRoot, realTarget);
}

export function appendUniquePathDirs(
  baseEnv: Record<string, string | undefined>,
  dirs: ReadonlyArray<string>
): Record<string, string | undefined> {
  const cleanDirs = dirs.map((d) => d.trim()).filter((d) => Boolean(d) && isAbsolute(d));
  if (cleanDirs.length === 0) return baseEnv;
  const existingPath = baseEnv.PATH ?? process.env.PATH ?? "";
  const existingParts = existingPath.split(delimiter).filter(Boolean);
  const seen = new Set(existingParts);
  const toAdd: string[] = [];
  for (const dir of cleanDirs) {
    const normalized = resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      toAdd.push(normalized);
    }
  }
  if (toAdd.length === 0) return baseEnv;
  return {
    ...baseEnv,
    PATH: [...existingParts, ...toAdd].join(delimiter),
  };
}

/**
 * Normalizes a native plugin / MCP server name into a canonical service key so
 * official provider tools (e.g. `computer-use`, `chrome-devtools-plugin`, `gmail`)
 * cleanly match generic Veloom MCP fallbacks (`computer-use-mcp`, `chrome-devtools-mcp`, `gmail-mcp`).
 */
export function normalizeMcpCanonicalKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  let base = trimmed
    .replace(/^(?:agy|antigravity|codex|claude|gemini|veloom|mcp|plugin|native):/i, "")
    .replace(/^@[^/]+\//, "")
    .replace(/@[^/]+$/, "");
  base = base.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
  if (!base) return trimmed;
  const stripOnce = (value: string): string => {
    const withoutPrefix = value.replace(/^(?:mcp|official)-/, "");
    const step1 = withoutPrefix || value;
    const withoutSuffix = step1.replace(/-(?:mcp-server|mcp|server|plugin|extension|connector|cli|tool)$/, "");
    return withoutSuffix || step1;
  };
  let next = stripOnce(base);
  const second = stripOnce(next);
  if (second) next = second;
  return next || base;
}

export function collectOfficialKeysFromNames(
  names: ReadonlyArray<string>,
  target: Set<string> = new Set<string>()
): Set<string> {
  for (const raw of names) {
    const lower = raw.trim().toLowerCase();
    if (!lower) continue;
    target.add(lower);
    const canonical = normalizeMcpCanonicalKey(lower);
    if (canonical) target.add(canonical);
  }
  return target;
}

export function shouldPreferOfficialOverGenericMcp(
  genericName: string,
  genericId: string | undefined,
  officialKeys: ReadonlySet<string> | undefined
): boolean {
  if (!officialKeys || officialKeys.size === 0) return false;
  const cleanName = genericName.trim().toLowerCase();
  if (!cleanName || cleanName === "veloom-workspace") return false;
  if (officialKeys.has(cleanName)) return true;
  const canonicalName = normalizeMcpCanonicalKey(cleanName);
  if (canonicalName && officialKeys.has(canonicalName)) return true;
  if (genericId) {
    const cleanId = genericId.trim().toLowerCase();
    if (cleanId && cleanId !== "veloom-workspace") {
      if (officialKeys.has(cleanId)) return true;
      const canonicalId = normalizeMcpCanonicalKey(cleanId);
      if (canonicalId && officialKeys.has(canonicalId)) return true;
    }
  }
  return false;
}

export function mergeInteractiveMcpServersWithOfficialPrecedence(params: {
  baseServers: ReadonlyArray<acp.McpServer>;
  extraVendorServers?: ReadonlyArray<acp.McpServer>;
  genericServers: ReadonlyArray<{ id?: string; server: acp.McpServer }>;
  officialToolKeys?: ReadonlySet<string>;
}): acp.McpServer[] {
  const out: acp.McpServer[] = [...params.baseServers];
  const seenNames = new Set(out.map((s) => s.name.trim().toLowerCase()));
  const effectiveOfficialKeys = new Set(params.officialToolKeys ?? []);

  for (const vendorServer of params.extraVendorServers ?? []) {
    const key = vendorServer.name.trim().toLowerCase();
    if (!key || key === "veloom-workspace" || seenNames.has(key)) continue;
    seenNames.add(key);
    out.push(vendorServer);
    collectOfficialKeysFromNames([vendorServer.name], effectiveOfficialKeys);
  }

  for (const item of params.genericServers) {
    const key = item.server.name.trim().toLowerCase();
    if (!key || key === "veloom-workspace" || seenNames.has(key)) continue;
    if (shouldPreferOfficialOverGenericMcp(item.server.name, item.id, effectiveOfficialKeys)) continue;
    seenNames.add(key);
    out.push(item.server);
  }

  return out;
}

export function expandPluginPlaceholders(value: string, pluginRoot: string): { text: string; expanded: boolean } {
  const resolvedRoot = resolve(pluginRoot);
  let expanded = false;
  const text = value.replace(PLUGIN_ROOT_PLACEHOLDER_RE, () => {
    expanded = true;
    return resolvedRoot;
  });
  return { text, expanded };
}

export interface StdioCommandResolution {
  healthy: boolean;
  repaired: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  matchedRoot?: string;
}

export async function resolveStdioCommandFromRoots(params: {
  rawCommand: string;
  rawArgs?: ReadonlyArray<string>;
  rawCwd?: string | null;
  candidateRoots: ReadonlyArray<string>;
  pluginRoot?: string;
  env?: Record<string, string | undefined>;
  extraSearchDirs?: string[];
  pinBareCommands?: boolean;
}): Promise<StdioCommandResolution> {
  const { rawCommand, rawArgs = [], rawCwd, candidateRoots, pluginRoot, env, extraSearchDirs, pinBareCommands } = params;
  const trimmedCmd = rawCommand.trim();
  if (!trimmedCmd) return { healthy: false, repaired: false };

  let cmd = trimmedCmd;
  let repaired = false;
  if (pluginRoot) {
    const expanded = expandPluginPlaceholders(cmd, pluginRoot);
    cmd = expanded.text;
    if (expanded.expanded) repaired = true;
  }

  let matchedRoot: string | undefined = pluginRoot ? resolve(pluginRoot) : undefined;
  const hasPathSep = cmd.includes("/") || cmd.includes("\\");
  let resolvedCommand: string | null = null;

  if (hasPathSep && !isAbsolute(cmd)) {
    for (const root of candidateRoots) {
      const candidate = resolve(root, cmd);
      if (!(await isRealPathContainedInside(root, candidate))) continue;
      if (!(await isExecutableFile(candidate))) continue;
      resolvedCommand = candidate;
      matchedRoot = resolve(root);
      repaired = true;
      break;
    }
    if (!resolvedCommand) return { healthy: false, repaired: false };
  } else if (hasPathSep && isAbsolute(cmd)) {
    if (repaired && pluginRoot && !(await isRealPathContainedInside(pluginRoot, cmd))) {
      return { healthy: false, repaired: false };
    }
    if (!(await isExecutableFile(cmd))) return { healthy: false, repaired: false };
    resolvedCommand = cmd;
  } else {
    const resolvedBin = await resolveExecutable(cmd, env, extraSearchDirs);
    if (!resolvedBin || !isAbsolute(resolvedBin)) return { healthy: false, repaired: false };
    const binDir = resolve(resolvedBin, "..");
    if (pinBareCommands && !DEFAULT_SYSTEM_BIN_DIRS.has(binDir)) {
      resolvedCommand = resolvedBin;
      repaired = true;
    } else {
      resolvedCommand = resolvedBin;
    }
  }

  const resolvedArgs: string[] = [];
  for (const rawArg of rawArgs) {
    let arg = rawArg;
    let argExpanded = false;
    if (pluginRoot) {
      const exp = expandPluginPlaceholders(arg, pluginRoot);
      arg = exp.text;
      if (exp.expanded) {
        argExpanded = true;
        repaired = true;
      }
    }
    if (
      matchedRoot &&
      !argExpanded &&
      (arg.startsWith("./") || arg.startsWith("../") || arg.startsWith(".\\") || arg.startsWith("..\\"))
    ) {
      const candidateArg = resolve(matchedRoot, arg);
      if ((await isRealPathContainedInside(matchedRoot, candidateArg)) && (await isExistingFile(candidateArg))) {
        arg = candidateArg;
        repaired = true;
      }
    }
    resolvedArgs.push(arg);
  }

  let resolvedCwd: string | undefined;
  const trimmedCwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (trimmedCwd) {
    let cwdCandidate = trimmedCwd;
    if (pluginRoot) {
      const exp = expandPluginPlaceholders(cwdCandidate, pluginRoot);
      cwdCandidate = exp.text;
      if (exp.expanded) repaired = true;
    }
    if (isAbsolute(cwdCandidate)) {
      resolvedCwd = (await isExistingDir(cwdCandidate)) ? cwdCandidate : matchedRoot;
    } else if (matchedRoot) {
      const absCwd = resolve(matchedRoot, cwdCandidate);
      if ((await isRealPathContainedInside(matchedRoot, absCwd)) && (await isExistingDir(absCwd))) {
        resolvedCwd = absCwd;
        repaired = true;
      } else {
        resolvedCwd = matchedRoot;
      }
    }
  } else if (repaired && matchedRoot) {
    resolvedCwd = matchedRoot;
  }

  return {
    healthy: true,
    repaired,
    command: resolvedCommand,
    args: resolvedArgs,
    cwd: resolvedCwd,
    matchedRoot,
  };
}

export interface InspectedMcpManifestResult {
  officialNames: string[];
  repairedServers: acp.McpServer[];
  binDirs: string[];
}

function extractMcpServerMap(doc: unknown): Record<string, Record<string, unknown>> {
  if (!isRecord(doc)) return {};
  const nested = isRecord(doc.mcpServers)
    ? doc.mcpServers
    : isRecord(doc.mcp_servers)
      ? doc.mcp_servers
      : null;
  const source = nested ?? doc;
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(source)) {
    if (!isRecord(value)) continue;
    const looksLikeMcp =
      typeof value.command === "string" ||
      typeof value.url === "string" ||
      typeof value.httpUrl === "string" ||
      typeof value.serverUrl === "string";
    if (!looksLikeMcp) continue;
    result[name] = value;
  }
  return result;
}

export async function inspectMcpConfigObject(
  doc: unknown,
  options: {
    baseDir: string;
    pluginRoot?: string;
    env?: Record<string, string | undefined>;
    extraSearchDirs?: string[];
  }
): Promise<InspectedMcpManifestResult> {
  const servers = extractMcpServerMap(doc);
  const officialNames: string[] = [];
  const repairedServers: acp.McpServer[] = [];

  for (const [rawName, cfg] of Object.entries(servers)) {
    const name = rawName.trim();
    if (!name || name === "veloom-workspace") continue;
    if (cfg.disabled === true || cfg.enabled === false) continue;

    const rawUrl =
      typeof cfg.url === "string"
        ? cfg.url.trim()
        : typeof cfg.httpUrl === "string"
          ? cfg.httpUrl.trim()
          : typeof cfg.serverUrl === "string"
            ? cfg.serverUrl.trim()
            : "";
    if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
      officialNames.push(name);
      continue;
    }

    const rawCommand = typeof cfg.command === "string" ? cfg.command.trim() : "";
    if (!rawCommand) continue;
    const rawArgs = Array.isArray(cfg.args) ? cfg.args.filter((a): a is string => typeof a === "string") : [];
    const rawCwd = typeof cfg.cwd === "string" ? cfg.cwd : null;
    const rawEnv: Record<string, string> = {};
    if (isRecord(cfg.env)) {
      for (const [k, v] of Object.entries(cfg.env)) {
        if (typeof v === "string") rawEnv[k] = v;
      }
    }

    const candidateRoots = Array.from(
      new Set([options.pluginRoot, options.baseDir].filter((d): d is string => Boolean(d)).map((d) => resolve(d)))
    );
    const resolution = await resolveStdioCommandFromRoots({
      rawCommand,
      rawArgs,
      rawCwd,
      candidateRoots,
      pluginRoot: options.pluginRoot,
      env: options.env,
      extraSearchDirs: options.extraSearchDirs,
      pinBareCommands: false,
    });
    if (!resolution.healthy || !resolution.command) continue;

    officialNames.push(name);

    // Only inject repaired relative/placeholder stdio MCPs that do not carry secret env values.
    if (resolution.repaired && !hasSensitiveEnvKeys(rawEnv)) {
      repairedServers.push({
        name,
        command: resolution.command,
        args: resolution.args ?? [],
        env: Object.entries(rawEnv).map(([envName, value]) => ({ name: envName, value })),
      });
    }
  }

  return { officialNames, repairedServers, binDirs: [] };
}

async function readJsonFileSafe(filePath: string, containmentRoot: string): Promise<unknown | null> {
  try {
    if (!(await isRealPathContainedInside(containmentRoot, filePath))) return null;
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function inspectPluginMcpDir(
  pluginDir: string,
  options: {
    env?: Record<string, string | undefined>;
    extraSearchDirs?: string[];
  } = {}
): Promise<InspectedMcpManifestResult> {
  const root = resolve(pluginDir);
  if (!(await isExistingDir(root))) {
    return { officialNames: [], repairedServers: [], binDirs: [] };
  }
  const officialNames: string[] = [];
  const repairedServers: acp.McpServer[] = [];
  const seenRepaired = new Set<string>();
  const binDirs: string[] = [];

  const binDir = join(root, "bin");
  if (await isExistingDir(binDir)) {
    binDirs.push(binDir);
  }

  const candidateFiles = [
    join(root, ".mcp.json"),
    join(root, "mcp.json"),
    join(root, "gemini-extension.json"),
  ];
  for (const filePath of candidateFiles) {
    const doc = await readJsonFileSafe(filePath, root);
    if (!doc) continue;
    const inspected = await inspectMcpConfigObject(doc, {
      baseDir: root,
      pluginRoot: root,
      env: options.env,
      extraSearchDirs: options.extraSearchDirs,
    });
    officialNames.push(...inspected.officialNames);
    for (const srv of inspected.repairedServers) {
      const key = srv.name.toLowerCase();
      if (!seenRepaired.has(key)) {
        seenRepaired.add(key);
        repairedServers.push(srv);
      }
    }
  }

  return { officialNames, repairedServers, binDirs };
}

export interface FingerprintTarget {
  path: string;
  /** 0 = stat target only, 1 = stat immediate children, 2 = stat children + grandchildren (e.g. plugin caches). */
  scanDepth?: 0 | 1 | 2;
}

async function statToken(targetPath: string, depth: 0 | 1 | 2): Promise<string> {
  const info = await stat(targetPath).catch(() => null);
  if (!info) return "-";
  if (!info.isDirectory()) {
    return `f:${Math.trunc(info.mtimeMs)}:${info.size}`;
  }
  const base = `d:${Math.trunc(info.mtimeMs)}`;
  if (depth === 0) return base;
  const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
  const relevant = entries
    .filter((entry) => !entry.name.startsWith(".") || entry.name === ".mcp.json")
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_FINGERPRINT_ENTRIES_PER_DIR);
  if (relevant.length === 0) return base;
  const nextDepth = (depth - 1) as 0 | 1;
  const childTokens = await Promise.all(
    relevant.map(async (entry) => `${entry.name}=${await statToken(join(targetPath, entry.name), nextDepth)}`)
  );
  return `${base}[${childTokens.join(",")}]`;
}

/**
 * Fast, bounded filesystem fingerprint (<1–3ms typical) used to detect plugins or MCP configs
 * installed/edited externally (e.g. in Terminal) without polling or persistent fs.watch handles.
 */
export async function computePathsFingerprint(targets: ReadonlyArray<FingerprintTarget>): Promise<string> {
  const parts = await Promise.all(
    targets.map(async (target) => `${target.path}|${await statToken(target.path, target.scanDepth ?? 0)}`)
  );
  return parts.join("\n");
}
