import { randomUUID } from "node:crypto";
import { writeStateJson } from "../../shared/src/StateFiles.js";
import type { McpServerConfig, PluginManifest } from "../../shared/src/Types.js";
import {
  ENCRYPTED_PREFIX,
  decryptRecord,
  encryptRecord,
  httpEndpoint,
  maskRecord,
  mergeMcpSecrets,
  readJson,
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

const refreshingMcpGrants = new Map<string, Promise<void>>();

export interface StoreMcpContext {
  configDir: string;
  mcpFilePath: string;
  mcpTokensPath: string;
  secretCodec?: SecretCodec;
  refreshMcpGrant?: (grant: McpOAuthGrant) => Promise<McpOAuthGrant>;
  serialize: <T>(operation: () => Promise<T>) => Promise<T>;
  listPlugins: (includeMcpSecrets?: boolean) => Promise<PluginManifest[]>;
}

export async function readMcpFile(mcpFilePath: string): Promise<PersistedMcpFile> {
  const parsed = await readJson<PersistedMcpFile>(mcpFilePath);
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
      ...(cfg.headers && Object.keys(cfg.headers).length ? { headers: encryptRecord(secretCodec, cfg.headers) } : {}),
      ...(cfg.env && Object.keys(cfg.env).length ? { env: encryptRecord(secretCodec, cfg.env) } : {}),
    };
  }
  await writeStateJson(mcpFilePath, { mcpServers: encryptedServers });
}

export async function readMcpTokens(mcpTokensPath: string): Promise<TokenVault> {
  const parsed = await readJson<{ tokens?: TokenVault }>(mcpTokensPath);
  return Object.assign(Object.create(null), parsed?.tokens ?? {});
}

export async function invalidateMcpGrants(mcpTokensPath: string, ids: string[], keepSaved = false): Promise<void> {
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
    (config.transport ?? (config.url ? "http" : "stdio")) === "http" &&
    httpEndpoint(config.url, true);
  if (!url) throw new Error("请先登记并启用该 HTTP MCP 服务");
  const resourceHeaders =
    includeHeaders && config ? (registered ? decryptRecord(ctx.secretCodec, config.headers) : config.headers) : undefined;
  return { url, resourceHeaders };
}

export function getMcpAuthBindingOp(ctx: StoreMcpContext, id: string): Promise<McpAuthBinding> {
  return ctx.serialize(async () => {
    const { url, resourceHeaders } = await findMcpAuthTarget(ctx, id, true);
    const tokens = await readMcpTokens(ctx.mcpTokensPath);
    const saved = tokens[id];
    const binding = { url, generation: randomUUID() };
    if (typeof saved === "string") tokens[id] = { ...binding, legacyToken: saved };
    else tokens[id] = saved?.url === url ? { ...saved, ...binding } : binding;
    await writeStateJson(ctx.mcpTokensPath, { tokens });
    return { ...binding, resourceHeaders };
  });
}

export function setMcpOAuthGrantOp(
  ctx: StoreMcpContext,
  id: string,
  grant: McpOAuthGrant,
  binding: McpAuthBinding
): Promise<void> {
  return ctx.serialize(async () => {
    const { url, resourceHeaders } = await findMcpAuthTarget(ctx, id, true);
    const tokens = await readMcpTokens(ctx.mcpTokensPath);
    const current = tokens[id];
    if (
      !current ||
      typeof current === "string" ||
      current.generation !== binding.generation ||
      current.url !== url ||
      binding.url !== url ||
      !sameRecord(binding.resourceHeaders, resourceHeaders)
    ) {
      throw new Error("MCP 授权目标已变更，请重新登录");
    }
    if (!grant.accessToken?.trim()) throw new Error("缺少 MCP 访问令牌");
    tokens[id] = { url, generation: binding.generation, secret: sealGrant(ctx.secretCodec, grant) };
    await writeStateJson(ctx.mcpTokensPath, { tokens });
  });
}

