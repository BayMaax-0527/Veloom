import { isPreviousInstall, stdioInstallId } from "../../../packages/config-store/src/McpPackageDefaults.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { createPlatformAdapter, platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import {
  isContainedPathForPlatform,
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  resolveSafeSpawnCommand,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import {
  resolvedMcpHttpMode,
  TENCENT_LOCATION_MCP_URL,
  tencentLocationEndpoint,
} from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import type {
  MarketplaceInstallSpec,
  MarketplacePluginItem,
  McpServerConfig,
  PluginCapability,
} from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);

export type McpInstallSpec = Extract<MarketplaceInstallSpec, { kind: "mcp_http" | "mcp_stdio" }>;
export type IconResizer = (buf: Buffer, mime: string) => Buffer | null;

export function cleanText(input: unknown, fallback = ""): string {
  return typeof input === "string" ? input.trim() || fallback : fallback;
}

export function httpUrl(value: unknown): string | null {
  const raw = cleanText(value);
  if (!raw || /[{}\s]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function inside(root: string, candidate: string): boolean {
  return isContainedPathForPlatform(candidate, root);
}

export function marketplaceRoot(sourcePath: string): string {
  const path = resolve(sourcePath);
  if (!path.toLowerCase().endsWith(".json")) return path;
  let dir = dirname(path);
  if (basename(dir) === "plugins" && basename(dirname(dir)) === ".agents") dir = dirname(dirname(dir));
  else if (basename(dir) === ".codex-plugin") dir = dirname(dir);
  return dir;
}

export async function resolveMarketplaceLocalDirectory(
  sourceUrl: string,
  directory: string
): Promise<string> {
  if (!sourceUrl || /^[a-z][a-z0-9+.-]*:\/\//i.test(sourceUrl)) throw new Error("需要本地市场源");
  const root = await realpath(marketplaceRoot(sourceUrl));
  const target = await realpath(directory);
  if (!inside(root, target) || !(await stat(target)).isDirectory()) {
    throw new Error("目录超出本地市场源范围或不是文件夹");
  }
  return target;
}

export function displayOnly(item: MarketplacePluginItem): MarketplacePluginItem {
  return {
    ...item,
    installed: false,
    enabled: undefined,
    authState: undefined,
    installedMcpId: undefined,
    installedPluginId: undefined,
  };
}

export function matchesQuery(item: MarketplacePluginItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  return (
    !q ||
    [
      item.name,
      item.displayName,
      item.shortDescription,
      item.longDescription,
      item.developer,
      item.category,
      item.sourceName,
    ].some((value) => value?.toLowerCase().includes(q))
  );
}

export function marketplaceMcpIdentity(spec: MarketplaceInstallSpec | McpServerConfig): string | null {
  if ("kind" in spec) {
    if (spec.kind === "mcp_http") {
      const url = httpUrl(spec.url);
      return url ? JSON.stringify(["http", url]) : null;
    }
    if (spec.kind === "mcp_stdio" && spec.command.trim()) {
      return JSON.stringify(["stdio", spec.command.trim(), spec.args ?? []]);
    }
    return null;
  }
  if (spec.transport === "http") {
    const url = httpUrl(spec.url);
    const configured = tencentLocationEndpoint(url ?? undefined);
    if (
      configured &&
      spec.id === marketplaceMcpInstallId({ kind: "mcp_http", url: TENCENT_LOCATION_MCP_URL })
    ) {
      // The built-in card keeps the same registration when its owner supplies the required key.
      configured.searchParams.delete("key");
      return JSON.stringify(["http", configured.href]);
    }
    return url ? JSON.stringify(["http", url]) : null;
  }
  if (spec.transport === "stdio" && spec.command?.trim()) {
    return JSON.stringify(["stdio", spec.command.trim(), spec.args ?? []]);
  }
  return null;
}

function httpHeaderMap(headers: Record<string, string> | undefined) {
  return new Map(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const));
}

export function marketplaceMcpInstallKey(spec: MarketplaceInstallSpec): string | null {
  const transport = marketplaceMcpIdentity(spec);
  if (!transport || spec.kind !== "mcp_http" || !spec.headers) return transport;
  const headers = httpHeaderMap(spec.headers);
  if (!headers.size) return transport;
  const sorted = [...headers.keys()].sort().map((name) => [name, headers.get(name)]);
  return JSON.stringify([transport, sorted]);
}

export function marketplaceMcpInstallId(spec: McpInstallSpec): string {
  if (spec.kind === "mcp_stdio" && spec.command.trim()) return stdioInstallId(spec.command, spec.args ?? []);
  const key = marketplaceMcpInstallKey(spec);
  if (!key) throw new Error("MCP 安装配置缺少有效的地址或命令");
  return `mcp-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

export function marketplaceMcpMatches(spec: McpInstallSpec, server: McpServerConfig): boolean {
  if (spec.kind === "mcp_http" && resolvedMcpHttpMode(spec) !== resolvedMcpHttpMode(server)) return false;
  const transport = marketplaceMcpIdentity(spec);
  if (!transport || transport !== marketplaceMcpIdentity(server)) return false;
  if (
    /^mcp-[0-9a-f]{24}$/.test(server.id) &&
    server.id !== marketplaceMcpInstallId(spec) &&
    !(spec.kind === "mcp_stdio" && isPreviousInstall(server.id, spec))
  )
    return false;
  if (spec.kind !== "mcp_http" || !spec.headers) return true;
  const configured = httpHeaderMap(server.headers);
  return Object.entries(spec.headers).every(([name, value]) => configured.get(name.toLowerCase()) === value);
}

export function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string
): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return { name: fallbackName, description: "" };
  const body = match[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(body);
  const strip = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  let description = "";
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const descLine = /^description:\s*(.*)$/.exec(lines[i]);
    if (!descLine) continue;
    const inline = descLine[1].trim();
    if (inline && !/^[>|][-+]?$/.test(inline)) {
      description = strip(inline);
    } else {
      const folded: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+/.test(lines[j])) folded.push(lines[j].trim());
        else if (lines[j].trim() === "") continue;
        else break;
      }
      description = folded.join(" ").trim();
    }
    break;
  }
  return {
    name: strip(nameMatch?.[1]) || fallbackName,
    description,
  };
}

const ICON_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".gif": "image/gif",
};

const MAX_LOCAL_ICON_BYTES = 2 * 1024 * 1024;
const INLINE_ICON_RESIZE_THRESHOLD = 64 * 1024;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

// Crisp fallback vector marks for OpenAI bundled runtime plugins that ship without an image asset.
export const BUILTIN_HOST_PLUGIN_ICONS: Record<string, string> = {
  "codex-app-tools": svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
      <rect width="64" height="64" rx="16" fill="#18181B"/>
      <rect x="13" y="15" width="38" height="34" rx="7" stroke="#F4F4F5" stroke-width="3.2"/>
      <path d="M13 24.5h38" stroke="#F4F4F5" stroke-width="2.6"/>
      <circle cx="19.5" cy="19.8" r="1.6" fill="#A1A1AA"/>
      <circle cx="25" cy="19.8" r="1.6" fill="#A1A1AA"/>
      <path d="M22 33.5l5 4.2-5 4.2M31 41.5h11" stroke="#38BDF8" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`
  ),
  "unified-computer-use": svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
      <defs>
        <linearGradient id="ucu" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop stop-color="#2563EB"/>
          <stop offset="1" stop-color="#4F46E5"/>
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="url(#ucu)"/>
      <rect x="12" y="15" width="40" height="27" rx="5" stroke="#FFFFFF" stroke-width="3.2"/>
      <path d="M24 49h16M32 42v7" stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round"/>
      <path d="M28 24l11 4.5-4.6 1.8-1.9 4.7L28 24z" fill="#FFFFFF"/>
    </svg>`
  ),
};

export function isSafeRemoteOrDataIcon(raw: string): boolean {
  if (/^https?:\/\//i.test(raw)) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,[a-z0-9+/=]+$/i.test(raw)) {
    return raw.length <= MAX_LOCAL_ICON_BYTES * 2;
  }
  return false;
}

export async function resolvePluginLogoUrl(
  pluginDir: string,
  candidates: Array<string | undefined>,
  resizeIconPng?: IconResizer
): Promise<string | undefined> {
  const root = resolve(pluginDir);
  for (const rawCandidate of candidates) {
    const candidate = cleanText(rawCandidate);
    if (!candidate) continue;
    if (isSafeRemoteOrDataIcon(candidate)) return candidate;
    const target = resolve(root, candidate);
    const rel = relative(root, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    const mime = ICON_MIME_BY_EXT[extname(target).toLowerCase()];
    if (!mime) continue;
    try {
      const buf = await readBoundedFile(target, MAX_LOCAL_ICON_BYTES, pluginDir);
      if (!buf.length) continue;
      if (resizeIconPng && mime !== "image/svg+xml" && buf.length > INLINE_ICON_RESIZE_THRESHOLD) {
        const resized = resizeIconPng(buf, mime);
        if (resized && resized.length > 0) {
          return `data:image/png;base64,${resized.toString("base64")}`;
        }
      }
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

const TECHNICAL_SUBDOMAIN_PREFIX = /^(?:www|mcp|docs|api|app|sse|server|remote|cloud|dev|beta|staging)\./i;

function extractBrandHost(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return null;
    }
    let clean = host;
    while (TECHNICAL_SUBDOMAIN_PREFIX.test(clean) && clean.split(".").length > 2) {
      clean = clean.replace(TECHNICAL_SUBDOMAIN_PREFIX, "");
    }
    return clean;
  } catch {
    return null;
  }
}

function extractGithubOwnerFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!/^(?:www\.)?github\.com$/i.test(parsed.hostname)) return null;
    const owner = parsed.pathname.split("/").filter(Boolean)[0];
    if (!owner || ["orgs", "topics", "marketplace", "apps", "features"].includes(owner.toLowerCase())) {
      return null;
    }
    return owner;
  } catch {
    return null;
  }
}

const NON_BRAND_HOST_PATTERN =
  /(?:^|\.)(?:github\.com|github\.io|githubusercontent\.com|githubcopilot\.com|npmjs\.com|pypi\.org|vercel\.app|netlify\.app|pages\.dev|herokuapp\.com|onrender\.com|web\.app|firebaseapp\.com|readthedocs\.io|gitbook\.io|notion\.site|aka\.ms|bit\.ly|tinyurl\.com|t\.co|goo\.gl)$/i;

function faviconCandidatesForHost(brandHost: string): string[] {
  const host = brandHost.trim().toLowerCase();
  if (!host || NON_BRAND_HOST_PATTERN.test(host)) {
    return [];
  }
  return [
    `https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${encodeURIComponent(`https://${host}`)}&size=128`,
    `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`,
    `https://${host}/favicon.ico`,
  ];
}

