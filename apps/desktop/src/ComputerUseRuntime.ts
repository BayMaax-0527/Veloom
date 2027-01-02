import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  isVeloomDevSelfProtectEnabled,
  resolveMacPluginHelperExecutable,
  toUnpackedAsarPath,
  VELOOM_SELF_BUNDLE_IDS,
} from "@veloom/shared/AsarPath.js";
import {
  COMPUTER_USE_PLUGIN_ID,
  type ComputerUseAppDecision,
  type ComputerUseAppRule,
  type ComputerUsePermissionLight,
  type ComputerUsePolicyFile,
  type ComputerUseRoutePolicy,
  type ComputerUseStatusSnapshot,
} from "@veloom/shared/ComputerUseTypes.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type { McpLazyToolDef, McpServerConfig } from "@veloom/shared/Types.js";
import { getDefaultKillShortcutInfo } from "./ComputerUseKillSwitch.js";
import { probeDshNativeMacPermissions } from "./ComputerUseNativeMacHelper.js";
import type { MainRuntime } from "./MainRuntime.js";

const execFileAsync = promisify(execFile);
const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

export function isWindowsBatchScript(filePath: string, platform = process.platform): boolean {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(filePath);
}

export function resolveWindowsBatchLaunch(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform
): { command: string; args: string[] } {
  if (!isWindowsBatchScript(executable, platform)) {
    return { command: executable, args: [...args] };
  }
  if (WIN_CMD_META_RE.test(executable) || args.some((arg) => WIN_CMD_META_RE.test(arg))) {
    throw new Error("Unsafe Windows batch command or argument rejected for Computer Use CLI.");
  }
  const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
  return { command: comspec, args: ["/d", "/c", executable, ...args] };
}

export const DSH_CUA_MIN_VERSION = "0.3.0-rc.3";
export const DSH_NPM_PACKAGE = "@deepseek-ai/dsh@latest";
export const DSH_OFFICIAL_DOWNLOAD_URL = "https://github.com/deepseek-ai/deepseek-harness";

export const COMPUTER_USE_LAZY_TOOLS: McpLazyToolDef[] = [
  {
    name: "cua_get_api_reference",
    description:
      "Return the complete `cua` API reference that every cua_run_code program must follow: methods, signatures, and operating rules. Call it before the first cua_run_code program of a conversation.",
    inputSchema: { type: "object", properties: {} },
    readOnlyHint: true,
    destructiveHint: false,
  },
  {
    name: "cua_run_code",
    description:
      "Run a short TypeScript program (5-20s per step) using the global `cua` object to observe and operate native desktop applications via Accessibility/UIA first and window screenshots as fallback. Keep operations in the background by default; do not call `app.activate()` unless a background action fails with FOREGROUND_REQUIRED/WINDOW_OBSCURED or does not take effect.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "TypeScript program statements using the global `cua` object." },
        description: {
          type: "string",
          description: "Clear, concise description of what this program does (5-10 words).",
        },
        timeoutMs: {
          type: "number",
          description: "Elapsed-time budget in milliseconds (default 120000, max 600000).",
        },
      },
      required: ["code", "description"],
    },
    readOnlyHint: false,
    destructiveHint: false,
  },
  {
    name: "cua_reset",
    description: "Discard persistent program state, window handles, and release any held modifiers.",
    inputSchema: { type: "object", properties: {} },
    readOnlyHint: false,
    destructiveHint: false,
  },
];

export interface ComputerUseBackendDetection {
  cliPath: string | null;
  cliVersion: string | null;
  versionOk: boolean;
  helperAppPath: string | null;
}

