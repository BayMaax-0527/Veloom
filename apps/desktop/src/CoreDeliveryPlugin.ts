import { basename } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { check, hash } from "@veloom/context-loom/core/Contracts.js";
import type { McpReadServer } from "@veloom/config-store/StoreMcp.js";
import {
  resolvedMcpHttpMode,
  type PluginDispatchActionSpec,
  type PluginManifest,
} from "@veloom/shared/PluginMarketplaceTypes.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import {
  cliOutput,
  configuredValue,
  program,
  safeConnectorCustomEnv,
  stdio,
} from "./CoreConnectorProcess.js";
import { resolveTrustedCliCommandOverride, verifyCliDispatchIdentity } from "./CoreConnectorCli.js";
import { field, pathValue, payload } from "./CoreConnectorRows.js";
import { ConnectorIssue, ensure, json, Session } from "./CoreConnectorSession.js";
import { validateMcp, verifyMcpToken } from "./CoreConnectorMcp.js";
import type { Outcome, SubmitGate } from "./CoreDeliveryMail.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

const DANGEROUS_MCP_DISPATCH_TOOLS =
  /^(?:exec|execute|shell|bash|sh|cmd|powershell|eval|run_command|run_shell)$/i;
const SHELL_CONTROL_CHARS = /[\0\r\n]/;

export interface CliDispatchRequest {
  plugin: PluginManifest;
  trustedSpec?: PluginDispatchActionSpec;
  actionName: string;
  params: Record<string, string | number | boolean>;
  dataDir: string;
  draftText?: string;
  customVars?: Record<string, string>;
  expectedAccount?: string;
  expectedFingerprint?: string;
}

export interface McpDispatchRequest {
  server: McpReadServer;
  toolName: string;
  arguments: Record<string, unknown>;
}

export function cliDispatchRoute(
  plugin: PluginManifest,
  actionName: string,
  options?: {
    trustedSpec?: PluginDispatchActionSpec;
    params?: Record<string, string | number | boolean>;
    draftText?: string;
    account?: string;
    actorFingerprint?: string;
    identityKind?: string;
  }
): string {
  const spec = options?.trustedSpec ?? plugin.dispatchActions?.find((a) => a.actionName === actionName);
  check(
    plugin.enabled && plugin.cli?.command && spec && spec.actionName === actionName,
    "目标 CLI 插件未启用或未声明该外发动作"
  );
  if (options?.params) {
    // Validate required params and template placeholders BEFORE confirmation
    validateAndRenderDispatchArgv(spec, options.params, plugin.settings ?? {}, options.draftText);
  }
  const chatId = typeof options?.params?.chatId === "string" ? options.params.chatId : "";
  return hash(
    "cli-route",
    plugin.id,
    plugin.cli.command,
    spec.actionName,
    spec.argsTemplate,
    spec.receiptPath ?? "",
    options?.account ?? "",
    options?.actorFingerprint ?? "",
    chatId,
    options?.identityKind ?? "",
    options?.params ?? {}
  );
}

export function mcpDispatchRoute(server: McpReadServer, toolName: string): string {
  validateMcp(server);
  verifyMcpToken(server);
  check(
    toolName.trim() &&
      /^[A-Za-z0-9_.:/-]{1,128}$/.test(toolName) &&
      !DANGEROUS_MCP_DISPATCH_TOOLS.test(toolName),
    "该 MCP 工具不允许用于自动外发"
  );
  return hash("mcp-route", server.id, server.transport, server.url ?? server.command ?? "", toolName);
}

const SINGLE_PLACEHOLDER_TOKEN = /^\{\{(?:param\.)?([a-zA-Z0-9_]+)\}\}$/;
const TEMPLATE_PLACEHOLDER = /\{\{(?:setting\.([a-zA-Z0-9_]+)|param\.([a-zA-Z0-9_]+)|([a-zA-Z0-9_]+))\}\}/g;
const MAX_MCP_DISPATCH_RESPONSE_BYTES = 2 * 1024 * 1024;

