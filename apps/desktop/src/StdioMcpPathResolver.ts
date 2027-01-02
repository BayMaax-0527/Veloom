import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join, posix, resolve, win32 } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { resolveExecutable, stripAnsiAndControls } from "@veloom/acp-gateway";

export const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:token|secret|api_?key|access_?key|private_?key|pass(?:word|phrase)?|pwd|auth|cookie|credential)(?:$|_)/i;
export const DEFAULT_SYSTEM_BIN_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_HOME_DOTDIR_IDS = new Set([
  "config",
  "local",
  "cache",
  "ssh",
  "aws",
  "gnupg",
  "npm",
  "git",
  "kube",
  "docker",
  "profile",
  "bashrc",
  "zshrc",
  "Trash",
  "claude",
  "anthropic",
]);

const NATIVE_PLUGIN_PLACEHOLDER_RE = /\$\{(?:EXTENSION_PATH|extensionPath)\}/g;
const GENERIC_PLUGIN_PLACEHOLDER_RE = /\$\{PLUGIN_ROOT\}/g;
const ANY_PLUGIN_PLACEHOLDER_RE = /\$\{(?:PLUGIN_ROOT|EXTENSION_PATH|extensionPath)\}/g;
const MAX_FINGERPRINT_ENTRIES_PER_DIR = 128;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSafeSegment(segment: string): boolean {
  return SAFE_SEGMENT_RE.test(segment) && segment !== "." && segment !== "..";
}

export function isSafeProviderDotDirId(providerId: string): boolean {
  return isSafeSegment(providerId) && !RESERVED_HOME_DOTDIR_IDS.has(providerId.toLowerCase());
}

export function isContainedInside(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathApi = platform === "win32" ? win32 : posix;
  const isCaseInsensitive = platform === "win32" || platform === "darwin";
  const resolvedRoot = pathApi.resolve(root);
  const resolvedTarget = pathApi.resolve(target);
  if (isCaseInsensitive) {
    const normRoot = resolvedRoot.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const normTarget = resolvedTarget.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (normRoot === "") return normTarget === "" || normTarget.startsWith("/");
    return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
  }
  const rel = posix.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!posix.isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
}

export function hasSensitiveEnvKeys(env: Record<string, string> | null | undefined): boolean {
  if (!env || typeof env !== "object") return false;
  return Object.keys(env).some((key) => SENSITIVE_ENV_KEY_RE.test(key));
}

export async function isExecutableFile(targetPath: string): Promise<boolean> {
  const candidates = [targetPath];
  if (process.platform === "win32" && !/\.[A-Za-z0-9]{1,8}$/.test(targetPath)) {
    const pathext = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    for (const ext of pathext) {
      candidates.push(`${targetPath}${ext}`);
      candidates.push(`${targetPath}${ext.toLowerCase()}`);
    }
  }
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      if (process.platform !== "win32") {
        await access(candidate, constants.X_OK);
      }
      return true;
    } catch {
      // continue
    }
  }
  return false;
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

export async function isRealPathContainedInside(root: string, target: string): Promise<boolean> {
  if (!isContainedInside(root, target)) return false;
  const [realRoot, realTarget] = await Promise.all([
    realpath(root).catch(() => null),
    realpath(target).catch(() => null),
  ]);
  if (!realRoot || !realTarget) return false;
  return isContainedInside(realRoot, realTarget);
}

export function extractJsonArrayFromCliOutput<T>(rawStdout: string): T[] | null {
  const clean = stripAnsiAndControls(String(rawStdout ?? "")).trim();
  if (!clean) return null;
  if (clean.startsWith("[")) {
    try {
      const parsed = JSON.parse(clean);
      return Array.isArray(parsed) ? (parsed as T[]) : null;
    } catch {
      // fall through to line/bracket scan
    }
  }
  for (let idx = clean.indexOf("["); idx >= 0; idx = clean.indexOf("[", idx + 1)) {
    const slice = clean.slice(idx);
    try {
      const parsed = JSON.parse(slice);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      // ignore non-JSON bracket like [WARN]
    }
  }
  return null;
}