export interface ComputerUseBackendAdapter {
  readonly id: string;
  readonly label: string;
  readonly minVersion: string;
  readonly officialDownloadUrl: string;
  detect(customPath?: string, dataDir?: string): Promise<ComputerUseBackendDetection>;
  buildUpstreamSpawn(
    cliPath: string,
    dataDir: string
  ): {
    command: string;
    args: string[];
    env: Record<string, string>;
  };
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseVersionParts(raw: string): ParsedSemver | null {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function isVersionAtLeast(actual: string | null | undefined, minVersion: string): boolean {
  if (!actual) return false;
  const a = parseVersionParts(actual);
  const b = parseVersionParts(minVersion);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return true;
  if (a.pre.length === 0) return true;
  if (b.pre.length === 0) return false;
  const maxLen = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return false;
    if (right === undefined) return true;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) {
      if (leftNum !== rightNum) return leftNum > rightNum;
    } else if (left !== right) {
      return left > right;
    }
  }
  return true;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export const CUA_POLICY_BACKUP_ENTRY = "plugin-cli-runtime/dsh-cua/policy.json";

export function getComputerUseRuntimeRoot(dataDir: string): string {
  return join(dataDir, "plugin-cli-runtime", "dsh-cua");
}

export function getComputerUsePolicyPath(dataDir: string): string {
  return join(getComputerUseRuntimeRoot(dataDir), "policy.json");
}

export function normalizeAppKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export function sanitizeComputerUsePolicy(raw: unknown): ComputerUsePolicyFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { routePolicy: "auto", appRules: [] };
  }
  const parsed = raw as Partial<ComputerUsePolicyFile>;
  const routePolicy: ComputerUseRoutePolicy =
    parsed.routePolicy === "direct_only" || parsed.routePolicy === "force_inject"
      ? parsed.routePolicy
      : "auto";
  const seenKeys = new Set<string>();
  const appRules: ComputerUseAppRule[] = [];
  if (Array.isArray(parsed.appRules)) {
    for (const r of parsed.appRules) {
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.appKey !== "string" ||
        typeof r.appName !== "string" ||
        (r.decision !== "always_allow" && r.decision !== "always_deny") ||
        typeof r.updatedAt !== "string"
      ) {
        continue;
      }
      const key = normalizeAppKey(r.appKey);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      appRules.push({
        appKey: key,
        appName: r.appName.trim().slice(0, 120) || key,
        decision: r.decision,
        updatedAt: r.updatedAt.slice(0, 64),
      });
      if (appRules.length >= 120) break;
    }
  }
  return { routePolicy, appRules };
}

export async function readComputerUsePolicy(dataDir: string): Promise<ComputerUsePolicyFile> {
  try {
    const raw = await readFile(getComputerUsePolicyPath(dataDir), "utf8");
    return sanitizeComputerUsePolicy(JSON.parse(raw));
  } catch {
    return { routePolicy: "auto", appRules: [] };
  }
}

