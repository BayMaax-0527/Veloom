import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  MarketplaceInstallSpec,
  MarketplacePluginItem,
  MarketplaceSourceConfig,
  MarketplaceSourceKind,
  McpServerConfig,
} from "../../../packages/shared/src/Types.js";

import {
  marketplaceMcpIdentity,
  marketplaceMcpInstallId,
  marketplaceMcpMatches,
} from "./PluginMarketplace.js";

interface MarketRequest {
  key: string;
  serial: number;
  revision: number;
}
interface MarketSnapshot {
  serial: number;
  items: Map<string, MarketplacePluginItem>;
}
const itemKey = (source: string, id: string) => JSON.stringify([source, id]);

export class MarketplaceActionIndex {
  private serial = 0;
  private revision = 0;
  private pending = new Map<string, number>();
  private snapshots = new Map<string, MarketSnapshot>();
  private completeSources = new Map<string, { serial: number; ids: Set<string> }>();
  private changed = new Map<string, number>();

  begin(key: string, reset = false): MarketRequest {
    if (reset) {
      this.revision++;
      this.snapshots.clear();
      this.completeSources.clear();
      this.changed.clear();
      this.pending.clear();
    }
    const serial = ++this.serial;
    this.pending.set(key, serial);
    return { key, serial, revision: this.revision };
  }

  invalidate(sourceId: string) {
    this.revision++;
    for (const snapshot of this.snapshots.values()) {
      for (const [key, item] of snapshot.items) if (item.sourceId === sourceId) snapshot.items.delete(key);
    }
    this.completeSources.delete(sourceId);
  }

  itemChanged(item: Pick<MarketplacePluginItem, "sourceId" | "id">) {
    this.changed.set(itemKey(item.sourceId, item.id), ++this.serial);
  }

  registrationChanged(kind: "installedMcpId" | "installedPluginId", id: string) {
    for (const snapshot of this.snapshots.values()) {
      for (const item of snapshot.items.values()) if (item[kind] === id) this.itemChanged(item);
    }
  }

  remember(request: MarketRequest, items: MarketplacePluginItem[], complete: string[] = []) {
    if (request.revision !== this.revision || request.serial !== this.pending.get(request.key)) return false;
    this.snapshots.set(request.key, {
      serial: request.serial,
      items: new Map(items.map((item) => [itemKey(item.sourceId, item.id), item])),
    });
    for (const sourceId of complete) {
      if ((this.completeSources.get(sourceId)?.serial ?? 0) < request.serial) {
        this.completeSources.set(sourceId, {
          serial: request.serial,
          ids: new Set(items.filter((item) => item.sourceId === sourceId).map((item) => item.id)),
        });
      }
    }
    return true;
  }

  private latest(sourceId: string, id: string) {
    const key = itemKey(sourceId, id);
    const full = this.completeSources.get(sourceId);
    let after = Math.max(this.changed.get(key) ?? 0, full && !full.ids.has(id) ? full.serial : 0);
    let found: MarketplacePluginItem | undefined;
    for (const snapshot of this.snapshots.values()) {
      if (snapshot.serial <= after) continue;
      const item = snapshot.items.get(key);
      if (item) {
        after = snapshot.serial;
        found = item;
      }
    }
    return found;
  }

  installItem(request: Pick<MarketplacePluginItem, "id" | "sourceId">, sources: MarketplaceSourceConfig[]) {
    const item = this.latest(request.sourceId, request.id);
    const source = sources.find((s) => s.id === request.sourceId && s.enabled);
    if (!item || !source || item.sourceKind !== source.kind)
      throw new Error("插件所属市场已停用或条目已更新，请刷新市场");
    if (item.sourceKind === "dingtalk" || item.installSpec.kind === "dws_skill")
      throw new Error("钉钉通过本机内置插件管理");
    return { item, source };
  }

  confirmInstall(
    item: MarketplacePluginItem,
    source: MarketplaceSourceConfig,
    sources: MarketplaceSourceConfig[]
  ) {
    const current = this.installItem(item, sources);
    if (current.source.url !== source.url || !isDeepStrictEqual(current.item.installSpec, item.installSpec)) {
      throw new Error("该插件的安装配置已变更，请刷新市场");
    }
  }

  externalPlugin(sourceKind: MarketplaceSourceKind, pluginId: string) {
    if (sourceKind !== "codex" && sourceKind !== "antigravity") throw new Error("不支持的官方插件来源");
    const source = sourceKind;
    for (const snapshot of this.snapshots.values()) {
      for (const candidate of snapshot.items.values()) {
        if (candidate.sourceId !== source) continue;
        if (
          candidate.installSpec.kind === "codex_plugin"
            ? candidate.installSpec.pluginId !== pluginId
            : candidate.name !== pluginId
        )
          continue;
        const item = this.latest(source, candidate.id);
        if (!item?.installed) continue;
        const spec = item.installSpec;
        if (
          (spec.kind === "codex_plugin" && spec.pluginId === pluginId) ||
          (spec.kind === "agy_plugin" && item.name === pluginId)
        )
          return item;
      }
    }
    throw new Error("未找到该来源的已安装插件，请刷新插件列表");
  }
}

export function cliPluginArgument(value: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.startsWith("-") ||
    value.trim() !== value ||
    /[\u0000-\u001f]/u.test(value)
  ) {
    throw new Error("无效的 CLI 插件标识");
  }
  return value;
}

const PAC_SCHEME: Record<string, string> = {
  HTTP: "http",
  PROXY: "http",
  HTTPS: "https",
  SOCKS: "socks4",
  SOCKS4: "socks4",
  SOCKS5: "socks5",
};

