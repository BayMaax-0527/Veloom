import { installedDefaults } from "./McpPackageDefaults.js";
import { randomUUID } from "node:crypto";
import { assertAllowedMcpServer, isBlockedMcpServer } from "@veloom/shared/BlockedProviders.js";
import { isBlockedRuntimeEnvVarName } from "@veloom/shared/SecurityRules.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import {
  normalizeOAuthCallbackPort,
  isPluginCompatibleWithEngine,
  type McpServerConfig,
  type PluginManifest,
} from "@veloom/shared";
import {
  canRenew,
  grantIdentity,
  matchesResource,
  renewOnce,
  validToken,
  type Renewal,
} from "./StoreMcpRenewal.js";
import {
  ENCRYPTED_PREFIX,
  MASKED_SECRET,
  decryptRecord,
  decryptSecret,
  encryptRecord,
  encryptSecret,
  httpEndpoint,
  isSecretUnreadable,
  maskRecord,
  mergeMcpSecrets,
  mergeSingleSecret,
  sameRecord,
  sealGrant,
  unsealGrant,
  type McpAuthBinding,
  type McpOAuthGrant,
  type PersistedMcpFile,
  type SecretCodec,
  type TokenVault,
  type VaultEntry,
} from "./StoreHelpers.js";
import { readJsonOrQuarantine } from "./StoreQuarantine.js";

/** Host-only projection, never returned by the public configuration methods or IPC. */
export type McpReadServer = McpServerConfig & {
  readAuth?: { identity: string; expiresAt?: number; renewable: boolean; due: boolean };
};
export type McpReadFilter = (id: string, source: McpServerConfig["source"]) => boolean;

export interface StoreMcpContext {
  configDir: string;
  mcpFilePath: string;
  mcpTokensPath: string;
  secretCodec?: SecretCodec;
  refreshMcpGrant?: (grant: McpOAuthGrant, signal?: AbortSignal) => Promise<McpOAuthGrant>;
  serialize: <T>(operation: () => Promise<T>) => Promise<T>;
  listPlugins: (includeMcpSecrets?: boolean) => Promise<PluginManifest[]>;
}

export async function readMcpFile(mcpFilePath: string, throwOnCorrupt = false): Promise<PersistedMcpFile> {
  const parsed = await readJsonOrQuarantine<PersistedMcpFile>(mcpFilePath, {
    quarantine: throwOnCorrupt,
    throwOnCorrupt,
    label: "MCP 服务配置",
  });
  return { mcpServers: Object.assign(Object.create(null), parsed?.mcpServers ?? {}) };
}

export async function writeMcpFile(
  mcpFilePath: string,
  secretCodec: SecretCodec | undefined,
  data: PersistedMcpFile
): Promise<void> {
  const encryptedServers: PersistedMcpFile["mcpServers"] = Object.create(null);
  for (const [key, cfg] of Object.entries(data.mcpServers)) {
    encryptedServers[key] = {
      ...cfg,
      ...(cfg.headers && Object.keys(cfg.headers).length
        ? { headers: encryptRecord(secretCodec, cfg.headers) }
        : {}),
      ...(cfg.oauthClientSecret
        ? { oauthClientSecret: encryptSecret(secretCodec, cfg.oauthClientSecret) }
        : {}),
      ...(cfg.env && Object.keys(cfg.env).length ? { env: encryptRecord(secretCodec, cfg.env) } : {}),
    };
  }
  await writeStateJson(mcpFilePath, { mcpServers: encryptedServers });
}

export async function readMcpTokens(mcpTokensPath: string, throwOnCorrupt = false): Promise<TokenVault> {
  const parsed = await readJsonOrQuarantine<{ tokens?: TokenVault }>(mcpTokensPath, {
    quarantine: throwOnCorrupt,
    throwOnCorrupt,
    label: "MCP 授权令牌",
  });
  return Object.assign(Object.create(null), parsed?.tokens ?? {});
}

export async function invalidateMcpGrants(
  mcpTokensPath: string,
  ids: string[],
  keepSaved = false
): Promise<void> {
  const tokens = await readMcpTokens(mcpTokensPath);
  const found = ids.filter((id) => Object.hasOwn(tokens, id));
  if (!found.length) return;
  for (const id of found) {
    const entry = tokens[id];
    if (!keepSaved) delete tokens[id];
    else if (typeof entry !== "string") tokens[id] = { ...entry, generation: randomUUID() };
  }
  await writeStateJson(mcpTokensPath, { tokens });
}