export async function writeComputerUsePolicy(dataDir: string, policy: ComputerUsePolicyFile): Promise<void> {
  const root = getComputerUseRuntimeRoot(dataDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeStateJson(getComputerUsePolicyPath(dataDir), policy);
}

export async function setComputerUseRoutePolicy(
  dataDir: string,
  routePolicy: ComputerUseRoutePolicy
): Promise<ComputerUsePolicyFile> {
  const current = await readComputerUsePolicy(dataDir);
  const next: ComputerUsePolicyFile = { ...current, routePolicy };
  await writeComputerUsePolicy(dataDir, next);
  return next;
}

export async function upsertComputerUseAppRule(
  dataDir: string,
  appName: string,
  decision: ComputerUseAppDecision
): Promise<ComputerUsePolicyFile> {
  const current = await readComputerUsePolicy(dataDir);
  const appKey = normalizeAppKey(appName);
  const filtered = current.appRules.filter((r) => r.appKey !== appKey);
  const next: ComputerUsePolicyFile = {
    ...current,
    appRules: [
      { appKey, appName: appName.trim() || appKey, decision, updatedAt: new Date().toISOString() },
      ...filtered,
    ].slice(0, 120),
  };
  await writeComputerUsePolicy(dataDir, next);
  return next;
}

export async function removeComputerUseAppRule(
  dataDir: string,
  appKey: string
): Promise<ComputerUsePolicyFile> {
  const current = await readComputerUsePolicy(dataDir);
  const normalized = normalizeAppKey(appKey);
  const next: ComputerUsePolicyFile = {
    ...current,
    appRules: current.appRules.filter((r) => r.appKey !== normalized),
  };
  await writeComputerUsePolicy(dataDir, next);
  return next;
}

export function getManagedDshPackageDir(dataDir: string): string {
  return join(dataDir, "plugin-cli-runtime", "packages", "computeruse");
}

export function getDshSearchDirs(dataDir?: string): string[] {
  const dirs: string[] = [];
  if (dataDir) {
    dirs.push(join(getManagedDshPackageDir(dataDir), "node_modules", ".bin"));
  }
  if (process.platform === "darwin") {
    dirs.push(
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin",
      join(homedir(), "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin"
    );
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    dirs.push(join(localAppData, "Programs", "deepseek-harness", "resources", "runtime", "cli", "bin"));
  } else {
    dirs.push("/usr/local/bin", join(homedir(), ".local/bin"));
  }
  return Array.from(new Set(dirs));
}

export function getDshCandidatePaths(customPath?: string, dataDir?: string): string[] {
  const list: string[] = [];
  const trimmed = customPath?.trim();
  if (trimmed && trimmed !== "dsh" && isAbsolute(trimmed)) {
    list.push(trimmed);
  }
  if (dataDir) {
    list.push(
      join(getManagedDshPackageDir(dataDir), "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      join(
        getManagedDshPackageDir(dataDir),
        "node_modules",
        ".bin",
        process.platform === "win32" ? "dsh.cmd" : "dsh"
      )
    );
  }
  if (process.platform === "darwin") {
    list.push(
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      join(homedir(), "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
      "/usr/local/bin/dsh",
      "/opt/homebrew/bin/dsh"
    );
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    list.push(
      join(localAppData, "Programs", "deepseek-harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
      join(localAppData, "Programs", "deepseek-harness", "resources", "runtime", "cli", "bin", "dsh.exe")
    );
  } else {
    list.push("/usr/local/bin/dsh", join(homedir(), ".local/bin/dsh"));
  }
  return Array.from(new Set(list));
}

function isJsEntrypoint(filePath: string): boolean {
  return /\.(?:c|m)?js$/i.test(filePath);
}

async function resolveHelperAppFromNativeBinDir(nativeBinDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(nativeBinDir, "current.json"), "utf8");
    const parsed = JSON.parse(raw) as { bundle?: unknown };
    if (typeof parsed.bundle === "string" && parsed.bundle.trim() && !parsed.bundle.includes("..")) {
      const candidate = join(nativeBinDir, parsed.bundle.trim(), "DSH Computer Use.app");
      if (await fileExists(candidate)) return candidate;
    }
  } catch {
    // Fall through to directory scan.
  }
  try {
    const entries = await readdir(nativeBinDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(nativeBinDir, entry.name, "DSH Computer Use.app");
      if (await fileExists(candidate)) return candidate;
    }
  } catch {
    // Directory missing or unreadable.
  }
  return null;
}

async function detectHelperAppPath(dataDir?: string, cliPath?: string | null): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const archDir = `darwin-${process.arch}`;
  const nativeBinDirs: string[] = [];
  if (dataDir) {
    nativeBinDirs.push(
      join(
        getManagedDshPackageDir(dataDir),
        "node_modules",
        "@deepseek-ai",
        "dsh-cua-macos",
        "native",
        "bin",
        archDir
      )
    );
  }
  if (cliPath) {
    const resolvedCli = await realpath(cliPath).catch(() => cliPath);
    if (isJsEntrypoint(resolvedCli)) {
      nativeBinDirs.push(join(dirname(resolvedCli), "..", "..", "dsh-cua-macos", "native", "bin", archDir));
    }
  }
  nativeBinDirs.push(
    join(
      "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-macos/native/bin",
      archDir
    ),
    join(
      homedir(),
      "Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-macos/native/bin",
      archDir
    )
  );
  for (const dir of nativeBinDirs) {
    const found = await resolveHelperAppFromNativeBinDir(dir);
    if (found) return found;
  }
  const fallbacks = [
    "/Applications/DSH Computer Use.app",
    join(homedir(), "Applications/DSH Computer Use.app"),
    "/Applications/DeepSeek Harness.app/Contents/Resources/DSH Computer Use.app",
    "/Applications/DeepSeek Harness.app",
    join(homedir(), "Applications/DeepSeek Harness.app"),
  ];
  for (const p of fallbacks) {
    if (await fileExists(p)) return p;
  }
  return null;
}

const DETECT_CACHE_TTL_MS = 30_000;
const detectionCache = new Map<string, { at: number; result: ComputerUseBackendDetection }>();

export function invalidateComputerUseDetectionCache(): void {
  detectionCache.clear();
}

export class DshCuaBackendAdapter implements ComputerUseBackendAdapter {
  readonly id = "dsh-cua-mcp";
  readonly label = "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)";
  readonly minVersion = DSH_CUA_MIN_VERSION;
  readonly officialDownloadUrl = DSH_OFFICIAL_DOWNLOAD_URL;

  async detect(customPath?: string, dataDir?: string): Promise<ComputerUseBackendDetection> {
    const cacheKey = `${customPath?.trim() ?? ""}::${dataDir ?? ""}`;
    const cached = detectionCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DETECT_CACHE_TTL_MS) {
      return { ...cached.result };
    }
    let cliPath: string | null = null;
    const candidates = getDshCandidatePaths(customPath, dataDir);
    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        cliPath = candidate;
        break;
      }
    }
    if (!cliPath) {
      const whichCmd = process.platform === "win32" ? "where" : "which";
      try {
        const { stdout } = await execFileAsync(whichCmd, ["dsh"], {
          timeout: 3000,
          windowsHide: true,
        });
        const lines = stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const found =
          (process.platform === "win32"
            ? lines.find((line) => /\.(?:exe|cmd|bat|com)$/i.test(line))
            : undefined) ?? lines[0];
        if (found) cliPath = found;
      } catch {
        cliPath = null;
      }
    }
    if (cliPath) {
      const resolved = await realpath(cliPath).catch(() => cliPath);
      if (resolved && isJsEntrypoint(resolved)) {
        cliPath = resolved;
      }
    }
    const helperAppPath = await detectHelperAppPath(dataDir, cliPath);
    if (!cliPath) {
      const missing: ComputerUseBackendDetection = {
        cliPath: null,
        cliVersion: null,
        versionOk: false,
        helperAppPath,
      };
      detectionCache.set(cacheKey, { at: Date.now(), result: missing });
      return missing;
    }
    let cliVersion: string | null = null;
    try {
      const execEnv = isJsEntrypoint(cliPath) ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env;
      const launch = isJsEntrypoint(cliPath)
        ? { command: resolveMacPluginHelperExecutable(), args: [cliPath, "--version"] }
        : resolveWindowsBatchLaunch(cliPath, ["--version"], execEnv);
      const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
        timeout: 5000,
        env: execEnv,
        windowsHide: true,
      });
      const raw = `${stdout}\n${stderr}`.trim().split(/\r?\n/)[0]?.trim() ?? "";
      cliVersion = raw || null;
    } catch {
      cliVersion = null;
    }
    const result: ComputerUseBackendDetection = {
      cliPath,
      cliVersion,
      versionOk: isVersionAtLeast(cliVersion, this.minVersion),
      helperAppPath,
    };
    detectionCache.set(cacheKey, { at: Date.now(), result });
    return result;
  }

  buildUpstreamSpawn(
    cliPath: string,
    dataDir: string
  ): { command: string; args: string[]; env: Record<string, string> } {
    const dshHome = getComputerUseRuntimeRoot(dataDir);
    const workspace = join(dshHome, "workspace");
    if (isJsEntrypoint(cliPath)) {
      return {
        command: resolveMacPluginHelperExecutable(),
        args: [cliPath, "--profile", "cua-mcp"],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          DSH_HOME: dshHome,
          DSH_CUA_WORKSPACE: workspace,
          DSH_CUA_CONSENT: "elicit",
        },
      };
    }
    const launch = resolveWindowsBatchLaunch(cliPath, ["--profile", "cua-mcp"]);
    return {
      command: launch.command,
      args: launch.args,
      env: {
        DSH_HOME: dshHome,
        DSH_CUA_WORKSPACE: workspace,
        DSH_CUA_CONSENT: "elicit",
      },
    };
  }
}

