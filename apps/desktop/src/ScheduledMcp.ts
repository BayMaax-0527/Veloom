import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ExternalMcpBridge } from "@veloom/acp-gateway";
import type { McpServerConfig } from "@veloom/shared";
import { bindChartWorkspace, type ChartWorkspace } from "./ChartWorkspace.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";
import { disposeSessionMcpPool, SessionMcpBridgeAdapter } from "./SessionMcpPool.js";

const RELAY_AUTH_PREFIX = "VELOOM_MCP_AUTH ";
const MAX_RELAY_AUTH_LINE_BYTES = 256;
const RELAY_AUTH_TIMEOUT_MS = 5_000;

function authTokenMatches(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

type Authorization = (request: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
export interface DesktopMcpTurnPrivacyHooks {
  blockRawCloudImages?: () => boolean;
  maskToolOutput?: (text: string) => Promise<string> | string;
}
type InteractiveTurn = { signal: AbortSignal; authorize: Authorization } & DesktopMcpTurnPrivacyHooks;

export function openScheduledMcp(
  configs: McpServerConfig[],
  relayScript: string,
  signal: AbortSignal,
  authorize: Authorization,
  mcpFetch?: typeof fetch,
  workspace?: ChartWorkspace,
  privacyHooks?: DesktopMcpTurnPrivacyHooks
) {
  return openDesktopMcp(
    configs,
    relayScript,
    signal,
    { scheduled: true, authorize, ...privacyHooks },
    mcpFetch,
    workspace
  );
}

/** The ACP host receives only the local stdio endpoint. All upstream requests stay in the desktop. */
export async function openDesktopMcp(
  configs: McpServerConfig[],
  relayScript: string,
  signal: AbortSignal,
  policy:
    | ({ scheduled: true; authorize: Authorization } & DesktopMcpTurnPrivacyHooks)
    | { scheduled: false; currentTurn: () => InteractiveTurn | undefined; startup?: AbortSignal },
  mcpFetch?: typeof fetch,
  workspace?: ChartWorkspace,
  options?: { sessionKey?: string; dataDir?: string | null }
) {
  const relaySessionKey = !policy.scheduled
    ? options?.sessionKey?.trim() || `acp-relay:${randomUUID()}`
    : undefined;
  const upstream = policy.scheduled
    ? new ExternalMcpBridge(mcpFetch)
    : new SessionMcpBridgeAdapter({
        sessionKey: relaySessionKey,
        fetchImpl: mcpFetch,
        scheduled: false,
        dataDir: workspace?.dataDir ?? options?.dataDir ?? null,
      });
  const server = new Server({ name: "veloom-connectors", version: "1" }, { capabilities: { tools: {} } });
  const disconnected = new AbortController();
  const relayToken = randomBytes(32).toString("hex");
  let closed = false;
  let directory: string | undefined;
  let peer: Socket | undefined;
  const pendingSockets = new Set<Socket>();
  const listener = createServer((socket) => {
    if (peer || signal.aborted || closed) {
      socket.destroy();
      return;
    }
    pendingSockets.add(socket);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const rejectSocket = () => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      pendingSockets.delete(socket);
      socket.off("data", onHandshakeData);
      socket.destroy();
    };

    const authTimer = setTimeout(rejectSocket, RELAY_AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const onHandshakeData = (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      totalBytes += buf.byteLength;
      const combined = Buffer.concat(chunks);
      const nlIdx = combined.indexOf(0x0a);
      if (nlIdx < 0) {
        if (totalBytes > MAX_RELAY_AUTH_LINE_BYTES) rejectSocket();
        return;
      }
      if (nlIdx > MAX_RELAY_AUTH_LINE_BYTES) {
        rejectSocket();
        return;
      }
      const line = combined.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "");
      if (
        !line.startsWith(RELAY_AUTH_PREFIX) ||
        !authTokenMatches(relayToken, line.slice(RELAY_AUTH_PREFIX.length)) ||
        peer ||
        signal.aborted ||
        closed
      ) {
        rejectSocket();
        return;
      }

      settled = true;
      clearTimeout(authTimer);
      pendingSockets.delete(socket);
      socket.off("data", onHandshakeData);
      socket.off("error", rejectSocket);
      socket.off("close", rejectSocket);
      socket.on("error", () => socket.destroy());
      peer = socket;

      const inbound = new PassThrough();
      const remainder = combined.subarray(nlIdx + 1);
      if (remainder.byteLength > 0) {
        inbound.write(remainder);
      }
      socket.pipe(inbound);
      socket.once("close", () => {
        inbound.end();
        disconnected.abort();
        void server.close().catch(() => {});
      });
      void server.connect(new StdioServerTransport(inbound, socket)).catch(() => socket.destroy());
    };

    socket.on("error", rejectSocket);
    socket.once("close", rejectSocket);
    socket.on("data", onHandshakeData);
  });
  async function close() {
    closed = true;
    disconnected.abort();
    for (const pending of pendingSockets) pending.destroy();
    pendingSockets.clear();
    peer?.destroy();
    if (listener.listening) await new Promise<void>((done) => listener.close(() => done()));
    try {
      await server.close();
    } finally {
      await upstream.dispose();
      if (relaySessionKey) await disposeSessionMcpPool(relaySessionKey);
      if (directory) await rm(directory, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
    }
  }
  try {
    const start = !policy.scheduled && policy.startup ? AbortSignal.any([signal, policy.startup]) : signal;
    const { tools, warnings } = await upstream.connectServers(
      bindChartWorkspace(configs, workspace),
      10_000,
      start
    );
    start.throwIfAborted();
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((tool) => {
        const desc = upstream.describeTool(tool.name);
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: { ...tool.inputSchema, type: "object" as const },
          annotations: {
            readOnlyHint: Boolean(
              desc?.readTrustKey || (desc?.readOnlyHint === true && desc?.destructiveHint !== true)
            ),
          },
        };
      }),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      // Resolve on every request. Loomi reuses a session across distinct foreground turns.
      const turn = policy.scheduled
        ? {
            signal,
            authorize: policy.authorize,
            blockRawCloudImages: policy.blockRawCloudImages,
            maskToolOutput: policy.maskToolOutput,
          }
        : policy.currentTurn();
      if (!turn) return { content: [{ type: "text", text: "当前对话未授权此操作" }], isError: true };
      const callSignal = AbortSignal.any([signal, turn.signal, disconnected.signal, extra.signal]);
      const result = await callExternalTool(upstream, request.params.name, request.params.arguments ?? {}, {
        scheduled: policy.scheduled,
        workspace,
        authorize: turn.authorize,
        signal: callSignal,
      }).catch((error) => {
        if (!callSignal.aborted) throw error;
        return { outputText: "外部操作已取消", isError: true, images: [] };
      });
      const maskedText = turn.maskToolOutput
        ? await turn.maskToolOutput(result.outputText ?? "")
        : result.outputText;
      const rawImages = result.images ?? [];
      if (rawImages.length > 0 && turn.blockRawCloudImages?.()) {
        const notice = `[隐私保护：已拦截 ${rawImages.length} 张外部 MCP 返回的未脱敏原图发往云端模型]`;
        return {
          content: [{ type: "text", text: [maskedText, notice].filter(Boolean).join("\n\n") }],
          isError: result.isError,
        };
      }
      return {
        content: [
          { type: "text", text: maskedText },
          ...rawImages.map((image) => ({
            type: "image" as const,
            mimeType: image.mimeType,
            data: image.dataBase64,
          })),
        ],
        isError: result.isError,
      };
    });
    // mkdtemp creates a private 0700 directory for this run's single authenticated client.
    if (process.platform !== "win32") {
      directory = await mkdtemp(join(tmpdir(), "vl-mcp-"));
      await chmod(directory, 0o700);
    }
    const endpoint = directory ? join(directory, "mcp.sock") : "\\\\.\\pipe\\veloom-" + randomUUID();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(endpoint, () => {
        listener.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(endpoint, 0o600).catch(() => {});
    }
    signal.throwIfAborted();
    return {
      toolNames: tools.map((tool) => tool.name),
      endpoint,
      definition: {
        name: `veloom-${randomUUID().slice(0, 12)}`,
        command: process.execPath,
        args: [relayScript, endpoint],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "VELOOM_MCP_RELAY_TOKEN", value: relayToken },
        ],
      },
      warnings,
      isAlive: () => !closed && !signal.aborted && !disconnected.signal.aborted && listener.listening,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
