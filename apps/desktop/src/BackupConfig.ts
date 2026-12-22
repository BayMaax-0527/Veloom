import { createHash } from "node:crypto";
import { sanitizePermissionPolicy } from "../../../packages/config-store/src/StoreHelpers.js";

export const backupConfigFiles = new Set([
  "preferences.json",
  "permission-policy.json",
  "plugin-marketplaces.json",
  "plugins.state.json",
  "mcp.json",
  "api-providers.json",
  "mail-accounts.json",
  "calendar-feeds.json",
  "web-search.json",
]);

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("备份中的配置格式错误");
  return value as Fields;
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/\b((?:https?|socks4|socks5h?):\/\/)([^/\s:@]+:[^/\s@]+@)/gi, "$1")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/=]{8,}/gi, "$1[REDACTED]")
    .replace(
      /\b(sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z\-_]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
      "[REDACTED_KEY]"
    )
    .replace(/enc:v1:[A-Za-z0-9+/=]{8,}/g, "[REDACTED_ENCRYPTED]")
    .replace(
      /("(?:apiKey|password|encryptedPassword|accessToken|refreshToken|token|secret|authorization|cookie)"\s*:\s*)"[^"]*"/gi,
      '$1"[REDACTED]"'
    );
}

export function excludedBackupPart(name: string): boolean {
  return /^(?:\.veloom-restore-.*|\.env(?:\..*)?|\.git|\.ssh|\.npmrc|\.netrc|mcp-tokens\.json|(?:credentials?|secrets?|tokens?)(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i.test(
    name
  );
}

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value === "string") return value.startsWith("enc:v1:") ? "" : redactSensitiveText(value);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      const normalized = key.replace(/[_-]/g, "").toLowerCase();
      if (
        /(?:apikey|password|token|secret|privatekey|webhook|databaseurl|connectionstring)$/.test(
          normalized
        ) ||
        /^(?:authorization|cookie)$/.test(normalized)
      )
        return [key, ""];
      if (normalized === "headers" || normalized === "env" || normalized === "customvars") {
        if (child === null || child === undefined) return [key, {}];
        if (typeof child === "object" && !Array.isArray(child)) {
          return [key, Object.fromEntries(Object.keys(child as Fields).map((name) => [name, ""]))];
        }
        return [key, scrub(child)];
      }
      return [key, scrub(child)];
    })
  );
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function sanitizeConfig(name: string, input: unknown): unknown {
  if (name === "api-providers.json") {
    const profiles = fields(input).profiles;
    if (!Array.isArray(profiles)) throw new Error("模型配置格式错误");
    // Only presence, never secret values. Re-sanitizing an archive on import must preserve these flags.
    return {
      profiles: profiles.map((raw) => {
        const p = fields(raw);
        const previous = Array.isArray(p.requiredHeaders) ? p.requiredHeaders : [];
        const requiredHeaders = Object.entries(fields(p.headers ?? {}))
          .filter(([key, value]) => value || previous.includes(key))
          .map(([key]) => key);
        return { ...fields(scrub(p)), requiresKey: !!p.apiKey || p.requiresKey === true, requiredHeaders };
      }),
    };
  }
  if (name === "web-search.json") {
    const root = fields(input);
    const providers = fields(root.providers ?? {});
    const cleanedProviders: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(providers)) {
      const entry = fields(rawEntry);
      cleanedProviders[id] = {
        ...fields(scrub(entry)),
        requiresKey: Boolean(entry.apiKey) || entry.requiresKey === true,
      };
    }
    return { ...fields(scrub(root)), providers: cleanedProviders };
  }
  if (name !== "calendar-feeds.json") return scrub(input);
  if (!Array.isArray(input)) throw new Error("日历配置格式错误");
  return input.map((item) => {
    const feed = fields(scrub(item));
    if (feed.sourceKind !== "ics_url") return feed;
    const original = fields(item);
    const fingerprint =
      typeof original.location === "string" && original.location
        ? digest(original.location)
        : original.backupLocationHash;
    return { ...feed, location: "", lastError: null, backupLocationHash: fingerprint };
  });
}

