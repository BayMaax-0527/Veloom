import { isApiProviderId } from "../../../packages/acp-gateway/src/Index.js";
import type {
  MarketplacePluginItem,
  McpServerConfig,
  PluginManifest,
  ProviderId,
  ProviderMentionContext,
  ProviderMentionPluginItem,
} from "../../../packages/shared/src/Types.js";
import {
  computeProviderLaunchFingerprint,
  invalidateProviderLaunchCache,
} from "./AcpProviderLaunchRegistry.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { engineSpawnEnv } from "./MainRuntimeEnv.js";
import { collectOfficialKeysFromNames, shouldPreferOfficialOverGenericMcp } from "./StdioMcpPathResolver.js";
import {
  discoverAntigravityPlugins,
  discoverClaudeInstalledPlugins,
  discoverCodexMarketplace,
} from "./PluginMarketplaceCodex.js";
import { isPluginCompatibleWithEngine } from "./PluginMarketplaceCommon.js";
import {
  collectProviderRules,
  dedupeMentionPlugins,
  type MentionPluginCandidate,
  scanAntigravityPluginsFallback,
} from "./ProviderMentionHelpers.js";

export {
  collectProviderRules,
  dedupeMentionPlugins,
  findProviderRule,
  normalizePluginDedupKey,
} from "./ProviderMentionHelpers.js";

const NATIVE_PLUGIN_CACHE_TTL_MS = 60_000;

interface CachedNativePlugins {
  expiresAt: number;
  revision: number;
  fingerprint: string;
  items: ProviderMentionPluginItem[];
}

const nativePluginCache = new Map<string, CachedNativePlugins>();
const nativePluginEpochs = new Map<string, number>();

export function invalidateProviderMentionCache(providerId?: ProviderId): void {
  if (providerId) {
    nativePluginCache.delete(providerId);
    nativePluginEpochs.set(providerId, (nativePluginEpochs.get(providerId) ?? 0) + 1);
  } else {
    for (const id of new Set([...nativePluginCache.keys(), ...nativePluginEpochs.keys()])) {
      nativePluginEpochs.set(id, (nativePluginEpochs.get(id) ?? 0) + 1);
    }
    nativePluginCache.clear();
  }
}

async function discoverNativePluginsForProvider(
  rt: MainRuntime,
  providerId: ProviderId
): Promise<ProviderMentionPluginItem[]> {
  if (isApiProviderId(providerId)) return [];
  const fingerprint = await computeProviderLaunchFingerprint(providerId, {
    codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    installDir: rt.cachedPreferences?.cliOverrides?.[providerId]?.installDir ?? null,
  }).catch(() => "");
  const cached = nativePluginCache.get(providerId);
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    cached.revision === rt.liveSessionRevision &&
    cached.fingerprint === fingerprint
  ) {
    return cached.items;
  }
  if (cached && cached.fingerprint !== fingerprint) {
    invalidateProviderLaunchCache(providerId);
  }

  const startEpoch = nativePluginEpochs.get(providerId) ?? 0;
  let items: ProviderMentionPluginItem[] = [];
  let authoritative = false;
  try {
    if (providerId === "antigravity" || providerId === "codex") {
      const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
      const info = providers.find((p) => p.id === providerId);
      const cliCmd = info?.cliPath || info?.launchCommand || (providerId === "antigravity" ? "agy" : "codex");
      const env = info ? await engineSpawnEnv(rt, info) : undefined;
      if (providerId === "antigravity") {
        const res = await discoverAntigravityPlugins({ agyCommand: cliCmd, env });
        if (res.available) {
          authoritative = true;
          items = res.installedItems
            .filter(
              (item) => item.enabled !== false && isPluginCompatibleWithEngine(item.engineScope, providerId)
            )
            .map(mapMarketplaceToMentionPlugin);
        } else {
          // Fast zero-subprocess fallback when `agy plugin list --json` times out or is busy
          items = await scanAntigravityPluginsFallback();
        }
      } else {
        const res = await discoverCodexMarketplace({
          codexCommand: cliCmd,
          fetchImpl: fetch,
          env,
          installedOnly: true,
        });
        if (res.available) {
          authoritative = true;
          items = res.installedItems
            .filter(
              (item) => item.enabled !== false && isPluginCompatibleWithEngine(item.engineScope, providerId)
            )
            .map(mapMarketplaceToMentionPlugin);
        }
      }
    } else if (providerId === "claude") {
      authoritative = true;
      items = (await discoverClaudeInstalledPlugins())
        .filter(
          (item) => item.enabled !== false && isPluginCompatibleWithEngine(item.engineScope, providerId)
        )
        .map(mapMarketplaceToMentionPlugin);
    }
  } catch {
    if (providerId === "antigravity") {
      items = await scanAntigravityPluginsFallback().catch(() => []);
    } else {
      items = [];
    }
  }

  if ((authoritative || items.length > 0) && (nativePluginEpochs.get(providerId) ?? 0) === startEpoch) {
    nativePluginCache.set(providerId, {
      expiresAt: Date.now() + (authoritative ? NATIVE_PLUGIN_CACHE_TTL_MS : 10_000),
      revision: rt.liveSessionRevision,
      fingerprint,
      items,
    });
  }
  return items;
}

