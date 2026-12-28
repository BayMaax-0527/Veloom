import { t } from "@veloom/shared/I18n.js";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  BUILTIN_SURFACE_PLUGIN_ID,
  type MarketplaceCatalogResponse,
  type MarketplacePluginItem,
  type McpServerConfig,
  type PluginAuthProbeResult,
  type PluginAuthState,
  type PluginManifest,
  type ProviderInfo,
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
  const countNeedsAction = (list: readonly InstalledPluginEntry[]) =>
    list.filter((e) => e.enabled && (e.authState === "needs_login" || e.authState === "needs_config")).length;

  const commonEntries = installedEntries.filter((entry) => entry.engineScope === "all");
  const groups: InstalledPluginGroup[] = [
    {
      id: "common",
      label: t("pc.group.common"),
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
    const cliEntries = installedEntries.filter((entry) => entry.engineScope === cli.id);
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
  if (groupId === "common") return t("pc.group.common");
  const matched = providers.find((p) => p.id === groupId);
  if (matched) return matched.label;
  if (groupId === "antigravity") return "Antigravity";
  if (groupId === "codex") return "Codex";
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
  [BUILTIN_SURFACE_PLUGIN_ID]: {
    brandColor: "#4F46E5",
    logoUrl: inlineSvgDataUri(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">` +
        `<defs>` +
        `<linearGradient id="sfCardBg" x1="4" y1="6" x2="44" y2="42" gradientUnits="userSpaceOnUse"><stop stop-color="#FFFFFF"/><stop offset="1" stop-color="#EEF2FF"/></linearGradient>` +
        `<linearGradient id="sfHeroTile" x1="7.5" y1="9.5" x2="25.5" y2="24" gradientUnits="userSpaceOnUse"><stop stop-color="#6366F1"/><stop offset="1" stop-color="#3B82F6"/></linearGradient>` +
        `<linearGradient id="sfSliderFill" x1="11" y1="32.75" x2="27.5" y2="32.75" gradientUnits="userSpaceOnUse"><stop stop-color="#6366F1"/><stop offset="1" stop-color="#0EA5E9"/></linearGradient>` +
        `</defs>` +
        `<rect x="3.5" y="5.5" width="41" height="37" rx="9.5" fill="url(#sfCardBg)" stroke="#CBD5E1" stroke-width="1.5"/>` +
        `<rect x="7.5" y="9.5" width="18" height="14.5" rx="4" fill="url(#sfHeroTile)"/>` +
        `<path d="M10.5 20L14.3 16.4L17.6 18.2L22.2 13.4" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>` +
        `<circle cx="22.2" cy="13.4" r="1.8" fill="#FFFFFF"/>` +
        `<rect x="28" y="9.8" width="12.5" height="7" rx="3.5" fill="#10B981"/>` +
        `<circle cx="37" cy="13.3" r="2.4" fill="#FFFFFF"/>` +
        `<rect x="28" y="19.2" width="12.5" height="4.8" rx="2.4" fill="#E0E7FF"/>` +
        `<circle cx="30.6" cy="21.6" r="1.3" fill="#6366F1"/>` +
        `<rect x="33.2" y="20.9" width="5.4" height="1.4" rx="0.7" fill="#818CF8"/>` +
        `<rect x="7.5" y="27" width="33" height="11.5" rx="4.2" fill="#EEF2FF"/>` +
        `<rect x="11" y="31.25" width="26" height="3" rx="1.5" fill="#C7D2FE"/>` +
        `<rect x="11" y="31.25" width="16.5" height="3" rx="1.5" fill="url(#sfSliderFill)"/>` +
        `<circle cx="27.5" cy="32.75" r="3.8" fill="#FFFFFF" stroke="#4F46E5" stroke-width="2"/>` +
        `</svg>`
    ),
  },
};

export function readArgs(text: string): string[] {
  if (!text.trim()) return [];
  const args: unknown = JSON.parse(text);
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string"))
    throw new Error(t("pc.error.argsJsonArray"));
  return args;
}

const OPEN_CATEGORY_KEYS = [
  "pc.cat.knowledge",
  "pc.cat.dev",
  "pc.cat.collab",
  "pc.cat.data",
  "pc.cat.search",
  "pc.cat.cloud",
  "pc.cat.design",
  "pc.cat.other",
] as const;

export function categorySortIndex(cat: string): number {
  const idx = OPEN_CATEGORY_KEYS.findIndex(
    (key) => cat === t(key) || cat === t(key, undefined, "zh-CN") || cat === t(key, undefined, "en-US")
  );
  return idx >= 0 ? idx : OPEN_CATEGORY_KEYS.length;
}

export function normalizeUnifiedCategory(rawCat: string): string {
  const cat = (rawCat || "").trim();
  const matchedKey = OPEN_CATEGORY_KEYS.find(
    (key) => cat === t(key) || cat === t(key, undefined, "zh-CN") || cat === t(key, undefined, "en-US")
  );
  if (matchedKey) return t(matchedKey);
  const low = cat.toLowerCase();
  if (/cloud|infra|devops|security|monitor|运维|安全|云服务/.test(low)) return t("pc.cat.cloud");
  if (/design|creativ|media|image|video|audio|visual|设计|影音|媒体|创意/.test(low))
    return t("pc.cat.design");
  if (/doc|wiki|knowledge|note|research|education|writing|文档|知识|笔记|研究/.test(low))
    return t("pc.cat.knowledge");
  if (/dev|code|coding|engineer|git|terminal|build|test|开发|代码|编程/.test(low)) return t("pc.cat.dev");
  if (
    /productiv|comm|collab|office|mail|calendar|crm|sales|support|business|market|办公|工作效率|协作/.test(
      low
    )
  )
    return t("pc.cat.collab");
  if (/data|analytic|sql|finance|payment|数据|分析|金融/.test(low)) return t("pc.cat.data");
  if (/search|web|news|travel|map|搜索|联网|地理/.test(low)) return t("pc.cat.search");
  return t("pc.cat.other");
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
    const defaultAuthState: PluginAuthState = !p.enabled
      ? "disabled"
      : (probe?.state ?? (p.cli ? "checking" : "ready"));
    const builtinBrand = BUILTIN_PLUGIN_BRANDING[p.id];
    entries.push({
      key,
      name: p.id,
      displayName: matchedMarket?.displayName ?? p.name,
      shortDescription: matchedMarket?.shortDescription ?? p.description,
      longDescription: matchedMarket?.longDescription ?? p.description,
      version: matchedMarket?.version ?? p.version,
      developer: matchedMarket?.developer ?? (p.bundled ? "Veloom" : t("pc.source.localImport")),
      category:
        matchedMarket?.category ??
        (p.category === "memory"
          ? t("pc.cat.memory")
          : p.category === "connector"
            ? t("pc.cat.connector")
            : t("pc.cat.extension")),
      sourceName:
        matchedMarket?.sourceName ?? (p.bundled ? t("pc.source.veloomBuiltin") : t("pc.source.localPlugin")),
      sourceKind: "veloom",
      engineScope: p.engineScope ?? "all",
      capabilities: p.capabilities?.length ? p.capabilities : ["skill"],
      capabilityLabels: matchedMarket?.capabilityLabels ?? [
        ...(p.skillsCount > 0 ? ["Skill"] : []),
        ...(p.mcpServersCount > 0 ? ["MCP"] : []),
        ...(p.cli ? [t("pc.cap.localCli")] : []),
      ],
      enabled: p.enabled,
      authState: defaultAuthState,
      authHint: probe?.detail,
      brandColor: matchedMarket?.brandColor ?? builtinBrand?.brandColor,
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
      : srv.credentialsUnavailable
        ? srv.transport === "http"
          ? "needs_login"
          : "needs_config"
        : (probe?.state ??
          (srv.transport === "http" &&
          matchedMeta?.installSpec.kind === "mcp_http" &&
          matchedMeta.installSpec.authRequired &&
          !srv.hasAuthToken
            ? "needs_login"
            : srv.transport === "stdio" && srv.env && Object.values(srv.env).some((v) => !v)
              ? "needs_config"
              : "checking"));

    entries.push({
      key,
      name: srv.name,
      displayName: matchedMeta?.displayName ?? srv.name,
      shortDescription:
        matchedMeta?.shortDescription ??
        (srv.transport === "http"
          ? t("pc.mcp.remoteDesc", { url: srv.url ?? "" })
          : t("pc.mcp.localDesc", { command: srv.command ?? "" })),
      longDescription: matchedMeta?.longDescription,
      version: matchedMeta?.version,
      developer: matchedMeta?.developer ?? "MCP Server",
      category:
        matchedMeta?.category ?? (srv.transport === "http" ? "Remote MCP" : t("pc.mcp.localCategory")),
      sourceName: matchedMeta?.sourceName ?? t("pc.source.localConfig"),
      sourceKind: "mcp",
      engineScope: "all",
      capabilities: ["mcp"],
      capabilityLabels: matchedMeta?.capabilityLabels ?? [
        srv.transport === "http" ? "Remote MCP" : "Local MCP",
      ],
      enabled: srv.enabled,
      authState: defaultAuthState,
      authHint:
        probe?.detail ??
        (srv.credentialsUnavailable ? t("pc.mcpAuth.credentialsUnavailableHint") : undefined),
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

  // Keep persisted names intact. Both rows must remain identifiable while one is disabled.
  const byName = new Map<string, number>();
  for (const { mcpServer, displayName } of entries) {
    const key = displayName.trim().toLowerCase();
    if (mcpServer) byName.set(key, (byName.get(key) ?? 0) + 1);
  }
  for (const entry of entries) {
    if (entry.mcpServer && (byName.get(entry.displayName.trim().toLowerCase()) ?? 0) > 1)
      entry.displayName += " · " + entry.mcpServer.id;
  }
  return entries;
}
