import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import {
  isBlockedApiBaseUrl,
  isBlockedCliCommand,
  isBlockedCliProviderId,
} from "@veloom/shared/BlockedProviders.js";
import type { CliInstallOption } from "@veloom/shared";
import {
  npmCliExecutable,
  parseUvToolPackage,
  registryLaunchArgs,
  stripNpmPackageVersion,
} from "./CliPackage.js";

export { stripNpmPackageVersion };

export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const ACP_REGISTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Retired or blocked CLI Agent IDs that must never resurface from dynamic ACP Registry pulls
 * or stale local overrides (Gemini CLI redirects into Antigravity; Claude CLI is blocked by policy).
 */
export const RETIRED_ACP_REGISTRY_IDS: ReadonlySet<string> = new Set([
  "gemini",
  "gemini-cli",
  "claude",
  "claude-code",
  "claude-acp",
  "claude-agent-acp",
  "anthropic",
  "anthropic-claude",
]);

export interface CliLoginCommandSpec {
  args: string[];
  label?: string;
  interactive?: boolean;
}

export interface AppBundleBinPaths {
  darwin?: string[];
  win32?: string[];
  linux?: string[];
}

export interface CuratedCliRecipe {
  id: string;
  label: string;
  vendor: string;
  description: string;
  protocol: "acp-native" | "acp-adapter";
  probeCommand: string;
  launchCommand: string;
  launchArgs: string[];
  versionArgs: string[];
  adapterPackage?: string;
  adapterBin?: string;
  registryAliases?: string[];
  appBundleBinPaths?: AppBundleBinPaths;
  /** Prefer official ACP Registry distribution (e.g. verified precompiled binary) over hardcoded fallback options. */
  preferRegistryDistribution?: boolean;
  website: string;
  repository?: string;
  proxyTargetUrl?: string;
  loginHint?: string;
  loginCommands?: CliLoginCommandSpec[];
  preferAcpAuthenticate?: boolean;
  authCheckArgs?: string[];
  installOptions: CliInstallOption[];
}

export interface AcpRegistryBinaryTarget {
  archive: string;
  cmd: string;
  args?: string[];
  sha256?: string;
}

export interface AcpRegistryAgentRaw {
  id: string;
  name: string;
  version?: string;
  description?: string;
  website?: string;
  repository?: string;
  authors?: string[];
  icon?: string;
  distribution?: {
    npx?: { package: string; args?: string[]; env?: Record<string, string> };
    uvx?: { package: string; args?: string[]; env?: Record<string, string> };
    binary?: Record<string, AcpRegistryBinaryTarget>;
  };
}

export interface AcpRegistryCachePayload {
  version?: string;
  fetchedAt: string;
  agents: AcpRegistryAgentRaw[];
}

export interface DynamicCliAgentRecipe {
  id: string;
  label: string;
  vendor: string;
  description: string;
  version: string | null;
  website: string | null;
  iconUrl: string | null;
  repository: string | null;
  protocol: "acp-native" | "acp-adapter";
  probeCommand: string;
  launchCommand: string;
  launchArgs: string[];
  npxPackage?: string;
  uvxPackage?: string;
  binaryTarget?: AcpRegistryBinaryTarget;
  installOptions: CliInstallOption[];
}

export interface AcpRegistryFetchResult {
  status: "live" | "cache" | "offline";
  updatedAt: string | null;
  agents: AcpRegistryAgentRaw[];
  error?: string;
}

