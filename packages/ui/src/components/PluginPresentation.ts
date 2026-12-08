import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  type MarketplaceCatalogResponse,
  type MarketplacePluginItem,
  type McpServerConfig,
  type PluginAuthProbeResult,
  type PluginAuthState,
  type PluginManifest,
  type ProviderInfo,
  type ScheduledTaskRecord,
} from "../../../shared/src/Types.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";

export interface InstalledPluginGroup {
  id: string;
  label: string;
  kind: "common" | "cli";
  provider?: ProviderInfo;
  entries: InstalledPluginEntry[];
  needsActionCount: number;
}

export function buildInstalledPluginGroups(
  installedEntries: readonly InstalledPluginEntry[],
  providers: readonly ProviderInfo[]
): InstalledPluginGroup[] {
  const visibleEntries = installedEntries.filter(
    (entry) => !(entry.manifest?.id === "veloom.context-loom" && !entry.enabled)
  );
  const countNeedsAction = (list: readonly InstalledPluginEntry[]) =>
    list.filter((e) => e.enabled && (e.authState === "needs_login" || e.authState === "needs_config")).length;

  const commonEntries = visibleEntries.filter((entry) => entry.engineScope === "all");
  const groups: InstalledPluginGroup[] = [
    {
      id: "common",
      label: "通用插件",
      kind: "common",
      entries: commonEntries,
      needsActionCount: countNeedsAction(commonEntries),
    },
  ];

  const configuredClis = providers.filter((p) => p.kind !== "api" && !p.hidden && p.ready);
  const seenIds = new Set<string>(["common"]);
  for (const cli of configuredClis) {
    if (seenIds.has(cli.id)) continue;
    seenIds.add(cli.id);
    const cliEntries = visibleEntries.filter((entry) => entry.engineScope === cli.id);
    groups.push({
      id: cli.id,
      label: cli.label,
      kind: "cli",
      provider: cli,
      entries: cliEntries,
      needsActionCount: countNeedsAction(cliEntries),
    });
  }

  return groups;
}

export function getInstalledGroupLabel(groupId: string, providers: readonly ProviderInfo[]): string {
  if (groupId === "common") return "通用插件";
  const matched = providers.find((p) => p.id === groupId);
  if (matched) return matched.label;
  if (groupId === "antigravity") return "Antigravity";
  if (groupId === "codex") return "Codex";
  if (groupId === "claude") return "Claude Code";
  if (groupId === "gemini") return "Gemini";
  return groupId;
}

function inlineSvgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

const BUILTIN_PLUGIN_BRANDING: Record<string, { brandColor: string; logoUrl: string }> = {
  [BUILTIN_CALENDAR_PLUGIN_ID]: {
    brandColor: "#EF4444",
    logoUrl: inlineSvgDataUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">` +
        `<defs><linearGradient id="calHead" x1="3" y1="6" x2="45" y2="19" gradientUnits="userSpaceOnUse"><stop stop-color="#F87171"/><stop offset="1" stop-color="#DC2626"/></linearGradient></defs>` +
        `<rect x="3.5" y="7" width="41" height="37.5" rx="9.5" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.5"/>` +
        `<path d="M3.5 16.5C3.5 11.25 7.75 7 13 7H35C40.25 7 44.5 11.25 44.5 16.5V19H3.5V16.5Z" fill="url(#calHead)"/>` +
        `<rect x="13" y="3" width="4.4" height="8.5" rx="2.2" fill="#334155"/>` +
        `<rect x="30.6" y="3" width="4.4" height="8.5" rx="2.2" fill="#334155"/>` +
        `<rect x="10" y="24" width="6.5" height="5.8" rx="1.8" fill="#CBD5E1"/>` +
        `<rect x="20.75" y="24" width="6.5" height="5.8" rx="1.8" fill="#EF4444"/>` +
        `<rect x="31.5" y="24" width="6.5" height="5.8" rx="1.8" fill="#CBD5E1"/>` +
        `<rect x="10" y="33" width="6.5" height="5.8" rx="1.8" fill="#94A3B8"/>` +
        `<rect x="20.75" y="33" width="6.5" height="5.8" rx="1.8" fill="#CBD5E1"/>` +
        `<rect x="31.5" y="33" width="6.5" height="5.8" rx="1.8" fill="#CBD5E1"/>` +
        `</svg>`
    ),
  },
  [BUILTIN_MAIL_PLUGIN_ID]: {
    brandColor: "#2563EB",
    logoUrl: inlineSvgDataUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">` +
        `<defs><linearGradient id="mailBg" x1="6" y1="8" x2="42" y2="41" gradientUnits="userSpaceOnUse"><stop stop-color="#38BDF8"/><stop offset="0.55" stop-color="#2563EB"/><stop offset="1" stop-color="#1D4ED8"/></linearGradient></defs>` +
        `<rect x="3" y="8" width="42" height="32" rx="8.5" fill="url(#mailBg)"/>` +
        `<path d="M5.5 37.5L24 23L42.5 37.5" fill="#1E3A8A" fill-opacity="0.22"/>` +
        `<path d="M6 11.5L24 25.5L42 11.5H6Z" fill="#FFFFFF" fill-opacity="0.18"/>` +
        `<path d="M6.5 36.5L18 25.5M41.5 36.5L30 25.5" stroke="#FFFFFF" stroke-opacity="0.45" stroke-width="2.2" stroke-linecap="round"/>` +
        `<path d="M6.5 12.5L22.2 25.1C23.25 25.95 24.75 25.95 25.8 25.1L41.5 12.5" stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg>`
    ),
  },
};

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
    const builtinBrand = BUILTIN_PLUGIN_BRANDING[p.id];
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
        builtinBrand?.brandColor ??
        (isDingtalk ? "#007FFF" : p.id === "veloom.context-loom" ? "#4F46E5" : undefined),
      logoUrl: matchedMarket?.logoUrl ?? builtinBrand?.logoUrl,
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