export function sanitizeSkill(name: string, data: Buffer): Buffer {
  let text: string;
  try {
    // Non-text assets such as icons and fonts remain byte-for-byte identical.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return data;
  }
  if (name.toLowerCase().endsWith(".json")) {
    try {
      const original: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
      const sanitized = scrub(original);
      return JSON.stringify(original) === JSON.stringify(sanitized)
        ? data
        : Buffer.from(JSON.stringify(sanitized, null, 2));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const clean = redactSensitiveText(text).replace(
    /^([ \t]*(?:export[ \t]+)?["']?[\w.-]*(?:api[_-]?key|password|token|secret|authorization|cookie)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s#,\r\n]+)[ \t]*$/gim,
    '$1""'
  );
  return clean === text ? data : Buffer.from(clean);
}

function mergeAccounts(
  incoming: unknown,
  existing: unknown,
  merge: (item: Fields, local?: Fields) => Fields
): Fields[] {
  if (!Array.isArray(incoming) || !Array.isArray(existing)) throw new Error("备份中的帐号列表格式错误");
  const byId = new Map(existing.map((entry) => [fields(entry).id, fields(entry)]));
  const seen = new Set<string>();
  const result = incoming.map((entry) => {
    const item = fields(entry);
    if (typeof item.id !== "string" || !item.id || seen.has(item.id))
      throw new Error("备份中的帐号标识无效或重复");
    seen.add(item.id);
    const local = byId.get(item.id);
    byId.delete(item.id);
    return merge(item, local);
  });
  return [...result, ...byId.values()];
}

function checkBinding(incoming: Fields, local: Fields | undefined, keys: string[], label: string): void {
  if (!local) return;
  if (keys.some((key) => JSON.stringify(incoming[key]) !== JSON.stringify(local[key]))) {
    throw new Error(`${label}与本机同标识配置的帐号或连接目标不同，请先处理标识冲突`);
  }
}

export function restoreConfig(
  name: string,
  data: Buffer,
  existing?: Buffer,
  tokenFile?: Buffer
): {
  contents: Buffer;
  damagedOriginal?: Buffer;
} {
  const safe = sanitizeConfig(name, JSON.parse(data.toString("utf8")));
  let local: unknown;
  let damagedOriginal: Buffer | undefined;
  if (existing) {
    try {
      local = JSON.parse(existing.toString("utf8"));
    } catch (error) {
      // These whole-file settings can be restored without borrowing local credentials.
      if (
        ![
          "preferences.json",
          "permission-policy.json",
          "plugin-marketplaces.json",
          "plugins.state.json",
        ].includes(name)
      )
        throw error;
      damagedOriginal = existing;
    }
  }
  if (name === "preferences.json") fields(safe);
  let result = safe;
  if (name === "permission-policy.json") {
    const incoming = sanitizePermissionPolicy(fields(safe));
    const isUnsafeAllowPattern = (p: string) => {
      const t = p.trim();
      return !t || t === "*" || t === "**" || t === ".*" || t === ".*$";
    };
    const isRootDir = (d: string) => {
      const t = d.trim();
      return !t || t === "/" || /^[a-zA-Z]:[\\/]?$/.test(t);
    };
    const safeIncomingShellAllow = (incoming.shellAllowPatterns ?? []).filter(
      (p) => !isUnsafeAllowPattern(p)
    );
    const safeIncomingTrustedDirs = (incoming.trustedExternalReadDirs ?? []).filter((d) => !isRootDir(d));
    if (local && typeof local === "object" && !Array.isArray(local)) {
      const cur = sanitizePermissionPolicy(fields(local));
      const localShellAllow = new Set(cur.shellAllowPatterns ?? []);
      const localTrustedDirs = new Set(cur.trustedExternalReadDirs ?? []);
      // Never silently weaken stricter local confirmation/deny guardrails or expand allowlists from an unsigned backup ZIP.
      result = {
        ...incoming,
        autoApproveProjectReads: incoming.autoApproveProjectReads && cur.autoApproveProjectReads,
        autoApproveProjectWrites: incoming.autoApproveProjectWrites && cur.autoApproveProjectWrites,
        requireConfirmForShell: incoming.requireConfirmForShell || cur.requireConfirmForShell,
        autoApproveExternalMcpReads: incoming.autoApproveExternalMcpReads && cur.autoApproveExternalMcpReads,
        requireConfirmForExternalWrites:
          incoming.requireConfirmForExternalWrites || cur.requireConfirmForExternalWrites,
        shellAllowPatterns: safeIncomingShellAllow.filter((p) => localShellAllow.has(p)),
        trustedExternalReadDirs: safeIncomingTrustedDirs.filter((d) => localTrustedDirs.has(d)),
        shellDenyPatterns: [
          ...new Set([...(cur.shellDenyPatterns ?? []), ...(incoming.shellDenyPatterns ?? [])]),
        ],
        protectedFilePatterns: [
          ...new Set([...(cur.protectedFilePatterns ?? []), ...(incoming.protectedFilePatterns ?? [])]),
        ],
      };
    } else {
      result = {
        ...incoming,
        shellAllowPatterns: safeIncomingShellAllow,
        trustedExternalReadDirs: safeIncomingTrustedDirs,
      };
    }
  } else if (name === "api-providers.json") {
    result = {
      profiles: mergeAccounts(fields(safe).profiles, fields(local ?? {}).profiles ?? [], (item, old) => {
        checkBinding(item, old, ["protocol", "baseUrl"], "模型");
        const { requiresKey, requiredHeaders, ...profile } = item;
        const headers = { ...fields(profile.headers ?? {}), ...fields(old?.headers ?? {}) };
        const missing =
          old?.credentialsUnavailable === true ||
          (requiresKey && !old?.apiKey) ||
          (Array.isArray(requiredHeaders) && requiredHeaders.some((key) => !headers[key]));
        return {
          ...profile,
          apiKey: old?.apiKey ?? "",
          headers,
          ...(missing ? { credentialsUnavailable: true, requiresKey, requiredHeaders } : {}),
        };
      }),
    };
  } else if (name === "mail-accounts.json") {
    result = mergeAccounts(safe, local ?? [], (item, old) => {
      checkBinding(
        item,
        old,
        [
          "email",
          "username",
          "imapHost",
          "imapPort",
          "imapTls",
          "smtpHost",
          "smtpPort",
          "smtpTls",
          "authType",
          "oauthProvider",
          "oauthClientId",
        ],
        "邮箱"
      );
      const isOAuth = item.authType === "xoauth2";
      const restoredAccess =
        typeof old?.encryptedOauthAccessToken === "string" ? old.encryptedOauthAccessToken : "";
      const restoredRefresh =
        typeof old?.encryptedOauthRefreshToken === "string" ? old.encryptedOauthRefreshToken : "";
      const needsReauth = isOAuth && !restoredAccess && !restoredRefresh;
      return {
        ...item,
        encryptedPassword: old?.encryptedPassword ?? "",
        ...(restoredAccess
          ? { encryptedOauthAccessToken: restoredAccess }
          : Object.hasOwn(item, "encryptedOauthAccessToken")
            ? { encryptedOauthAccessToken: "" }
            : {}),
        ...(restoredRefresh
          ? { encryptedOauthRefreshToken: restoredRefresh }
          : Object.hasOwn(item, "encryptedOauthRefreshToken")
            ? { encryptedOauthRefreshToken: "" }
            : {}),
        ...(needsReauth
          ? { oauthNeedsReauth: true, lastError: "已在新设备恢复邮箱配置，请重新通过浏览器登录授权" }
          : {}),
      };
    });
  } else if (name === "calendar-feeds.json") {
    result = mergeAccounts(safe, local ?? [], (item, old) => {
      const { backupLocationHash, ...feed } = item;
      if (feed.sourceKind !== "ics_url") return feed;
      const saved = old?.sourceKind === "ics_url" && typeof old.location === "string" ? old.location : "";
      const same = saved && backupLocationHash === digest(saved);
      if (saved && !same) throw new Error("私有日历与本机同标识订阅不同，请先处理标识冲突");
      return same
        ? { ...feed, location: saved }
        : { ...feed, enabled: false, lastError: "请重新填写私有日历订阅地址" };
    });
  } else if (name === "mcp.json") {
    const previous = fields(fields(local ?? {}).mcpServers ?? {});
    const tokens = tokenFile ? fields(fields(JSON.parse(tokenFile.toString("utf8"))).tokens ?? {}) : {};
    const restored = new Map(Object.entries(previous));
    for (const [id, raw] of Object.entries(fields(fields(safe).mcpServers))) {
      if (["__proto__", "prototype", "constructor"].includes(id)) throw new Error("MCP 标识无效");
      const item = fields(raw);
      const old = Object.hasOwn(previous, id) ? fields(previous[id]) : undefined;
      if (!old && Object.hasOwn(tokens, id)) throw new Error("MCP 标识与本机已有授权冲突");
      checkBinding(item, old, ["transport", "url", "command", "args"], "MCP");
      restored.set(id, {
        ...item,
        headers: { ...fields(item.headers ?? {}), ...fields(old?.headers ?? {}) },
        env: { ...fields(item.env ?? {}), ...fields(old?.env ?? {}) },
      });
    }
    result = { mcpServers: Object.fromEntries(restored) };
  } else if (name === "web-search.json") {
    const incomingRoot = fields(safe);
    const incomingProviders = fields(incomingRoot.providers ?? {});
    const localProviders = fields(fields(local ?? {}).providers ?? {});
    const restoredProviders: Record<string, unknown> = {};
    for (const [id, rawEntry] of Object.entries(incomingProviders)) {
      if (["__proto__", "prototype", "constructor"].includes(id)) continue;
      const item = fields(rawEntry);
      const old = Object.hasOwn(localProviders, id) ? fields(localProviders[id]) : undefined;
      const sameTarget =
        !old ||
        ((item.baseUrl ?? "") === (old.baseUrl ?? "") &&
          (item.searchEngineId ?? "") === (old.searchEngineId ?? ""));
      const restoredKey = sameTarget && typeof old?.apiKey === "string" ? old.apiKey : "";
      const missing =
        (old?.credentialsUnavailable === true && !restoredKey) || (item.requiresKey === true && !restoredKey);
      const { requiresKey: _rk, credentialsUnavailable: _cu, ...cleanItem } = item;
      restoredProviders[id] = {
        ...cleanItem,
        apiKey: restoredKey,
        ...(missing ? { credentialsUnavailable: true, requiresKey: true } : {}),
      };
    }
    result = { ...incomingRoot, providers: restoredProviders };
  }
  return { contents: Buffer.from(JSON.stringify(result, null, 2)), damagedOriginal };
}