async function refreshStoredGrant(ctx: StoreMcpContext, id: string, entry: VaultEntry, grant: McpOAuthGrant) {
  try {
    if (!ctx.refreshMcpGrant || (await findMcpAuthTarget(ctx, id)).url !== entry.url) return;
    const next = await ctx.refreshMcpGrant(grant);
    await ctx.serialize(async () => {
      const tokens = await readMcpTokens(ctx.mcpTokensPath);
      const current = tokens[id];
      if (
        !current ||
        typeof current === "string" ||
        current.secret !== entry.secret ||
        current.url !== entry.url ||
        (await findMcpAuthTarget(ctx, id)).url !== entry.url
      ) {
        return;
      }
      tokens[id] = { ...current, secret: sealGrant(ctx.secretCodec, next) };
      await writeStateJson(ctx.mcpTokensPath, { tokens });
    });
  } catch (error) {
    const permanentCode = (error as { oauthPermanentError?: string } | null)?.oauthPermanentError;
    const msg = error instanceof Error ? error.message : String(error ?? "");
    const isRevoked =
      Boolean(permanentCode) || /\b(invalid_grant|invalid_client|unauthorized_client)\b/i.test(msg);
    if (isRevoked) {
      // Clear permanently revoked refreshToken so subsequent turns stop blocking on dead refresh attempts
      await ctx.serialize(async () => {
        const tokens = await readMcpTokens(ctx.mcpTokensPath);
        const current = tokens[id];
        if (!current || typeof current === "string" || current.secret !== entry.secret || current.url !== entry.url) {
          return;
        }
        const stripped: McpOAuthGrant = {
          accessToken: grant.accessToken,
          expiresAt: Math.min(grant.expiresAt ?? 0, Date.now() - 1000),
          resource: grant.resource,
          tokenEndpoint: grant.tokenEndpoint,
          clientId: grant.clientId,
        };
        tokens[id] = { ...current, secret: sealGrant(ctx.secretCodec, stripped) };
        await writeStateJson(ctx.mcpTokensPath, { tokens });
      }).catch(() => {});
    }
    /* Transient refresh failures preserve the existing grant for the next connection. */
  }
}

export async function listMcpServersWithAuthOp(ctx: StoreMcpContext): Promise<McpServerConfig[]> {
  if (ctx.refreshMcpGrant) {
    const due = await ctx.serialize(async () => {
      const tokens = await readMcpTokens(ctx.mcpTokensPath);
      return Object.entries(tokens).flatMap(([id, entry]) => {
        if (!entry || typeof entry === "string" || !entry.secret) return [];
        const grant = unsealGrant(ctx.secretCodec, entry);
        return grant?.refreshToken && grant.expiresAt !== undefined && grant.expiresAt <= Date.now() + 30_000
          ? [{ id, entry, grant }]
          : [];
      });
    });
    await Promise.all(
      due.map(({ id, entry, grant }) => {
        const key = JSON.stringify([ctx.configDir, id, entry.url, entry.secret]);
        let pending = refreshingMcpGrants.get(key);
        if (!pending) {
          pending = refreshStoredGrant(ctx, id, entry, grant).finally(() => refreshingMcpGrants.delete(key));
          refreshingMcpGrants.set(key, pending);
        }
        return pending;
      })
    );
  }
  return ctx.serialize(() => readRegisteredMcpServersOp(ctx, "connection"));
}

