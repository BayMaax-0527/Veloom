import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type {
  MarketplacePluginItem,
  PluginCapability,
  PluginEngineScope,
} from "../../../packages/shared/src/Types.js";
import { ensurePopularityScore } from "./PluginMarketplaceCatalog.js";
import {
  BUILTIN_HOST_PLUGIN_ICONS,
  cleanText,
  displayOnly,
  execCliJson,
  inside,
  pathExists,
  readJsonSafe,
  readResponseJson,
  resolvePluginLogoUrl,
  scanSkillsInsideDir,
  type IconResizer,
} from "./PluginMarketplaceCommon.js";

interface RawCodexPluginJson {
  name?: string;
  version?: string;
  description?: string;
  author?: { name?: string };
  homepage?: string;
  hooks?: unknown;
  skills?: string;
  interface?: {
    displayName?: string;
    shortDescription?: string;
    longDescription?: string;
    developerName?: string;
    category?: string;
    capabilities?: string[];
    defaultPrompt?: string[];
    brandColor?: string;
    websiteURL?: string;
    logo?: string;
    composerIcon?: string;
  };
}

async function inspectCodexPluginDir(params: {
  pluginDir: string;
  pluginId: string;
  fallbackName: string;
  marketplaceName: string;
  category?: string;
  installed: boolean;
  enabled?: boolean;
  version?: string;
  sourceId: string;
  sourceName: string;
  resizeIconPng?: IconResizer;
}): Promise<MarketplacePluginItem> {
  const {
    pluginDir,
    pluginId,
    fallbackName,
    marketplaceName,
    installed,
    enabled,
    sourceId,
    sourceName,
    resizeIconPng,
  } = params;
  const manifest =
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, ".codex-plugin", "plugin.json"), pluginDir)) ??
    (await readJsonSafe<RawCodexPluginJson>(join(pluginDir, "plugin.json"), pluginDir)) ??
    {};
  const hasAppJson = await pathExists(join(pluginDir, ".app.json"));
  const hasMcpJson =
    (await pathExists(join(pluginDir, ".mcp.json"))) || (await pathExists(join(pluginDir, "mcp.json")));
  const skills = await scanSkillsInsideDir(pluginDir);

  // Only the host CLI registers these assets. Veloom imports standard bundles separately.
  const engineScope: PluginEngineScope = "codex";

  const capabilities: PluginCapability[] = [];
  if (skills.length > 0) capabilities.push("skill");
  if (hasMcpJson || hasAppJson) capabilities.push("mcp");
  if (capabilities.length === 0) capabilities.push("skill");

  const displayName =
    cleanText(manifest.interface?.displayName) ||
    fallbackName
      .split(/[-_]+/)
      .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : ""))
      .join(" ");
  const shortDescription =
    cleanText(manifest.interface?.shortDescription) ||
    cleanText(manifest.description).split(/\r?\n/)[0]?.slice(0, 140) ||
    `${displayName} 插件`;
  const longDescription = cleanText(manifest.interface?.longDescription) || cleanText(manifest.description);
  const developer =
    cleanText(manifest.interface?.developerName) || cleanText(manifest.author?.name) || marketplaceName;
  const category = cleanText(manifest.interface?.category) || cleanText(params.category) || "Codex 插件";
  const resolvedName = cleanText(manifest.name, fallbackName);
  const logoUrl =
    (await resolvePluginLogoUrl(
      pluginDir,
      [
        manifest.interface?.logo,
        manifest.interface?.composerIcon,
        "./assets/app-icon.png",
        "./assets/logo.png",
        "./assets/logo.svg",
      ],
      resizeIconPng
    )) ?? BUILTIN_HOST_PLUGIN_ICONS[resolvedName.toLowerCase()];

  return {
    id: `codex:${pluginId}`,
    name: resolvedName,
    displayName,
    shortDescription,
    longDescription: longDescription || undefined,
    version: cleanText(manifest.version, params.version ?? ""),
    developer,
    category,
    sourceId,
    sourceName,
    sourceKind: "codex",
    engineScope,
    capabilities,
    capabilityLabels: Array.isArray(manifest.interface?.capabilities)
      ? manifest.interface?.capabilities
      : hasAppJson
        ? ["Codex 托管连接器"]
        : undefined,
    installed,
    enabled: installed ? enabled !== false : undefined,
    authState: installed
      ? enabled === false
        ? "disabled"
        : hasAppJson
          ? "needs_login"
          : "ready"
      : undefined,
    authHint: hasAppJson ? "依赖 Codex / ChatGPT 账号托管授权" : undefined,
    logoUrl,
    brandColor: cleanText(manifest.interface?.brandColor) || undefined,
    homepageUrl: cleanText(manifest.interface?.websiteURL) || cleanText(manifest.homepage) || undefined,
    defaultPrompts: Array.isArray(manifest.interface?.defaultPrompt)
      ? manifest.interface.defaultPrompt.filter((s): s is string => typeof s === "string").slice(0, 4)
      : undefined,
    skills: skills.length > 0 ? skills : undefined,
    installSpec: {
      kind: "codex_plugin",
      pluginId,
      marketplaceName,
    },
    installPath: pluginDir,
    featured: marketplaceName === "openai-curated-remote",
  };
}

