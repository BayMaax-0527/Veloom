import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AppPreferences,
  CliOverrideConfig,
  MarketplaceSourceConfig,
  PluginCliConfig,
  PluginDispatchActionSpec,
  PluginSenseSourceSpec,
  PluginSettingFieldSpec,
} from "@veloom/shared";
import { DEFAULT_LOOMI_APPEARANCE, normalizeLoomiAppearance } from "@veloom/shared";
import {
  filterAllowedModelIds,
  isBlockedApiBaseUrl,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { isMissingFile } from "@veloom/shared/ProjectFiles.js";
import {
  type BuiltInPromptTemplateId,
  cloneDefaultPromptTemplates,
  MAX_PROMPT_TEMPLATE_BODY_CHARS,
  MAX_PROMPT_TEMPLATES,
  normalizePromptTemplateTrigger,
  type PromptTemplateItem,
} from "@veloom/shared/PromptTemplates.js";
import { isBlockedRuntimeEnvVarName } from "@veloom/shared/SecurityRules.js";

export interface PersistedMcpFile {
  mcpServers: Record<
    string,
    {
      name?: string;
      transport?: "stdio" | "http";
      httpMode?: "streamable" | "sse";
      command?: string;
      args?: string[];
      url?: string;
      headers?: Record<string, string>;
      oauthClientId?: string;
      oauthClientSecret?: string;
      oauthScopes?: string;
      oauthCallbackPort?: number;
      env?: Record<string, string>;
      enabled?: boolean;
      connectTimeoutMs?: number;
      toolTimeoutMs?: number;
      sessionScopedLazy?: boolean;
    }
  >;
}

export const DEFAULT_MARKETPLACE_SOURCES: ReadonlyArray<MarketplaceSourceConfig> = [
  {
    id: "mcp-registry",
    name: "Veloom 插件库",
    kind: "mcp_registry",
    url: "https://api.mcp.github.com",
    enabled: true,
    builtin: true,
  },
];

export interface PersistedPluginState {
  enabled: Record<string, boolean>;
  settings: Record<string, Record<string, string>>;
}

export interface RawPluginJson {
  engineScope?: import("../../shared/src/PluginMarketplaceTypes.js").PluginEngineScope;
  id: string;
  name: string;
  version: string;
  description: string;
  category?: "memory" | "connector" | "workspace" | "external";
  defaultEnabled?: boolean;
  settings?: Record<string, string>;
  settingsSchema?: PluginSettingFieldSpec[];
  cli?: PluginCliConfig;
  dispatchActions?: PluginDispatchActionSpec[];
  senseSources?: PluginSenseSourceSpec[];
  skills?: string[];
  /** Directory of the guide published by the local CLI editor, relative to the manifest. */
  cliGuide?: string | null;
  mcpServers?: unknown[];
}

export interface SecretCodec {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

export interface McpAuthBinding {
  url: string;
  generation: string;
  resourceHeaders?: Record<string, string>;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthScopes?: string;
  oauthCallbackPort?: number;
}

export interface McpOAuthGrant {
  accessToken: string;
  expiresAt?: number;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
  resource?: string;
}

export type VaultEntry = Pick<McpAuthBinding, "url" | "generation"> & {
  secret?: string;
  legacyToken?: string;
};

export type TokenVault = Record<string, VaultEntry | string>;

export const MASKED_SECRET = "••••••••";
export const ENCRYPTED_PREFIX = "enc:v1:";

export const DEFAULT_PERMISSION_POLICY: import("../../shared/src/Types.js").PermissionPolicy = {
  autoApproveProjectReads: true,
  autoApproveProjectWrites: false,
  requireConfirmForShell: true,
  rememberSessionApprovals: true,
  shellAllowPatterns: ["ls *", "pwd", "git status*"],
  shellDenyPatterns: [
    "rm -rf /*",
    "rm -rf ~*",
    "sudo *",
    "mkfs*",
    "dd if=*",
    "git push --force*",
    "git push -f*",
  ],
  protectedFilePatterns: [
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".pgpass",
    "*credentials*",
    "*secret*",
  ],
  autoApproveExternalMcpReads: false,
  requireConfirmForExternalWrites: true,
  trustedExternalReadDirs: [],
};

function sanitizeStringList(list: unknown, maxItems = 64): string[] {
  if (!Array.isArray(list)) return [];
  return Array.from(
    new Set(
      list.map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => v.length > 0 && v.length <= 240)
    )
  ).slice(0, maxItems);
}

export function sanitizePermissionPolicy(
  raw: Partial<import("../../shared/src/Types.js").PermissionPolicy> | null | undefined
): import("../../shared/src/Types.js").PermissionPolicy {
  return {
    autoApproveProjectReads: raw?.autoApproveProjectReads !== false,
    autoApproveProjectWrites: Boolean(raw?.autoApproveProjectWrites),
    requireConfirmForShell: raw?.requireConfirmForShell !== false,
    rememberSessionApprovals: raw?.rememberSessionApprovals !== false,
    shellAllowPatterns:
      raw?.shellAllowPatterns !== undefined
        ? sanitizeStringList(raw.shellAllowPatterns)
        : [...(DEFAULT_PERMISSION_POLICY.shellAllowPatterns ?? [])],
    shellDenyPatterns:
      raw?.shellDenyPatterns !== undefined
        ? sanitizeStringList(raw.shellDenyPatterns)
        : [...(DEFAULT_PERMISSION_POLICY.shellDenyPatterns ?? [])],
    protectedFilePatterns:
      raw?.protectedFilePatterns !== undefined
        ? sanitizeStringList(raw.protectedFilePatterns)
        : [...(DEFAULT_PERMISSION_POLICY.protectedFilePatterns ?? [])],
    autoApproveExternalMcpReads: Boolean(raw?.autoApproveExternalMcpReads),
    requireConfirmForExternalWrites: raw?.requireConfirmForExternalWrites !== false,
    trustedExternalReadDirs:
      raw?.trustedExternalReadDirs !== undefined ? sanitizeStringList(raw.trustedExternalReadDirs, 32) : [],
  };
}

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  codexSessionIsolation: true,
  defaultModesByProvider: {},
  defaultLoomReferenceEnabled: false,
  loomBackgroundDeferred: false,
  loomBackgroundProviderId: null,
  loomBackgroundModelId: null,
  loomBackgroundThoughtLevel: null,
  loomLightProviderId: null,
  loomLightModelId: null,
  loomLightThoughtLevel: null,
  privacyModeEnabled: true,
  privacyProviderId: null,
  privacyModelId: null,
  privacyThoughtLevel: null,
  loomPrivacyProviderId: null,
  loomPrivacyModelId: null,
  loomPrivacyThoughtLevel: null,
  summaryProviderId: null,
  summaryModelId: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
    todoDueReminder: true,
    loomDecisionReady: true,
  },
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
  globalShortcut:
    typeof process !== "undefined" && process.platform === "darwin"
      ? "Alt+Space"
      : "CommandOrControl+Shift+Space",
  quietHours: {
    enabled: false,
    start: "22:00",
    end: "08:30",
  },
  networkProxy: {
    enabled: false,
    url: "",
    bypass: "localhost,127.0.0.1,::1",
  },
  agent: {
    customInstructions: "",
    autoCompactEnabled: true,
    autoCompactThresholdPercent: 80,
    autoCompactKeepRecentMessages: 6,
    maxToolRounds: 12,
    postChatAutoDistill: true,
    loomAutoCycleEnabled: true,
    defaultTodoDomain: "work",
  },
  agentRuntime: {
    busyEnterBehavior: "steer",
    maxParallelToolCalls: 6,
  },
  runtimeEnv: {
    customVars: {},
    extraPathDirs: [],
  },
  autoBackup: {
    enabled: false,
    intervalDays: 7,
    maxCopies: 5,
    lastBackupAt: null,
    conversationScope: "all",
    backupDir: null,
  },
  budget: {
    dailyLimitUsd: null,
    monthlyLimitUsd: null,
    pauseBackgroundOnLimit: false,
    allowUnpricedBackground: false,
  },
  loomCadence: {
    enabled: true,
    fastIntervalMinutes: 45,
    slowIntervalHours: 24,
    respectQuietHours: true,
  },
  speech: {
    engine: "local_sensevoice",
    downloadSource: "auto",
    language: "auto",
    inputDeviceId: null,
    cloudProfileId: null,
    cloudModel: "",
    injectLoomGlossary: true,
  },
  loomiAppearance: { ...DEFAULT_LOOMI_APPEARANCE },
  promptTemplates: cloneDefaultPromptTemplates(),
  promptTemplatesCustomized: false,
  loomiImportExternalSelection: false,
  locale: "system",
  onboardingCompleted: false,
};