export async function readRegisteredMcpServersOp(
  ctx: StoreMcpContext,
  mode: "public" | "connection" | "marketplace"
): Promise<McpServerConfig[]> {
  const includeHeaders = mode !== "public";
  const keychainActive = Boolean(ctx.secretCodec?.isAvailable());
  const [file, tokens, plugins] = await Promise.all([
    readMcpFile(ctx.mcpFilePath),
    readMcpTokens(ctx.mcpTokensPath),
    ctx.listPlugins(includeHeaders),
  ]);
  let migrateConfig = false;
  let migrateTokens = false;
  const servers: McpServerConfig[] = Object.entries(file.mcpServers).map(([id, cfg]) => {
    if ([...Object.values(cfg.env ?? {}), ...Object.values(cfg.headers ?? {})].some((value) => value && !value.startsWith(ENCRYPTED_PREFIX))) {
      migrateConfig = true;
    }
    return {
      ...cfg,
      id,
      name: id,
      transport: cfg.transport ?? (cfg.url ? "http" : "stdio"),
      args: cfg.args ?? [],
      headers: includeHeaders ? decryptRecord(ctx.secretCodec, cfg.headers) : maskRecord(cfg.headers),
      env: (mode === "connection" ? decryptRecord(ctx.secretCodec, cfg.env) : maskRecord(cfg.env)) ?? {},
      enabled: cfg.enabled !== false,
      source: "user",
    };
  });
  const registered = new Set(servers.map((server) => server.id));
  for (const plugin of plugins.filter((plugin) => plugin.enabled)) {
    for (const server of plugin.mcpServers ?? []) if (server.enabled && !registered.has(server.id)) servers.push(server);
  }
  const result = servers.map((server) => {
    const id = server.id;
    const url = server.transport === "http" ? httpEndpoint(server.url, true) : undefined;
    let entry = tokens[id];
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
    const accessToken = grant && (grant.expiresAt === undefined || grant.expiresAt > Date.now()) ? grant.accessToken : "";
    let headers = server.headers;
    if (mode === "connection" && accessToken) {
      headers = Object.fromEntries(Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() !== "authorization"));
      headers.Authorization = "Bearer " + accessToken;
    }
    return {
      ...server,
      headers,
      env: mode === "marketplace" ? maskRecord(server.env) : server.env,
      hasOAuthToken: !!(url && entry && typeof entry !== "string" && entry.url === url && (entry.secret || entry.legacyToken)),
      hasAuthToken: Boolean(
        accessToken || Object.entries(server.headers ?? {}).some(([key, value]) => key.toLowerCase() === "authorization" && value)
      ),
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
    const file = await readMcpFile(ctx.mcpFilePath);
    const key = server.id.trim() || server.name.trim();
    if (!key || ["__proto__", "prototype", "constructor"].includes(key)) throw new Error("MCP Server 名称无效");
    const previous = Object.hasOwn(file.mcpServers, key) ? file.mcpServers[key] : undefined;
    if ((insertOnly && previous) || (!previous && (await ctx.listPlugins()).some((plugin) => plugin.mcpServers?.some((s) => s.id === key)))) {
      throw new Error("MCP Server 标识已被占用");
    }
    const transport = previous?.transport ?? (previous?.url ? "http" : "stdio");
    const sameTarget =
      !!previous &&
      transport === server.transport &&
      (server.transport === "http"
        ? !!httpEndpoint(previous.url) && httpEndpoint(previous.url) === httpEndpoint(server.url)
        : previous.command === server.command && JSON.stringify(previous.args ?? []) === JSON.stringify(server.args ?? []));
    const headers = server.transport === "http" ? mergeMcpSecrets(ctx.secretCodec, server.headers, sameTarget ? previous?.headers : undefined) : undefined;
    const env = mergeMcpSecrets(ctx.secretCodec, server.env, sameTarget ? previous?.env : undefined);
    const headersChanged = server.transport === "http" && !sameRecord(previous?.headers, headers);
    if (!sameTarget || headersChanged) await invalidateMcpGrants(ctx.mcpTokensPath, [key]);
    else if (previous?.enabled !== false && server.enabled === false) await invalidateMcpGrants(ctx.mcpTokensPath, [key], true);
    file.mcpServers[key] = {
      transport: server.transport,
      ...(server.transport === "stdio" ? { command: server.command ?? "", args: server.args ?? [] } : {
        url: server.url ?? "", headers, httpMode: server.httpMode ?? (sameTarget ? previous?.httpMode : undefined),
      }),
      env,
      enabled: server.enabled,
    };
    await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    return readRegisteredMcpServersOp(ctx, "public");
  });
}

export function deleteMcpServerOp(ctx: StoreMcpContext, id: string): Promise<McpServerConfig[]> {
  return ctx.serialize(async () => {
    const file = await readMcpFile(ctx.mcpFilePath);
    if (!Object.hasOwn(file.mcpServers, id)) return readRegisteredMcpServersOp(ctx, "public");
    await invalidateMcpGrants(ctx.mcpTokensPath, [id]);
    delete file.mcpServers[id];
    await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    return readRegisteredMcpServersOp(ctx, "public");
  });
}

export function toggleMcpServerOp(ctx: StoreMcpContext, id: string, enabled: boolean): Promise<McpServerConfig[]> {
  return ctx.serialize(async () => {
    const file = await readMcpFile(ctx.mcpFilePath);
    if (file.mcpServers[id]) {
      if (file.mcpServers[id].enabled !== false && !enabled) await invalidateMcpGrants(ctx.mcpTokensPath, [id], true);
      file.mcpServers[id].enabled = enabled;
      await writeMcpFile(ctx.mcpFilePath, ctx.secretCodec, file);
    }
    return readRegisteredMcpServersOp(ctx, "public");
  });
}