const OPENAI_PUBLIC_MARKETPLACE_URL =
  "https://raw.githubusercontent.com/openai/plugins/main/.agents/plugins/marketplace.json";

async function fetchOpenAiPublicCodexCatalog(fetchImpl: typeof fetch): Promise<MarketplacePluginItem[]> {
  try {
    const res = await fetchImpl(OPENAI_PUBLIC_MARKETPLACE_URL, {
      headers: { Accept: "application/json", "User-Agent": "Veloom-Desktop/0.1" },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const doc = (await readResponseJson(res)) as {
      name?: string;
      plugins?: Array<{
        name?: string;
        category?: string;
        source?: { path?: string };
        policy?: { authentication?: string };
        interface?: {
          displayName?: string;
          shortDescription?: string;
          longDescription?: string;
          developerName?: string;
          logo?: string;
          brandColor?: string;
          capabilities?: string[];
        };
      }>;
    };
    const mpName = cleanText(doc.name, "openai-curated");
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    const out: MarketplacePluginItem[] = [];
    for (const p of plugins) {
      const name = cleanText(p?.name);
      if (!name) continue;
      const iface = p.interface ?? {};
      const displayName =
        cleanText(iface.displayName) ||
        name
          .split(/[-_]+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ");
      const rawPath = cleanText(p.source?.path, `./plugins/${name}`).replace(/^\.\//, "");
      const rawLogo = cleanText(iface.logo);
      const logoUrl = rawLogo
        ? /^https?:\/\//i.test(rawLogo)
          ? rawLogo
          : `https://raw.githubusercontent.com/openai/plugins/main/${rawPath}/${rawLogo.replace(/^\.\//, "")}`
        : undefined;
      const pluginId = `${name}@${mpName}`;
      out.push({
        id: `codex:${pluginId}`,
        name,
        displayName,
        shortDescription: cleanText(iface.shortDescription) || `${displayName}（OpenAI 官方精选插件）`,
        longDescription: cleanText(iface.longDescription) || undefined,
        developer: cleanText(iface.developerName) || "OpenAI",
        category: cleanText(p.category) || "OpenAI 精选",
        sourceId: "codex",
        sourceName: "Codex 官方市场",
        sourceKind: "codex",
        engineScope: "codex",
        capabilities: [],
        capabilityLabels: Array.isArray(iface.capabilities)
          ? iface.capabilities.filter((label) => typeof label === "string")
          : ["Codex 插件"],
        installed: false,
        logoUrl,
        brandColor: cleanText(iface.brandColor) || undefined,
        homepageUrl: `https://github.com/openai/plugins/tree/main/${rawPath}`,
        installSpec: {
          kind: "codex_plugin",
          pluginId,
          marketplaceName: mpName,
        },
        featured: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

interface CodexListingEntry {
  pluginId: string;
  name: string;
  marketplaceName?: string;
  version?: string;
  enabled?: boolean;
  installed?: boolean;
  category?: string;
  description?: string;
  displayName?: string;
  source?: { path?: string };
}

interface CodexListing {
  installed?: CodexListingEntry[];
  available?: CodexListingEntry[];
}

interface CodexMarketplace {
  name: string;
  root?: string;
}

export async function discoverCodexMarketplace(params: {
  codexCommand: string;
  fetchImpl: typeof fetch;
  env?: Record<string, string | undefined>;
  cached?: MarketplacePluginItem[];
  installedOnly?: boolean;
  resizeIconPng?: IconResizer;
}) {
  const { codexCommand, fetchImpl, env, cached, installedOnly, resizeIconPng } = params;
  const skipCatalog = Boolean(installedOnly || cached);
  const [markets, global, publicItems] = await Promise.all([
    execCliJson<{ marketplaces?: CodexMarketplace[] }>(
      codexCommand,
      ["plugin", "marketplace", "list", "--json"],
      4000,
      env
    ),
    execCliJson<CodexListing>(
      codexCommand,
      skipCatalog ? ["plugin", "list", "--json"] : ["plugin", "list", "--available", "--json"],
      skipCatalog ? 2500 : 4500,
      env
    ),
    skipCatalog ? Promise.resolve([]) : fetchOpenAiPublicCodexCatalog(fetchImpl),
  ]);
  const registered = markets.ok && Array.isArray(markets.data?.marketplaces) ? markets.data.marketplaces : [];
  const listings = await Promise.all(
    registered
      .filter((m) => cleanText(m?.name))
      .map(async (market) => ({
        market,
        result: await execCliJson<CodexListing>(
          codexCommand,
          skipCatalog
            ? ["plugin", "list", "--marketplace", market.name, "--json"]
            : ["plugin", "list", "--marketplace", market.name, "--available", "--json"],
          4500,
          env
        ),
      }))
  );
  const entries = new Map<
    string,
    { entry: CodexListingEntry; installed: boolean; market?: CodexMarketplace }
  >();
  const errors: string[] = [];
  function collect(list: CodexListing, market?: CodexMarketplace) {
    const keys = installedOnly ? (["installed"] as const) : (["available", "installed"] as const);
    for (const key of keys) {
      if (!Array.isArray(list?.[key])) continue;
      for (const entry of list[key]) {
        if (!cleanText(entry?.name) || !cleanText(entry?.pluginId)) continue;
        const prior = entries.get(entry.pluginId);
        const installed = key === "installed" || entry.installed === true;
        if (!prior?.installed || installed) {
          entries.set(entry.pluginId, {
            entry: { ...prior?.entry, ...entry },
            market: market ?? prior?.market,
            installed,
          });
        }
      }
    }
  }
  const localListingOk = listings.some(({ result }) => result.ok);
  if (global.ok) collect(global.data);
  else if (!(global.timedOut && (localListingOk || (cached ? cached.length > 0 : publicItems.length > 0)))) {
    errors.push(global.timedOut ? "Codex 远端插件目录同步超时" : global.error);
  }
  for (const { market, result } of listings) {
    if (result.ok) collect(result.data, market);
    else errors.push(`${market.name}: ${result.error}`);
  }

  const byId = new Map<string, MarketplacePluginItem>();
  if (!installedOnly) {
    for (const item of cached ?? publicItems) {
      let basis = displayOnly(item);
      const spec = item.installSpec;
      if (
        !cached &&
        spec.kind === "codex_plugin" &&
        !entries.has(spec.pluginId) &&
        !registered.some((m) => m.name === spec.marketplaceName)
      ) {
        const reason =
          spec.marketplaceName === "openai-curated"
            ? "该插件来自 OpenAI 公开精选目录（openai-curated）。本机 Codex CLI 暂未同步远端目录，请在 Codex App 中安装，或在「Veloom 插件库」搜索全引擎通用版。"
            : `请先在 Codex 中注册「${spec.marketplaceName}」市场，再从该市场安装插件。`;
        basis = { ...basis, installSpec: { kind: "manual", reason } };
      }
      byId.set(item.id, basis);
    }
  }

  const cacheRoot = join(
    env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex"),
    "plugins",
    "cache"
  );
  for (const { entry, market, installed } of entries.values()) {
    const id = `codex:${entry.pluginId}`;
    const marketplaceName =
      cleanText(entry.marketplaceName) || market?.name || entry.pluginId.split("@").at(-1) || "Codex";
    const existing = byId.get(id);
    let item = existing;
    // Cache directories supply artwork and skills only after the CLI identifies the plugin.
    if (!cached || !item || entry.version !== item.version) {
      const paths: string[] = [];
      const declared = cleanText(entry.source?.path);
      if (declared) {
        if (market?.root) {
          const target = await realpath(resolve(market.root, declared)).catch(() => null);
          const root = await realpath(market.root).catch(() => null);
          if (target && root && inside(root, target)) paths.push(target);
        } else if (installed && isAbsolute(declared)) paths.push(declared);
      }
      const safeSegment = (value: string) => value !== "." && value !== ".." && basename(value) === value;
      if (safeSegment(entry.name) && safeSegment(marketplaceName)) {
        if (market?.root) paths.push(join(market.root, "plugins", entry.name));
        const root = join(cacheRoot, marketplaceName, entry.name);
        if (entry.version && safeSegment(entry.version)) paths.push(join(root, entry.version));
        else {
          const versions = await readdir(root, { withFileTypes: true }).catch(() => []);
          const latest = versions
            .filter((v) => v.isDirectory() && !v.name.startsWith("."))
            .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))[0];
          if (latest) paths.push(join(root, latest.name));
        }
        paths.push(root);
      }
      for (const path of paths) {
        if (!(await pathExists(path))) continue;
        item = await inspectCodexPluginDir({
          pluginDir: path,
          pluginId: entry.pluginId,
          fallbackName: entry.name,
          marketplaceName,
          installed,
          enabled: entry.enabled,
          category: entry.category,
          version: entry.version,
          sourceId: "codex",
          sourceName: "Codex 本机已装",
          resizeIconPng,
        });
        break;
      }
    }
    const fallback: MarketplacePluginItem = {
      id,
      name: entry.name,
      displayName: cleanText(entry.displayName) || entry.name,
      shortDescription: cleanText(entry.description) || `${entry.name}（Codex 插件）`,
      category: cleanText(entry.category) || "Codex 插件",
      sourceId: "codex",
      sourceName: "Codex 本机已装",
      sourceKind: "codex",
      engineScope: "codex",
      logoUrl: BUILTIN_HOST_PLUGIN_ICONS[entry.name.toLowerCase()],
      capabilities: [],
      installed,
      installSpec: { kind: "codex_plugin", pluginId: entry.pluginId, marketplaceName },
    };
    const detail = item ?? fallback;
    byId.set(id, {
      ...detail,
      installed,
      enabled: installed ? entry.enabled !== false : undefined,
      authState: !installed
        ? undefined
        : entry.enabled === false
          ? "disabled"
          : (detail.authState ?? "ready"),
      version: cleanText(entry.version) || detail.version,
      engineScope: "codex",
      installSpec: fallback.installSpec,
    });
  }
  const all = [...byId.values()]
    .map(ensurePopularityScore)
    .sort(
      (a, b) =>
        (b.popularityScore ?? 0) - (a.popularityScore ?? 0) || a.displayName.localeCompare(b.displayName)
    );
  return {
    available: global.ok || listings.some((s) => s.result.ok) || all.length > 0,
    items: all,
    installedItems: all.filter((item) => item.installed),
    error: errors.join("；") || undefined,
  };
}

interface RawAgyPluginEntry {
  name: string;
  enabled?: boolean;
  version?: string;
  source?: string;
  path?: string;
  skills?: string[];
}

export async function discoverAntigravityPlugins(params: {
  agyCommand: string;
  env?: Record<string, string | undefined>;
  resizeIconPng?: IconResizer;
}): Promise<{
  available: boolean;
  items: MarketplacePluginItem[];
  installedItems: MarketplacePluginItem[];
  error?: string;
}> {
  const res = await execCliJson<RawAgyPluginEntry[]>(
    params.agyCommand,
    ["plugin", "list", "--json"],
    4000,
    params.env
  );
  if (!res.ok || !Array.isArray(res.data)) {
    return { available: false, items: [], installedItems: [], error: res.ok ? undefined : res.error };
  }

  const items: MarketplacePluginItem[] = [];
  for (const entry of res.data) {
    if (!cleanText(entry?.name)) continue;
    const dir = cleanText(entry.path);
    const manifest = dir ? await readJsonSafe<Record<string, unknown>>(join(dir, "plugin.json"), dir) : null;
    const skills = dir ? await scanSkillsInsideDir(dir) : [];
    const hasMcpJson = dir
      ? (await pathExists(join(dir, ".mcp.json"))) || (await pathExists(join(dir, "mcp.json")))
      : false;
    const hasAuthDir = dir ? await pathExists(join(dir, "auth")) : false;
    const hasBinDir = dir ? await pathExists(join(dir, "bin")) : false;
    // Plugins with Antigravity-managed auth/wrapper binaries (like gmail) are host-bound; pure skill/MCP packs are cross-engine.
    const isAgyExclusive = hasAuthDir || (hasBinDir && !hasMcpJson) || entry.name === "gmail";
    const engineScope: PluginEngineScope = "antigravity";

    const capabilities: PluginCapability[] = [];
    if (skills.length > 0 || (entry.skills?.length ?? 0) > 0) capabilities.push("skill");
    if (hasMcpJson) capabilities.push("mcp");
    if (hasBinDir) capabilities.push("cli");
    if (capabilities.length === 0) capabilities.push("skill");

    const displayName = cleanText(manifest?.displayName) || entry.name;
    const shortDescription = cleanText(manifest?.description) || `${displayName}（Antigravity 插件）`;
    const logoUrl = dir
      ? await resolvePluginLogoUrl(
          dir,
          [cleanText(manifest?.logo), cleanText(manifest?.icon)],
          params.resizeIconPng
        )
      : cleanText(manifest?.logo) || undefined;
    items.push({
      id: `agy:${entry.name}`,
      name: entry.name,
      displayName,
      shortDescription,
      version: cleanText(manifest?.version) || entry.version,
      developer: entry.source?.includes("official") ? "Google Antigravity" : entry.source || "Antigravity",
      category: "Antigravity 插件",
      sourceId: "antigravity",
      sourceName: "Antigravity 本机已装",
      sourceKind: "antigravity",
      engineScope,
      capabilities,
      capabilityLabels: isAgyExclusive ? ["Antigravity 托管授权"] : ["Skill", ...(hasMcpJson ? ["MCP"] : [])],
      installed: true,
      enabled: entry.enabled !== false,
      authState: entry.enabled === false ? "disabled" : "ready",
      logoUrl,
      defaultPrompts: Array.isArray(manifest?.suggestedPrompts)
        ? (manifest.suggestedPrompts as unknown[])
            .filter((s): s is string => typeof s === "string")
            .slice(0, 4)
        : undefined,
      skills: skills.length > 0 ? skills : (entry.skills ?? []).map((s) => ({ name: s, description: "" })),
      installSpec: {
        kind: "agy_plugin",
        target: entry.name,
      },
      installPath: dir || undefined,
    });
  }

  return { available: true, items, installedItems: items };
}

export async function discoverClaudeInstalledPlugins(
  resizeIconPng?: IconResizer,
  userDir = homedir()
): Promise<MarketplacePluginItem[]> {
  const pluginsRoot = join(userDir, ".claude", "plugins");
  const raw = await readJsonSafe<Record<string, unknown>>(
    join(pluginsRoot, "installed_plugins.json"),
    pluginsRoot
  );
  if (!raw || typeof raw !== "object") return [];
  const pluginMap = (raw.plugins && typeof raw.plugins === "object" ? raw.plugins : raw) as Record<
    string,
    unknown
  >;
  const items: MarketplacePluginItem[] = [];
  for (const [pluginKey, val] of Object.entries(pluginMap)) {
    const records = Array.isArray(val) ? val : val && typeof val === "object" ? [val] : [];
    const latest = records.find((r): r is Record<string, unknown> =>
      Boolean(r && typeof r === "object" && cleanText((r as Record<string, unknown>).installPath))
    );
    if (!latest) continue;
    const installPath = cleanText(latest.installPath);
    if (!installPath || !(await pathExists(installPath))) continue;
    const manifest =
      (await readJsonSafe<Record<string, unknown>>(
        join(installPath, ".claude-plugin", "plugin.json"),
        installPath
      )) ??
      (await readJsonSafe<Record<string, unknown>>(join(installPath, "plugin.json"), installPath)) ??
      {};
    const baseName = cleanText(manifest.name) || pluginKey.split("@")[0] || pluginKey;
    const displayName = cleanText(manifest.displayName) || baseName;
    const skills = await scanSkillsInsideDir(installPath);
    const hasMcpJson =
      (await pathExists(join(installPath, ".mcp.json"))) || (await pathExists(join(installPath, "mcp.json")));
    const logoUrl = await resolvePluginLogoUrl(
      installPath,
      [cleanText(manifest.logo), cleanText(manifest.icon), "./assets/logo.png", "./assets/logo.svg"],
      resizeIconPng
    );
    items.push({
      id: `claude:${pluginKey}`,
      name: baseName,
      displayName,
      shortDescription: cleanText(manifest.description) || `${displayName}（Claude Code 已装插件）`,
      version: cleanText(latest.version) || cleanText(manifest.version) || undefined,
      developer: cleanText((manifest.author as { name?: string } | undefined)?.name) || "Claude Code",
      category: "Claude Code 插件",
      sourceId: "claude",
      sourceName: "Claude Code 本机已装",
      sourceKind: "claude",
      engineScope: "claude",
      capabilities: [
        ...(skills.length ? (["skill"] as const) : []),
        ...(hasMcpJson ? (["mcp"] as const) : []),
      ],
      capabilityLabels: ["Claude Code 插件"],
      installed: true,
      enabled: latest.enabled !== false,
      authState: latest.enabled === false ? "disabled" : "ready",
      logoUrl,
      installPath,
      skills: skills.length > 0 ? skills : undefined,
      installSpec: { kind: "manual", reason: "该插件由 Claude Code CLI 管理" },
    });
  }
  return items;
}

export async function discoverGeminiInstalledPlugins(
  resizeIconPng?: IconResizer,
  userDir = homedir()
): Promise<MarketplacePluginItem[]> {
  const extRoot = join(userDir, ".gemini", "extensions");
  const entries = await readdir(extRoot, { withFileTypes: true }).catch(() => []);
  const items: MarketplacePluginItem[] = [];
  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory() || dirEntry.name.startsWith(".")) continue;
    const extDir = join(extRoot, dirEntry.name);
    const manifest = await readJsonSafe<Record<string, unknown>>(
      join(extDir, "gemini-extension.json"),
      extDir
    );
    if (!manifest) continue;
    const name = cleanText(manifest.name, dirEntry.name);
    const displayName = cleanText(manifest.displayName) || name;
    const skills = await scanSkillsInsideDir(extDir);
    const hasMcp = Boolean(
      manifest.mcpServers &&
        typeof manifest.mcpServers === "object" &&
        Object.keys(manifest.mcpServers).length > 0
    );
    const logoUrl = await resolvePluginLogoUrl(
      extDir,
      [cleanText(manifest.logo), cleanText(manifest.icon), "./assets/logo.png", "./assets/logo.svg"],
      resizeIconPng
    );
    items.push({
      id: `gemini:${name}`,
      name,
      displayName,
      shortDescription: cleanText(manifest.description) || `${displayName}（Gemini CLI 已装扩展）`,
      version: cleanText(manifest.version) || undefined,
      developer: "Gemini CLI",
      category: "Gemini CLI 扩展",
      sourceId: "gemini",
      sourceName: "Gemini CLI 本机已装",
      sourceKind: "gemini",
      engineScope: "gemini",
      capabilities: [...(skills.length ? (["skill"] as const) : []), ...(hasMcp ? (["mcp"] as const) : [])],
      capabilityLabels: ["Gemini CLI 扩展"],
      installed: true,
      enabled: true,
      authState: "ready",
      logoUrl,
      installPath: extDir,
      skills: skills.length > 0 ? skills : undefined,
      installSpec: { kind: "manual", reason: "该扩展由 Gemini CLI 管理" },
    });
  }
  return items;
}

export async function isDiscoveredHostSkillPath(target: string, userDir = homedir()): Promise<boolean> {
  const normalizedTarget = resolve(target);
  const catalogs = await Promise.all([
    discoverClaudeInstalledPlugins(undefined, userDir),
    discoverGeminiInstalledPlugins(undefined, userDir),
  ]);
  return catalogs
    .flat()
    .some(
      (item) =>
        (item.installPath ? resolve(item.installPath) === normalizedTarget : false) ||
        Boolean(item.skills?.some((skill) => skill.path && resolve(skill.path) === normalizedTarget))
    );
}