export function appendUniquePathDirs(
  baseEnv: Record<string, string | undefined>,
  dirs: ReadonlyArray<string>
): Record<string, string | undefined> {
  const cleanDirs = dirs.map((d) => d.trim()).filter((d) => Boolean(d) && isAbsolute(d));
  if (cleanDirs.length === 0) return baseEnv;
  const pathKey =
    process.platform === "win32"
      ? (Object.keys(baseEnv).find((k) => k.toLowerCase() === "path") ?? "Path")
      : "PATH";
  const existingPath = baseEnv[pathKey] ?? baseEnv.PATH ?? process.env.PATH ?? "";
  const existingParts = existingPath.split(delimiter).filter(Boolean);
  const seen = new Set(existingParts.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
  const toAdd: string[] = [];
  for (const dir of cleanDirs) {
    const normalized = resolve(dir);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      toAdd.push(normalized);
    }
  }
  if (toAdd.length === 0) return baseEnv;
  const next: Record<string, string | undefined> = {
    ...baseEnv,
    [pathKey]: [...existingParts, ...toAdd].join(delimiter),
  };
  if (pathKey !== "PATH") {
    delete next.PATH;
  }
  return next;
}

/**
 * Normalizes an MCP server / plugin name into a canonical service key so
 * official provider MCP servers (e.g. `computer-use`, `chrome-devtools-plugin`, `gmail`)
 * cleanly match generic Veloom MCP fallbacks (`computer-use-mcp`, `chrome-devtools-mcp`, `gmail-mcp`).
 */
export function normalizeMcpCanonicalKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  let base = trimmed
    .replace(/^(?:agy|antigravity|codex|gemini|veloom|mcp|plugin|native):/i, "")
    .replace(/^@[^/]+\//, "")
    .replace(/@[^/]+$/, "");
  base = base.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-+|-+$/g, "");
  if (!base) return trimmed;
  const stripOnce = (value: string): string => {
    const withoutPrefix = value.replace(/^(?:mcp|official)-/, "");
    const step1 = withoutPrefix || value;
    const withoutSuffix = step1.replace(/-(?:mcp-server|mcp|server|plugin|extension|connector)$/, "");
    return withoutSuffix || step1;
  };
  const first = stripOnce(base);
  const second = stripOnce(first);
  return second || first || base;
}

export const CAP_COMPUTER_USE = "cap:computer-use" as const;

const EXACT_NATIVE_CUA_CANONICAL_NAMES = new Set([
  "computer-use",
  "unified-computer-use",
  "computer_use",
  "cua",
  "cua-driver",
  "dsh-cua",
  "desktop-automation",
  "gui-agent",
  "veloom-tool-computer-use",
  "veloom-tool-computer-use-cua",
]);

const EXCLUDED_NON_CUA_NAMES = new Set([
  "desktop-commander",
  "remote-desktop-commander",
  "desktop_commander",
  "remote_desktop_commander",
]);

