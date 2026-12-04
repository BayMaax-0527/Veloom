import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMissingFile } from "../../shared/src/ProjectFiles.js";
import type {
  AppPreferences,
  CliOverrideConfig,
  MarketplaceSourceConfig,
  PluginCliConfig,
  PluginDispatchActionSpec,
} from "../../shared/src/Types.js";

export interface PersistedMcpFile {
  mcpServers: Record<
    string,
    {
      transport?: "stdio" | "http";
      command?: string;
      args?: string[];
      url?: string;
      headers?: Record<string, string>;
      env?: Record<string, string>;
      enabled?: boolean;
    }
  >;
}

export const DEFAULT_MARKETPLACE_SOURCES: ReadonlyArray<MarketplaceSourceConfig> = [
  {
    id: "mcp-registry",
    name: "开放市场 · MCP",
    kind: "mcp_registry",
    url: "https://registry.modelcontextprotocol.io",
    enabled: true,
    builtin: true,
  },
];

export interface PersistedPluginState {
  enabled: Record<string, boolean>;
  settings: Record<string, Record<string, string>>;
}

export interface RawPluginJson {
  id: string;
  name: string;
  version: string;
  description: string;
  category?: "memory" | "connector" | "workspace" | "external";
  defaultEnabled?: boolean;
  settings?: Record<string, string>;
  cli?: PluginCliConfig;
  dispatchActions?: PluginDispatchActionSpec[];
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
}

export interface McpOAuthGrant {
  accessToken: string;
  expiresAt?: number;
  refreshToken?: string;
  clientId?: string;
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

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  proxy: {
    mode: "system",
    url: "",
    bypass: "localhost,127.0.0.1,::1",
  },
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
  },
  cliOverrides: {},
};

export function isLocalCliManifest(manifest: RawPluginJson): boolean {
  if (!manifest.cli) return false;
  return (
    manifest.cliGuide !== undefined ||
    (manifest.category === "connector" && manifest.cli.hint === `本机 CLI（${manifest.cli.command}）`)
  );
}

export function maskRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  return rec && Object.fromEntries(Object.entries(rec).map(([key, value]) => [key, value ? MASKED_SECRET : ""]));
}

export function sameRecord(left?: Record<string, string>, right?: Record<string, string>): boolean {
  const entries = Object.entries(left ?? {});
  return entries.length === Object.keys(right ?? {}).length && entries.every(([key, value]) => right?.[key] === value);
}

export function httpEndpoint(value?: string, forOAuth = false): string | undefined {
  try {
    const url = new URL(value || "");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) return undefined;
    const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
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
  if (!secretCodec?.isAvailable()) return value;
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
  return Object.fromEntries(Object.entries(rec).map(([key, value]) => [key, decryptSecret(secretCodec, String(value ?? ""))]));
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

export function sealGrant(secretCodec: SecretCodec | undefined, grant: McpOAuthGrant): string {
  if (!secretCodec?.isAvailable()) {
    throw new Error("系统安全存储不可用，未保存 MCP 授权。请解锁钥匙串或配置系统密钥服务后重试。");
  }
  return ENCRYPTED_PREFIX + secretCodec.encrypt(JSON.stringify(grant));
}

export function unsealGrant(secretCodec: SecretCodec | undefined, entry: VaultEntry): McpOAuthGrant | undefined {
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

export function sanitizePreferences(raw: Partial<AppPreferences> | null | undefined): AppPreferences {
  const theme = raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system" ? raw.theme : "system";
  const contentFontSize = [13, 14, 15, 16].includes(Number(raw?.contentFontSize)) ? Number(raw?.contentFontSize) : 14;
  const codeFontSize = [11, 12, 13, 14].includes(Number(raw?.codeFontSize)) ? Number(raw?.codeFontSize) : 12;
  const enterKeyMode = raw?.enterKeyMode === "cmd_enter" ? "cmd_enter" : "enter";
  const closeBehavior = raw?.closeBehavior === "quit" ? "quit" : "tray";
  const proxyMode =
    raw?.proxy?.mode === "manual" || raw?.proxy?.mode === "direct" || raw?.proxy?.mode === "system"
      ? raw.proxy.mode
      : "system";
  const cliOverrides: Record<string, CliOverrideConfig> = {};
  if (raw?.cliOverrides && typeof raw.cliOverrides === "object") {
    for (const [k, v] of Object.entries(raw.cliOverrides)) {
      if (!v || typeof v !== "object") continue;
      const trimmedPath = typeof v.cliPath === "string" ? v.cliPath.trim() : "";
      if (trimmedPath) {
        cliOverrides[k] = { cliPath: trimmedPath };
      }
    }
  }
  return {
    theme,
    contentFontSize,
    codeFontSize,
    enterKeyMode,
    defaultProviderId:
      typeof raw?.defaultProviderId === "string" && raw.defaultProviderId.trim()
        ? (raw.defaultProviderId.trim() as AppPreferences["defaultProviderId"])
        : null,
    defaultModelId: typeof raw?.defaultModelId === "string" && raw.defaultModelId.trim() ? raw.defaultModelId.trim() : null,
    defaultThoughtLevel:
      typeof raw?.defaultThoughtLevel === "string" && raw.defaultThoughtLevel.trim() ? raw.defaultThoughtLevel.trim() : null,
    proxy: {
      mode: proxyMode,
      url: typeof raw?.proxy?.url === "string" ? raw.proxy.url.trim() : "",
      bypass:
        typeof raw?.proxy?.bypass === "string"
          ? raw.proxy.bypass.trim()
          : DEFAULT_APP_PREFERENCES.proxy.bypass,
    },
    closeBehavior,
    openAtLogin: Boolean(raw?.openAtLogin),
    notifications: {
      chatCompletedInBackground: raw?.notifications?.chatCompletedInBackground !== false,
      scheduleCompleted: raw?.notifications?.scheduleCompleted !== false,
      permissionNeededInBackground: raw?.notifications?.permissionNeededInBackground !== false,
    },
    cliOverrides,
  };
}