export const CURATED_CLI_RECIPES: ReadonlyArray<CuratedCliRecipe> = [
  {
    id: "antigravity",
    label: "Antigravity",
    vendor: "Google",
    description: "Google Antigravity 官方 CLI，原生支持 ACP 协议与多模态工具编排",
    protocol: "acp-native",
    probeCommand: "agy",
    launchCommand: "agy",
    launchArgs: ["acp"],
    versionArgs: ["--version"],
    registryAliases: ["antigravity-acp", "antigravity"],
    website: "https://antigravity.google",
    proxyTargetUrl: "https://generativelanguage.googleapis.com",
    loginHint: "通过 ACP 官方授权或终端启动 agy 完成 Google 账号登录",
    preferAcpAuthenticate: true,
    loginCommands: [{ args: [], label: "启动 agy 官方登录", interactive: true }],
    authCheckArgs: ["models"],
    installOptions: [
      {
        id: "antigravity-manual",
        label: "官方安装指引",
        kind: "manual",
        commandPreview: "前往 https://antigravity.google 安装 Antigravity CLI (agy)",
        supportsCustomDir: false,
        manualUrl: "https://antigravity.google",
      },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    vendor: "OpenAI",
    description: "OpenAI 官方 Codex CLI，配合官方 codex-acp 适配器原生接入 Veloom",
    protocol: "acp-adapter",
    probeCommand: "codex",
    launchCommand: "codex-acp",
    launchArgs: [],
    versionArgs: ["--version"],
    adapterPackage: "@agentclientprotocol/codex-acp",
    adapterBin: "codex-acp",
    registryAliases: ["codex-acp", "codex"],
    website: "https://developers.openai.com/codex",
    repository: "https://github.com/openai/codex",
    proxyTargetUrl: "https://api.openai.com",
    loginHint: "点击“登录授权”将运行官方 codex login 并在系统浏览器完成 ChatGPT / OpenAI 授权",
    loginCommands: [
      { args: ["login"], label: "浏览器 OAuth 登录 (codex login)" },
      { args: ["login", "--device-auth"], label: "设备码登录 (codex login --device-auth)" },
    ],
    authCheckArgs: ["login", "status"],
    installOptions: [
      {
        id: "codex-npm",
        label: "npm 官方包（推荐）",
        kind: "npm_global",
        commandPreview: "npm install -g @openai/codex @agentclientprotocol/codex-acp",
        supportsCustomDir: true,
        defaultSelected: true,
        packageName: "@openai/codex",
        adapterPackage: "@agentclientprotocol/codex-acp",
      },
      {
        id: "codex-brew",
        label: "Homebrew Cask (macOS)",
        kind: "brew",
        commandPreview: "brew install --cask codex",
        supportsCustomDir: false,
        packageName: "codex",
        adapterPackage: "@agentclientprotocol/codex-acp",
      },
    ],
  },
  {
    id: "qwen",
    label: "Qwen Code",
    vendor: "Alibaba Cloud",
    description: "通义千问官方 Qwen Code CLI，原生支持 ACP 协议与代码代理能力",
    protocol: "acp-native",
    probeCommand: "qwen",
    launchCommand: "qwen",
    launchArgs: ["--acp"],
    versionArgs: ["--version"],
    registryAliases: ["qwen-code", "qwen"],
    website: "https://github.com/QwenLM/qwen-code",
    repository: "https://github.com/QwenLM/qwen-code",
    proxyTargetUrl: "https://dashscope.aliyuncs.com",
    loginHint: "点击“登录授权”将通过官方 ACP / Qwen OAuth 打开浏览器完成登录授权",
    preferAcpAuthenticate: true,
    loginCommands: [{ args: [], label: "启动 qwen 登录流程", interactive: true }],
    installOptions: [
      {
        id: "qwen-npm",
        label: "npm 官方包（推荐）",
        kind: "npm_global",
        commandPreview: "npm install -g @qwen-code/qwen-code",
        supportsCustomDir: true,
        defaultSelected: true,
        packageName: "@qwen-code/qwen-code",
      },
    ],
  },
  {
    id: "kimi",
    label: "Kimi Code",
    vendor: "Moonshot AI",
    description: "月之暗面官方 Kimi Code CLI，原生支持 ACP 协议与长上下文工程任务",
    protocol: "acp-native",
    probeCommand: "kimi",
    launchCommand: "kimi",
    launchArgs: ["acp"],
    versionArgs: ["--version"],
    registryAliases: ["kimi-code", "kimi", "kimi-cli"],
    website: "https://github.com/MoonshotAI/kimi-cli",
    repository: "https://github.com/MoonshotAI/kimi-cli",
    proxyTargetUrl: "https://api.moonshot.cn",
    loginHint: "点击“登录授权”将运行官方 kimi login 并在系统浏览器完成 Moonshot 账号授权",
    loginCommands: [{ args: ["login"], label: "官方浏览器登录 (kimi login)" }],
    installOptions: [
      {
        id: "kimi-npm",
        label: "npm 官方包（推荐）",
        kind: "npm_global",
        commandPreview: "npm install -g @moonshot-ai/kimi-code",
        supportsCustomDir: true,
        defaultSelected: true,
        packageName: "@moonshot-ai/kimi-code",
      },
    ],
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    vendor: "GitHub",
    description: "GitHub 官方 Copilot CLI，原生支持 --acp 协议与 GitHub 账号设备码登录",
    protocol: "acp-native",
    probeCommand: "copilot",
    launchCommand: "copilot",
    launchArgs: ["--acp"],
    versionArgs: ["--version"],
    registryAliases: ["github-copilot-cli", "copilot"],
    website: "https://github.com/features/copilot/cli",
    proxyTargetUrl: "https://api.github.com",
    loginHint: "点击“登录授权”将运行官方 copilot login 并展示 GitHub 设备码与浏览器授权链接",
    loginCommands: [{ args: ["login"], label: "GitHub 官方登录 (copilot login)" }],
    installOptions: [
      {
        id: "copilot-npm",
        label: "npm 官方包（推荐）",
        kind: "npm_global",
        commandPreview: "npm install -g @github/copilot",
        supportsCustomDir: true,
        defaultSelected: true,
        packageName: "@github/copilot",
      },
    ],
  },
  {
    id: "opencode",
    label: "OpenCode",
    vendor: "OpenCode",
    description: "开源多模型终端 Agent，原生支持 acp 协议与多运营商账号授权",
    protocol: "acp-native",
    probeCommand: "opencode",
    launchCommand: "opencode",
    launchArgs: ["acp"],
    versionArgs: ["--version"],
    registryAliases: ["opencode", "opencode-v2"],
    appBundleBinPaths: {
      darwin: [
        "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
        "~/Applications/OpenCode.app/Contents/Resources/opencode-cli",
      ],
    },
    preferRegistryDistribution: true,
    website: "https://opencode.ai",
    repository: "https://github.com/anomalyco/opencode",
    loginHint:
      "自动复用本机 OpenCode 登录态；如需新增或切换模型供应商，将在内置交互终端运行 opencode auth login",
    loginCommands: [
      { args: ["auth", "login"], label: "内置终端交互授权 (opencode auth login)", interactive: true },
    ],
    authCheckArgs: ["auth", "list"],
    installOptions: [
      {
        id: "opencode-brew",
        label: "Homebrew (macOS / Linux)",
        kind: "brew",
        commandPreview: "brew install opencode",
        supportsCustomDir: false,
        defaultSelected: true,
        packageName: "opencode",
      },
      {
        id: "opencode-manual",
        label: "官方安装主页",
        kind: "manual",
        commandPreview: "前往 https://opencode.ai 安装最新 OpenCode CLI / 桌面端",
        supportsCustomDir: false,
        manualUrl: "https://opencode.ai",
      },
    ],
  },
];

const CURATED_BY_ID = new Map<string, CuratedCliRecipe>(CURATED_CLI_RECIPES.map((r) => [r.id, r]));

export function getCuratedCliRecipe(id: string): CuratedCliRecipe | undefined {
  return CURATED_BY_ID.get(id);
}

export function getProxyTargetUrlForProvider(providerId: string): string | null {
  const recipe = CURATED_BY_ID.get(providerId);
  return recipe?.proxyTargetUrl ?? null;
}

export function getPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const osPart = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : "linux";
  const archPart = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${osPart}-${archPart}`;
}

function normalizeBinaryCmdName(cmd: string, fallbackId: string): string {
  const clean = cmd
    .trim()
    .replace(/^\.\//, "")
    .replace(/\.exe$/i, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || fallbackId;
}

function sanitizeRegistryIconUrl(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (!clean || clean.length > 512) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isLegacyOrArchivedRegistryAgent(
  agent: Pick<AcpRegistryAgentRaw, "name" | "description">
): boolean {
  const name = (agent.name ?? "").trim();
  const desc = (agent.description ?? "").trim();
  if (/\((?:legacy(?:\s+id)?|deprecated|archived)\)/i.test(name)) {
    return true;
  }
  if (/^(?:archived by\b|compatibility entry for existing\b|deprecated\b)/i.test(desc)) {
    return true;
  }
  return false;
}

export function buildCuratedWithRegistryEnrichment(
  registryAgents: ReadonlyArray<AcpRegistryAgentRaw>,
  platformKey = getPlatformKey(),
  preservedLegacyIds?: ReadonlySet<string>
): {
  curatedInstallExtras: Map<string, CliInstallOption[]>;
  curatedIconUrls: Map<string, string>;
  dynamicRecipes: DynamicCliAgentRecipe[];
} {
  const aliasToCuratedId = new Map<string, string>();
  for (const recipe of CURATED_CLI_RECIPES) {
    aliasToCuratedId.set(recipe.id.toLowerCase(), recipe.id);
    for (const alias of recipe.registryAliases ?? []) {
      aliasToCuratedId.set(alias.toLowerCase(), recipe.id);
    }
  }

  const curatedInstallExtras = new Map<string, CliInstallOption[]>();
  const curatedIconUrls = new Map<string, string>();
  const dynamicRecipes: DynamicCliAgentRecipe[] = [];

  const isSafeRegistryId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id);
  const isSafePackageSpec = (pkg: string) => {
    const trimmed = pkg.trim();
    if (!trimmed || trimmed.startsWith("-") || trimmed.length > 214) return false;
    return /^[a-zA-Z0-9@][a-zA-Z0-9@._/:+-]*$/.test(trimmed) && !trimmed.includes("..");
  };
  const isSafeBinaryCmd = (cmd: string) => {
    const clean = cmd.trim().replace(/^\.\//, "");
    if (!clean || clean.startsWith("/") || clean.startsWith("\\") || /^[a-zA-Z]:/.test(clean)) return false;
    return !clean.split(/[/\\]/).some((seg) => seg === ".." || seg === "");
  };
  const isExactNpmPinnedSpec = (pkg: string) => {
    const trimmed = pkg.trim();
    if (!isSafePackageSpec(trimmed)) return false;
    return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/i.test(
      trimmed
    );
  };
  const resolveRegistryNpmPackageSpec = (pkg: string) =>
    isExactNpmPinnedSpec(pkg) ? pkg.trim() : stripNpmPackageVersion(pkg);
  const isSafeHttpsUrl = (url: string) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
      const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
      const stripped = host.replace(/^\[|\]$/g, "");
      if (!stripped || stripped === "localhost" || stripped.endsWith(".localhost")) return false;
      if (
        stripped === "metadata.google.internal" ||
        stripped.endsWith(".metadata.google.internal") ||
        stripped === "metadata.goog" ||
        stripped === "metadata" ||
        stripped.endsWith(".local") ||
        stripped.endsWith(".internal") ||
        stripped.endsWith(".localdomain")
      ) {
        return false;
      }
      if (isIP(stripped) !== 0) {
        // Reject literal private, loopback, link-local, unspecified, or IPv4-mapped IPv6 addresses
        if (
          /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
            stripped
          ) ||
          stripped === "::" ||
          stripped === "::1" ||
          stripped.startsWith("::ffff:") ||
          /^f[cde][0-9a-f]{2}:/i.test(stripped)
        ) {
          return false;
        }
      }
      return stripped.includes(".") || isIP(stripped) !== 0;
    } catch {
      return false;
    }
  };
  const normalizeValidSha256 = (raw?: string): string | undefined => {
    const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return /^[0-9a-f]{64}$/.test(clean) ? clean : undefined;
  };

  for (const agent of registryAgents) {
    if (!agent || typeof agent.id !== "string" || !agent.id.trim()) continue;
    const rawId = agent.id.trim();
    if (!isSafeRegistryId(rawId)) continue;
    if (RETIRED_ACP_REGISTRY_IDS.has(rawId.toLowerCase())) continue;
    if (
      isBlockedCliProviderId(rawId) ||
      isBlockedCliProviderId(agent.name) ||
      isBlockedApiBaseUrl(agent.website) ||
      isBlockedApiBaseUrl(agent.repository) ||
      (Array.isArray(agent.authors) && agent.authors.some((a) => /\banthropic\b/i.test(String(a))))
    ) {
      continue;
    }
    const matchedCuratedId = aliasToCuratedId.get(rawId.toLowerCase());
    const isLegacyEntry = isLegacyOrArchivedRegistryAgent(agent);
    const rawBinTarget = agent.distribution?.binary?.[platformKey];
    const binTarget =
      rawBinTarget?.archive &&
      rawBinTarget?.cmd &&
      isSafeHttpsUrl(rawBinTarget.archive) &&
      isSafeBinaryCmd(rawBinTarget.cmd)
        ? rawBinTarget
        : undefined;
    const rawNpxSpec = agent.distribution?.npx;
    const npxSpec = rawNpxSpec?.package && isSafePackageSpec(rawNpxSpec.package) ? rawNpxSpec : undefined;
    const rawUvxSpec = agent.distribution?.uvx;
    const uvPackage = parseUvToolPackage(rawUvxSpec?.package);
    const uvxSpec = uvPackage ? { ...rawUvxSpec, package: uvPackage.spec } : undefined;
    if (
      (binTarget &&
        (isBlockedCliCommand(binTarget.cmd, binTarget.args) || isBlockedApiBaseUrl(binTarget.archive))) ||
      (npxSpec && isBlockedCliCommand("npx", [npxSpec.package, ...(npxSpec.args ?? [])])) ||
      (uvxSpec && isBlockedCliCommand("uvx", [uvxSpec.package, ...(uvxSpec.args ?? [])]))
    ) {
      continue;
    }
    const iconUrl = sanitizeRegistryIconUrl(agent.icon);

    if (matchedCuratedId) {
      // Never let archived/compatibility legacy aliases overwrite or inject stale binaries into the active curated recipe.
      if (isLegacyEntry) continue;
      if (iconUrl && !curatedIconUrls.has(matchedCuratedId)) {
        curatedIconUrls.set(matchedCuratedId, iconUrl);
      }
      if (binTarget?.archive && binTarget?.cmd) {
        const curatedRecipe = CURATED_BY_ID.get(matchedCuratedId);
        const list = curatedInstallExtras.get(matchedCuratedId) ?? [];
        const cmdBase = normalizeBinaryCmdName(binTarget.cmd, matchedCuratedId);
        const version = agent.version?.trim().replace(/^v?(?=\d)/i, "v") ?? "";
        const verifiedSha256 = normalizeValidSha256(binTarget.sha256);
        list.push({
          id: `${matchedCuratedId}-registry-binary`,
          label: `ACP 官方预编译包 (${version ? `${version} · ` : ""}${platformKey})`,
          kind: "binary_archive",
          commandPreview: `下载并校验官方二进制归档 (${cmdBase}${version ? ` ${version}` : ""})`,
          supportsCustomDir: true,
          defaultSelected:
            Boolean(verifiedSha256) &&
            (matchedCuratedId === "antigravity" || Boolean(curatedRecipe?.preferRegistryDistribution)),
          binaryArchiveUrl: binTarget.archive,
          binarySha256: verifiedSha256,
          binaryCmd: binTarget.cmd,
          binaryArgs: binTarget.args ?? [],
        });
        curatedInstallExtras.set(matchedCuratedId, list);
      }
      continue;
    }

    if (isLegacyEntry && !preservedLegacyIds?.has(rawId)) {
      continue;
    }

    const installOptions: CliInstallOption[] = [];
    if (npxSpec?.package) {
      const pkgSpec = resolveRegistryNpmPackageSpec(npxSpec.package);
      if (isSafePackageSpec(pkgSpec)) {
        installOptions.push({
          id: `${rawId}-npm`,
          label: "npm 官方包（推荐）",
          kind: "npm_global",
          commandPreview: `npm install -g ${pkgSpec}`,
          supportsCustomDir: true,
          defaultSelected: true,
          packageName: pkgSpec,
          binaryCmd: npmCliExecutable(pkgSpec, rawId),
          binaryArgs: registryLaunchArgs(rawId, npxSpec.args),
        });
      }
    }
    if (binTarget?.archive && binTarget?.cmd) {
      const verifiedSha256 = normalizeValidSha256(binTarget.sha256);
      installOptions.push({
        id: `${rawId}-binary`,
        label: `官方预编译二进制 (${platformKey})`,
        kind: "binary_archive",
        commandPreview: `下载并校验 ${normalizeBinaryCmdName(binTarget.cmd, rawId)}`,
        supportsCustomDir: true,
        defaultSelected: Boolean(verifiedSha256) && installOptions.length === 0,
        binaryArchiveUrl: binTarget.archive,
        binarySha256: verifiedSha256,
        binaryCmd: binTarget.cmd,
        binaryArgs: registryLaunchArgs(rawId, binTarget.args),
      });
    }
    if (uvxSpec && uvPackage) {
      installOptions.push({
        id: `${rawId}-uvx`,
        label: "uv tool 官方包",
        kind: "uvx",
        commandPreview: `uv tool install ${uvxSpec.package}`,
        supportsCustomDir: false,
        defaultSelected: installOptions.length === 0,
        packageName: uvxSpec.package,
        binaryCmd: uvPackage.name,
        binaryArgs: registryLaunchArgs(rawId, uvxSpec.args),
      });
    }
    if (installOptions.length === 0 && (agent.website || agent.repository)) {
      const manualUrl = agent.website || agent.repository || "";
      installOptions.push({
        id: `${rawId}-manual`,
        label: "官方安装文档",
        kind: "manual",
        commandPreview: `前往 ${manualUrl} 安装`,
        supportsCustomDir: false,
        manualUrl,
      });
    }
    if (installOptions.length === 0) continue;

    // Default installation prefers npm, then a platform binary, then uv.
    // Keep each distribution's executable and arguments together.
    const preferred = installOptions[0];
    const binCmd = normalizeBinaryCmdName(preferred.binaryCmd ?? rawId, rawId);
    const launchArgs = preferred.binaryArgs ?? registryLaunchArgs(rawId);
    const vendor =
      Array.isArray(agent.authors) && agent.authors.length > 0
        ? String(agent.authors[0]).trim()
        : "ACP Registry";

    dynamicRecipes.push({
      id: rawId,
      label: (agent.name || rawId).trim(),
      vendor: vendor || "ACP Registry",
      description: (agent.description || `${agent.name || rawId} (ACP Registry 官方代理)`).trim(),
      version: agent.version?.trim() || null,
      website: agent.website?.trim() || null,
      iconUrl,
      repository: agent.repository?.trim() || null,
      protocol: "acp-native",
      probeCommand: binCmd,
      launchCommand: binCmd,
      launchArgs,
      npxPackage: npxSpec?.package ? resolveRegistryNpmPackageSpec(npxSpec.package) : undefined,
      uvxPackage: uvxSpec?.package?.trim() || undefined,
      binaryTarget: binTarget,
      installOptions,
    });
  }

  return { curatedInstallExtras, curatedIconUrls, dynamicRecipes };
}

export async function readCachedAcpRegistry(cachePath?: string): Promise<AcpRegistryCachePayload | null> {
  if (!cachePath) return null;
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<AcpRegistryCachePayload>;
    if (!parsed || !Array.isArray(parsed.agents)) return null;
    return {
      version: typeof parsed.version === "string" ? parsed.version : undefined,
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : new Date(0).toISOString(),
      agents: parsed.agents,
    };
  } catch {
    return null;
  }
}

export async function fetchDynamicAcpRegistry(
  options: {
    cachePath?: string;
    forceRefresh?: boolean;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    registryUrl?: string;
  } = {}
): Promise<AcpRegistryFetchResult> {
  const {
    cachePath,
    forceRefresh = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
    registryUrl = ACP_REGISTRY_URL,
  } = options;

  const cached = await readCachedAcpRegistry(cachePath);
  if (cached && !forceRefresh) {
    const ageMs = Date.now() - Date.parse(cached.fetchedAt);
    if (
      Number.isFinite(ageMs) &&
      ageMs >= 0 &&
      ageMs < ACP_REGISTRY_CACHE_TTL_MS &&
      cached.agents.length > 0
    ) {
      return {
        status: "cache",
        updatedAt: cached.fetchedAt,
        agents: cached.agents,
      };
    }
  }

  if (typeof fetchImpl !== "function") {
    return {
      status: cached ? "cache" : "offline",
      updatedAt: cached?.fetchedAt ?? null,
      agents: cached?.agents ?? [],
      error: "当前运行环境不支持网络拉取",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(registryUrl, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "Veloom/0.1.0" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as { version?: string; agents?: AcpRegistryAgentRaw[] };
    if (!data || !Array.isArray(data.agents)) {
      throw new Error("ACP Registry 返回格式异常");
    }
    const fetchedAt = new Date().toISOString();
    if (cachePath) {
      try {
        await mkdir(dirname(cachePath), { recursive: true });
        await writeFile(
          cachePath,
          JSON.stringify({ version: data.version, fetchedAt, agents: data.agents }, null, 2),
          "utf8"
        );
      } catch {
        // Non-fatal cache write error
      }
    }
    return {
      status: "live",
      updatedAt: fetchedAt,
      agents: data.agents,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (cached && cached.agents.length > 0) {
      return {
        status: "cache",
        updatedAt: cached.fetchedAt,
        agents: cached.agents,
        error: `实时拉取失败（${message}），已使用本地缓存`,
      };
    }
    return {
      status: "offline",
      updatedAt: null,
      agents: [],
      error: `无法连接 ACP 官方目录（${message}）`,
    };
  } finally {
    clearTimeout(timer);
  }
}

import { stripAnsiAndControls } from "@veloom/shared/OutputWindowing.js";
export { stripAnsiAndControls };

export function isSafeExternalAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function parseAuthSignals(rawChunk: string): { authUrl: string | null; deviceCode: string | null } {
  const clean = stripAnsiAndControls(rawChunk);
  let authUrl: string | null = null;
  const urlMatches = clean.match(/https?:\/\/[^\s"'<>`)\]]+/gi) ?? [];
  for (const match of urlMatches) {
    const candidate = match.replace(/[.,;:!?)\]]+$/g, "");
    if (isSafeExternalAuthUrl(candidate)) {
      authUrl = candidate;
      break;
    }
  }

  let deviceCode: string | null = null;
  // Look for explicit device/one-time code prompts first
  const contextualCode =
    /(?:one[- ]?time\s+code|device\s+code|enter\s+(?:the\s+)?code|user\s+code|verification\s+code|授权码|验证码)[^\nA-Z0-9]{0,24}([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/i.exec(
      clean
    );
  if (contextualCode?.[1]) {
    deviceCode = contextualCode[1].toUpperCase();
  } else {
    // Also detect standalone uppercase 4-4 / 4-5 code lines (like GitHub / OpenAI device flow)
    for (const line of clean.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/.test(trimmed) && !/^\d{4}-\d{4}$/.test(trimmed)) {
        deviceCode = trimmed;
        break;
      }
    }
  }

  return { authUrl, deviceCode };
}
