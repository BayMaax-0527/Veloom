import type {
  MarketplaceCatalogResponse, MarketplacePluginItem, McpServerConfig, PluginAuthProbeResult, PluginAuthState, PluginManifest, ScheduledTaskRecord,
} from "../../../shared/src/Types.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";

export function readArgs(text: string): string[] {
  if (!text.trim()) return [];
  const args: unknown = JSON.parse(text);
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) throw new Error("参数请填写 JSON 字符串数组，例如 [\"--port\", \"8080\"]");
  return args;
}

const OPEN_CATEGORY_ORDER = [
  "知识与文档",
  "开发与代码",
  "协作与办公",
  "数据与数据库",
  "搜索与联网",
  "云服务与运维",
  "设计与媒体",
  "其他工具",
];

export function categorySortIndex(cat: string): number {
  const idx = OPEN_CATEGORY_ORDER.indexOf(cat);
  return idx >= 0 ? idx : OPEN_CATEGORY_ORDER.length;
}

export function normalizeUnifiedCategory(rawCat: string): string {
  const cat = (rawCat || "").trim();
  if (OPEN_CATEGORY_ORDER.includes(cat)) return cat;
  const low = cat.toLowerCase();
  if (/cloud|infra|devops|security|monitor|运维|安全|云服务/.test(low)) return "云服务与运维";
  if (/design|creativ|media|image|video|audio|visual|设计|影音|媒体|创意/.test(low)) return "设计与媒体";
  if (/doc|wiki|knowledge|note|research|education|writing|文档|知识|笔记|研究/.test(low)) return "知识与文档";
  if (/dev|code|coding|engineer|git|terminal|build|test|开发|代码|编程/.test(low)) return "开发与代码";
  if (/productiv|comm|collab|office|mail|calendar|crm|sales|support|business|market|办公|工作效率|协作/.test(low)) return "协作与办公";
  if (/data|analytic|sql|finance|payment|数据|分析|金融/.test(low)) return "数据与数据库";
  if (/search|web|news|travel|map|搜索|联网|地理/.test(low)) return "搜索与联网";
  return "其他工具";
}

export function findDwsSchedule(existing: ScheduledTaskRecord[], projectId: string, profile: string, groupId: string | null, loomId: string) {
  const projectTasks = existing.filter((task) => task.projectId === projectId);
  const bound = projectTasks.find((task) =>
    task.dingtalk?.profile === profile && task.dingtalk.groupId === groupId && task.loom?.id === loomId &&
    (task.prompt.startsWith("汇总待办、AI 听记摘要和所选群聊") || task.prompt.startsWith("整理本区间内的钉钉待办"))
  );
  return bound ?? projectTasks.find((task) => !task.dingtalk && task.prompt.startsWith("使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办"));
}

