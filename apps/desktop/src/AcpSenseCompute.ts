import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  AcpGatewaySession,
  extractApiProfileId,
  isApiProviderId,
} from "../../../packages/acp-gateway/src/Index.js";
import type { ProviderId } from "../../../packages/shared/src/Types.js";
import { createDirectApiSenseCompute, type AgenticSenseCompute } from "./AgenticReadOnlySensor.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { electronFetch, engineSpawnEnv, type MainRuntime } from "./MainRuntime.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";

/**
 * Official ACP CLI implementation of `AgenticSenseCompute`.
 * Bridges ONLY the pre-filtered read-only tools + `loom_emit_sense_slice` over a private
 * 0700 Unix-socket / named-pipe MCP relay and denies every non-sense tool call via `relayGuard`.
 */
export function createAcpSenseCompute(options: {
  providerId: Exclude<ProviderId, `api:${string}`>;
  command: string;
  args: string[];
  projectRoot: string;
  relayScript: string;
  modelId?: string | null;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}): AgenticSenseCompute {
  return {
    run: async (req) => {
      options.signal?.throwIfAborted();
      const serverName = `veloom-sense-${randomUUID().slice(0, 8)}`;
      const allowedNames = req.tools.map((t) => t.name);
      const allowedSet = new Set(allowedNames);
      const relayGuard = createScheduledAcpRelayGuard(options.providerId);

      const server = new Server({ name: serverName, version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: { ...t.inputSchema, type: "object" as const },
          annotations: { readOnlyHint: t.name !== "loom_emit_sense_slice" },
        })),
      }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const name = request.params.name;
        if (!allowedSet.has(name)) {
          return { content: [{ type: "text", text: `工具 ${name} 不在只读巡检允许列表中` }], isError: true };
        }
        const args =
          request.params.arguments && typeof request.params.arguments === "object"
            ? (request.params.arguments as Record<string, unknown>)
            : {};
        const out = await req.executeTool(name, args);
        return { content: [{ type: "text", text: out.outputText }], isError: out.isError };
      });

      let directory: string | undefined;
      let peer: Socket | undefined;
      const listener = createServer((socket) => {
        if (peer || options.signal?.aborted) {
          socket.destroy();
          return;
        }
        peer = socket;
        socket.on("error", () => socket.destroy());
        socket.once("close", () => void server.close().catch(() => {}));
        void server.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
      });

      const closeRelay = async () => {
        peer?.destroy();
        if (listener.listening) await new Promise<void>((done) => listener.close(() => done()));
        try {
          await server.close();
        } finally {
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      };

      let client: AcpGatewaySession | null = null;
      let cancelTimeout: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (!client) return;
        if (!client.sessionId) {
          void client.close();
          return;
        }
        void client.cancel().catch(() => client?.close());
        cancelTimeout = setTimeout(() => void client?.close(), 250);
      };
      options.signal?.addEventListener("abort", stop, { once: true });

      try {
        if (process.platform !== "win32") directory = await mkdtemp(join(tmpdir(), "vl-sense-"));
        const endpoint = directory ? join(directory, "sense.sock") : `\\\\.\\pipe\\veloom-sense-${randomUUID()}`;
        await new Promise<void>((resolve, reject) => {
          listener.once("error", reject);
          listener.listen(endpoint, () => {
            listener.off("error", reject);
            resolve();
          });
        });
        options.signal?.throwIfAborted();

        const mcpServer: acp.McpServer = {
          name: serverName,
          command: process.execPath,
          args: [options.relayScript, endpoint],
          env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
        };

        client = new AcpGatewaySession({
          command: options.command,
          args: options.args,
          cwd: options.projectRoot,
          env: options.env,
          onEvent: (_ev, update) => {
            if (update) relayGuard.observe(update);
          },
          onPermission: async (request) => {
            if (options.signal?.aborted) return { outcome: { outcome: "cancelled" } };
            const guarded = relayGuard.permission(request);
            if (guarded) return guarded;
            const rawInput = request.toolCall.rawInput as { server?: string; tool?: string; name?: string } | undefined;
            const titleStr = (request.toolCall.title ?? "").trim();
            const rawToolName =
              typeof rawInput?.tool === "string"
                ? rawInput.tool
                : typeof rawInput?.name === "string"
                  ? rawInput.name
                  : "";
            const extractedFromTitle = titleStr.startsWith(`mcp__${serverName}__`)
              ? titleStr.slice(`mcp__${serverName}__`.length)
              : titleStr.startsWith(`${serverName}/`)
                ? titleStr.slice(`${serverName}/`.length)
                : titleStr;
            const isCodexScopedMatch = rawInput?.server === serverName && Boolean(rawToolName) && allowedSet.has(rawToolName);
            const isGenericScopedMatch =
              !rawInput?.server &&
              ((Boolean(rawToolName) && allowedSet.has(rawToolName)) ||
                (Boolean(extractedFromTitle) && allowedSet.has(extractedFromTitle)));
            if (isCodexScopedMatch || isGenericScopedMatch) {
              const allow = request.options.find((o) => o.kind === "allow_once");
              if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
            }
            return { outcome: { outcome: "cancelled" } };
          },
        });

        await client.connect();
        options.signal?.throwIfAborted();
        const created = await client.createSession({
          cwd: options.projectRoot,
          mcpServers: [mcpServer],
        });
        if (created.sessionId) relayGuard.bind(created.sessionId, serverName, allowedNames);
        options.signal?.throwIfAborted();
        await client.applySessionPreferences({ providerId: options.providerId, modelId: options.modelId }, created.configOptions);
        options.signal?.throwIfAborted();
        const promptRes = await client.prompt([{ type: "text", text: `${req.systemPrompt}\n\n${req.userPrompt}` }], options.signal);
        options.signal?.throwIfAborted();
        if (promptRes?.stopReason === "cancelled") {
          throw new Error("只读巡检已中止");
        }
      } finally {
        options.signal?.removeEventListener("abort", stop);
        clearTimeout(cancelTimeout);
        await client?.close().catch(() => {});
        await closeRelay().catch(() => {});
      }
    },
  };
}

/**
 * Unified factory providing `AgenticSenseCompute` for BOTH Direct API (`api:*`) and
 * official ACP CLI engines (Antigravity / Codex / Claude / Gemini).
 */
export async function buildSenseComputeForProvider(
  rt: MainRuntime,
  params: {
    providerId: ProviderId;
    modelId?: string | null;
    projectRoot: string;
    signal?: AbortSignal;
  }
): Promise<AgenticSenseCompute | null> {
  if (isApiProviderId(params.providerId)) {
    const profileId = extractApiProfileId(params.providerId);
    const profile = (await rt.configStore.listApiProfiles()).find((p) => p.id === profileId && p.enabled);
    if (!profile) return null;
    return createDirectApiSenseCompute({
      profile,
      modelId: params.modelId,
      fetchImpl: electronFetch,
      signal: params.signal,
    });
  }
  const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
  const provider = providers.find((p) => p.id === params.providerId && p.cliInstalled && p.launchCommand);
  if (!provider || !provider.launchCommand) return null;
  return createAcpSenseCompute({
    providerId: params.providerId,
    command: provider.launchCommand,
    args: provider.launchArgs ?? [],
    projectRoot: params.projectRoot,
    relayScript: join(dirname(rt.workspaceMcpScript), "relay.js"),
    modelId: params.modelId,
    env: await engineSpawnEnv(rt, provider),
    signal: params.signal,
  });
}