async function findMcpAuthTarget(ctx: StoreMcpContext, id: string, includeHeaders = false) {
  const file = await readMcpFile(ctx.mcpFilePath);
  const registered = Object.hasOwn(file.mcpServers, id);
  const config = registered
    ? file.mcpServers[id]
    : (await ctx.listPlugins(includeHeaders))
        .filter((plugin) => plugin.enabled)
        .flatMap((plugin) => plugin.mcpServers ?? [])
        .find((server) => server.id === id);
  const url =
    config &&
    config.enabled !== false &&
    !isBlockedMcpServer({ id, ...config }) &&
    (config.transport ?? (config.url ? "http" : "stdio")) === "http" &&
    httpEndpoint(config.url, true);
  if (!url) throw new Error("请先登记并启用该 HTTP MCP 服务");
  const resourceHeaders =
    includeHeaders && config
      ? registered
        ? decryptRecord(ctx.secretCodec, config.headers)
        : config.headers
      : undefined;
  const oauthClientId = config?.oauthClientId?.trim() || undefined;
  const oauthClientSecret =
    includeHeaders && config?.oauthClientSecret
      ? registered
        ? decryptSecret(ctx.secretCodec, config.oauthClientSecret) || undefined
        : config.oauthClientSecret
      : undefined;
  const oauthScopes = config?.oauthScopes?.trim() || undefined;
  const oauthCallbackPort = normalizeOAuthCallbackPort(config?.oauthCallbackPort);
  return { url, resourceHeaders, oauthClientId, oauthClientSecret, oauthScopes, oauthCallbackPort };
}

export function getMcpAuthBindingOp(ctx: StoreMcpContext, id: string): Promise<McpAuthBinding> {
  return ctx.serialize(async () => {
    const { url, resourceHeaders, oauthClientId, oauthClientSecret, oauthScopes, oauthCallbackPort } =
      await findMcpAuthTarget(ctx, id, true);
    const tokens = await readMcpTokens(ctx.mcpTokensPath, true);
    const saved = tokens[id];
    const binding = { url, generation: randomUUID() };
    if (typeof saved === "string") tokens[id] = { ...binding, legacyToken: saved };
    else tokens[id] = saved?.url === url ? { ...saved, ...binding } : binding;
    await writeStateJson(ctx.mcpTokensPath, { tokens });
    return {
      ...binding,
      resourceHeaders,
      ...(oauthClientId ? { oauthClientId } : {}),
      ...(oauthClientSecret ? { oauthClientSecret } : {}),
      ...(oauthScopes ? { oauthScopes } : {}),
      ...(oauthCallbackPort ? { oauthCallbackPort } : {}),
    };
  });
}

export function setMcpOAuthGrantOp(
  ctx: StoreMcpContext,
  id: string,
  grant: McpOAuthGrant,
  binding: McpAuthBinding
): Promise<void> {
  return ctx.serialize(async () => {
    const { url, resourceHeaders, oauthClientId } = await findMcpAuthTarget(ctx, id, true);
    const tokens = await readMcpTokens(ctx.mcpTokensPath, true);
    const current = tokens[id];
    if (
      !current ||
      typeof current === "string" ||
      current.generation !== binding.generation ||
      current.url !== url ||
      binding.url !== url ||
      !sameRecord(binding.resourceHeaders, resourceHeaders) ||
      (binding.oauthClientId ?? undefined) !== oauthClientId
    ) {
      throw new Error("MCP 授权目标已变更，请重新登录");
    }
    if (!grant.accessToken?.trim()) throw new Error("缺少 MCP 访问令牌");
    // A fulfilled foreground challenge is single-use. Replacing credentials is
    // a new authorization, distinct from rotating a bearer by refresh token.
    tokens[id] = { url, generation: randomUUID(), secret: sealGrant(ctx.secretCodec, grant) };
    await writeStateJson(ctx.mcpTokensPath, { tokens });
  });
}