export function resolveCapabilityFamilyKey(raw: string): string | null {
  const canonical = normalizeMcpCanonicalKey(raw);
  if (!canonical) return null;
  if (EXCLUDED_NON_CUA_NAMES.has(canonical)) return null;
  if (EXACT_NATIVE_CUA_CANONICAL_NAMES.has(canonical)) return CAP_COMPUTER_USE;
  const rawLower = raw.trim().toLowerCase();
  if (rawLower.includes("desktop-commander") || rawLower.includes("desktop_commander")) return null;
  if (rawLower.includes("veloom.tool.computer-use")) return CAP_COMPUTER_USE;
  return null;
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
    const capKey = resolveCapabilityFamilyKey(lower);
    if (capKey) target.add(capKey);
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
  const nameCap = resolveCapabilityFamilyKey(cleanName);
  if (nameCap && officialKeys.has(nameCap)) return true;
  if (genericId) {
    const cleanId = genericId.trim().toLowerCase();
    if (cleanId && cleanId !== "veloom-workspace") {
      if (officialKeys.has(cleanId)) return true;
      const canonicalId = normalizeMcpCanonicalKey(cleanId);
      if (canonicalId && officialKeys.has(canonicalId)) return true;
      const idCap = resolveCapabilityFamilyKey(cleanId);
      if (idCap && officialKeys.has(idCap)) return true;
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

export function expandPluginPlaceholders(
  value: string,
  pluginRoot: string
): { text: string; expanded: boolean; nativeOnly: boolean } {
  const resolvedRoot = resolve(pluginRoot);
  let expandedNative = false;
  let expandedGeneric = false;
  let text = value.replace(NATIVE_PLUGIN_PLACEHOLDER_RE, () => {
    expandedNative = true;
    return resolvedRoot;
  });
  text = text.replace(GENERIC_PLUGIN_PLACEHOLDER_RE, () => {
    expandedGeneric = true;
    return resolvedRoot;
  });
  return {
    text,
    expanded: expandedNative || expandedGeneric,
    nativeOnly: expandedNative && !expandedGeneric,
  };
}

function isRelativePathLike(value: string): boolean {
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    (!isAbsolute(value) &&
      (value.includes("/") || value.includes("\\")) &&
      !value.includes("://") &&
      !value.startsWith("-"))
  );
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
  hostSupportsPlaceholders?: boolean;
  env?: Record<string, string | undefined>;
  extraSearchDirs?: string[];
}): Promise<StdioCommandResolution> {
  const {
    rawCommand,
    rawArgs = [],
    rawCwd,
    candidateRoots,
    pluginRoot,
    hostSupportsPlaceholders = false,
    env,
    extraSearchDirs,
  } = params;
  const trimmedCmd = rawCommand.trim();
  if (!trimmedCmd) return { healthy: false, repaired: false };

  let cmd = trimmedCmd;
  let repaired = false;
  let cmdExpanded = false;
  if (pluginRoot) {
    const expanded = expandPluginPlaceholders(cmd, pluginRoot);
    cmd = expanded.text;
    cmdExpanded = expanded.expanded;
    if (expanded.expanded && !(hostSupportsPlaceholders && expanded.nativeOnly)) {
      repaired = true;
    }
  }

  const trimmedCwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
  const effectiveRoots: string[] = [];
  if (trimmedCwd && isAbsolute(trimmedCwd) && (await isExistingDir(trimmedCwd))) {
    effectiveRoots.push(resolve(trimmedCwd));
  }
  for (const r of candidateRoots) {
    const resolved = resolve(r);
    if (!effectiveRoots.includes(resolved)) effectiveRoots.push(resolved);
  }

  let matchedRoot: string | undefined = pluginRoot ? resolve(pluginRoot) : effectiveRoots[0];
  const hasPathSep = cmd.includes("/") || cmd.includes("\\");
  let resolvedCommand: string | null = null;

  if (hasPathSep && !isAbsolute(cmd)) {
    for (const root of effectiveRoots) {
      const candidate = resolve(root, cmd);
      if (!(await isRealPathContainedInside(root, candidate))) continue;
      if (!(await isExecutableFile(candidate))) continue;
      resolvedCommand = candidate;
      matchedRoot = root;
      repaired = true;
      break;
    }
    if (!resolvedCommand) return { healthy: false, repaired: false };
  } else if (hasPathSep && isAbsolute(cmd)) {
    if (cmdExpanded && pluginRoot && !(await isRealPathContainedInside(pluginRoot, cmd))) {
      return { healthy: false, repaired: false };
    }
    if (!(await isExecutableFile(cmd))) return { healthy: false, repaired: false };
    resolvedCommand = cmd;
  } else {
    const resolvedBin = await resolveExecutable(cmd, env, extraSearchDirs);
    if (!resolvedBin || !isAbsolute(resolvedBin)) return { healthy: false, repaired: false };
    resolvedCommand = resolvedBin;
  }

  const resolvedArgs: string[] = [];
  for (const rawArg of rawArgs) {
    let arg = rawArg;
    let argExpanded = false;
    if (pluginRoot && ANY_PLUGIN_PLACEHOLDER_RE.test(arg)) {
      ANY_PLUGIN_PLACEHOLDER_RE.lastIndex = 0;
      const exp = expandPluginPlaceholders(arg, pluginRoot);
      arg = exp.text;
      argExpanded = exp.expanded;
      // Enforce containment on placeholder-expanded path arguments (including `--flag=<path>`).
      const pathPart = arg.includes("=") && arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
      if (isAbsolute(pathPart)) {
        const normalizedPath = resolve(pathPart);
        if (!(await isRealPathContainedInside(pluginRoot, normalizedPath))) {
          return { healthy: false, repaired: false };
        }
      }
      if (exp.expanded && !(hostSupportsPlaceholders && exp.nativeOnly)) {
        repaired = true;
      }
    } else {
      ANY_PLUGIN_PLACEHOLDER_RE.lastIndex = 0;
    }

    if (matchedRoot && !argExpanded) {
      if (isRelativePathLike(arg)) {
        const candidateArg = resolve(matchedRoot, arg);
        if (
          (await isRealPathContainedInside(matchedRoot, candidateArg)) &&
          ((await isExistingFile(candidateArg)) || (await isExistingDir(candidateArg)))
        ) {
          arg = candidateArg;
          repaired = true;
        }
      } else if (arg.startsWith("-") && arg.includes("=")) {
        const eqIdx = arg.indexOf("=");
        const flagPrefix = arg.slice(0, eqIdx + 1);
        const flagVal = arg.slice(eqIdx + 1);
        if (isRelativePathLike(flagVal)) {
          const candidateArg = resolve(matchedRoot, flagVal);
          if (
            (await isRealPathContainedInside(matchedRoot, candidateArg)) &&
            ((await isExistingFile(candidateArg)) || (await isExistingDir(candidateArg)))
          ) {
            arg = `${flagPrefix}${candidateArg}`;
            repaired = true;
          }
        }
      }
    }
    resolvedArgs.push(arg);
  }

  let resolvedCwd: string | undefined;
  if (trimmedCwd) {
    let cwdCandidate = trimmedCwd;
    let cwdExpanded = false;
    if (pluginRoot) {
      const exp = expandPluginPlaceholders(cwdCandidate, pluginRoot);
      cwdCandidate = exp.text;
      cwdExpanded = exp.expanded;
      if (exp.expanded && !(hostSupportsPlaceholders && exp.nativeOnly)) {
        repaired = true;
      }
    }
    if (isAbsolute(cwdCandidate)) {
      if (cwdExpanded && pluginRoot && !(await isRealPathContainedInside(pluginRoot, cwdCandidate))) {
        return { healthy: false, repaired: false };
      }
      resolvedCwd = (await isExistingDir(cwdCandidate)) ? resolve(cwdCandidate) : matchedRoot;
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

function extractMcpServerMap(doc: unknown, strictWrapper = false): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = Object.create(null);
  if (!isRecord(doc)) return result;
  const nested = isRecord(doc.mcpServers)
    ? doc.mcpServers
    : isRecord(doc.mcp_servers)
      ? doc.mcp_servers
      : null;
  if (strictWrapper && !nested) return result;
  const source = nested ?? doc;
  for (const [name, value] of Object.entries(source)) {
    if (!Object.hasOwn(source, name) || !isRecord(value)) continue;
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
    strictWrapper?: boolean;
    hostSupportsPlaceholders?: boolean;
    env?: Record<string, string | undefined>;
    extraSearchDirs?: string[];
  }
): Promise<Omit<InspectedMcpManifestResult, "binDirs">> {
  const servers = extractMcpServerMap(doc, options.strictWrapper);
  const officialNames: string[] = [];
  const repairedServers: acp.McpServer[] = [];

  for (const [rawName, cfg] of Object.entries(servers)) {
    const name = rawName.trim();
    if (!name || name.toLowerCase() === "veloom-workspace") continue;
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
      new Set(
        [options.pluginRoot, options.baseDir].filter((d): d is string => Boolean(d)).map((d) => resolve(d))
      )
    );
    const resolution = await resolveStdioCommandFromRoots({
      rawCommand,
      rawArgs,
      rawCwd,
      candidateRoots,
      pluginRoot: options.pluginRoot,
      hostSupportsPlaceholders: options.hostSupportsPlaceholders,
      env: options.env,
      extraSearchDirs: options.extraSearchDirs,
    });
    if (!resolution.healthy || !resolution.command) continue;

    const hasSecrets = hasSensitiveEnvKeys(rawEnv);
    // Do not mark an unrepaired secret-bearing relative MCP as active official, or it would
    // blackhole a working generic Veloom fallback while itself failing with ENOENT.
    if (resolution.repaired && hasSecrets) {
      continue;
    }

    officialNames.push(name);

    if (resolution.repaired && !hasSecrets) {
      const expandedEnv: Array<{ name: string; value: string }> = [];
      let envSafe = true;
      for (const [envName, envVal] of Object.entries(rawEnv)) {
        if (options.pluginRoot && ANY_PLUGIN_PLACEHOLDER_RE.test(envVal)) {
          ANY_PLUGIN_PLACEHOLDER_RE.lastIndex = 0;
          const exp = expandPluginPlaceholders(envVal, options.pluginRoot);
          if (isAbsolute(exp.text) && !isContainedInside(options.pluginRoot, exp.text)) {
            envSafe = false;
            break;
          }
          expandedEnv.push({ name: envName, value: exp.text });
        } else {
          ANY_PLUGIN_PLACEHOLDER_RE.lastIndex = 0;
          expandedEnv.push({ name: envName, value: envVal });
        }
      }
      if (!envSafe) continue;
      repairedServers.push({
        name,
        command: resolution.command,
        args: resolution.args ?? [],
        env: expandedEnv,
      });
    }
  }

  return { officialNames, repairedServers };
}

async function readJsonFileSafe(filePath: string, containmentRoot: string): Promise<unknown | null> {
  try {
    if (!(await isRealPathContainedInside(containmentRoot, filePath))) return null;
    const info = await stat(filePath);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null;
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function inspectPluginMcpDir(
  pluginDir: string,
  options: {
    hostSupportsPlaceholders?: boolean;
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
  if ((await isExistingDir(binDir)) && (await isRealPathContainedInside(root, binDir))) {
    binDirs.push(binDir);
  }

  const candidateFiles: Array<{ filePath: string; strictWrapper: boolean }> = [
    { filePath: join(root, ".mcp.json"), strictWrapper: false },
    { filePath: join(root, "mcp.json"), strictWrapper: false },
    { filePath: join(root, "gemini-extension.json"), strictWrapper: true },
  ];
  for (const { filePath, strictWrapper } of candidateFiles) {
    const doc = await readJsonFileSafe(filePath, root);
    if (!doc) continue;
    const inspected = await inspectMcpConfigObject(doc, {
      baseDir: root,
      pluginRoot: root,
      strictWrapper,
      hostSupportsPlaceholders: options.hostSupportsPlaceholders,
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
  const info = await stat(targetPath, { bigint: true }).catch(() => null);
  if (!info) return "-";
  if (!info.isDirectory()) {
    return `f:${info.mtimeNs.toString()}:${info.size.toString()}`;
  }
  const base = `d:${info.mtimeNs.toString()}`;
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