export function buildInstalledPluginEntries(params: {
  plugins: PluginManifest[];
  mcpServers: McpServerConfig[];
  catalog: MarketplaceCatalogResponse | null;
  authProbes: Record<string, PluginAuthProbeResult>;
}): InstalledPluginEntry[] {
  const { plugins, mcpServers, catalog, authProbes } = params;
  const entries: InstalledPluginEntry[] = [];
  const coveredMcpIds = new Set<string>();
  const catalogByMcp = new Map<string, MarketplacePluginItem>();
  const catalogByPlugin = new Map<string, MarketplacePluginItem>();
  for (const item of catalog?.items ?? []) {
    if (item.installedMcpId) catalogByMcp.set(item.installedMcpId, item);
    if (item.installedPluginId) catalogByPlugin.set(item.installedPluginId, item);
  }

  // 1) Veloom bundled + imported local/CLI plugins
  for (const p of plugins) {
    const key = `veloom:${p.id}`;
    const matchedMarket = catalogByPlugin.get(p.id);
    const probe = authProbes[key] ?? (matchedMarket ? authProbes[matchedMarket.id] : undefined);
    const isDingtalk = p.id === "veloom.connector.dingtalk";
    const defaultAuthState: PluginAuthState = !p.enabled
      ? "disabled"
      : probe?.state ?? (isDingtalk || p.cli ? "checking" : "ready");
    entries.push({
      key,
      name: p.id,
      displayName: matchedMarket?.displayName ?? p.name,
      shortDescription: matchedMarket?.shortDescription ?? p.description,
      longDescription: matchedMarket?.longDescription ?? p.description,
      version: matchedMarket?.version ?? p.version,
      developer: matchedMarket?.developer ?? (p.bundled ? "Veloom" : "本地导入"),
      category:
        matchedMarket?.category ??
        (p.category === "memory" ? "脉络记忆" : p.category === "connector" ? "连接器" : "扩展插件"),
      sourceName: matchedMarket?.sourceName ?? (p.bundled ? "Veloom 内置" : "本地插件"),
      sourceKind: isDingtalk ? "dingtalk" : "veloom",
      engineScope: p.engineScope ?? "all",
      capabilities: p.capabilities?.length ? p.capabilities : ["skill"],
      capabilityLabels:
        matchedMarket?.capabilityLabels ?? [
          ...(p.skillsCount > 0 ? ["Skill"] : []),
          ...(p.mcpServersCount > 0 ? ["MCP"] : []),
          ...(p.cli ? ["本机 CLI"] : []),
        ],
      enabled: p.enabled,
      authState: defaultAuthState,
      authHint: probe?.detail,
      brandColor:
        matchedMarket?.brandColor ??
        (isDingtalk ? "#007FFF" : p.id === "veloom.context-loom" ? "#4F46E5" : undefined),
      logoUrl: matchedMarket?.logoUrl,
      logoFallbacks: matchedMarket?.logoFallbacks,
      homepageUrl: matchedMarket?.homepageUrl,
      defaultPrompts: matchedMarket?.defaultPrompts,
      installPath: p.path,
      skills: (p.skills ?? []).map((s) => ({ name: s.name, description: s.description, path: s.path })),
      manifest: p,
      marketplaceItem: matchedMarket,
    });
  }

  // 2) User MCP servers (installed from Open MCP Registry or added manually)
  for (const srv of mcpServers) {
    if (srv.source !== "user") continue;
    coveredMcpIds.add(srv.id);
    const key = `mcp:${srv.id}`;
    const matchedMeta = catalogByMcp.get(srv.id);
    const probe = authProbes[key] ?? (matchedMeta ? authProbes[matchedMeta.id] : undefined);
    const defaultAuthState: PluginAuthState = !srv.enabled
      ? "disabled"
      : probe?.state ??
        (srv.transport === "http" && matchedMeta?.installSpec.kind === "mcp_http" && matchedMeta.installSpec.authRequired && !srv.hasAuthToken
          ? "needs_login"
          : srv.transport === "stdio" && srv.env && Object.values(srv.env).some((v) => !v)
            ? "needs_config"
            : "checking");

    entries.push({
      key,
      name: srv.name,
      displayName: matchedMeta?.displayName ?? srv.name,
      shortDescription:
        matchedMeta?.shortDescription ??
        (srv.transport === "http" ? `Remote MCP · ${srv.url}` : `本地 MCP · ${srv.command}`),
      longDescription: matchedMeta?.longDescription,
      version: matchedMeta?.version,
      developer: matchedMeta?.developer ?? "MCP Server",
      category: matchedMeta?.category ?? (srv.transport === "http" ? "Remote MCP" : "本地 MCP"),
      sourceName: matchedMeta?.sourceName ?? "本机配置",
      sourceKind: "mcp",
      engineScope: "all",
      capabilities: ["mcp"],
      capabilityLabels: matchedMeta?.capabilityLabels ?? [srv.transport === "http" ? "Remote MCP" : "Local MCP"],
      enabled: srv.enabled,
      authState: defaultAuthState,
      authHint: probe?.detail,
      brandColor: matchedMeta?.brandColor,
      logoUrl: matchedMeta?.logoUrl,
      logoFallbacks: matchedMeta?.logoFallbacks,
      homepageUrl: matchedMeta?.homepageUrl,
      defaultPrompts: matchedMeta?.defaultPrompts,
      skills: matchedMeta?.skills ?? [],
      mcpServer: srv,
      marketplaceItem: matchedMeta,
    });
  }

  // 3) Discovered official CLI plugins (Codex + Antigravity)
  for (const item of catalog?.discoveredInstalled ?? []) {
    if (item.installedMcpId && coveredMcpIds.has(item.installedMcpId)) continue;
    const key = `ext:${item.id}`;
    const probe = authProbes[key] ?? authProbes[item.id];
    entries.push({
      key,
      name: item.name,
      displayName: item.displayName,
      shortDescription: item.shortDescription,
      longDescription: item.longDescription,
      version: item.version,
      developer: item.developer,
      category: item.category,
      sourceName: item.sourceName,
      sourceKind: item.sourceKind === "mcp_registry" ? "mcp" : item.sourceKind,
      engineScope: item.engineScope,
      capabilities: item.capabilities,
      capabilityLabels: item.capabilityLabels,
      enabled: item.enabled !== false,
      authState: probe?.state ?? item.authState ?? "ready",
      authHint: probe?.detail ?? item.authHint,
      brandColor: item.brandColor,
      logoUrl: item.logoUrl,
      logoFallbacks: item.logoFallbacks,
      homepageUrl: item.homepageUrl,
      installPath: item.installPath,
      defaultPrompts: item.defaultPrompts,
      skills: item.skills ?? [],
      marketplaceItem: item,
    });
  }

  return entries;
}