export function isLocalCliManifest(manifest: RawPluginJson): boolean {
  if (!manifest.cli) return false;
  return (
    manifest.cliGuide !== undefined ||
    (manifest.category === "connector" && manifest.cli.hint === `本机 CLI（${manifest.cli.command}）`)
  );
}

export function maskRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  return (
    rec && Object.fromEntries(Object.entries(rec).map(([key, value]) => [key, value ? MASKED_SECRET : ""]))
  );
}

export function sameRecord(left?: Record<string, string>, right?: Record<string, string>): boolean {
  const entries = Object.entries(left ?? {});
  return (
    entries.length === Object.keys(right ?? {}).length &&
    entries.every(([key, value]) => right?.[key] === value)
  );
}

export function httpEndpoint(value?: string, forOAuth = false): string | undefined {
  try {
    const url = new URL(value || "");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) return undefined;
    const local =
      url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    return forOAuth && url.protocol === "http:" && !local ? undefined : url.href;
  } catch {
    return undefined;
  }
}

export async function marketplaceSourceIdentity(raw: string): Promise<string> {
  let path = raw;
  if (!isAbsolute(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "file:") return url.href;
      path = fileURLToPath(url);
    } catch {
      /* A local path does not need to be a URL. */
    }
  }
  return realpath(path).catch(() => resolve(path));
}