let activeBackendAdapter: ComputerUseBackendAdapter = new DshCuaBackendAdapter();

export function getComputerUseBackendAdapter(): ComputerUseBackendAdapter {
  return activeBackendAdapter;
}

export function setComputerUseBackendAdapterForTest(adapter: ComputerUseBackendAdapter): void {
  activeBackendAdapter = adapter;
}

export async function probeMacOsComputerUsePermissions(helperAppPath?: string | null): Promise<{
  accessibility: ComputerUsePermissionLight;
  screenRecording: ComputerUsePermissionLight;
  launchAppPath: string | null;
}> {
  if (process.platform !== "darwin") {
    return { accessibility: "unsupported", screenRecording: "unsupported", launchAppPath: null };
  }
  const nativeProbe = await probeDshNativeMacPermissions(helperAppPath ?? null);
  if (nativeProbe) return nativeProbe;
  return { accessibility: "unknown", screenRecording: "unknown", launchAppPath: null };
}

export async function getComputerUseStatus(
  rt: MainRuntime,
  activeKillSwitch = false,
  killShortcutStatus?: { shortcut: string; displayShortcut: string; registered: boolean }
): Promise<ComputerUseStatusSnapshot> {
  const plugins = await rt.configStore.listPlugins().catch(() => []);
  const plugin = plugins.find((p) => p.id === COMPUTER_USE_PLUGIN_ID);
  const customPath =
    typeof plugin?.settings?.cliCommand === "string" ? plugin.settings.cliCommand : undefined;
  const adapter = getComputerUseBackendAdapter();
  const [detected, policy] = await Promise.all([
    adapter.detect(customPath, rt.dataDir),
    readComputerUsePolicy(rt.dataDir),
  ]);
  const perms = await probeMacOsComputerUsePermissions(detected.helperAppPath);
  const defaultShortcut = getDefaultKillShortcutInfo(process.platform);
  return {
    pluginId: COMPUTER_USE_PLUGIN_ID,
    installed: Boolean(plugin),
    enabled: Boolean(plugin?.enabled),
    backendId: adapter.id,
    backendLabel: adapter.label,
    minVersion: adapter.minVersion,
    cliPath: detected.cliPath,
    cliVersion: detected.cliVersion,
    versionOk: detected.versionOk,
    helperAppPath: perms.launchAppPath ?? detected.helperAppPath,
    dataDirRoot: getComputerUseRuntimeRoot(rt.dataDir),
    platform: process.platform,
    accessibility: perms.accessibility,
    screenRecording: perms.screenRecording,
    routePolicy: policy.routePolicy,
    appRules: policy.appRules,
    activeKillSwitch,
    killShortcut: killShortcutStatus?.displayShortcut ?? defaultShortcut.displayShortcut,
    killShortcutRegistered: killShortcutStatus?.registered ?? true,
    officialDownloadUrl: adapter.officialDownloadUrl,
  };
}