function extractIconsFromReverseDnsName(rawName: string): string[] {
  const ns = rawName.split("/")[0]?.trim().toLowerCase() ?? "";
  if (!ns || !ns.includes(".")) return [];
  // Standard MCP Registry GitHub namespace: io.github.<owner>/<repo>
  const ghMatch = /^(?:io|com)\.github\.([a-z0-9-]+)$/i.exec(ns);
  if (ghMatch?.[1]) {
    return [`https://github.com/${encodeURIComponent(ghMatch[1])}.png?size=128`];
  }
  // Reverse-DNS vendor domain: com.notion -> notion.com, dev.sentry -> sentry.dev
  const parts = ns.split(".").filter(Boolean);
  if (parts.length >= 2 && parts[0].length >= 2 && parts[0].length <= 6) {
    const domain = parts.slice(0, 2).reverse().join(".");
    return faviconCandidatesForHost(domain);
  }
  return [];
}

function dedupeIconUrls(urls: Array<string | undefined | null>, max = 5): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const u = cleanText(raw);
    if (!u || seen.has(u) || !isSafeRemoteOrDataIcon(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= max) break;
  }
  return out;
}

export function resolveRegistryIconUrls(
  srv: Record<string, unknown>,
  remoteUrl?: string
): {
  logoUrl?: string;
  logoFallbacks?: string[];
} {
  const candidates: string[] = [];
  const icons = Array.isArray(srv.icons) ? (srv.icons as Array<Record<string, unknown>>) : [];
  // 1) Official `server.json` icons array (prefer light/neutral, skip broken github.com/raw/ blobs)
  const sortedIcons = [...icons].sort((a, b) => {
    const aLight = a?.theme === "light" || !a?.theme ? 0 : 1;
    const bLight = b?.theme === "light" || !b?.theme ? 0 : 1;
    return aLight - bLight;
  });
  for (const icon of sortedIcons) {
    const src = cleanText(icon?.src);
    if (src && isSafeRemoteOrDataIcon(src) && !/^https:\/\/github\.com\/[^/]+\/[^/]+\/raw\//i.test(src)) {
      candidates.push(src);
    }
  }
  const directIcon = cleanText(srv.icon) || cleanText(srv.logo);
  if (directIcon && isSafeRemoteOrDataIcon(directIcon)) candidates.push(directIcon);

  const repo = srv.repository as { url?: string } | undefined;
  const srvMeta = srv._meta as Record<string, unknown> | undefined;
  const ghMeta = (
    srvMeta?.["io.modelcontextprotocol.registry/publisher-provided"] as Record<string, unknown> | undefined
  )?.github as Record<string, unknown> | undefined;
  const websiteUrl = cleanText(srv.websiteUrl) || cleanText(ghMeta?.homepageUrl);
  const repoUrl = cleanText(repo?.url);
  const rawName = cleanText(srv.name);

  // 2) GitHub publisher organization avatar (CDN-hosted crisp square PNG, guaranteed fast & reliable)
  const preferredImg = cleanText(ghMeta?.preferredImage);
  if (
    preferredImg &&
    isSafeRemoteOrDataIcon(preferredImg) &&
    !/opengraph\.githubassets\.com/i.test(preferredImg)
  ) {
    candidates.push(preferredImg);
  }
  const ownerAvatar = cleanText(ghMeta?.ownerAvatarUrl);
  if (ownerAvatar && isSafeRemoteOrDataIcon(ownerAvatar)) {
    candidates.push(ownerAvatar);
  }

  // 3) Brand website or Remote MCP apex domain multi-provider favicons (skips github.io / vercel.app / shorteners)
  const seenHosts = new Set<string>();
  const ghOwners: string[] = [];
  for (const raw of [websiteUrl, cleanText(remoteUrl), repoUrl]) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    const ghOwner = extractGithubOwnerFromUrl(raw);
    if (ghOwner && !ghOwners.includes(ghOwner)) ghOwners.push(ghOwner);
    const brandHost = extractBrandHost(raw);
    if (brandHost && !seenHosts.has(brandHost)) {
      seenHosts.add(brandHost);
      candidates.push(...faviconCandidatesForHost(brandHost));
    }
  }

  // 4) GitHub organization/owner 128px avatar fallback
  for (const owner of ghOwners) {
    candidates.push(`https://github.com/${encodeURIComponent(owner)}.png?size=128`);
  }

  // 5) Reverse-DNS server namespace (`io.github.<owner>/...` or `com.vendor/...`)
  candidates.push(...extractIconsFromReverseDnsName(rawName));

  const unique = dedupeIconUrls(candidates, 8);
  return {
    logoUrl: unique[0],
    logoFallbacks: unique.length > 1 ? unique.slice(1) : undefined,
  };
}