export async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

export async function dirExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export function encryptSecret(secretCodec: SecretCodec | undefined, value: string): string {
  if (!value || value.startsWith(ENCRYPTED_PREFIX)) return value;
  if (!secretCodec?.isAvailable()) {
    throw new Error(
      "系统安全存储不可用，已拒绝明文保存凭据。请解锁或配置系统凭据管理服务（如 macOS 钥匙串 / Windows 凭据管理器 / Linux gnome-keyring 或 kwallet）后重试。"
    );
  }
  const cipher = secretCodec.encrypt(value);
  return cipher.startsWith(ENCRYPTED_PREFIX) ? cipher : `${ENCRYPTED_PREFIX}${cipher}`;
}

export function decryptSecret(secretCodec: SecretCodec | undefined, value: string): string {
  if (!value || !value.startsWith(ENCRYPTED_PREFIX)) return value;
  if (!secretCodec?.isAvailable()) return "";
  try {
    return secretCodec.decrypt(value.slice(ENCRYPTED_PREFIX.length));
  } catch {
    return "";
  }
}

export function isSecretUnreadable(secretCodec: SecretCodec | undefined, value?: string): boolean {
  if (!value || !value.startsWith(ENCRYPTED_PREFIX)) return false;
  return !decryptSecret(secretCodec, value);
}

export function encryptRecord(
  secretCodec: SecretCodec | undefined,
  rec?: Record<string, string>
): Record<string, string> | undefined {
  if (!rec || Object.keys(rec).length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = encryptSecret(secretCodec, String(v ?? ""));
  }
  return out;
}

export function decryptRecord(
  secretCodec: SecretCodec | undefined,
  rec?: Record<string, string>
): Record<string, string> | undefined {
  if (!rec || !Object.keys(rec).length) return undefined;
  return Object.fromEntries(
    Object.entries(rec).map(([key, value]) => [key, decryptSecret(secretCodec, String(value ?? ""))])
  );
}

export function mergeMcpSecrets(
  secretCodec: SecretCodec | undefined,
  input?: Record<string, string>,
  previous?: Record<string, string>
): Record<string, string> | undefined {
  if (input === undefined) return previous;
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (value === MASKED_SECRET) {
      if (previous && Object.hasOwn(previous, key)) result[key] = previous[key];
    } else if (!value) {
      result[key] = "";
    } else {
      if (!secretCodec?.isAvailable()) throw new Error("系统安全存储不可用，未保存 MCP 请求头或环境变量");
      result[key] = ENCRYPTED_PREFIX + secretCodec.encrypt(value);
    }
  }
  return result;
}

export function mergeSingleSecret(
  secretCodec: SecretCodec | undefined,
  input?: string,
  previous?: string
): string | undefined {
  if (input === undefined) return previous;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (trimmed === MASKED_SECRET) return previous;
  if (!secretCodec?.isAvailable()) throw new Error("系统安全存储不可用，未保存 MCP 客户端密钥");
  return ENCRYPTED_PREFIX + secretCodec.encrypt(trimmed);
}

export function sealGrant(secretCodec: SecretCodec | undefined, grant: McpOAuthGrant): string {
  if (!secretCodec?.isAvailable()) {
    throw new Error(
      "系统安全存储不可用，未保存 MCP 授权。请解锁或配置系统凭据管理服务（如 macOS 钥匙串 / Windows 凭据管理器 / Linux gnome-keyring 或 kwallet）后重试。"
    );
  }
  return ENCRYPTED_PREFIX + secretCodec.encrypt(JSON.stringify(grant));
}