async function refreshStoredGrant(
  ctx: StoreMcpContext,
  id: string,
  entry: VaultEntry,
  grant: McpOAuthGrant,
  signal: AbortSignal
): Promise<Renewal> {
  const unchanged = async () => {
    const tokens = await readMcpTokens(ctx.mcpTokensPath);
    const current = tokens[id];
    if (
      !current ||
      typeof current === "string" ||
      current.secret !== entry.secret ||
      current.generation !== entry.generation ||
      current.url !== entry.url ||
      (await findMcpAuthTarget(ctx, id)).url !== entry.url ||
      signal.aborted
    )
      return;
    return tokens;
  };
  try {
    if (!ctx.refreshMcpGrant || !canRenew(entry, grant) || !(await ctx.serialize(unchanged)))
      return "changed";
    signal.throwIfAborted();
    // Network waits must not hold the configuration lock; logout can win at any point.
    const next = await ctx.refreshMcpGrant({ ...grant }, signal);
    if (signal.aborted) return "changed";
    if (
      !validToken(next.accessToken) ||
      (next.refreshToken !== undefined && !validToken(next.refreshToken)) ||
      (next.expiresAt !== undefined && (!Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now())) ||
      (["tokenEndpoint", "clientId", "resource"] as const).some(
        (k) => next[k] !== undefined && next[k] !== grant[k]
      )
    )
      return "later";
    const rotated = {
      ...grant,
      accessToken: next.accessToken,
      expiresAt: next.expiresAt,
      refreshToken: next.refreshToken ?? grant.refreshToken,
    };
    return await ctx.serialize(async (): Promise<Renewal> => {
      const tokens = await unchanged();
      if (!tokens || signal.aborted) return "changed";
      tokens[id] = { ...entry, secret: sealGrant(ctx.secretCodec, rotated) };
      await writeStateJson(ctx.mcpTokensPath, { tokens });
      return "ready";
    });
  } catch (error) {
    if (signal.aborted) return "changed";
    const permanentCode = (error as { oauthPermanentError?: string } | null)?.oauthPermanentError;
    const msg = error instanceof Error ? error.message : String(error ?? "");
    const isRevoked =
      Boolean(permanentCode) || /\b(invalid_grant|invalid_client|unauthorized_client)\b/i.test(msg);
    if (isRevoked) {
      // Clear permanently revoked refreshToken so subsequent turns stop blocking on dead refresh attempts
      return ctx.serialize(async (): Promise<Renewal> => {
        const tokens = await unchanged();
        if (!tokens || signal.aborted) return "changed";
        const stripped: McpOAuthGrant = {
          accessToken: grant.accessToken,
          expiresAt: Math.min(grant.expiresAt ?? 0, Date.now() - 1000),
          resource: grant.resource,
          tokenEndpoint: grant.tokenEndpoint,
          clientId: grant.clientId,
        };
        tokens[id] = { ...entry, generation: randomUUID(), secret: sealGrant(ctx.secretCodec, stripped) };
        await writeStateJson(ctx.mcpTokensPath, { tokens });
        return "revoked";
      });
    }
    /* Transient refresh failures preserve the existing grant for the next connection. */
    return "later";
  }
}

export async function renewMcpServerForReadOp(
  ctx: StoreMcpContext,
  id: string,
  identity: string,
  signal: AbortSignal
): Promise<Renewal> {
  signal.throwIfAborted();
  const due = await ctx.serialize(async () => {
    const servers = await readRegisteredMcpServersOp(ctx, "read", (candidate) => candidate === id);
    const matches = servers.filter((s) => s.id === id && s.enabled && s.readAuth?.identity === identity);
    if (matches.length !== 1) return;
    const auth = matches[0].readAuth!;
    if (!auth.due) return matches[0].hasAuthToken ? ("ready" as const) : undefined;
    const entry = (await readMcpTokens(ctx.mcpTokensPath))[id];
    if (!entry || typeof entry === "string" || !entry.secret) return;
    const grant = unsealGrant(ctx.secretCodec, entry);
    if (!grant || identity !== grantIdentity(id, matches[0].source, entry, grant)) return;
    return { entry, grant };
  });
  signal.throwIfAborted();
  if (!due || due === "ready") return due ?? "changed";
  return renewOnce(
    ctx.configDir,
    id,
    due.entry,
    (shared) => refreshStoredGrant(ctx, id, due.entry, due.grant, shared),
    signal
  );
}

