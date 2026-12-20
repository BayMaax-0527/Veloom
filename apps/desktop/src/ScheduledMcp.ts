import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ExternalMcpBridge } from "../../../packages/acp-gateway/src/Index.js";
import type { McpServerConfig } from "../../../packages/shared/src/Types.js";
import { bindChartWorkspace, type ChartWorkspace } from "./ChartWorkspace.js";
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";

type Authorization = (request: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
type InteractiveTurn = { signal: AbortSignal; authorize: Authorization };

export function openScheduledMcp(
  configs: McpServerConfig[],
  relayScript: string,
  signal: AbortSignal,
  authorize: Authorization,
  mcpFetch?: typeof fetch,
  workspace?: ChartWorkspace
) {
  return openDesktopMcp(configs, relayScript, signal, { scheduled: true, authorize }, mcpFetch, workspace);
}

/** The ACP host receives only the local stdio endpoint. All upstream requests stay in the desktop. */
export async function openDesktopMcp(
  configs: McpServerConfig[],
  relayScript: string,
  signal: AbortSignal,
  policy:
    | { scheduled: true; authorize: Authorization }
    | { scheduled: false; currentTurn: () => InteractiveTurn | undefined; startup?: AbortSignal },
  mcpFetch?: typeof fetch,
  workspace?: ChartWorkspace
) {
  const upstream = new ExternalMcpBridge(mcpFetch);
  const server = new Server({ name: "veloom-connectors", version: "1" }, { capabilities: { tools: {} } });
  const disconnected = new AbortController();
  let closed = false;
  let directory: string | undefined;
  let peer: Socket | undefined;
  const listener = createServer((socket) => {
    if (peer || signal.aborted) {
      socket.destroy();
      return;
    }
    peer = socket;
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      disconnected.abort();
      void server.close().catch(() => {});
    });
    void server.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });
  async function close() {
    closed = true;
    disconnected.abort();
    peer?.destroy();
    if (listener.listening) await new Promise<void>((done) => listener.close(() => done()));
    try {
      await server.close();
    } finally {
      await upstream.dispose();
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
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { ...tool.inputSchema, type: "object" as const },
        annotations: { readOnlyHint: Boolean(upstream.describeTool(tool.name)?.readTrustKey) },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      // Resolve on every request. Loomi reuses a session across distinct foreground turns.
      const turn = policy.scheduled ? { signal, authorize: policy.authorize } : policy.currentTurn();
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
      return {
        content: [
          { type: "text", text: result.outputText },
          ...(result.images ?? []).map((image) => ({
            type: "image" as const,
            mimeType: image.mimeType,
            data: image.dataBase64,
          })),
        ],
        isError: result.isError,
      };
    });
    // mkdtemp creates a private 0700 directory for this run's single client.
    if (process.platform !== "win32") directory = await mkdtemp(join(tmpdir(), "vl-mcp-"));
    const endpoint = directory ? join(directory, "mcp.sock") : "\\\\.\\pipe\\veloom-" + randomUUID();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(endpoint, () => {
        listener.off("error", reject);
        resolve();
      });
    });
    signal.throwIfAborted();
    return {
      toolNames: tools.map((tool) => tool.name),
      definition: {
        name: `veloom-${randomUUID().slice(0, 12)}`,
        command: process.execPath,
        args: [relayScript, endpoint],
        env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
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