export function unsealGrant(
  secretCodec: SecretCodec | undefined,
  entry: VaultEntry
): McpOAuthGrant | undefined {
  if (entry.secret && entry.secret.startsWith(ENCRYPTED_PREFIX)) {
    try {
      const value = JSON.parse(decryptSecret(secretCodec, entry.secret)) as McpOAuthGrant;
      if (typeof value.accessToken === "string" && value.accessToken) return value;
    } catch {
      /* A locked keyring must not replace the saved grant. */
    }
  }
  if (entry.legacyToken) {
    const token = decryptSecret(secretCodec, entry.legacyToken);
    if (token) return { accessToken: token };
  }
  return undefined;
}

export function sanitizeCliOverrideEntry(
  raw: CliOverrideConfig | null | undefined
): CliOverrideConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const out: CliOverrideConfig = {};
  if (typeof raw.cliPath === "string" && raw.cliPath.trim()) out.cliPath = raw.cliPath.trim();
  if (typeof raw.installDir === "string" && raw.installDir.trim()) out.installDir = raw.installDir.trim();
  if (typeof raw.launchCommand === "string" && raw.launchCommand.trim())
    out.launchCommand = raw.launchCommand.trim();
  if (Array.isArray(raw.launchArgs)) {
    out.launchArgs = raw.launchArgs.map((item) => String(item ?? "").trim()).filter(Boolean);
  }
  if (raw.addedByUser === true) out.addedByUser = true;
  if (typeof raw.label === "string" && raw.label.trim()) out.label = raw.label.trim();
  if (typeof raw.vendor === "string" && raw.vendor.trim()) out.vendor = raw.vendor.trim();
  if (raw.protocol === "acp-native" || raw.protocol === "acp-adapter") out.protocol = raw.protocol;
  if (raw.catalogSource === "curated" || raw.catalogSource === "acp_registry")
    out.catalogSource = raw.catalogSource;
  if (typeof raw.website === "string" && raw.website.trim()) out.website = raw.website.trim();
  if (
    typeof raw.iconUrl === "string" &&
    raw.iconUrl.trim().startsWith("https://") &&
    raw.iconUrl.trim().length <= 512
  ) {
    out.iconUrl = raw.iconUrl.trim();
  }
  if (typeof raw.description === "string" && raw.description.trim()) out.description = raw.description.trim();
  if (typeof raw.binaryCmd === "string" && raw.binaryCmd.trim()) out.binaryCmd = raw.binaryCmd.trim();
  if (typeof raw.npxPackage === "string" && raw.npxPackage.trim()) out.npxPackage = raw.npxPackage.trim();
  if (typeof raw.uvxPackage === "string" && raw.uvxPackage.trim()) out.uvxPackage = raw.uvxPackage.trim();
  return Object.keys(out).length > 0 ? out : null;
}