export async function listMcpServersWithAuthOp(
  ctx: StoreMcpContext,
  providerId?: string
): Promise<McpServerConfig[]> {
  if (ctx.refreshMcpGrant) {
    const due = await ctx.serialize(async () => {
      const tokens = await readMcpTokens(ctx.mcpTokensPath);
      const live = Object.keys(tokens).length
        ? new Set(
            (await readRegisteredMcpServersOp(ctx, "public", undefined, providerId))
              .filter((s) => s.enabled)
              .map((s) => s.id)
          )
        : new Set<string>();
      return Object.entries(tokens).flatMap(([id, entry]) => {
        if (!live.has(id)) return [];
        if (!entry || typeof entry === "string" || !entry.secret) return [];
        const grant = unsealGrant(ctx.secretCodec, entry);
        return grant?.refreshToken && grant.expiresAt !== undefined && grant.expiresAt <= Date.now() + 30_000
          ? [{ id, entry, grant }]
          : [];
      });
    });
    await Promise.all(
      due.map(({ id, entry, grant }) =>
        renewOnce(ctx.configDir, id, entry, (signal) => refreshStoredGrant(ctx, id, entry, grant, signal))
      )
    );
  }
  return ctx.serialize(() => readRegisteredMcpServersOp(ctx, "connection", undefined, providerId));
}

