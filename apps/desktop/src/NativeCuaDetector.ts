import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type * as acp from "@agentclientprotocol/sdk";
import { COMPUTER_USE_PLUGIN_ID, type ComputerUseRoutePolicy } from "@veloom/shared/ComputerUseTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { isPluginCompatibleWithEngine } from "@veloom/shared/Types.js";
import { resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { ensureComputerUseApprovalBridge } from "./ComputerUseApprovalBridge.js";
import {
  buildManagedComputerUseMcpServer,
  getComputerUseRuntimeRoot,
  readComputerUsePolicy,
} from "./ComputerUseRuntime.js";
import type { MainRuntime } from "./MainRuntime.js";
import { CAP_COMPUTER_USE, collectOfficialKeysFromNames } from "./StdioMcpPathResolver.js";

const execFileAsync = promisify(execFile);

const BINARY_SNIFF_TIMEOUT_MS = 2_500;
const NATIVE_CUA_COMMANDS = new Set(["computer", "computer-use", "computer_use", "cua"]);

export interface NativeCuaCacheEntry {
  binaryFingerprint: string;
  platform: string;
  hasNativeCua: boolean;
  source: "handshake" | "commands" | "binary_help";
  detectedAt: string;
}

interface NativeCuaCacheFile {
  entries: Record<string, NativeCuaCacheEntry>;
}

const inflightSniffs = new Set<string>();

function cachePath(dataDir: string): string {
  return join(getComputerUseRuntimeRoot(dataDir), "native-cua-cache.json");
}

async function readCache(dataDir: string): Promise<NativeCuaCacheFile> {
  try {
    const raw = await readFile(cachePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<NativeCuaCacheFile>;
    if (parsed.entries && typeof parsed.entries === "object") {
      return { entries: parsed.entries };
    }
  } catch {
    // fresh cache
  }
  return { entries: {} };
}

async function writeCacheEntry(
  dataDir: string,
  providerId: string,
  entry: NativeCuaCacheEntry
): Promise<void> {
  const file = await readCache(dataDir);
  file.entries[providerId] = entry;
  await mkdir(getComputerUseRuntimeRoot(dataDir), { recursive: true, mode: 0o700 });
  await writeStateJson(cachePath(dataDir), file);
}

export async function computeCliBinaryFingerprint(cliPath?: string | null): Promise<string> {
  if (!cliPath?.trim()) return "";
  try {
    const real = await realpath(cliPath).catch(() => cliPath);
    const info = await stat(real, { bigint: true });
    if (!info.isFile()) return "";
    return `${real}:${info.mtimeNs.toString()}:${info.size.toString()}`;
  } catch {
    return "";
  }
}

export function detectNativeCuaFromHandshake(input: {
  agentCapabilities?: acp.AgentCapabilities | null;
  configOptions?: ReadonlyArray<acp.SessionConfigOption> | null;
  modes?: acp.SessionModeState | null;
  commands?: ReadonlyArray<{ name: string; description?: string }> | null;
}): { detected: boolean; source?: "handshake" | "commands" } {
  const meta = (input.agentCapabilities as { _meta?: Record<string, unknown> } | undefined)?._meta;
  if (meta && typeof meta === "object") {
    for (const key of ["computerUse", "computer_use", "nativeComputerUse", "cua"]) {
      const val = meta[key];
      if (val === true) return { detected: true, source: "handshake" };
      if (val && typeof val === "object" && (val as { enabled?: unknown }).enabled !== false) {
        return { detected: true, source: "handshake" };
      }
    }
  }

  for (const opt of input.configOptions ?? []) {
    const hay = `${opt.id} ${opt.name ?? ""}`.toLowerCase();
    if (
      (hay.includes("computer-use") || hay.includes("computer_use") || hay === "cua") &&
      String(opt.currentValue ?? "").toLowerCase() !== "off" &&
      String(opt.currentValue ?? "").toLowerCase() !== "false" &&
      String(opt.currentValue ?? "").toLowerCase() !== "disabled"
    ) {
      return { detected: true, source: "handshake" };
    }
  }

  for (const mode of input.modes?.availableModes ?? []) {
    const hay = `${mode.id} ${mode.name ?? ""}`.toLowerCase();
    if (hay.includes("computer-use") || hay.includes("computer_use")) {
      return { detected: true, source: "handshake" };
    }
  }

  for (const cmd of input.commands ?? []) {
    const normalized = cmd.name.trim().replace(/^\/+/, "").toLowerCase();
    if (NATIVE_CUA_COMMANDS.has(normalized)) {
      return { detected: true, source: "commands" };
    }
  }

  return { detected: false };
}

export async function recordNativeCuaSignal(params: {
  dataDir: string;
  providerId: string;
  cliPath?: string | null;
  hasNativeCua: boolean;
  source: "handshake" | "commands" | "binary_help";
}): Promise<void> {
  const binaryFingerprint = await computeCliBinaryFingerprint(params.cliPath);
  if (!binaryFingerprint) return;
  await writeCacheEntry(params.dataDir, params.providerId, {
    binaryFingerprint,
    platform: process.platform,
    hasNativeCua: params.hasNativeCua,
    source: params.source,
    detectedAt: new Date().toISOString(),
  }).catch(() => {});
}

export async function readCachedNativeCuaSignal(params: {
  dataDir: string;
  providerId: string;
  cliPath?: string | null;
}): Promise<NativeCuaCacheEntry | null> {
  const binaryFingerprint = await computeCliBinaryFingerprint(params.cliPath);
  if (!binaryFingerprint) return null;
  const cache = await readCache(params.dataDir);
  const entry = cache.entries[params.providerId];
  if (!entry) return null;
  if (entry.binaryFingerprint !== binaryFingerprint || entry.platform !== process.platform) {
    return null;
  }
  return entry;
}

export function sniffHelpTextForNativeCua(helpOutput: string): boolean {
  const lower = helpOutput.toLowerCase();
  if (!lower.trim()) return false;
  // Strip explicit false-positive CLI names before checking native computer-use flags/subcommands.
  const scrubbed = lower.replace(/remote-desktop-commander|desktop-commander/g, "");
  return /(?:--computer-use\b|--enable-computer-use\b|\bcomputer-use\b\s+(?:enable|start|mcp|server|agent)|\bsubcommand[s]?:[^\n]*\bcomputer-use\b)/i.test(
    scrubbed
  );
}

/**
 * Layer 3: Async background 2500ms binary feature sniff triggered only when a CLI
 * binary's `mtimeNs + size` fingerprint changes and has no cached entry yet.
 */
export function scheduleBackgroundBinaryCuaSniff(params: {
  dataDir: string;
  providerId: string;
  cliPath?: string | null;
  env?: Record<string, string | undefined>;
}): void {
  const cliPath = params.cliPath?.trim();
  if (!cliPath) return;
  const inflightKey = `${params.providerId}::${cliPath}`;
  if (inflightSniffs.has(inflightKey)) return;
  inflightSniffs.add(inflightKey);

  void (async () => {
    try {
      const existing = await readCachedNativeCuaSignal({
        dataDir: params.dataDir,
        providerId: params.providerId,
        cliPath,
      });
      if (existing) return;
      let stdout = "";
      let stderr = "";
      try {
        const launch = resolveSafeSpawnCommand(cliPath, ["--help"], params.env ?? process.env);
        const res = await execFileAsync(launch.command, launch.args, {
          timeout: BINARY_SNIFF_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          env: params.env,
          windowsHide: true,
        });
        stdout = res.stdout;
        stderr = res.stderr;
      } catch {
        // ignore failed help sniff
      }
      const detected = sniffHelpTextForNativeCua(`${stdout}\n${stderr}`);
      await recordNativeCuaSignal({
        dataDir: params.dataDir,
        providerId: params.providerId,
        cliPath,
        hasNativeCua: detected,
        source: "binary_help",
      });
    } finally {
      inflightSniffs.delete(inflightKey);
    }
  })();
}

export interface AcpCuaInjectionDecision {
  inject: boolean;
  reason:
    | "plugin_disabled"
    | "scheduled_forbidden"
    | "policy_direct_only"
    | "policy_force_inject"
    | "backed_off_layer1_official_mcp"
    | "backed_off_layer2_or_3_native_signal"
    | "injected_gap_fill";
}

/**
 * Only session-bound servers and explicit live handshake signals influence automatic routing.
 * Decides whether Veloom should inject its managed `veloom.tool.computer-use` MCP proxy
 * or cleanly back off to the host CLI's native Computer Use driver.
 */
export function evaluateAcpComputerUseInjectionDecision(params: {
  pluginEnabled: boolean;
  isScheduledTask?: boolean;
  routePolicy: ComputerUseRoutePolicy;
  officialToolKeys?: ReadonlySet<string>;
  cachedNativeSignal?: NativeCuaCacheEntry | null;
  liveHandshakeDetected?: boolean;
}): AcpCuaInjectionDecision {
  if (params.isScheduledTask) {
    return { inject: false, reason: "scheduled_forbidden" };
  }
  if (!params.pluginEnabled) {
    return { inject: false, reason: "plugin_disabled" };
  }
  if (params.routePolicy === "direct_only") {
    return { inject: false, reason: "policy_direct_only" };
  }
  if (params.routePolicy === "force_inject") {
    return { inject: true, reason: "policy_force_inject" };
  }
  // Only a live capability or a server included in this session can replace the proxy.
  if (params.officialToolKeys?.has(CAP_COMPUTER_USE)) {
    return { inject: false, reason: "backed_off_layer1_official_mcp" };
  }
  if (params.liveHandshakeDetected) {
    return { inject: false, reason: "backed_off_layer2_or_3_native_signal" };
  }
  return { inject: true, reason: "injected_gap_fill" };
}

/**
 * Dual-side vision gate for ACP CLI mode:
 * Requires BOTH ACP handshake `promptCapabilities.image !== false` AND a model that
 * is not explicitly known to be text-only in ModelRegistry.
 */
export function evaluateAcpVisionSupport(params: {
  promptCapabilities?: { image?: boolean | null } | null;
  modelId?: string | null;
}): boolean {
  if (params.promptCapabilities?.image === false) return false;
  if (params.modelId && modelSupportsVision(params.modelId) === false) return false;
  return true;
}

export async function resolveAcpExtraMcpServersWithCua(params: {
  rt: MainRuntime;
  providerId: string;
  cliPath?: string | null;
  sessionId: string;
  modelId?: string | null;
  agentCapabilities?: acp.AgentCapabilities | null;
  extraMcpServers: ReadonlyArray<acp.McpServer>;
  env?: Record<string, string | undefined>;
  isScheduledTask?: boolean;
}): Promise<acp.McpServer[]> {
  const { rt, providerId, sessionId, modelId, agentCapabilities } = params;
  const liveHandshakeCua = detectNativeCuaFromHandshake({ agentCapabilities });
  const out: acp.McpServer[] = [...params.extraMcpServers];
  try {
    const [plugins, cuaPolicy] = await Promise.all([
      rt.configStore.listPlugins(),
      readComputerUsePolicy(rt.dataDir),
    ]);
    const cuaPlugin = plugins.find(
      (p) =>
        p.id === COMPUTER_USE_PLUGIN_ID &&
        p.enabled &&
        isPluginCompatibleWithEngine(p.engineScope, providerId)
    );
    const decision = evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: Boolean(cuaPlugin),
      isScheduledTask: params.isScheduledTask,
      routePolicy: cuaPolicy.routePolicy,
      officialToolKeys: collectOfficialKeysFromNames(params.extraMcpServers.map((s) => s.name)),
      liveHandshakeDetected: liveHandshakeCua.detected,
    });
    if (decision.inject && cuaPlugin) {
      const bridge = await ensureComputerUseApprovalBridge(rt);
      const sessionTokens = bridge.issueSessionTokens(sessionId);
      const visionEnabled = evaluateAcpVisionSupport({
        promptCapabilities: agentCapabilities?.promptCapabilities,
        modelId,
      });
      const cuaServer = await buildManagedComputerUseMcpServer({
        rt,
        sessionId,
        visionEnabled,
        bridgeEndpoint: bridge.endpoint,
        bridgeToken: sessionTokens.controlToken,
        observerToken: sessionTokens.observerToken,
        requireFallbackConfirm: Boolean(rt.cuaKillSwitchTrippedSessions?.has(sessionId)),
        customCliPath:
          typeof cuaPlugin.settings?.cliCommand === "string" ? cuaPlugin.settings.cliCommand : undefined,
      });
      if (cuaServer && cuaServer.transport === "stdio" && cuaServer.command) {
        out.push({
          name: "veloom-computer-use",
          command: cuaServer.command,
          args: cuaServer.args ?? [],
          env: Object.entries(cuaServer.env ?? {}).map(([name, value]) => ({ name, value })),
        });
      }
    }
  } catch {
    // Never block ACP session startup on optional CUA plugin injection errors.
  }
  return out;
}
