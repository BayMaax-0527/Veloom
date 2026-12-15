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
import { callExternalTool, type ToolPermission } from "./ExternalToolPermissions.js";

/** ACP engines use stdio. Keep the upstream clients and the per-call approval in the desktop process. */
export async function openScheduledMcp(
  configs: McpServerConfig[],
  relayScript: string,
  signal: AbortSignal,
  authorize: (request: ToolPermission, signal?: AbortSignal) => Promise<boolean>,
  mcpFetch?: typeof fetch
) {
  const upstream = new ExternalMcpBridge(mcpFetch);
  const server = new Server({ name: "veloom-connectors", version: "1" }, { capabilities: { tools: {} } });
  const disconnected = new AbortController();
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
    const { tools, warnings } = await upstream.connectServers(configs, 10_000, signal);
    signal.throwIfAborted();
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { ...tool.inputSchema, type: "object" as const },
        annotations: { readOnlyHint: Boolean(upstream.describeTool(tool.name)?.readTrustKey) },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const result = await callExternalTool(upstream, request.params.name, request.params.arguments ?? {}, {
        scheduled: true,
        authorize,
        signal: AbortSignal.any([signal, disconnected.signal, extra.signal]),
      });
      return { content: [{ type: "text", text: result.outputText }], isError: result.isError };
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
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