export async function readRegisteredMcpServersOp(
  ctx: StoreMcpContext,
  mode: "public" | "connection" | "marketplace" | "read",
  select?: McpReadFilter,
  providerId?: string
): Promise<McpReadServer[]> {
  const includeHeaders = mode !== "public";
  const selected = (id: string, source: McpServerConfig["source"]) =>
    mode === "read" && (!select || select(id, source));
  const keychainActive = Boolean(ctx.secretCodec?.isAvailable());
  const [file, tokens, plugins] = await Promise.all([
    readMcpFile(ctx.mcpFilePath),
    readMcpTokens(ctx.mcpTokensPath),
    ctx.listPlugins(includeHeaders),
  ]);
  let migrateConfig = false;
  let migrateTokens = false;
  const unreadableById = new Map<string, boolean>();
  const readableStaticAuthById = new Map<string, boolean>();
  const servers: McpServerConfig[] = Object.entries(file.mcpServers)
    .filter(([id, cfg]) => !isBlockedMcpServer({ id, ...cfg }))
    .map(([id, cfg]) => {
      if (
        [
          ...Object.values(cfg.env ?? {}),
          ...Object.values(cfg.headers ?? {}),
          ...(cfg.oauthClientSecret ? [cfg.oauthClientSecret] : []),
        ].some((value) => value && !value.startsWith(ENCRYPTED_PREFIX))
      ) {
        migrateConfig = true;
      }
      const defaults = cfg.transport !== "http" ? installedDefaults(id, cfg.command, cfg.args) : undefined;
      const reveal = mode === "connection" || selected(id, "user");
      const skipUnseal = mode === "read" && !selected(id, "user");
      const oauthClientId = cfg.oauthClientId?.trim() || undefined;
      const oauthScopes = cfg.oauthScopes?.trim() || undefined;
      const oauthCallbackPort = normalizeOAuthCallbackPort(cfg.oauthCallbackPort);
      const hasOAuthClientSecret = Boolean(cfg.oauthClientSecret);
      if (!skipUnseal) {
        const unreadableHeaders = Object.entries(cfg.headers ?? {}).some(([, v]) =>
          isSecretUnreadable(ctx.secretCodec, String(v ?? ""))
        );
        const unreadableEnv = Object.entries(cfg.env ?? {}).some(([, v]) =>
          isSecretUnreadable(ctx.secretCodec, String(v ?? ""))
        );
        const unreadableClientSecret = isSecretUnreadable(ctx.secretCodec, cfg.oauthClientSecret);
        if (unreadableHeaders || unreadableEnv || unreadableClientSecret) {
          unreadableById.set(id, true);
        }
        const hasReadableStaticAuth = Object.entries(cfg.headers ?? {}).some(
          ([k, v]) =>
            k.toLowerCase() === "authorization" &&
            Boolean(decryptSecret(ctx.secretCodec, String(v ?? "")).trim())
        );
        readableStaticAuthById.set(id, hasReadableStaticAuth);
      }
      const oauthClientSecret = cfg.oauthClientSecret
        ? reveal
          ? decryptSecret(ctx.secretCodec, cfg.oauthClientSecret) || undefined
          : MASKED_SECRET
        : undefined;
      const decryptedHeaders =
        reveal || mode === "marketplace"
          ? (() => {
              const raw = decryptRecord(ctx.secretCodec, cfg.headers);
              if (!raw) return undefined;
              const filtered = Object.fromEntries(
                Object.entries(raw).filter(
                  ([k, v]) => !(isSecretUnreadable(ctx.secretCodec, String(cfg.headers?.[k] ?? "")) && !v)
                )
              );
              return Object.keys(filtered).length ? filtered : undefined;
            })()
          : maskRecord(cfg.headers);
      const safeStoredEnv = Object.fromEntries(
        Object.entries(cfg.env ?? {}).filter(([k]) => !isBlockedRuntimeEnvVarName(k, { blockPath: true }))
      );
      return {
        ...cfg,
        id,
        name: typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : id,
        transport: cfg.transport ?? (cfg.url ? "http" : "stdio"),
        args: defaults?.args ?? cfg.args ?? [],
        headers: decryptedHeaders,
        ...(oauthClientId ? { oauthClientId } : {}),
        ...(oauthClientSecret ? { oauthClientSecret } : {}),
        ...(oauthScopes ? { oauthScopes } : {}),
        ...(oauthCallbackPort ? { oauthCallbackPort } : {}),
        ...(hasOAuthClientSecret ? { hasOAuthClientSecret: true } : {}),
        env: {
          ...Object.fromEntries((defaults?.envKeys ?? []).map((k) => [k, ""])),
          ...(reveal ? decryptRecord(ctx.secretCodec, safeStoredEnv) : maskRecord(safeStoredEnv)),
        },
        enabled: cfg.enabled !== false,
        source: "user",
      };
    });
  const registered = new Set(servers.map((server) => server.id));
  for (const plugin of plugins.filter(
    (plugin) => plugin.enabled && isPluginCompatibleWithEngine(plugin.engineScope, providerId)
  )) {
    for (const server of plugin.mcpServers ?? [])
      if (server.enabled && !registered.has(server.id)) servers.push(server);
  }
  const result = servers.map((row): McpReadServer => {
    // Reject any untrusted field of the same name in a hand-edited configuration.
    const { readAuth: ignored, ...server } = row as McpReadServer;
    const id = server.id;
    const url = server.transport === "http" ? httpEndpoint(server.url, true) : undefined;
    let entry = tokens[id];
    const scoped = selected(id, server.source);
    if (mode === "read" && !scoped) {
      return {
        ...server,
        headers: maskRecord(server.headers),
        ...(server.oauthClientSecret ? { oauthClientSecret: MASKED_SECRET } : {}),
        env: maskRecord(server.env),
        hasOAuthToken: Boolean(
          url &&
            entry &&
            (typeof entry === "string" || (entry.url === url && (entry.secret || entry.legacyToken)))
        ),
        hasAuthToken: !!Object.entries(server.headers ?? {}).some(
          ([name, v]) => name.toLowerCase() === "authorization" && v
        ),
      };
    }
    const staticCredUnavailable = server.source === "user" && unreadableById.get(id) === true;
    const hasReadableStaticAuth =
      server.source === "user"
        ? readableStaticAuthById.get(id) === true
        : Boolean(
            Object.entries(server.headers ?? {}).some(
              ([name, v]) => name.toLowerCase() === "authorization" && Boolean(v)
            )
          );
    const unreadableOAuthEntry = Boolean(
      url &&
        entry &&
        (typeof entry === "string"
          ? isSecretUnreadable(ctx.secretCodec, entry)
          : entry.url === url &&
            (isSecretUnreadable(ctx.secretCodec, entry.secret) ||
              isSecretUnreadable(ctx.secretCodec, entry.legacyToken)))
    );
    const credentialsUnavailable = staticCredUnavailable || unreadableOAuthEntry;
    if (url && typeof entry === "string") {
      tokens[id] = entry = { url, generation: randomUUID(), legacyToken: entry };
      migrateTokens = true;
    }
    let grant: McpOAuthGrant | undefined;
    if (url && entry && typeof entry !== "string" && entry.url === url) {
      grant = unsealGrant(ctx.secretCodec, entry);
      if (grant && entry.legacyToken && keychainActive) {
        tokens[id] = { url, generation: entry.generation, secret: sealGrant(ctx.secretCodec, grant) };
        migrateTokens = true;
      }
    }
    const hasOAuthToken = !!(
      url &&
      entry &&
      typeof entry !== "string" &&
      entry.url === url &&
      (entry.secret || entry.legacyToken)
    );
    const accessToken =
      grant &&
      (grant.expiresAt === undefined || (Number.isFinite(grant.expiresAt) && grant.expiresAt > Date.now()))
        ? grant.accessToken
        : "";
    let readAuth: McpReadServer["readAuth"];
    if (
      scoped &&
      hasOAuthToken &&
      entry &&
      typeof entry !== "string" &&
      entry.generation &&
      grant &&
      validToken(grant.accessToken) &&
      matchesResource(entry, grant)
    ) {
      const renewable = !!ctx.refreshMcpGrant && canRenew(entry, grant);
      readAuth = {
        identity: grantIdentity(id, server.source, entry, grant),
        expiresAt: grant.expiresAt,
        renewable,
        due:
          renewable &&
          grant.expiresAt !== undefined &&
          Number.isFinite(grant.expiresAt) &&
          grant.expiresAt <= Date.now() + 30_000,
      };
    }
    let headers = server.headers;
    // A configured static Authorization value must never substitute for the
    // selected OAuth user, including when the keychain is locked or renewal fails.
    if ((mode === "connection" && accessToken) || (scoped && hasOAuthToken)) {
      headers = Object.fromEntries(
        Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() !== "authorization")
      );
      if (accessToken && (!scoped || readAuth)) headers.Authorization = "Bearer " + accessToken;
    }
    return {
      ...server,
      headers,
      env: mode === "marketplace" ? maskRecord(server.env) : server.env,
      ...(readAuth ? { readAuth } : {}),
      ...(credentialsUnavailable ? { credentialsUnavailable: true } : {}),
      hasOAuthToken,
      hasAuthToken:
        scoped && hasOAuthToken ? !!(readAuth && accessToken) : Boolean(accessToken || hasReadableStaticAuth),
    };
  });
  if (migrateConfig && keychainActive) await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
  if (migrateTokens) await writeStateJson(ctx.mcpTokensPath, { tokens });
  return result;
}

