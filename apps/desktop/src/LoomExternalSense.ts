import { ExternalMcpBridge } from "../../../packages/acp-gateway/src/Index.js";
import type { ConfigStore } from "../../../packages/config-store/src/Store.js";
import {
  filterReadOnlyToolNames,
  listExternalSources,
  type LoomKernel,
} from "../../../packages/context-loom/src/Index.js";
import type {
  LoomExternalSourceConfig,
  LoomSenseDeltaItem,
  PluginManifest,
} from "../../../packages/shared/src/Types.js";
import { collectDingtalk, createDwsReader, findDws } from "./Dingtalk.js";

export type EnhancedCliCollector = (params: {
  kernel: LoomKernel;
  source: LoomExternalSourceConfig;
  plugin: PluginManifest;
  signal?: AbortSignal;
}) => Promise<LoomSenseDeltaItem[]>;

const enhancedCliCollectors = new Map<string, EnhancedCliCollector>();

export function registerEnhancedCliCollector(pluginId: string, collector: EnhancedCliCollector): void {
  enhancedCliCollectors.set(pluginId, collector);
}

// Transparent enhanced read-only collector for the bundled DingTalk connector
// Registered strictly in the desktop app layer so packages/context-loom stays 100% vendor-neutral.
registerEnhancedCliCollector("veloom.connector.dingtalk", async ({ kernel, source, plugin, signal }) => {
  const command = plugin.cli?.command || "dws";
  const cliPath = await findDws(command);
  if (!cliPath) return [];
  const profile = plugin.settings?.defaultProfile?.trim() || "default";
  const groupId = plugin.settings?.defaultGroupId?.trim() || null;
  const cursorKey = `ext:${source.sourceId}`;
  const prevCursor = kernel.getIngestCursor(cursorKey);
  const until = new Date().toISOString();
  const from = prevCursor?.cursorValue || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const reader = createDwsReader(cliPath);
  const collected = await collectDingtalk(reader, { profile, groupId }, { from, until }, signal);
  const items: LoomSenseDeltaItem[] = [];

  if (collected.pendingTodos.length > 0) {
    items.push({
      sourceKey: `${cursorKey}:todos`,
      sourceKind: "external_plugin",
      sourceLocator: `${source.sourceId}/todos?until=${until}`,
      channelId: source.sourceId,
      isolationKey: `${source.sourceId}:todos`,
      eventAt: until,
      excerpt: [
        source.scopeInstruction ? `[巡检范围：${source.scopeInstruction}]` : "",
        `未完成待办（${collected.pendingTodos.length} 条）：`,
        ...collected.pendingTodos.slice(0, 20).map((t) => `- ${JSON.stringify(t)}`),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 6000),
      metadata: { pluginId: source.pluginId, scopeInstruction: source.scopeInstruction },
    });
  }

  for (const minute of collected.minuteSummaries.slice(0, 10)) {
    items.push({
      sourceKey: `${cursorKey}:minute:${minute.id}`,
      sourceKind: "external_plugin",
      sourceLocator: `${source.sourceId}/minutes/${minute.id}`,
      channelId: source.sourceId,
      isolationKey: `${source.sourceId}:minute:${minute.id}`,
      eventAt: until,
      excerpt: [
        source.scopeInstruction ? `[巡检范围：${source.scopeInstruction}]` : "",
        `会议听记《${minute.title}》：\n${minute.summary}`,
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 6000),
      metadata: { pluginId: source.pluginId, minuteId: minute.id, scopeInstruction: source.scopeInstruction },
    });
  }

  if (collected.groupMessages && collected.groupMessages.length > 0) {
    items.push({
      sourceKey: `${cursorKey}:group:${groupId ?? "default"}`,
      sourceKind: "external_plugin",
      sourceLocator: `${source.sourceId}/group/${groupId ?? "default"}?until=${until}`,
      channelId: source.sourceId,
      isolationKey: `${source.sourceId}:group:${groupId ?? "default"}`,
      eventAt: until,
      excerpt: [
        source.scopeInstruction ? `[巡检范围：${source.scopeInstruction}]` : "",
        `群聊增量消息（${collected.groupMessages.length} 条）：`,
        ...collected.groupMessages.slice(0, 30).map((m) => `- ${JSON.stringify(m)}`),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 6000),
      metadata: { pluginId: source.pluginId, groupId, scopeInstruction: source.scopeInstruction },
    });
  }

  kernel.setIngestCursor(cursorKey, until);
  return items;
});