export function ensureIconFallbacks(item: MarketplacePluginItem): MarketplacePluginItem {
  if (item.logoUrl?.startsWith("data:")) return item;
  const candidates: string[] = [];
  const legacyGoogleDomain = item.logoUrl
    ? /^https:\/\/www\.google\.com\/s2\/favicons\?domain=([^&]+)/i.exec(item.logoUrl)?.[1]
    : undefined;
  if (legacyGoogleDomain) {
    try {
      candidates.push(...faviconCandidatesForHost(decodeURIComponent(legacyGoogleDomain)));
    } catch {
      // ignore malformed encoded host
    }
  } else if (item.logoUrl) {
    candidates.push(item.logoUrl);
  }
  if (Array.isArray(item.logoFallbacks)) {
    for (const fb of item.logoFallbacks) {
      const fbDomain = /^https:\/\/www\.google\.com\/s2\/favicons\?domain=([^&]+)/i.exec(fb)?.[1];
      if (fbDomain) {
        try {
          candidates.push(...faviconCandidatesForHost(decodeURIComponent(fbDomain)));
        } catch {
          // ignore malformed
        }
      } else {
        candidates.push(fb);
      }
    }
  }
  const remoteUrl = item.installSpec.kind === "mcp_http" ? item.installSpec.url : undefined;
  for (const raw of [item.homepageUrl, remoteUrl]) {
    if (!raw || !/^https?:\/\//i.test(raw)) continue;
    const ghOwner = extractGithubOwnerFromUrl(raw);
    const brandHost = extractBrandHost(raw);
    if (brandHost) candidates.push(...faviconCandidatesForHost(brandHost));
    if (ghOwner) candidates.push(`https://github.com/${encodeURIComponent(ghOwner)}.png?size=128`);
  }
  candidates.push(...extractIconsFromReverseDnsName(item.name));
  const unique = dedupeIconUrls(candidates, 8);
  if (!unique.length) return item;
  return {
    ...item,
    logoUrl: unique[0],
    logoFallbacks: unique.length > 1 ? unique.slice(1) : undefined,
  };
}

export async function readResponseJson(response: Response): Promise<unknown> {
  const limit = 8 * 1024 * 1024;
  if (Number(response.headers.get("Content-Length")) > limit || !response.body) {
    throw new Error("市场目录过大或没有正文");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error("市场目录超过 8 MiB");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function readBoundedFile(path: string, limit: number, root?: string): Promise<Buffer> {
  const target = await realpath(path);
  if (root && !inside(await realpath(root), target)) throw new Error("文件位于市场目录之外");
  const handle = await open(target, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("市场文件超过大小限制或不是普通文件");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!chunk.bytesRead) break;
      offset += chunk.bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function readJsonSafe<T>(filePath: string, root?: string): Promise<T | null> {
  try {
    return JSON.parse((await readBoundedFile(filePath, 48 * 1024 * 1024, root)).toString("utf8")) as T;
  } catch {
    return null;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function scanSkillsInsideDir(
  pluginDir: string
): Promise<Array<{ name: string; description: string; path: string }>> {
  const skillsRoot = join(pluginDir, "skills");
  try {
    const entries = await readdir(skillsRoot, { withFileTypes: true });
    const list: Array<{ name: string; description: string; path: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(skillsRoot, entry.name, "SKILL.md");
      try {
        const md = (await readBoundedFile(skillFile, 512 * 1024, pluginDir)).toString("utf8");
        const meta = parseSkillFrontmatter(md, entry.name);
        list.push({
          name: meta.name,
          description: meta.description.slice(0, 220),
          path: skillFile,
        });
      } catch {
        // skip directories without SKILL.md
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// The marketplace and @ fallback must describe the same host plugin, even if the CLI times out.
export async function inspectAntigravityPlugin(dir: string, listedSkills: string[] = [], listedMcp = false) {
  const files = new Set(dir ? await readdir(dir).catch(() => []) : []);
  const manifest = files.has("plugin.json")
    ? await readJsonSafe<Record<string, unknown>>(join(dir, "plugin.json"), dir)
    : null;
  const scanned = files.has("skills") ? await scanSkillsInsideDir(dir) : [];
  const skills = scanned.length ? scanned : listedSkills.map((name) => ({ name, description: "" }));
  const capabilities: PluginCapability[] = [];
  if (skills.length) capabilities.push("skill");
  if (listedMcp || files.has(".mcp.json") || files.has("mcp.json") || files.has("mcp_config.json"))
    capabilities.push("mcp");
  if (files.has("bin") || files.has("binaries.json")) capabilities.push("cli");
  const capabilityLabels = capabilities.map((c) => (c === "skill" ? "Skill" : c.toUpperCase()));
  if (files.has("auth") || files.has("auth.json")) capabilityLabels.push("Antigravity 托管授权");
  return { manifest, skills, capabilities, capabilityLabels };
}

export function buildExecEnv(
  extraEnv?: Record<string, string | undefined>,
  options?: { platform?: NodeJS.Platform; baseEnv?: NodeJS.ProcessEnv }
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const baseEnv = options?.baseEnv ?? process.env;
  const adapter =
    platform === process.platform && baseEnv === process.env
      ? platformAdapter
      : createPlatformAdapter(platform, baseEnv);
  const merged = mergeProcessEnv(baseEnv, extraEnv ?? {}, platform);
  const extraPath = extraEnv ? readEnvPath(extraEnv, platform) : "";
  const basePath = readEnvPath(baseEnv, platform);
  const unixDefaults = platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"];
  const combinedPath = joinUniquePathDirs(
    [extraPath, basePath, ...adapter.extraSystemBinDirs(), ...unixDefaults],
    platform
  );
  setSingleEnvPath(merged, combinedPath, platform);
  return merged;
}

export async function execCliJson<T>(
  command: string,
  args: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string | undefined>
): Promise<{ ok: true; data: T } | { ok: false; error: string; timedOut?: boolean }> {
  try {
    const env = buildExecEnv(extraEnv);
    const launch = resolveSafeSpawnCommand(command, args, env);
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
      windowsHide: true,
    });
    const text = stdout.trim();
    if (!text) return { ok: false, error: "命令未返回数据" };
    return { ok: true, data: JSON.parse(text) as T };
  } catch (err) {
    const rec =
      err && typeof err === "object"
        ? (err as { stderr?: unknown; killed?: boolean; signal?: string; code?: string })
        : null;
    const stderr = typeof rec?.stderr === "string" ? rec.stderr.trim() : "";
    const timedOut = Boolean(rec && ((rec.killed && rec.signal === "SIGTERM") || rec.code === "ETIMEDOUT"));
    if (timedOut && !stderr) {
      return { ok: false, timedOut: true, error: "命令执行超时" };
    }
    const msg = stderr || (err instanceof Error ? err.message : String(err));
    return { ok: false, timedOut, error: msg.slice(0, 260) };
  }
}

export async function runExternalPluginCliAction(params: {
  command: string;
  args: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<{ ok: boolean; stdout?: string; error?: string }> {
  try {
    const env = buildExecEnv(params.env);
    const launch = resolveSafeSpawnCommand(params.command, params.args, env);
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      timeout: params.timeoutMs ?? 45_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const stderr =
      err &&
      typeof err === "object" &&
      "stderr" in err &&
      typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr.trim()
        : "";
    return {
      ok: false,
      error: (stderr || (err instanceof Error ? err.message : String(err))).slice(0, 320),
    };
  }
}

export { isPluginCompatibleWithEngine } from "../../../packages/shared/src/PluginMarketplaceTypes.js";

export function normalizeMarketplaceSourceName(url: string, explicitName?: string): string {
  if (explicitName?.trim()) return explicitName.trim();
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (["github.com", "raw.githubusercontent.com"].includes(parsed.hostname) && parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }
    return parsed.hostname;
  } catch {
    return basename(url) || "自定义市场";
  }
}