export function validateAndRenderDispatchArgv(
  spec: PluginDispatchActionSpec,
  params: Record<string, string | number | boolean>,
  settings: Record<string, string>,
  draftText?: string
): string[] {
  const effective: Record<string, string> = {};
  const paramByName = new Map(spec.params.map((p) => [p.name, p]));
  const draftField = spec.draftParam || (paramByName.has("text") ? "text" : undefined);
  for (const p of spec.params) {
    let raw = params[p.name];
    if (raw === undefined && draftField === p.name && draftText !== undefined) {
      raw = draftText;
    }
    if (
      (raw === undefined || raw === "") &&
      !p.required &&
      p.name === "profile" &&
      configuredValue(settings.defaultProfile)
    ) {
      raw = settings.defaultProfile.trim();
    }
    if (raw === undefined || raw === "") {
      ensure(!p.required, `缺少必填参数：${p.label || p.name}`);
      continue;
    }
    if (p.type === "number") {
      ensure(typeof raw === "number" && Number.isFinite(raw), `参数 ${p.name} 必须是有效数字`);
      effective[p.name] = String(raw);
    } else if (p.type === "boolean") {
      ensure(typeof raw === "boolean", `参数 ${p.name} 必须是布尔值`);
      effective[p.name] = raw ? "true" : "false";
    } else {
      ensure(typeof raw === "string" && !raw.includes("\0"), `参数 ${p.name} 必须是合法字符串`);
      if (p.maxLength != null) ensure(raw.length <= p.maxLength, `参数 ${p.name} 超出长度限制`);
      if (p.pattern) {
        ensure(!raw.startsWith("-"), `参数 ${p.name} 不能以 '-' 开头`);
        const re = new RegExp(p.pattern);
        ensure(re.test(raw), `参数 ${p.name} 格式不符合插件声明`);
      }
      effective[p.name] = raw;
    }
  }
  const argv: string[] = [];
  for (let i = 0; i < spec.argsTemplate.length; i += 1) {
    const token = spec.argsTemplate[i];
    if (token.startsWith("-") && !token.includes("=") && i + 1 < spec.argsTemplate.length) {
      const nextMatch = SINGLE_PLACEHOLDER_TOKEN.exec(spec.argsTemplate[i + 1]);
      if (nextMatch) {
        const keyName = nextMatch[1];
        const pSpec = paramByName.get(keyName);
        const resolvedVal = effective[keyName] ?? (keyName === "draft" ? draftText : undefined);
        if (pSpec && !pSpec.required && (resolvedVal === undefined || resolvedVal === "")) {
          i += 1;
          continue;
        }
        // Prevent Markdown bullets or free text starting with '-' from being parsed as CLI options.
        if (typeof resolvedVal === "string" && resolvedVal.startsWith("-") && token.startsWith("--")) {
          ensure(!resolvedVal.includes("\0"), "插件执行参数包含非法空字符");
          argv.push(`${token}=${resolvedVal}`);
          i += 1;
          continue;
        }
      }
    }
    const strippedTemplate = token.replace(TEMPLATE_PLACEHOLDER, "");
    ensure(
      !strippedTemplate.includes("{{") && !strippedTemplate.includes("}}"),
      "插件执行模板存在未解析的占位符"
    );
    const rendered = token.replace(
      TEMPLATE_PLACEHOLDER,
      (_, settingKey?: string, paramKey?: string, bareKey?: string) => {
        if (settingKey) {
          const val = settings[settingKey];
          ensure(configuredValue(val), `插件设置项 ${settingKey} 未配置`);
          return val;
        }
        const k = (paramKey ?? bareKey)!;
        const val = effective[k] ?? (k === "draft" ? draftText : undefined);
        ensure(val !== undefined, `插件执行参数 ${k} 未提供`);
        return val;
      }
    );
    ensure(!rendered.includes("\0"), "插件执行参数包含非法空字符");
    argv.push(rendered);
  }
  ensure(argv.length > 0, "插件执行参数为空");
  return argv;
}

/**
 * Approval-gated outbound execution for any CLI plugin declaring `dispatchActions`
 * (e.g., DingTalk `dws`, Feishu, WeCom).
 * Strictly enforces:
 * - Enabled plugin + declared `dispatchActions` schema validation
 * - Safe binary resolution (`shell: false`, zero shell interpolation)
 * - Explicit `await permit()` gate right before spawning
 * - Deterministic receipt verification from `spec.receiptPath`
 */