function hasRequiredInputFields(schema: Record<string, unknown> | undefined): boolean {
  if (!schema || typeof schema !== "object") return false;
  const req = schema.required;
  return Array.isArray(req) && req.length > 0;
}

/**
 * Collects strictly READ-ONLY incremental slices from external plugins & MCP servers
 * explicitly enabled by the user for this specific project space.
 */
export async function collectOptedInExternalSources(params: {
  kernel: LoomKernel;
  configStore: ConfigStore;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<LoomSenseDeltaItem[]> {
  const { kernel, configStore, fetchImpl, signal } = params;
  const enabledSources = listExternalSources(kernel).filter((s) => s.enabled);
  if (enabledSources.length === 0) return [];

  const [plugins, mcpServers] = await Promise.all([
    configStore.listPlugins(),
    configStore.listMcpServersWithAuth(),
  ]);
  const out: LoomSenseDeltaItem[] = [];

  for (const source of enabledSources) {
    if (signal?.aborted) break;
    try {
      if (source.sourceType === "mcp") {
        const server = mcpServers.find(
          (m) => m.enabled && (m.id === source.pluginId || m.name === source.displayName || `mcp:${m.id}` === source.sourceId)
        );
        if (!server) continue;
        const bridge = new ExternalMcpBridge(fetchImpl);
        try {
          const connected = await bridge.connectServers([server], 10_000, signal);
          const allNames = connected.tools.map((t) => t.name);
          // Hard read-only filter: write/send/delete/create tools are NEVER allowed during Sense!
          const readOnlyNames = new Set(filterReadOnlyToolNames(allNames));
          const allowedOverride =
            source.allowedReadTools.length > 0 ? new Set(source.allowedReadTools) : null;

          const runnableTools = connected.tools
            .filter((t) => {
              if (!readOnlyNames.has(t.name)) return false;
              const shortName = t.name.includes("__") ? t.name.split("__").slice(1).join("__") : t.name;
              if (allowedOverride && !allowedOverride.has(t.name) && !allowedOverride.has(shortName)) {
                return false;
              }
              return !hasRequiredInputFields(t.inputSchema);
            })
            .slice(0, 4);

          const nowIso = new Date().toISOString();
          for (const tool of runnableTools) {
            if (signal?.aborted) break;
            const shortName = tool.name.includes("__") ? tool.name.split("__").slice(1).join("__") : tool.name;
            const res = await bridge.callTool(tool.name, {});
            if (res.isError || !res.outputText.trim()) continue;
            out.push({
              sourceKey: `ext:${source.sourceId}:${shortName}`,
              sourceKind: "external_plugin",
              sourceLocator: `mcp://${server.name}/${shortName}`,
              channelId: source.sourceId,
              isolationKey: `mcp:${server.name}:${shortName}`,
              eventAt: nowIso,
              excerpt: [
                source.scopeInstruction ? `[巡检范围：${source.scopeInstruction}]` : "",
                `[${server.name} · ${shortName}]\n${res.outputText.trim()}`,
              ]
                .filter(Boolean)
                .join("\n")
                .slice(0, 6000),
              metadata: {
                serverName: server.name,
                toolName: shortName,
                scopeInstruction: source.scopeInstruction,
              },
            });
          }
        } finally {
          await bridge.dispose();
        }
      } else if (source.sourceType === "cli") {
        const plugin = plugins.find((p) => p.enabled && p.id === source.pluginId);
        if (!plugin) continue;
        const collector = enhancedCliCollectors.get(plugin.id);
        if (collector) {
          const collected = await collector({ kernel, source, plugin, signal });
          out.push(...collected);
        }
      }
    } catch (error) {
      console.warn(`外部只读源「${source.displayName}」巡检跳过：`, error instanceof Error ? error.message : String(error));
    }
  }

  return out;
}