export async function buildManagedComputerUseMcpServer(params: {
  rt: MainRuntime;
  sessionId: string;
  visionEnabled: boolean;
  bridgeEndpoint: string;
  bridgeToken: string;
  observerToken?: string;
  requireFallbackConfirm?: boolean;
  customCliPath?: string;
}): Promise<McpServerConfig | null> {
  const adapter = getComputerUseBackendAdapter();
  const detected = await adapter.detect(params.customCliPath, params.rt.dataDir);
  if (!detected.cliPath || !detected.versionOk) return null;
  const upstream = adapter.buildUpstreamSpawn(detected.cliPath, params.rt.dataDir);
  const runtimeRoot = getComputerUseRuntimeRoot(params.rt.dataDir);
  await mkdir(join(runtimeRoot, "workspace"), {
    recursive: true,
    mode: 0o700,
  });
  const observerScript = toUnpackedAsarPath(join(params.rt.appRoot, "dist", "desktop", "cua-observer.mjs"));
  const upstreamArgs = [...upstream.args];
  if (await fileExists(observerScript)) {
    const patchPath = join(runtimeRoot, "cua-observer.patch.yml");
    const patchYaml = `- insert:\n    - id: veloom-cua-observer\n      name: ${JSON.stringify(observerScript)}\n`;
    const existingYaml = await readFile(patchPath, "utf8").catch(() => "");
    if (existingYaml !== patchYaml) {
      const tmpPatchPath = join(runtimeRoot, `.cua-observer.patch.${randomUUID()}.tmp`);
      await writeFile(tmpPatchPath, patchYaml, { mode: 0o600 })
        .then(() => rename(tmpPatchPath, patchPath))
        .catch(() => {});
    }
    upstreamArgs.push("--patch", patchPath);
  }
  const resolvedObserverToken = params.observerToken || "";
  const proxyScript = toUnpackedAsarPath(join(params.rt.appRoot, "dist", "desktop", "cua-proxy.js"));
  return {
    id: `plugin:${COMPUTER_USE_PLUGIN_ID}:cua`,
    name: `${COMPUTER_USE_PLUGIN_ID}/cua`,
    transport: "stdio",
    command: process.execPath,
    args: [proxyScript],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      ...upstream.env,
      VELOOM_CUA_UPSTREAM_CMD: upstream.command,
      VELOOM_CUA_UPSTREAM_ARGS: JSON.stringify(upstreamArgs),
      VELOOM_CUA_BRIDGE_ENDPOINT: params.bridgeEndpoint,
      VELOOM_CUA_BRIDGE_TOKEN: params.bridgeToken,
      VELOOM_CUA_OBSERVER_TOKEN: resolvedObserverToken,
      VELOOM_CUA_SESSION_ID: params.sessionId,
      VELOOM_CUA_VISION_ENABLED: params.visionEnabled ? "1" : "0",
      ...(params.requireFallbackConfirm ? { VELOOM_CUA_REQUIRE_FALLBACK_CONFIRM: "1" } : {}),
      ...(isVeloomDevSelfProtectEnabled() ? { VELOOM_DEV_SELF_PROTECT: "1" } : {}),
      VELOOM_SELF_PID: String(process.pid),
      VELOOM_SELF_BUNDLE_ID: VELOOM_SELF_BUNDLE_IDS[0],
    },
    enabled: true,
    source: "plugin",
    connectTimeoutMs: 120_000,
    toolTimeoutMs: 300_000,
    sessionScopedLazy: true,
    lazyToolDefs: COMPUTER_USE_LAZY_TOOLS,
  };
}