export function sanitizePreferences(raw: Partial<AppPreferences> | null | undefined): AppPreferences {
  const theme =
    raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system" ? raw.theme : "system";
  const contentFontSize = [13, 14, 15, 16].includes(Number(raw?.contentFontSize))
    ? Number(raw?.contentFontSize)
    : 14;
  const codeFontSize = [11, 12, 13, 14].includes(Number(raw?.codeFontSize)) ? Number(raw?.codeFontSize) : 12;
  const enterKeyMode = raw?.enterKeyMode === "cmd_enter" ? "cmd_enter" : "enter";
  const closeBehavior = raw?.closeBehavior === "quit" ? "quit" : "tray";
  const cliOverrides: Record<string, CliOverrideConfig> = {};
  if (raw?.cliOverrides && typeof raw.cliOverrides === "object") {
    for (const [k, v] of Object.entries(raw.cliOverrides)) {
      const cleanKey = k.trim();
      if (!cleanKey || isBlockedCliProviderId(cleanKey)) continue;
      const cleanEntry = sanitizeCliOverrideEntry(v);
      if (
        cleanEntry &&
        !isBlockedCliProviderId(cleanEntry.label) &&
        !isBlockedApiBaseUrl(cleanEntry.website) &&
        !isBlockedCliCommand(cleanEntry.cliPath, cleanEntry.launchArgs) &&
        !isBlockedCliCommand(cleanEntry.launchCommand, cleanEntry.launchArgs) &&
        !isBlockedCliCommand(cleanEntry.binaryCmd, cleanEntry.launchArgs) &&
        !isBlockedCliCommand("npx", cleanEntry.npxPackage ? [cleanEntry.npxPackage] : []) &&
        !isBlockedCliCommand("uvx", cleanEntry.uvxPackage ? [cleanEntry.uvxPackage] : [])
      ) {
        cliOverrides[cleanKey] = cleanEntry;
      }
    }
  }
  const hiddenCliProviders = Array.isArray(raw?.hiddenCliProviders)
    ? Array.from(
        new Set(
          raw.hiddenCliProviders
            .map((id) => String(id ?? "").trim())
            .filter((id) => Boolean(id) && !isBlockedCliProviderId(id))
        )
      )
    : [];
  const cliInstallDir =
    typeof raw?.cliInstallDir === "string" && raw.cliInstallDir.trim() ? raw.cliInstallDir.trim() : null;
  const defaultModesByProvider: Record<string, string> = {};
  if (raw?.defaultModesByProvider && typeof raw.defaultModesByProvider === "object") {
    for (const [k, v] of Object.entries(raw.defaultModesByProvider)) {
      const cleanK = k.trim();
      const cleanV = typeof v === "string" ? v.trim() : "";
      if (cleanK && cleanV && !isBlockedCliProviderId(cleanK)) defaultModesByProvider[cleanK] = cleanV;
    }
  }
  const sanitizeProviderRef = (val: unknown): AppPreferences["defaultProviderId"] => {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    if (!trimmed || isBlockedCliProviderId(trimmed)) return null;
    return trimmed as AppPreferences["defaultProviderId"];
  };
  const sanitizeModelRef = (val: unknown): string | null => {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    if (!trimmed || isBlockedModelId(trimmed)) return null;
    return trimmed;
  };
  const rawProxy = raw?.networkProxy;
  const proxyUrl = typeof rawProxy?.url === "string" ? rawProxy.url.trim() : "";
  const proxyBypass =
    typeof rawProxy?.bypass === "string" && rawProxy.bypass.trim()
      ? rawProxy.bypass.trim()
      : "localhost,127.0.0.1,::1";
  const loomBackgroundProviderId = sanitizeProviderRef(raw?.loomBackgroundProviderId);
  return {
    theme,
    contentFontSize,
    codeFontSize,
    enterKeyMode,
    defaultProviderId: sanitizeProviderRef(raw?.defaultProviderId),
    defaultModelId: sanitizeModelRef(raw?.defaultModelId),
    defaultThoughtLevel:
      typeof raw?.defaultThoughtLevel === "string" && raw.defaultThoughtLevel.trim()
        ? raw.defaultThoughtLevel.trim()
        : null,
    codexSessionIsolation: raw?.codexSessionIsolation !== false,
    defaultModesByProvider,
    ...(typeof raw?.loomEnabled === "boolean" ? { loomEnabled: raw.loomEnabled } : {}),
    defaultLoomReferenceEnabled: Boolean(raw?.defaultLoomReferenceEnabled),
    loomBackgroundThoughtLevel:
      typeof raw?.loomBackgroundThoughtLevel === "string"
        ? raw.loomBackgroundThoughtLevel.trim() || null
        : null,
    loomLightProviderId: sanitizeProviderRef(raw?.loomLightProviderId),
    loomLightModelId: sanitizeModelRef(raw?.loomLightModelId),
    loomLightThoughtLevel:
      typeof raw?.loomLightThoughtLevel === "string" ? raw.loomLightThoughtLevel.trim() || null : null,
    privacyModeEnabled: typeof raw?.privacyModeEnabled === "boolean" ? raw.privacyModeEnabled : true,
    privacyProviderId: sanitizeProviderRef(raw?.privacyProviderId),
    privacyModelId: sanitizeModelRef(raw?.privacyModelId),
    privacyThoughtLevel:
      typeof raw?.privacyThoughtLevel === "string" ? raw.privacyThoughtLevel.trim() || null : null,
    loomPrivacyProviderId: sanitizeProviderRef(raw?.loomPrivacyProviderId),
    loomPrivacyModelId: sanitizeModelRef(raw?.loomPrivacyModelId),
    loomPrivacyThoughtLevel:
      typeof raw?.loomPrivacyThoughtLevel === "string" ? raw.loomPrivacyThoughtLevel.trim() || null : null,
    loomBackgroundDeferred: raw?.loomBackgroundDeferred === true && !loomBackgroundProviderId,
    loomBackgroundProviderId,
    loomBackgroundModelId: sanitizeModelRef(raw?.loomBackgroundModelId),
    summaryProviderId: sanitizeProviderRef(raw?.summaryProviderId),
    summaryModelId: sanitizeModelRef(raw?.summaryModelId),
    closeBehavior,
    openAtLogin: Boolean(raw?.openAtLogin),
    notifications: {
      chatCompletedInBackground: raw?.notifications?.chatCompletedInBackground !== false,
      scheduleCompleted: raw?.notifications?.scheduleCompleted !== false,
      permissionNeededInBackground: raw?.notifications?.permissionNeededInBackground !== false,
      todoDueReminder: raw?.notifications?.todoDueReminder !== false,
      loomDecisionReady: raw?.notifications?.loomDecisionReady !== false,
    },
    cliOverrides,
    hiddenCliProviders,
    cliInstallDir,
    globalShortcut:
      raw?.globalShortcut === null
        ? null
        : typeof raw?.globalShortcut === "string" && raw.globalShortcut.trim()
          ? raw.globalShortcut.trim()
          : "Alt+Space",
    quietHours: {
      enabled: Boolean(raw?.quietHours?.enabled),
      start:
        typeof raw?.quietHours?.start === "string" && /^\d{1,2}:\d{2}$/.test(raw.quietHours.start.trim())
          ? raw.quietHours.start.trim()
          : "22:00",
      end:
        typeof raw?.quietHours?.end === "string" && /^\d{1,2}:\d{2}$/.test(raw.quietHours.end.trim())
          ? raw.quietHours.end.trim()
          : "08:30",
    },
    networkProxy: {
      enabled: Boolean(rawProxy?.enabled) && Boolean(proxyUrl),
      url: proxyUrl,
      bypass: proxyBypass,
    },
    agent: {
      customInstructions:
        typeof raw?.agent?.customInstructions === "string" ? raw.agent.customInstructions.slice(0, 6000) : "",
      autoCompactEnabled: raw?.agent?.autoCompactEnabled !== false,
      autoCompactThresholdPercent: (() => {
        const n = Number(raw?.agent?.autoCompactThresholdPercent);
        return Number.isFinite(n) ? Math.max(50, Math.min(95, Math.round(n))) : 80;
      })(),
      autoCompactKeepRecentMessages: (() => {
        const n = Number(raw?.agent?.autoCompactKeepRecentMessages);
        return Number.isFinite(n) ? Math.max(2, Math.min(20, Math.round(n))) : 6;
      })(),
      maxToolRounds: (() => {
        const n = Number(raw?.agent?.maxToolRounds);
        return Number.isFinite(n) ? Math.max(3, Math.min(30, Math.round(n))) : 12;
      })(),
      postChatAutoDistill: raw?.agent?.postChatAutoDistill !== false,
      loomAutoCycleEnabled: raw?.agent?.loomAutoCycleEnabled !== false,
      defaultTodoDomain: raw?.agent?.defaultTodoDomain === "personal" ? "personal" : "work",
    },
    agentRuntime: {
      busyEnterBehavior: raw?.agentRuntime?.busyEnterBehavior === "queue" ? "queue" : "steer",
      maxParallelToolCalls: (() => {
        const n = Number(raw?.agentRuntime?.maxParallelToolCalls);
        return Number.isFinite(n) ? Math.max(1, Math.min(16, Math.round(n))) : 6;
      })(),
      ...(raw?.agentRuntime?.subagentMaxConcurrent !== undefined
        ? {
            subagentMaxConcurrent: (() => {
              const n = Number(raw.agentRuntime.subagentMaxConcurrent);
              return Number.isFinite(n) ? Math.max(1, Math.min(16, Math.round(n))) : 4;
            })(),
          }
        : {}),
      ...(raw?.agentRuntime?.subagentAllowedModels !== undefined
        ? {
            subagentAllowedModels: filterAllowedModelIds(
              sanitizeStringList(raw.agentRuntime.subagentAllowedModels, 64)
            ),
          }
        : {}),
    },
    runtimeEnv: {
      customVars: (() => {
        const out: Record<string, string> = {};
        if (raw?.runtimeEnv?.customVars && typeof raw.runtimeEnv.customVars === "object") {
          for (const [k, v] of Object.entries(raw.runtimeEnv.customVars)) {
            const cleanK = k.trim();
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanK)) continue;
            if (isBlockedRuntimeEnvVarName(cleanK)) continue;
            if (typeof v === "string") {
              out[cleanK] = v.startsWith(ENCRYPTED_PREFIX) ? v.slice(0, 8192) : v.slice(0, 2000);
            }
          }
        }
        return out;
      })(),
      extraPathDirs: sanitizeStringList(raw?.runtimeEnv?.extraPathDirs, 24),
    },
    autoBackup: {
      enabled: Boolean(raw?.autoBackup?.enabled),
      intervalDays: raw?.autoBackup?.intervalDays === 1 ? 1 : 7,
      maxCopies: (() => {
        const n = Number(raw?.autoBackup?.maxCopies);
        return Number.isFinite(n) ? Math.max(1, Math.min(30, Math.round(n))) : 5;
      })(),
      lastBackupAt:
        typeof raw?.autoBackup?.lastBackupAt === "string" && raw.autoBackup.lastBackupAt.trim()
          ? raw.autoBackup.lastBackupAt.trim()
          : null,
      conversationScope:
        raw?.autoBackup?.conversationScope === "loom_only" ||
        raw?.autoBackup?.conversationScope === "all" ||
        raw?.autoBackup?.conversationScope === "none"
          ? raw.autoBackup.conversationScope
          : "all",
      backupDir:
        typeof raw?.autoBackup?.backupDir === "string" && raw.autoBackup.backupDir.trim()
          ? raw.autoBackup.backupDir.trim()
          : null,
    },
    budget: {
      dailyLimitUsd: (() => {
        const rawVal = raw?.budget?.dailyLimitUsd;
        if (rawVal === null || rawVal === undefined) return null;
        const n = Number(rawVal);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
      })(),
      monthlyLimitUsd: (() => {
        const rawVal = raw?.budget?.monthlyLimitUsd;
        if (rawVal === null || rawVal === undefined) return null;
        const n = Number(rawVal);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
      })(),
      pauseBackgroundOnLimit: Boolean(raw?.budget?.pauseBackgroundOnLimit),
      allowUnpricedBackground: Boolean(raw?.budget?.allowUnpricedBackground),
    },
    loomCadence: {
      enabled: raw?.loomCadence?.enabled !== false,
      fastIntervalMinutes: (() => {
        const n = Number(raw?.loomCadence?.fastIntervalMinutes);
        return Number.isFinite(n) ? Math.max(15, Math.min(240, Math.round(n))) : 45;
      })(),
      slowIntervalHours: (() => {
        const n = Number(raw?.loomCadence?.slowIntervalHours);
        return Number.isFinite(n) ? Math.max(6, Math.min(168, Math.round(n))) : 24;
      })(),
      respectQuietHours: raw?.loomCadence?.respectQuietHours !== false,
    },
    speech: {
      engine: raw?.speech?.engine === "cloud_api" ? "cloud_api" : "local_sensevoice",
      ...(raw?.speech?.modelTier === "paraformer_zh_en" || raw?.speech?.modelTier === "sensevoice_small"
        ? { modelTier: raw.speech.modelTier }
        : {}),
      downloadSource:
        raw?.speech?.downloadSource === "official" || raw?.speech?.downloadSource === "mirror"
          ? raw.speech.downloadSource
          : "auto",
      language:
        raw?.speech?.language === "zh" ||
        raw?.speech?.language === "en" ||
        raw?.speech?.language === "yue" ||
        raw?.speech?.language === "ja" ||
        raw?.speech?.language === "ko"
          ? raw.speech.language
          : "auto",
      inputDeviceId:
        typeof raw?.speech?.inputDeviceId === "string" && raw.speech.inputDeviceId.trim()
          ? raw.speech.inputDeviceId.trim().slice(0, 200)
          : null,
      cloudProfileId:
        typeof raw?.speech?.cloudProfileId === "string" && raw.speech.cloudProfileId.trim()
          ? raw.speech.cloudProfileId.trim().slice(0, 120)
          : null,
      cloudModel: (() => {
        const cleaned =
          typeof raw?.speech?.cloudModel === "string" ? raw.speech.cloudModel.trim().slice(0, 120) : "";
        return cleaned && !isBlockedModelId(cleaned) ? cleaned : "";
      })(),
      injectLoomGlossary: raw?.speech?.injectLoomGlossary !== false,
    },
    loomiAppearance: normalizeLoomiAppearance(
      raw?.loomiAppearance ??
        (raw as { veloAppearance?: Partial<AppPreferences["loomiAppearance"]> } | undefined)?.veloAppearance
    ),
    ...sanitizePromptTemplatesState(raw?.promptTemplates, raw?.promptTemplatesCustomized),
    ...(typeof raw?.egressPiiShield === "boolean" ? { egressPiiShield: raw.egressPiiShield } : {}),
    ...(raw?.projectReadOnlyMounts && typeof raw.projectReadOnlyMounts === "object"
      ? {
          projectReadOnlyMounts: Object.fromEntries(
            Object.entries(raw.projectReadOnlyMounts)
              .filter(([k, v]) => k.trim() && Array.isArray(v))
              .map(([k, v]) => [
                k.trim(),
                v.filter((d): d is string => typeof d === "string" && d.trim().length > 0).slice(0, 32),
              ])
          ),
        }
      : {}),
    ...(raw?.modelRouting && typeof raw.modelRouting === "object"
      ? {
          modelRouting: {
            ...(typeof raw.modelRouting.lightProfileId === "string" && raw.modelRouting.lightProfileId.trim()
              ? { lightProfileId: raw.modelRouting.lightProfileId.trim().slice(0, 120) }
              : {}),
            ...(typeof raw.modelRouting.lightModelId === "string" &&
            raw.modelRouting.lightModelId.trim() &&
            !isBlockedModelId(raw.modelRouting.lightModelId)
              ? { lightModelId: raw.modelRouting.lightModelId.trim().slice(0, 200) }
              : {}),
            ...(typeof raw.modelRouting.visionFallbackProfileId === "string" &&
            raw.modelRouting.visionFallbackProfileId.trim()
              ? { visionFallbackProfileId: raw.modelRouting.visionFallbackProfileId.trim().slice(0, 120) }
              : {}),
            ...(typeof raw.modelRouting.visionFallbackModelId === "string" &&
            raw.modelRouting.visionFallbackModelId.trim() &&
            !isBlockedModelId(raw.modelRouting.visionFallbackModelId)
              ? { visionFallbackModelId: raw.modelRouting.visionFallbackModelId.trim().slice(0, 200) }
              : {}),
            ...(Array.isArray(raw.modelRouting.fallbackChain)
              ? {
                  fallbackChain: raw.modelRouting.fallbackChain
                    .filter(
                      (entry) =>
                        entry &&
                        typeof entry === "object" &&
                        typeof entry.profileId === "string" &&
                        entry.profileId.trim().length > 0 &&
                        typeof entry.modelId === "string" &&
                        entry.modelId.trim().length > 0 &&
                        !isBlockedModelId(entry.modelId)
                    )
                    .slice(0, 8)
                    .map((entry) => ({
                      profileId: entry.profileId.trim().slice(0, 120),
                      modelId: entry.modelId.trim().slice(0, 200),
                    })),
                }
              : {}),
          },
        }
      : {}),
    loomiImportExternalSelection: Boolean(raw?.loomiImportExternalSelection),
    locale:
      raw?.locale === "system" || raw?.locale === "zh-CN" || raw?.locale === "en-US"
        ? raw.locale
        : raw && typeof raw === "object"
          ? "zh-CN"
          : "system",
    onboardingCompleted: Boolean(raw?.onboardingCompleted),
  };
}

