import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { hash } from "../../../packages/context-loom/src/core/Contracts.js";
import type { McpReadServer } from "../../../packages/config-store/src/StoreMcp.js";
import { resolvedMcpHttpMode, type McpServerConfig } from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import { checkedEnv, configuredValue, program, stdio, type Program } from "./CoreConnectorProcess.js";
import { ConnectorIssue, ensure, json, option, record, type Capability, type Instance, type Query, type Session } from "./CoreConnectorSession.js";

export interface McpTarget extends Instance {
  kind: "mcp";
  server: McpReadServer;
  process?: Program;
}
type Tool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
const blockedHeader = /^(?:host|origin|cookie|set-cookie|connection|upgrade|content-length|transfer-encoding|mcp-.*|proxy-.*|sec-.*|x-http-method.*)$/i;
const credentialName = /(?:^|[-_])(?:authorization|api[-_]?key|token|secret|access[-_]?key|password|signature|key)$/i;
const bareToken = (value: string) => value.trim().replace(/^(?:basic|bearer)(?:\s+|$)/i, "");

/** Never forward a credential echoed back as a tool name, account, body or locator. */
function checkEchoes(server: McpServerConfig) {
  const values = [
    ...Object.entries(server.headers ?? {}), ...Object.entries(server.env ?? {}),
    ...server.url ? new URL(server.url).searchParams : [],
  ].filter(([name]) => credentialName.test(name)).map(([, value]) => bareToken(value));
  for (const [i, arg] of (server.args ?? []).entries()) {
    const [key, inline] = arg.split(/=(.*)/);
    if (key.startsWith("-") && credentialName.test(key)) values.push(inline ?? server.args?.[i+1] ?? "");
  }
  const secrets = values.filter(value => value.length >= 6);
  return (value: unknown) => {
    if (!secrets.length) return;
    const body = JSON.stringify(value);
    ensure(!secrets.some(key => body.includes(key) || body.includes(encodeURIComponent(key))), "插件结果包含访问凭据，未接收内容");
  };
}

export function validateMcp(server: McpReadServer, masked = false) {
  ensure(server.enabled, "MCP 实例已停用");
  if (server.transport === "stdio") {
    ensure(server.command?.trim() && !server.url && !Object.keys(server.headers ?? {}).length, "本地 MCP 程序配置不完整");
    if (masked) ensure(Object.values(server.env ?? {}).every(v => !!v.trim()), "请先在插件设置中填写环境变量");
    else checkedEnv(server.env);
    return;
  }
  ensure(server.transport === "http" && server.url && (!server.httpMode || ["streamable", "sse"].includes(server.httpMode)),
    "MCP 地址或协议未配置");
  const url = URL.parse(server.url);
  const loopback = url && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  ensure(url && !url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || (loopback && url.protocol === "http:")), "远程 MCP 需要无内嵌账号的 HTTPS 地址");
  const names = new Set<string>();
  let credential = masked && !!server.hasAuthToken;
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    const lower = name.toLowerCase();
    ensure(/^[a-zA-Z\d_-]+$/.test(name) && !blockedHeader.test(name) && !names.has(lower) &&
      (masked ? !!value.trim() : configuredValue(value)), "插件请求头无效或凭据尚未配置");
    names.add(lower);
    if (credentialName.test(name)) {
      ensure(masked || configuredValue(bareToken(value)), "请在插件设置中补充访问凭据");
      credential = true;
    }
  }
  if (server.hasOAuthToken) {
    // This validates the local descriptor. Expired renewable credentials are
    // eligible for selection but never for use by a transport.
    ensure(masked || server.readAuth?.due || (server.hasAuthToken && names.has("authorization")),
      "插件授权已过期或不可用，请在前台重新登录");
    credential = true;
  }
  for (const [name, value] of url.searchParams) {
    if (credentialName.test(name)) {
      ensure(configuredValue(value), "插件服务地址缺少访问凭据");
      credential = true;
    }
  }
  ensure(loopback || credential, "该远程实例没有可核实的访问凭据");
}

export async function prepareMcp(source: Omit<Instance, "local">, server: McpReadServer, ownerVersion: string): Promise<McpTarget> {
  validateMcp(server);
  const proc = server.transport === "stdio" ? await program(server.command!, server.args, server.env) : undefined;
  const auth = server.readAuth ? [server.readAuth.identity, Object.fromEntries(
    Object.entries(server.headers ?? {}).filter(([name]) => name.toLowerCase() !== "authorization")
  )] : server.headers;
  return { ...source, kind: "mcp", server, process: proc,
    local: hash("mcp", server.id, server.source, ownerVersion, server.transport, server.command, server.args, proc?.stamp,
      server.env, server.url, server.httpMode, auth, server.hasOAuthToken) };
}