export async function submitCliPluginDispatch(
  req: CliDispatchRequest,
  permit: SubmitGate,
  signal: AbortSignal
): Promise<Outcome> {
  signal.throwIfAborted();
  check(req.plugin.enabled && req.plugin.cli?.command, "目标 CLI 插件未启用或未配置可执行程序");
  const spec = req.trustedSpec ?? req.plugin.dispatchActions?.find((a) => a.actionName === req.actionName);
  check(
    spec && spec.actionName === req.actionName,
    `插件「${req.plugin.name}」未声明名为「${req.actionName}」的外发动作`
  );
  const settings = req.plugin.settings ?? {};
  const argv = validateAndRenderDispatchArgv(spec, req.params, settings, req.draftText);

  const dirs = managedConnectorSearchDirs(req.dataDir).filter(
    (dir) => basename(dir) === "plugin-cli-runtime" || "veloom.connector." + basename(dir) === req.plugin.id
  );
  const effectiveCmd = await resolveTrustedCliCommandOverride(
    settings.cliCommand,
    req.plugin.cli.command,
    req.dataDir,
    dirs
  );
  const proc = await program(
    effectiveCmd,
    [],
    safeConnectorCustomEnv(req.customVars, effectiveCmd, req.plugin.cli.allowedEnvPrefixes),
    dirs,
    { keychainFallbackEnv: req.plugin.cli.keychainFallbackEnv }
  );

  let dispatched = false;
  const session = new Session(signal, undefined, false);
  try {
    if (req.plugin.cli.authProbe?.authenticatedPath && req.plugin.cli.authProbe.statusArgs?.length) {
      const requestedProfile =
        typeof req.params.profile === "string" && req.params.profile.trim()
          ? req.params.profile.trim()
          : undefined;
      const actor = await verifyCliDispatchIdentity({
        commandBase: basename(req.plugin.cli.command),
        proc,
        probe: req.plugin.cli.authProbe,
        settings,
        profile: requestedProfile,
        session,
      });
      if (req.expectedAccount) {
        ensure(actor.account === req.expectedAccount, "插件当前登录账号与审阅授权账号不符");
      }
      if (req.expectedFingerprint) {
        ensure(actor.fingerprint === req.expectedFingerprint, "插件账号指纹已变化，已停止外发");
      }
    }
    await permit();
    signal.throwIfAborted();
    dispatched = true;
    const raw = await cliOutput(session, proc, argv);
    const parsed = json(raw);
    const data = payload(parsed);
    let receiptId: string;
    if (spec.receiptPath?.trim()) {
      let receiptVal: unknown;
      for (const candidate of spec.receiptPath.split("|")) {
        const trimmed = candidate.trim();
        if (!trimmed) continue;
        receiptVal = pathValue(data, trimmed) ?? pathValue(parsed, trimmed);
        if (receiptVal !== undefined && receiptVal !== null && String(receiptVal).trim()) break;
      }
      if (receiptVal === undefined || receiptVal === null || !String(receiptVal).trim()) {
        receiptVal = field(data, spec.receiptPath) || field(parsed, spec.receiptPath);
      }
      receiptId = receiptVal !== undefined && receiptVal !== null ? String(receiptVal).trim() : "";
      ensure(receiptId.length > 0 && !SHELL_CONTROL_CHARS.test(receiptId), "插件未返回声明的外发回执字段");
    } else {
      receiptId = hash("cli-raw", raw).slice(0, 24);
    }
    return {
      status: "accepted",
      result: hash("cli-dispatch", req.plugin.id, spec.actionName, receiptId, req.draftText ?? ""),
    };
  } catch (err) {
    if (signal.aborted && !dispatched) throw err;
    return { status: dispatched ? "unknown" : "rejected" };
  } finally {
    session.close();
  }
}