export function writeMcpServerOp(
  ctx: StoreMcpContext,
  server: Omit<McpServerConfig, "source">,
  insertOnly: boolean
): Promise<McpServerConfig[]> {
  return ctx.serialize(async () => {
    const file = await readMcpFile(ctx.mcpFilePath, true);
    const key = server.id.trim() || server.name.trim();
    if (!key || ["__proto__", "prototype", "constructor"].includes(key))
      throw new Error("MCP Server 名称无效");
    assertAllowedMcpServer({
      id: key,
      name: server.name,
      transport: server.transport,
      command: server.command,
      args: server.args,
      url: server.url,
      headers: server.headers,
    });
    if (server.env) {
      for (const envKey of Object.keys(server.env)) {
        if (isBlockedRuntimeEnvVarName(envKey, { blockPath: true })) {
          throw new Error(`安全策略禁止在 MCP 环境变量中配置高危变量：${envKey}`);
        }
      }
    }
    const previous = Object.hasOwn(file.mcpServers, key) ? file.mcpServers[key] : undefined;
    if (
      (insertOnly && previous) ||
      (!previous && (await ctx.listPlugins()).some((plugin) => plugin.mcpServers?.some((s) => s.id === key)))
    ) {
      throw new Error("MCP Server 标识已被占用");
    }
    const transport = previous?.transport ?? (previous?.url ? "http" : "stdio");
    const sameTarget =
      !!previous &&
      transport === server.transport &&
      (server.transport === "http"
        ? !!httpEndpoint(previous.url) && httpEndpoint(previous.url) === httpEndpoint(server.url)
        : previous.command === server.command &&
          JSON.stringify(previous.args ?? []) === JSON.stringify(server.args ?? []));
    const headers =
      server.transport === "http"
        ? mergeMcpSecrets(ctx.secretCodec, server.headers, sameTarget ? previous?.headers : undefined)
        : undefined;
    const oauthClientId =
      server.transport === "http"
        ? server.oauthClientId !== undefined
          ? server.oauthClientId.trim() || undefined
          : sameTarget
            ? previous?.oauthClientId?.trim() || undefined
            : undefined
        : undefined;
    const oauthClientSecret =
      server.transport === "http"
        ? mergeSingleSecret(
            ctx.secretCodec,
            server.oauthClientSecret,
            sameTarget ? previous?.oauthClientSecret : undefined
          )
        : undefined;
    const oauthScopes =
      server.transport === "http"
        ? server.oauthScopes !== undefined
          ? server.oauthScopes.trim() || undefined
          : sameTarget
            ? previous?.oauthScopes?.trim() || undefined
            : undefined
        : undefined;
    const oauthCallbackPort =
      server.transport === "http"
        ? server.oauthCallbackPort !== undefined
          ? normalizeOAuthCallbackPort(server.oauthCallbackPort)
          : sameTarget
            ? normalizeOAuthCallbackPort(previous?.oauthCallbackPort)
            : undefined
        : undefined;
    const env = mergeMcpSecrets(ctx.secretCodec, server.env, sameTarget ? previous?.env : undefined);
    const headersChanged = server.transport === "http" && !sameRecord(previous?.headers, headers);
    const oauthClientChanged =
      server.transport === "http" &&
      ((previous?.oauthClientId?.trim() || undefined) !== oauthClientId ||
        (previous?.oauthClientSecret ?? undefined) !== oauthClientSecret ||
        (previous?.oauthScopes?.trim() || undefined) !== oauthScopes ||
        normalizeOAuthCallbackPort(previous?.oauthCallbackPort) !== oauthCallbackPort);
    if (!sameTarget || headersChanged || oauthClientChanged)
      await invalidateMcpGrants(ctx.mcpTokensPath, [key]);
    else if (previous?.enabled !== false && server.enabled === false)
      await invalidateMcpGrants(ctx.mcpTokensPath, [key], true);
    const displayName = server.name?.trim();
    const preservedName =
      displayName && displayName !== key
        ? displayName
        : !displayName && previous?.name
          ? previous.name
          : undefined;
    file.mcpServers[key] = {
      ...(preservedName ? { name: preservedName } : {}),
      transport: server.transport,
      ...(server.transport === "stdio"
        ? { command: server.command ?? "", args: server.args ?? [] }
        : {
            url: server.url ?? "",
            headers,
            ...(oauthClientId ? { oauthClientId } : {}),
            ...(oauthClientSecret ? { oauthClientSecret } : {}),
            ...(oauthScopes ? { oauthScopes } : {}),
            ...(oauthCallbackPort ? { oauthCallbackPort } : {}),
            httpMode: server.httpMode ?? (sameTarget ? previous?.httpMode : undefined),
          }),
      env,
      enabled: server.enabled,
      ...(typeof server.connectTimeoutMs === "number" ? { connectTimeoutMs: server.connectTimeoutMs } : {}),
      ...(typeof server.toolTimeoutMs === "number" ? { toolTimeoutMs: server.toolTimeoutMs } : {}),
      ...(server.sessionScopedLazy ? { sessionScopedLazy: true } : {}),
    };
    await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    return readRegisteredMcpServersOp(ctx, "public");
  });
}

export function deleteMcpServerOp(ctx: StoreMcpContext, id: string): Promise<McpServerConfig[]> {
  return ctx.serialize(async () => {
    const file = await readMcpFile(ctx.mcpFilePath, true);
    if (!Object.hasOwn(file.mcpServers, id)) return readRegisteredMcpServersOp(ctx, "public");
    await invalidateMcpGrants(ctx.mcpTokensPath, [id]);
    delete file.mcpServers[id];
    await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    return readRegisteredMcpServersOp(ctx, "public");
  });
}

export function toggleMcpServerOp(
  ctx: StoreMcpContext,
  id: string,
  enabled: boolean
): Promise<McpServerConfig[]> {
  return ctx.serialize(async () => {
    const file = await readMcpFile(ctx.mcpFilePath, true);
    if (file.mcpServers[id]) {
      if (enabled) assertAllowedMcpServer({ id, ...file.mcpServers[id] });
      if (file.mcpServers[id].enabled !== false && !enabled)
        await invalidateMcpGrants(ctx.mcpTokensPath, [id], true);
      file.mcpServers[id].enabled = enabled;
      await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    }
    return readRegisteredMcpServersOp(ctx, "public");
  });
}