export function verifyMcpToken(server: McpReadServer) {
  if (!server.readAuth) return;
  ensure(server.hasAuthToken && server.headers?.Authorization?.startsWith("Bearer ") &&
    (server.readAuth.expiresAt === undefined || server.readAuth.expiresAt > Date.now()),
    "插件授权已过期，已停止本次读取");
}

async function transportFor(target: McpTarget, session: Session): Promise<Transport> {
  if (target.process) return stdio(session, target.process);
  const { server } = target;
  const url = new URL(server.url!);
  const sse = resolvedMcpHttpMode(server) === "sse";
  const fetchImpl = process.versions.electron ? (await import("./MainRuntime.js")).electronFetch : fetch;
  let messages = "";
  const bounded: FetchLike = async (input, init) => {
    session.check();
    verifyMcpToken(server);
    const endpoint = new URL(input);
    ensure(!endpoint.username && !endpoint.password && !endpoint.hash && endpoint.origin === url.origin,
      "插件协商的服务地址已改变");
    if (sse && init?.method === "POST") {
      // SSE negotiates the message URI on the authorized origin. Pin it for this connection.
      messages ||= endpoint.href;
      ensure(endpoint.href === messages, "插件消息端点已改变");
    } else ensure(endpoint.href === url.href, "插件请求偏离已确认地址");
    const signal = init?.signal ? AbortSignal.any([init.signal, session.signal]) : session.signal;
    const response = await fetchImpl(endpoint, { ...init, signal, redirect: "manual", credentials: "omit", cache: "no-store" });
    if (response.redirected || (response.status >= 300 && response.status < 400) ||
      (response.url && response.url !== endpoint.href)) {
      await response.body?.cancel().catch(() => {});
      throw new ConnectorIssue("插件端点发生重定向，已中止读取");
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new ConnectorIssue("插件未授权或凭据已过期，请在前台核对");
    }
    if (!response.body) return response;
    let bytes = 0;
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, port) {
        session.take(chunk.byteLength);
        ensure((bytes += chunk.byteLength) <= 2 * 1024 * 1024, "插件响应超出单次读取限制");
        port.enqueue(chunk);
      },
    }));
    return new Response(stream, { headers: response.headers, status: response.status, statusText: response.statusText });
  };
  const requestInit: RequestInit = { headers: server.headers, credentials: "omit", redirect: "manual" };
  return sse ? new SSEClientTransport(url, { fetch: bounded, requestInit }) :
    new StreamableHTTPClientTransport(url, { fetch: bounded, requestInit, reconnectionOptions: {
      maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1,
    } });
}