function makeBoundedOriginPinnedFetch(
  baseFetch: typeof fetch,
  expectedOrigin: string,
  sse: boolean
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    ensure(new URL(reqUrl).origin === expectedOrigin, "MCP 外发请求越出已授权源站");
    const res = await baseFetch(input, { ...init, credentials: "omit", redirect: "error" });
    if (res.url) {
      ensure(new URL(res.url).origin === expectedOrigin, "MCP 外发响应越出已授权源站");
    }
    if (!sse) {
      const lenHeader = Number(res.headers.get("content-length") ?? "0");
      ensure(
        !Number.isFinite(lenHeader) || lenHeader <= MAX_MCP_DISPATCH_RESPONSE_BYTES,
        "MCP 外发响应超出安全体积上限"
      );
    }
    return res;
  }) as typeof fetch;
}

/**
 * Approval-gated outbound execution for an enabled, authorized MCP write tool.
 * Strictly blocks arbitrary shell/eval tools and calls `await permit()` immediately
 * prior to `client.callTool(...)`.
 */
export async function submitMcpPluginDispatch(
  req: McpDispatchRequest,
  permit: SubmitGate,
  signal: AbortSignal
): Promise<Outcome> {
  signal.throwIfAborted();
  mcpDispatchRoute(req.server, req.toolName);

  const session = new Session(signal, undefined, false);
  let dispatched = false;
  let client: Client | undefined;
  try {
    const buildTransport = async (forceSse: boolean): Promise<Transport> => {
      if (req.server.transport === "stdio") {
        const proc = await program(req.server.command!, req.server.args, req.server.env, [], {
          allowPackageRunners: true,
        });
        return stdio(session, proc);
      }
      const url = new URL(req.server.url!);
      const sse = forceSse || resolvedMcpHttpMode(req.server) === "sse";
      const rawFetch = process.versions.electron ? (await import("./MainRuntime.js")).electronFetch : fetch;
      const fetchImpl = makeBoundedOriginPinnedFetch(rawFetch as typeof fetch, url.origin, sse);
      const requestInit: RequestInit = {
        headers: req.server.headers,
        credentials: "omit",
        redirect: "error",
      };
      return sse
        ? new SSEClientTransport(url, { fetch: fetchImpl as never, requestInit })
        : new StreamableHTTPClientTransport(url, {
            fetch: fetchImpl as never,
            requestInit,
            reconnectionOptions: {
              maxRetries: 0,
              initialReconnectionDelay: 1000,
              maxReconnectionDelay: 1000,
              reconnectionDelayGrowFactor: 1,
            },
          });
    };

    const connectWithMode = async (forceSse: boolean) => {
      const c = new Client({ name: "veloom-delivery-dispatch", version: "1.0.0" }, { capabilities: {} });
      const t = await buildTransport(forceSse);
      session.onClose(() => {
        void c.close().catch(() => {});
      });
      await session.call((s) => c.connect(t, { signal: s }));
      return c;
    };

    const allowFallback = req.server.transport === "http" && resolvedMcpHttpMode(req.server) !== "sse";
    try {
      client = await connectWithMode(false);
    } catch (err) {
      if (
        !allowFallback ||
        (err instanceof ConnectorIssue && includesAnyTerm(err.message, ["未授权", "凭据", "取消", "超时"]))
      )
        throw err;
      client = await connectWithMode(true);
    }

    const listed = await session.call((s) => client!.listTools(undefined, { signal: s }));
    const tool = listed.tools.find((t) => t.name === req.toolName);
    ensure(tool, `MCP 服务中未找到工具「${req.toolName}」`);

    await permit();
    signal.throwIfAborted();
    dispatched = true;

    const reply = await session.call((s) =>
      client!.callTool({ name: req.toolName, arguments: req.arguments }, undefined, { signal: s })
    );
    ensure(!reply.isError, "MCP 外发工具返回执行错误");
    const proofPayload = reply.structuredContent ?? reply.content ?? {};
    return {
      status: "accepted",
      result: hash("mcp-dispatch", req.server.id, req.toolName, proofPayload),
    };
  } catch (err) {
    if (signal.aborted && !dispatched) throw err;
    return { status: dispatched ? "unknown" : "rejected" };
  } finally {
    session.close();
  }
}
