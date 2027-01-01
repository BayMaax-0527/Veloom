import { createHash } from "node:crypto";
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
import { redactSensitiveLogText } from "@veloom/shared/StructuredLogger.js";
import {
  DEFAULT_PERMISSION_POLICY,
  sanitizePermissionPolicy,
  sanitizePreferences,
} from "@veloom/config-store/StoreHelpers.js";
import {
  PERSONAL_SKILLS_REGISTRY_FILE,
  sanitizePersonalSkillsRegistryForRestore,
  type PersistedPersonalSkillsRegistry,
} from "@veloom/config-store/StorePersonalSkills.js";

export const backupConfigFiles = new Set([
  "preferences.json",
  "permission-policy.json",
  "plugin-marketplaces.json",
  "plugins.state.json",
  PERSONAL_SKILLS_REGISTRY_FILE,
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

export const redactSensitiveText = redactSensitiveLogText;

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
          PERSONAL_SKILLS_REGISTRY_FILE,
        ].includes(name)
      )
        throw error;
      damagedOriginal = existing;
    }
  }
  let result = safe;
  if (name === "preferences.json") {
    const incomingPrefs = sanitizePreferences(fields(safe));
    const localPrefs =
      local && typeof local === "object" && !Array.isArray(local) ? sanitizePreferences(fields(local)) : null;
    // Never accept untrusted CLI override paths, PATH injection dirs, custom env vars,
    // read-only host mounts, or backup target dirs from an unsigned backup ZIP.
    result = {
      ...incomingPrefs,
      cliOverrides: localPrefs?.cliOverrides ?? {},
      cliInstallDir: localPrefs?.cliInstallDir ?? null,
      projectReadOnlyMounts: localPrefs?.projectReadOnlyMounts ?? {},
      ...(incomingPrefs.autoBackup
        ? {
            autoBackup: {
              ...incomingPrefs.autoBackup,
              backupDir: localPrefs?.autoBackup?.backupDir ?? null,
            },
          }
        : {}),
      runtimeEnv: {
        customVars: localPrefs?.runtimeEnv?.customVars ?? {},
        extraPathDirs: localPrefs?.runtimeEnv?.extraPathDirs ?? [],
      },
    };
  } else if (name === "plugins.state.json") {
    const incomingState = fields(safe);
    const localState =
      local && typeof local === "object" && !Array.isArray(local) ? fields(local) : undefined;
    const localEnabled =
      localState?.enabled && typeof localState.enabled === "object" && !Array.isArray(localState.enabled)
        ? fields(localState.enabled)
        : {};
    const localSettings =
      localState?.settings && typeof localState.settings === "object" && !Array.isArray(localState.settings)
        ? fields(localState.settings)
        : {};
    const incomingEnabled =
      incomingState.enabled &&
      typeof incomingState.enabled === "object" &&
      !Array.isArray(incomingState.enabled)
        ? fields(incomingState.enabled)
        : {};
    const incomingSettings =
      incomingState.settings &&
      typeof incomingState.settings === "object" &&
      !Array.isArray(incomingState.settings)
        ? fields(incomingState.settings)
        : {};
    const nextEnabled: Record<string, boolean> = Object.create(null);
    for (const [id, val] of Object.entries(localEnabled)) {
      if (["__proto__", "prototype", "constructor"].includes(id) || isBlockedCliProviderId(id)) continue;
      if (typeof val === "boolean") nextEnabled[id] = val;
    }
    for (const [id, val] of Object.entries(incomingEnabled)) {
      if (["__proto__", "prototype", "constructor"].includes(id) || isBlockedCliProviderId(id)) continue;
      // Unsigned backups may never enable a plugin that was not already enabled locally.
      nextEnabled[id] = Boolean(val === true && localEnabled[id] === true);
    }
    const nextSettings: Record<string, Record<string, string>> = Object.create(null);
    for (const [id, rawCfg] of Object.entries(incomingSettings)) {
      if (["__proto__", "prototype", "constructor"].includes(id) || isBlockedCliProviderId(id)) continue;
      if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
      const localCfg =
        localSettings[id] && typeof localSettings[id] === "object" && !Array.isArray(localSettings[id])
          ? fields(localSettings[id])
          : {};
      const cleanedCfg: Record<string, string> = Object.create(null);
      for (const [k, v] of Object.entries(fields(rawCfg))) {
        if (["__proto__", "prototype", "constructor"].includes(k) || typeof v !== "string") continue;
        // Never allow an unsigned backup to inject or rewrite a plugin's cliCommand binary path.
        if (k === "cliCommand") {
          const localCmd = typeof localCfg.cliCommand === "string" ? localCfg.cliCommand.trim() : "";
          if (localCmd && !isBlockedCliCommand(localCmd)) cleanedCfg.cliCommand = localCmd;
          continue;
        }
        cleanedCfg[k] = v;
      }
      if (
        !Object.hasOwn(cleanedCfg, "cliCommand") &&
        typeof localCfg.cliCommand === "string" &&
        localCfg.cliCommand.trim() &&
        !isBlockedCliCommand(localCfg.cliCommand.trim())
      ) {
        cleanedCfg.cliCommand = localCfg.cliCommand.trim();
      }
      nextSettings[id] = cleanedCfg;
    }
    result = { enabled: nextEnabled, settings: nextSettings };
  } else if (name === PERSONAL_SKILLS_REGISTRY_FILE) {
    // Restored managed personal skills always start disabled & pending user confirmation
    // unless an identical locally approved SHA-256 already exists on this machine.
    const localRegistry =
      local && typeof local === "object" && !Array.isArray(local)
        ? (local as PersistedPersonalSkillsRegistry)
        : undefined;
    result = sanitizePersonalSkillsRegistryForRestore(safe, localRegistry);
  } else if (name === "plugin-marketplaces.json") {
    const incomingRoot = fields(safe);
    const sources = Array.isArray(incomingRoot.sources)
      ? incomingRoot.sources.filter((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return false;
          const rec = fields(item);
          return !isBlockedMarketplaceSource({
            id: typeof rec.id === "string" ? rec.id : undefined,
            kind: typeof rec.kind === "string" ? rec.kind : undefined,
            url: typeof rec.url === "string" ? rec.url : undefined,
          });
        })
      : [];
    result = { ...incomingRoot, sources };
  } else if (name === "permission-policy.json") {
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
    const cur =
      local && typeof local === "object" && !Array.isArray(local)
        ? sanitizePermissionPolicy(fields(local))
        : DEFAULT_PERMISSION_POLICY;
    const localShellAllow = new Set(cur.shellAllowPatterns ?? []);
    const localTrustedDirs = new Set(cur.trustedExternalReadDirs ?? []);
    // Never silently weaken stricter local/default confirmation/deny guardrails or expand allowlists from an unsigned backup ZIP.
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
  } else if (name === "api-providers.json") {
    const incomingProfiles = Array.isArray(fields(safe).profiles)
      ? (fields(safe).profiles as unknown[]).filter((raw) => {
          const p = fields(raw);
          return !isBlockedApiProfile({
            protocol: typeof p.protocol === "string" ? p.protocol : undefined,
            baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : undefined,
            headers:
              p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
                ? (p.headers as Record<string, string>)
                : undefined,
          });
        })
      : [];
    result = {
      profiles: mergeAccounts(incomingProfiles, fields(local ?? {}).profiles ?? [], (item, old) => {
        checkBinding(item, old, ["protocol", "baseUrl"], "模型");
        const { requiresKey, requiredHeaders, ...profile } = item;
        const headers = { ...fields(profile.headers ?? {}), ...fields(old?.headers ?? {}) };
        const cleanModels = filterAllowedModelIds(
          Array.isArray(profile.models) ? profile.models.map((m) => String(m ?? "")) : []
        );
        const rawDefault = typeof profile.defaultModel === "string" ? profile.defaultModel.trim() : "";
        const defaultModel =
          rawDefault && !isBlockedModelId(rawDefault) ? rawDefault : (cleanModels[0] ?? "");
        const missing =
          old?.credentialsUnavailable === true ||
          (requiresKey && !old?.apiKey) ||
          (Array.isArray(requiredHeaders) && requiredHeaders.some((key) => !headers[key]));
        return {
          ...profile,
          models: cleanModels,
          defaultModel,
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
      if (
        isBlockedMcpServer({
          id,
          name: typeof item.name === "string" ? item.name : undefined,
          transport: typeof item.transport === "string" ? item.transport : undefined,
          command: typeof item.command === "string" ? item.command : undefined,
          args: Array.isArray(item.args) ? item.args.map((a) => String(a ?? "")) : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
          headers:
            item.headers && typeof item.headers === "object" && !Array.isArray(item.headers)
              ? (item.headers as Record<string, string>)
              : undefined,
        })
      ) {
        continue;
      }
      const old = Object.hasOwn(previous, id) ? fields(previous[id]) : undefined;
      if (!old && Object.hasOwn(tokens, id)) throw new Error("MCP 标识与本机已有授权冲突");
      checkBinding(item, old, ["transport", "url", "command", "args"], "MCP");
      const mergedEnv = Object.fromEntries(
        Object.entries({ ...fields(item.env ?? {}), ...fields(old?.env ?? {}) }).filter(
          ([k]) => !isBlockedRuntimeEnvVarName(k, { blockPath: true })
        )
      );
      // Any new MCP server from an unsigned backup MUST start disabled until explicitly reviewed & enabled by user.
      const enabled = old ? Boolean(old.enabled !== false && item.enabled !== false) : false;
      restored.set(id, {
        ...item,
        enabled,
        headers: { ...fields(item.headers ?? {}), ...fields(old?.headers ?? {}) },
        env: mergedEnv,
        ...(typeof old?.oauthClientSecret === "string" && !item.oauthClientSecret
          ? { oauthClientSecret: old.oauthClientSecret }
          : {}),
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