function mapMarketplaceToMentionPlugin(item: MarketplacePluginItem): MentionPluginCandidate {
  const skillNames = (item.skills ?? []).map((s) => s.name).filter(Boolean);
  return {
    id: `plugin:${item.id}`,
    name: item.name,
    displayName: item.displayName || item.name,
    description: item.shortDescription || item.sourceName,
    sourceLabel: item.sourceName || "引擎插件",
    capabilities: item.capabilities ?? [],
    skillNames: skillNames.length > 0 ? skillNames : undefined,
    targetId: item.installedMcpId || item.installedPluginId || item.id,
    registrationKey: item.installedMcpId
      ? `mcp:${item.installedMcpId}`
      : item.installedPluginId
        ? `plugin:${item.installedPluginId}`
        : `native:${item.id}`,
  };
}

function mapVeloomPluginToMentionPlugin(plugin: PluginManifest): MentionPluginCandidate {
  const skillNames = (plugin.skills ?? []).map((s) => s.name).filter(Boolean);
  const caps = plugin.capabilities?.length
    ? plugin.capabilities
    : [
        ...(plugin.skillsCount > 0 ? ["skill"] : []),
        ...(plugin.mcpServersCount > 0 ? ["mcp"] : []),
        ...(plugin.cli ? ["cli"] : []),
      ];
  return {
    id: `plugin:veloom:${plugin.id}`,
    name: plugin.id,
    displayName: plugin.name || plugin.id,
    description: plugin.description || "Veloom 已启用插件",
    sourceLabel: plugin.bundled ? "内置插件" : "Veloom 插件",
    capabilities: caps,
    skillNames: skillNames.length > 0 ? skillNames : undefined,
    targetId: plugin.id,
    registrationKey: `plugin:${plugin.id}`,
  };
}

function mapMcpToMentionPlugin(server: McpServerConfig): MentionPluginCandidate {
  return {
    id: `plugin:mcp:${server.id}`,
    name: server.name || server.id,
    displayName: server.name || server.id,
    description:
      server.transport === "http" ? `MCP · ${server.url ?? "HTTP"}` : `MCP · ${server.command ?? "stdio"}`,
    sourceLabel: "MCP 服务",
    capabilities: ["mcp"],
    targetId: server.id,
    registrationKey: `mcp:${server.id}`,
  };
}

export async function listProviderMentionContext(
  rt: MainRuntime,
  providerId: ProviderId,
  projectRoot?: string | null
): Promise<ProviderMentionContext> {
  const [rules, nativePlugins, veloomPlugins, mcpServers] = await Promise.all([
    collectProviderRules(providerId, projectRoot),
    discoverNativePluginsForProvider(rt, providerId),
    rt.configStore.listPlugins().catch(() => [] as PluginManifest[]),
    rt.configStore.listMcpServers().catch(() => [] as McpServerConfig[]),
  ]);

  const rawPlugins: MentionPluginCandidate[] = [];
  const ownedMcpIds = new Set<string>();

  for (const item of nativePlugins) {
    rawPlugins.push(item);
  }

  const officialNativeKeys = collectOfficialKeysFromNames(
    nativePlugins
      .filter((item) => item.capabilities.includes("mcp"))
      .flatMap((item) => [item.name, item.displayName])
  );

  for (const plugin of veloomPlugins) {
    if (!plugin.enabled) continue;
    if (plugin.category === "memory" || plugin.id === "context-loom") continue;
    if (!isPluginCompatibleWithEngine(plugin.engineScope, providerId)) continue;
    // Align @mention visibility with runtime official-first MCP precedence for MCP-only Veloom plugins
    const isMcpOnlyPlugin =
      (plugin.mcpServers?.length ?? 0) > 0 && (plugin.skillsCount ?? 0) === 0 && !plugin.cli;
    if (
      isMcpOnlyPlugin &&
      plugin.mcpServers!.every((srv) =>
        shouldPreferOfficialOverGenericMcp(srv.name, srv.id, officialNativeKeys)
      )
    ) {
      for (const srv of plugin.mcpServers ?? []) {
        ownedMcpIds.add(srv.id);
      }
      continue;
    }
    rawPlugins.push(mapVeloomPluginToMentionPlugin(plugin));
    for (const srv of plugin.mcpServers ?? []) {
      ownedMcpIds.add(srv.id);
    }
  }

  for (const srv of mcpServers) {
    if (!srv.enabled || srv.name.trim().toLowerCase() === "veloom-workspace") continue;
    if (srv.source === "plugin" && ownedMcpIds.has(srv.id)) continue;
    if (shouldPreferOfficialOverGenericMcp(srv.name, srv.id, officialNativeKeys)) continue;
    rawPlugins.push(mapMcpToMentionPlugin(srv));
  }

  return {
    providerId,
    rules,
    plugins: dedupeMentionPlugins(rawPlugins),
  };
}