export function systemCliProxy(pac: string) {
  for (const directive of pac.split(";")) {
    const [kind, address] = directive.trim().split(/\s+/);
    if (kind?.toUpperCase() === "DIRECT") return undefined;
    const scheme = PAC_SCHEME[kind?.toUpperCase()];
    if (scheme && address && !/[/@?#]/.test(address)) {
      try {
        return new URL(`${scheme}://${address}`).href.replace(/\/$/, "");
      } catch {
        /* try the next PAC entry */
      }
    }
  }
  return undefined;
}

export function codexLoginConfirmed(output: string) {
  return /^(?:logged in (?:using|with|as)\b|logged in[.!]?\s*$|authenticated(?:\s+as\b|[.!]?\s*$)|已登录)/im.test(
    output.trim()
  );
}

export async function registerMarketplaceMcp(
  spec: Extract<MarketplaceInstallSpec, { kind: "mcp_http" | "mcp_stdio" }>,
  displayName: string,
  store: {
    listMcpServersForMarketplace(): Promise<McpServerConfig[]>;
    createMcpServerIfAbsent(server: Omit<McpServerConfig, "source">): Promise<McpServerConfig[]>;
  },
  confirmInstall?: () => Promise<void>
) {
  const identity = marketplaceMcpIdentity(spec);
  if (!identity) throw new Error("无效的 MCP 服务地址或启动配置");
  const id = marketplaceMcpInstallId(spec);
  function match(servers: McpServerConfig[]) {
    const candidates = servers.filter(
      (server) => server.source === "user" && marketplaceMcpMatches(spec, server)
    );
    return (
      candidates.find((server) => server.id === id) ?? (candidates.length === 1 ? candidates[0] : undefined)
    );
  }
  const existing = match(await store.listMcpServersForMarketplace());
  await confirmInstall?.();
  if (existing) return { server: existing, created: false };
  const input = { id, name: spec.serverName || displayName, enabled: true };
  try {
    const registered = await store.createMcpServerIfAbsent(
      spec.kind === "mcp_http"
        ? {
            ...input,
            transport: "http",
            url: spec.url,
            headers: spec.headers,
            httpMode: spec.httpMode,
          }
        : {
            ...input,
            transport: "stdio",
            command: spec.command,
            args: spec.args,
            env: Object.fromEntries((spec.envKeys ?? []).map((key) => [key, ""])),
          }
    );
    const server = registered.find((entry) => entry.source === "user" && entry.id === id);
    if (!server) throw new Error("未找到已登记的 MCP 配置");
    return { server, created: true };
  } catch (error) {
    const concurrent = match(await store.listMcpServersForMarketplace());
    if (concurrent) return { server: concurrent, created: false };
    throw error;
  }
}

export function nativeMcpHeaderKey(servers: McpServerConfig[]) {
  const connections = servers
    .filter((server) => server.enabled)
    .map((server) => [
      server.id,
      server.source,
      server.name,
      server.command,
      server.args,
      Object.entries(server.env ?? {}).sort(),
      server.url,
      server.httpMode,
      Object.entries(server.headers ?? {})
        .map(([key, value]) => [key.toLowerCase(), value])
        .sort(),
    ])
    .sort();
  return createHash("sha256").update(JSON.stringify(connections)).digest("hex");
}

export function agyModelsConfirmed(output: string) {
  return output.split(/\r?\n/).some((line) => /^[a-z\d]+(?:[-._:/][a-z\d]+)+\s+\S/i.test(line.trim()));
}

export async function probeHostCliAuthStatus(params: {
  pluginKey: string;
  codex: boolean;
  command: string | null;
  env?: Record<string, string | undefined>;
  runExec: (
    file: string,
    args: string[],
    opts: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }
  ) => Promise<{ stdout: string; stderr: string }>;
}): Promise<{
  pluginKey: string;
  state: "ready" | "needs_login" | "needs_config" | "error";
  detail: string;
  canOpenLoginWindow?: boolean;
}> {
  const { pluginKey, codex, command, env, runExec } = params;
  const label = codex ? "Codex" : "Antigravity";
  if (!command) return { pluginKey, state: "needs_config", detail: `本机未找到 ${label} CLI` };
  try {
    const result = await runExec(command, codex ? ["login", "status"] : ["models"], {
      timeout: 8000,
      maxBuffer: 256 * 1024,
      env: { ...process.env, ...env },
    });
    const output = (result.stdout || result.stderr).replace(/\x1b\[[0-9;]*m/g, "").trim();
    const loggedIn = codex ? codexLoginConfirmed(output) : agyModelsConfirmed(output);
    if (loggedIn) {
      return { pluginKey, state: "ready", detail: `${label} 宿主已就绪，具体连接器授权可在宿主中查看` };
    }
    if (!/not logged|unauthenticat|not authenticated|log.?in|登录/i.test(output)) {
      return { pluginKey, state: "error", detail: `${label} CLI 未返回可验证的宿主登录状态` };
    }
  } catch (reason) {
    const details = reason as { stderr?: string; stdout?: string };
    if (
      !/not logged|unauthenticat|not authenticated|log.?in|登录|\b401\b/i.test(
        `${details.stderr ?? ""} ${details.stdout ?? ""}`
      )
    ) {
      return { pluginKey, state: "error", detail: `无法检测 ${label} 宿主状态，请检查 CLI 与网络` };
    }
  }
  return {
    pluginKey,
    state: "needs_login",
    detail: codex
      ? "尚未登录 Codex 宿主账号，请点击「浏览器登录」拉起默认浏览器完成授权"
      : "尚未登录 Antigravity 宿主账号，请点击「浏览器登录」在默认浏览器完成授权",
    canOpenLoginWindow: true,
  };
}
