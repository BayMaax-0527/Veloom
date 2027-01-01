import {
  ENCRYPTED_PREFIX,
  encryptSecret,
  type SecretCodec,
  sanitizePermissionPolicy,
  sanitizePreferences,
} from "@veloom/config-store/StoreHelpers.js";
import {
  PERSONAL_SKILLS_REGISTRY_FILE,
  type PersistedPersonalSkillsRegistry,
} from "@veloom/config-store/StorePersonalSkills.js";
import {
  filterAllowedModelIds,
  isBlockedApiProfile,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedMarketplaceSource,
  isBlockedMcpServer,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { isBlockedRuntimeEnvVarName } from "@veloom/shared/SecurityRules.js";
import { readOptional, resolveUnder } from "./BackupFiles.js";

type Fields = Record<string, unknown>;

export const ENCRYPTED_EXTRA_CONFIG_FILES = new Set(["mcp-tokens.json"]);

function asFields(value: unknown, label = "备份中的配置格式错误"): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label);
  return value as Fields;
}

function decodeSecretStringStrict(codec: SecretCodec | undefined, value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  if (!value.startsWith(ENCRYPTED_PREFIX)) return value;
  if (!codec?.isAvailable()) {
    throw new Error(
      "系统安全存储不可用，无法解密本地凭据以创建加密备份。请先解锁钥匙串或配置系统密钥服务后重试。"
    );
  }
  let plain = "";
  try {
    plain = codec.decrypt(value.slice(ENCRYPTED_PREFIX.length));
  } catch (error) {
    throw new Error(
      `解密本地凭据失败，已中止创建加密备份：${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (typeof plain !== "string" || !plain) {
    throw new Error("本地凭据解密结果为空，已中止创建加密备份。请确认系统钥匙串已解锁且凭据未损坏后重试。");
  }
  return plain;
}

function encodeSecretString(codec: SecretCodec | undefined, value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  return encryptSecret(codec, value);
}

function decodeSecretRecordStrict(codec: SecretCodec | undefined, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (["__proto__", "prototype", "constructor"].includes(k)) continue;
    if (typeof v === "string") out[k] = decodeSecretStringStrict(codec, v);
  }
  return out;
}

function encodeSecretRecord(codec: SecretCodec | undefined, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (["__proto__", "prototype", "constructor"].includes(k)) continue;
    if (typeof v === "string") out[k] = encodeSecretString(codec, v);
  }
  return out;
}

/**
 * Exports a config file for inclusion inside a passphrase-encrypted AES-256-GCM backup.
 * Local machine `enc:v1:` secrets are decrypted into portable plaintext INSIDE the
 * encrypted container so restoring onto a fresh machine can re-encrypt them with that
 * machine's Keychain / DPAPI codec. Blocked providers are still stripped unconditionally.
 */
export function exportEncryptedConfig(name: string, input: unknown, codec?: SecretCodec): unknown {
  if (name === "preferences.json") {
    const root = asFields(input, "偏好配置格式错误");
    const rawRuntimeEnv = root.runtimeEnv;
    if (!rawRuntimeEnv || typeof rawRuntimeEnv !== "object" || Array.isArray(rawRuntimeEnv)) {
      return root;
    }
    const runtimeEnv = asFields(rawRuntimeEnv, "运行环境配置格式错误");
    return {
      ...root,
      runtimeEnv: {
        ...runtimeEnv,
        customVars: decodeSecretRecordStrict(codec, runtimeEnv.customVars),
      },
    };
  }
  if (name === "api-providers.json") {
    const profiles = asFields(input, "模型配置格式错误").profiles;
    if (!Array.isArray(profiles)) throw new Error("模型配置格式错误");
    return {
      profiles: profiles
        .map((raw) => asFields(raw))
        .filter(
          (p) =>
            !isBlockedApiProfile({
              protocol: typeof p.protocol === "string" ? p.protocol : undefined,
              baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : undefined,
              headers:
                p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
                  ? (p.headers as Record<string, string>)
                  : undefined,
            })
        )
        .map((p) => ({
          ...p,
          apiKey: decodeSecretStringStrict(codec, p.apiKey),
          headers: decodeSecretRecordStrict(codec, p.headers),
          models: filterAllowedModelIds(Array.isArray(p.models) ? p.models.map((m) => String(m ?? "")) : []),
        })),
    };
  }
  if (name === "web-search.json") {
    const root = asFields(input);
    const providers = asFields(root.providers ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(providers)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      const entry = asFields(rawEntry);
      out[id] = {
        ...entry,
        apiKey: decodeSecretStringStrict(codec, entry.apiKey),
      };
    }
    return { ...root, providers: out };
  }
  if (name === "mail-accounts.json") {
    if (!Array.isArray(input)) throw new Error("邮箱配置格式错误");
    return input.map((raw) => {
      const item = asFields(raw);
      return {
        ...item,
        encryptedPassword: decodeSecretStringStrict(codec, item.encryptedPassword),
        ...(Object.hasOwn(item, "encryptedOauthAccessToken")
          ? { encryptedOauthAccessToken: decodeSecretStringStrict(codec, item.encryptedOauthAccessToken) }
          : {}),
        ...(Object.hasOwn(item, "encryptedOauthRefreshToken")
          ? { encryptedOauthRefreshToken: decodeSecretStringStrict(codec, item.encryptedOauthRefreshToken) }
          : {}),
      };
    });
  }
  if (name === "calendar-feeds.json") {
    if (!Array.isArray(input)) throw new Error("日历配置格式错误");
    return input.map((raw) => {
      const item = asFields(raw);
      if (item.sourceKind !== "ics_url") return item;
      return {
        ...item,
        location: decodeSecretStringStrict(codec, item.location),
      };
    });
  }
  if (name === "mcp.json") {
    const root = asFields(input);
    const servers = asFields(root.mcpServers ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(servers)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      const item = asFields(rawEntry);
      const decodedHeaders = decodeSecretRecordStrict(codec, item.headers);
      if (
        isBlockedMcpServer({
          id,
          name: typeof item.name === "string" ? item.name : undefined,
          transport: typeof item.transport === "string" ? item.transport : undefined,
          command: typeof item.command === "string" ? item.command : undefined,
          args: Array.isArray(item.args) ? item.args.map((a) => String(a ?? "")) : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
          headers: decodedHeaders,
        })
      ) {
        continue;
      }
      out[id] = {
        ...item,
        headers: decodedHeaders,
        env: decodeSecretRecordStrict(codec, item.env),
        ...(typeof item.oauthClientSecret === "string"
          ? { oauthClientSecret: decodeSecretStringStrict(codec, item.oauthClientSecret) }
          : {}),
      };
    }
    return { mcpServers: out };
  }
  if (name === "mcp-tokens.json") {
    const root = asFields(input);
    const tokens = asFields(root.tokens ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(tokens)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      if (typeof rawEntry === "string") {
        out[id] = decodeSecretStringStrict(codec, rawEntry);
      } else if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
        const entry = asFields(rawEntry);
        out[id] = {
          ...entry,
          ...(typeof entry.accessToken === "string"
            ? { accessToken: decodeSecretStringStrict(codec, entry.accessToken) }
            : {}),
          ...(typeof entry.refreshToken === "string"
            ? { refreshToken: decodeSecretStringStrict(codec, entry.refreshToken) }
            : {}),
          ...(typeof entry.token === "string" ? { token: decodeSecretStringStrict(codec, entry.token) } : {}),
          ...(typeof entry.secret === "string"
            ? { secret: decodeSecretStringStrict(codec, entry.secret) }
            : {}),
          ...(typeof entry.legacyToken === "string"
            ? { legacyToken: decodeSecretStringStrict(codec, entry.legacyToken) }
            : {}),
        };
      }
    }
    return { ...root, tokens: out };
  }
  return input;
}

/**
 * Restores a config file from an authenticated passphrase-encrypted backup, re-encrypting
 * portable secrets with the destination machine's `SecretCodec` while still enforcing
 * non-negotiable BlockedProviders and dynamic-linker env guardrails.
 */
export function restoreEncryptedConfig(
  name: string,
  data: Buffer,
  codec?: SecretCodec
): { contents: Buffer } {
  const parsed: unknown = JSON.parse(data.toString("utf8"));
  let result: unknown = parsed;

  if (name === "preferences.json") {
    const sanitized = sanitizePreferences(asFields(parsed));
    const rawVars = sanitized.runtimeEnv?.customVars;
    result = rawVars
      ? {
          ...sanitized,
          runtimeEnv: {
            ...sanitized.runtimeEnv,
            customVars: encodeSecretRecord(codec, rawVars),
          },
        }
      : sanitized;
  } else if (name === "permission-policy.json") {
    result = sanitizePermissionPolicy(asFields(parsed));
  } else if (name === "plugin-marketplaces.json") {
    const root = asFields(parsed);
    const sources = Array.isArray(root.sources)
      ? root.sources.filter((item) => {
          const rec = asFields(item);
          return !isBlockedMarketplaceSource({
            id: typeof rec.id === "string" ? rec.id : undefined,
            kind: typeof rec.kind === "string" ? rec.kind : undefined,
            url: typeof rec.url === "string" ? rec.url : undefined,
          });
        })
      : [];
    result = { ...root, sources };
  } else if (name === "plugins.state.json") {
    const root = asFields(parsed);
    const enabled: Record<string, boolean> = Object.create(null);
    const settings: Record<string, Record<string, string>> = Object.create(null);
    for (const [id, val] of Object.entries(asFields(root.enabled ?? {}))) {
      if (["__proto__", "prototype", "constructor"].includes(id) || isBlockedCliProviderId(id)) continue;
      if (typeof val === "boolean") enabled[id] = val;
    }
    for (const [id, rawCfg] of Object.entries(asFields(root.settings ?? {}))) {
      if (["__proto__", "prototype", "constructor"].includes(id) || isBlockedCliProviderId(id)) continue;
      if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      const cleaned: Record<string, string> = Object.create(null);
      for (const [k, v] of Object.entries(rawCfg as Record<string, unknown>)) {
        if (["__proto__", "prototype", "constructor"].includes(k) || typeof v !== "string") continue;
        if (k === "cliCommand" && isBlockedCliCommand(v)) continue;
        cleaned[k] = v;
      }
      settings[id] = cleaned;
    }
    result = { enabled, settings };
  } else if (name === PERSONAL_SKILLS_REGISTRY_FILE) {
    const root = asFields(parsed) as Partial<PersistedPersonalSkillsRegistry>;
    result = {
      version: 1,
      skills: Array.isArray(root.skills) ? root.skills : [],
    };
  } else if (name === "api-providers.json") {
    const profiles = asFields(parsed).profiles;
    if (!Array.isArray(profiles)) throw new Error("模型配置格式错误");
    result = {
      profiles: profiles
        .map((raw) => asFields(raw))
        .filter(
          (p) =>
            !isBlockedApiProfile({
              protocol: typeof p.protocol === "string" ? p.protocol : undefined,
              baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : undefined,
              headers:
                p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
                  ? (p.headers as Record<string, string>)
                  : undefined,
            })
        )
        .map((p) => {
          const cleanModels = filterAllowedModelIds(
            Array.isArray(p.models) ? p.models.map((m) => String(m ?? "")) : []
          );
          const rawDefault = typeof p.defaultModel === "string" ? p.defaultModel.trim() : "";
          const defaultModel =
            rawDefault && !isBlockedModelId(rawDefault) ? rawDefault : (cleanModels[0] ?? "");
          const { credentialsUnavailable: _cu, requiresKey: _rk, requiredHeaders: _rh, ...rest } = p;
          return {
            ...rest,
            models: cleanModels,
            defaultModel,
            apiKey: encodeSecretString(codec, p.apiKey),
            headers: encodeSecretRecord(codec, p.headers),
          };
        }),
    };
  } else if (name === "web-search.json") {
    const root = asFields(parsed);
    const providers = asFields(root.providers ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(providers)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      const item = asFields(rawEntry);
      const { credentialsUnavailable: _cu, requiresKey: _rk, ...rest } = item;
      out[id] = {
        ...rest,
        apiKey: encodeSecretString(codec, item.apiKey),
      };
    }
    result = { ...root, providers: out };
  } else if (name === "mail-accounts.json") {
    if (!Array.isArray(parsed)) throw new Error("邮箱配置格式错误");
    result = parsed.map((raw) => {
      const item = asFields(raw);
      return {
        ...item,
        encryptedPassword: encodeSecretString(codec, item.encryptedPassword),
        ...(Object.hasOwn(item, "encryptedOauthAccessToken")
          ? { encryptedOauthAccessToken: encodeSecretString(codec, item.encryptedOauthAccessToken) }
          : {}),
        ...(Object.hasOwn(item, "encryptedOauthRefreshToken")
          ? { encryptedOauthRefreshToken: encodeSecretString(codec, item.encryptedOauthRefreshToken) }
          : {}),
      };
    });
  } else if (name === "calendar-feeds.json") {
    if (!Array.isArray(parsed)) throw new Error("日历配置格式错误");
    result = parsed.map((raw) => {
      const item = asFields(raw);
      if (item.sourceKind !== "ics_url") return item;
      const { backupLocationHash: _h, ...rest } = item;
      return {
        ...rest,
        location: encodeSecretString(codec, item.location),
      };
    });
  } else if (name === "mcp.json") {
    const root = asFields(parsed);
    const servers = asFields(root.mcpServers ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(servers)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      const item = asFields(rawEntry);
      const rawHeaders =
        item.headers && typeof item.headers === "object" && !Array.isArray(item.headers)
          ? (item.headers as Record<string, string>)
          : undefined;
      if (
        isBlockedMcpServer({
          id,
          name: typeof item.name === "string" ? item.name : undefined,
          transport: typeof item.transport === "string" ? item.transport : undefined,
          command: typeof item.command === "string" ? item.command : undefined,
          args: Array.isArray(item.args) ? item.args.map((a) => String(a ?? "")) : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
          headers: rawHeaders,
        })
      ) {
        continue;
      }
      const safeEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(encodeSecretRecord(codec, item.env))) {
        if (!isBlockedRuntimeEnvVarName(k, { blockPath: true })) safeEnv[k] = v;
      }
      out[id] = {
        ...item,
        headers: encodeSecretRecord(codec, item.headers),
        env: safeEnv,
        ...(typeof item.oauthClientSecret === "string"
          ? { oauthClientSecret: encodeSecretString(codec, item.oauthClientSecret) }
          : {}),
      };
    }
    result = { mcpServers: out };
  } else if (name === "mcp-tokens.json") {
    const root = asFields(parsed);
    const tokens = asFields(root.tokens ?? {});
    const out: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(tokens)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      if (typeof rawEntry === "string") {
        out[id] = encodeSecretString(codec, rawEntry);
      } else if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
        const entry = asFields(rawEntry);
        out[id] = {
          ...entry,
          ...(typeof entry.accessToken === "string"
            ? { accessToken: encodeSecretString(codec, entry.accessToken) }
            : {}),
          ...(typeof entry.refreshToken === "string"
            ? { refreshToken: encodeSecretString(codec, entry.refreshToken) }
            : {}),
          ...(typeof entry.token === "string" ? { token: encodeSecretString(codec, entry.token) } : {}),
          ...(typeof entry.secret === "string" ? { secret: encodeSecretString(codec, entry.secret) } : {}),
          ...(typeof entry.legacyToken === "string"
            ? { legacyToken: encodeSecretString(codec, entry.legacyToken) }
            : {}),
        };
      }
    }
    result = { ...root, tokens: out };
  }

  return { contents: Buffer.from(JSON.stringify(result, null, 2)) };
}

/**
 * Inspects restored config directory to summarize any providers/connectors that need
 * credentials re-entered after a standard (unencrypted) restore.
 */
export function collectMissingCredentialHints(configDir: string): string[] {
  const hints: string[] = [];
  const readJson = (name: string): unknown => {
    const buf = readOptional(resolveUnder(configDir, name));
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString("utf8"));
    } catch {
      return null;
    }
  };
  const api = readJson("api-providers.json") as { profiles?: Array<Record<string, unknown>> } | null;
  for (const p of api?.profiles ?? []) {
    if (p?.credentialsUnavailable === true) {
      hints.push(`模型服务「${String(p.name || p.id || "未命名")}」需重新填写 API Key`);
    }
  }
  const web = readJson("web-search.json") as { providers?: Record<string, Record<string, unknown>> } | null;
  for (const [id, entry] of Object.entries(web?.providers ?? {})) {
    if (entry?.credentialsUnavailable === true) {
      hints.push(`联网搜索「${id}」需重新填写 API Key`);
    }
  }
  const mail = readJson("mail-accounts.json") as Array<Record<string, unknown>> | null;
  for (const m of Array.isArray(mail) ? mail : []) {
    if (!m?.encryptedPassword && m?.authType !== "xoauth2") {
      hints.push(`邮箱「${String(m.name || m.email || "未命名")}」需重新填写密码`);
    } else if (m?.oauthNeedsReauth === true) {
      hints.push(`邮箱「${String(m.name || m.email || "未命名")}」需重新登录授权`);
    }
  }
  const cal = readJson("calendar-feeds.json") as Array<Record<string, unknown>> | null;
  for (const c of Array.isArray(cal) ? cal : []) {
    if (c?.sourceKind === "ics_url" && !c?.location) {
      hints.push(`私有日历「${String(c.name || "未命名")}」需重新填写订阅地址`);
    }
  }
  return hints;
}