function sanitizePromptTemplatesState(
  rawList: unknown,
  rawCustomized: unknown
): { promptTemplates: PromptTemplateItem[]; promptTemplatesCustomized: boolean } {
  const customized = rawCustomized === true || Array.isArray(rawList);
  if (!customized) {
    return {
      promptTemplates: cloneDefaultPromptTemplates(),
      promptTemplatesCustomized: false,
    };
  }
  const source = Array.isArray(rawList) ? rawList : [];
  const seenTriggers = new Set<string>();
  const seenIds = new Set<string>();
  const out: PromptTemplateItem[] = [];
  for (const item of source) {
    if (!item || typeof item !== "object" || out.length >= MAX_PROMPT_TEMPLATES) continue;
    const rec = item as Partial<PromptTemplateItem>;
    const trigger = typeof rec.trigger === "string" ? normalizePromptTemplateTrigger(rec.trigger) : "";
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 120) : "";
    const body = typeof rec.body === "string" ? rec.body.slice(0, MAX_PROMPT_TEMPLATE_BODY_CHARS) : "";
    if (!trigger || !title || !body.trim() || seenTriggers.has(trigger)) continue;
    const rawId = typeof rec.id === "string" ? rec.id.trim().slice(0, 120) : "";
    const id = rawId && !seenIds.has(rawId) ? rawId : `tpl-${trigger}-${out.length + 1}`;
    seenTriggers.add(trigger);
    seenIds.add(id);
    const builtInId: BuiltInPromptTemplateId | undefined =
      rec.builtInId === "weekly" || rec.builtInId === "polish_email" || rec.builtInId === "contract_review"
        ? rec.builtInId
        : undefined;
    out.push({
      id,
      trigger,
      title,
      description: typeof rec.description === "string" ? rec.description.trim().slice(0, 400) : "",
      body,
      ...(builtInId ? { builtInId } : {}),
      updatedAt:
        typeof rec.updatedAt === "string" && rec.updatedAt.trim()
          ? rec.updatedAt.trim().slice(0, 64)
          : new Date().toISOString(),
    });
  }
  return {
    promptTemplates: out,
    promptTemplatesCustomized: true,
  };
}