const fixedInputs: Record<string, keyof Query> = {
  from: "from", fromIso: "from", startTime: "from", start_time: "from",
  until: "until", untilIso: "until", endTime: "until", end_time: "until",
  cursor: "cursor", pageToken: "cursor", page_token: "cursor", page: "page", metadataOnly: "metadataOnly",
};
const writes = /(?:^|[^a-z\d])(?:send|post|create|write|edit|update|patch|delete|remove|drop|archive|publish|reply|upload|invite|approve|reject|cancel|exec(?:ute)?|run|shell|mutate|modify|set|put|upsert|append|move|submit|merge|assign|deploy|grant|enable|disable|flush|purge|reset|import|dispatch|notify|transfer|pay|trigger|install|save|commit|push)(?:$|[^a-z\d])/i;
const conditional = ["oneOf", "anyOf", "allOf", "not", "$ref", "if", "then", "else", "dependentSchemas", "patternProperties"];
function argumentsFor(tool: Tool) {
  // An exact tool grant, the current server version, positive read annotation and a closed
  // vocabulary of host-supplied arguments are all required. A tool's name only ever vetoes it.
  ensure(tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true &&
    tool.execution?.taskSupport !== "required" && !writes.test(tool.name.replace(/([a-z\d])([A-Z])/g, "$1_$2")),
    "工具未提供足够的只读保证");
  const { properties = {}, required = [] } = tool.inputSchema;
  ensure(!conditional.some(key => Object.hasOwn(tool.inputSchema, key)) && !Object.hasOwn(tool.inputSchema, "default"),
    "工具的条件参数无法核对");
  const input = new Map<keyof Query, string>();
  for (const [name, schema] of Object.entries(properties)) {
    ensure(!conditional.some(key => Object.hasOwn(schema, key)), "工具参数包含无法核对的条件");
    const key = Object.hasOwn(fixedInputs, name) ? fixedInputs[name] : undefined;
    if (!key) {
      ensure(!required.includes(name) && !Object.hasOwn(schema, "default") && !writes.test(name) &&
        !/^(?:action|operation|method|command|cmd|mode|script|sql|mutation|tool|url|args|argv)$/i.test(name),
        "需要额外参数或未授权的默认操作");
      continue;
    }
    const expected = key === "page" ? "integer" : key === "metadataOnly" ? "boolean" : "string";
    ensure(record(schema) && schema.type === expected && !input.has(key), "工具参数类型或范围不明确");
    input.set(key, name);
  }
  ensure(required.every(name => [...input.values()].includes(name)) && !(input.has("page") && input.has("cursor")),
    "无法确定工具的只读参数");
  const declaration = tool._meta?.["io.veloom/read"];
  ensure(declaration === undefined || record(declaration), "无法确认插件读取声明");
  const account = declaration?.account;
  ensure(account == null || (typeof account === "string" && /^[\w.@:/+-]{1,120}$/.test(account)), "无法确认插件账号");
  const events = declaration?.metadataOnly === true && input.has("metadataOnly") && input.has("from") && input.has("until");
  return {
    account, events, numbered: input.has("page"), cursor: input.has("cursor"),
    build: (q: Query) => Object.fromEntries([...input].flatMap(([key, name]) =>
      key === "cursor" && !q.cursor && !required.includes(name) ? [] : [[name, q[key]]])),
  };
}

async function tools(client: Client, session: Session) {
  const result = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    ensure(cursors.size < 8, "工具目录超过核实上限");
    const page = await session.call(signal => client.listTools(cursor ? { cursor } : undefined, { signal }));
    for (const tool of page.tools) {
      ensure(!result.has(tool.name) && result.size < 128, "同一实例存在重名工具或超过核实上限");
      result.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor) {
      ensure(cursor.length <= 1024 && !cursors.has(cursor), "工具目录分页未能核实");
      cursors.add(cursor);
    }
  } while (cursor);
  return result;
}

export async function openMcp(target: McpTarget, session: Session) {
  const client = new Client({ name: "veloom-connector-read", version: "1.0.0" }, { capabilities: {} });
  const transport = await transportFor(target, session);
  session.onClose(() => { void client.close().catch(() => {}); });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    session.close(new ConnectorIssue("插件工具声明已改变，请重新核对范围"));
  });
  await session.call(signal => client.connect(transport, { signal }));
  const version = client.getServerVersion();
  ensure(version?.name?.trim() && version.version?.trim() && client.getServerCapabilities()?.tools,
    "插件没有可核实的版本或工具目录");
  const entries = await tools(client, session);
  const safe = checkEchoes(target.server);
  const capabilities: Capability[] = [];
  for (const tool of entries.values()) {
    try {
      const shape = argumentsFor(tool);
      ensure(!target.server.readAuth?.renewable || shape.account, "无法确认自动续期的插件账号");
      const account = shape.account || "instance-" + target.instance.slice(4, 16);
      safe([tool.name, account]);
      const view = option(target, tool.name, account, { version, tool }, shape.events);
      capabilities.push({
        option: view, paths: {}, cursor: shape.cursor, numbered: shape.numbered, maxPages: 8,
        async list(input) {
          const reply = await session.call(signal => client.callTool(
            { name: tool.name, arguments: shape.build(input) }, undefined, { signal }));
          ensure(!reply.isError && !reply._meta?.truncated, "只读工具未返回完整的原件列表");
          safe(reply);
          if (reply.structuredContent) return reply.structuredContent;
          ensure(Array.isArray(reply.content) && reply.content.length === 1 && reply.content[0]?.type === "text" &&
            typeof reply.content[0].text === "string", "只读工具未返回可核实的原件列表");
          return json(reply.content[0].text);
        },
      });
    } catch { /* Unsupported individual tools grant no rights and do not hide independent tools. */ }
  }
  ensure(capabilities.length, "该实例没有可核实的只读工具，请核对账号、注解和输入参数");
  return capabilities;
}
