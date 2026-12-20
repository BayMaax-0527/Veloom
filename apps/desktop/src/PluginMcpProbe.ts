import { testMcpConnection } from "../../../packages/acp-gateway/src/McpBridge.js";
import { mcpProbeSummary, type McpServerConfig, type PluginAuthProbeResult } from "@veloom/shared/Types.js";
import { isPreviousInstall, stdioInstallId } from "../../../packages/config-store/src/McpPackageDefaults.js";
import { formatRuntimePrerequisiteGuidance } from "./PluginRuntimePrerequisites.js";
import { findMissingStdioEnvKeys } from "./PluginOAuth.js";

// This package serves tools/list before its engine starts. Its pinned health tool only reads /healthz.
// Never probe by a tool name alone or run a business operation to test a registration.
export function probeInstalledMcp(server: McpServerConfig, send: typeof fetch) {
  const args = server.args ?? [];
  const isLelu =
    server.source === "user" &&
    server.transport === "stdio" &&
    server.command === "npx" &&
    JSON.stringify(args) === JSON.stringify(["-y", "lelu-mcp@0.1.9", "start"]) &&
    (server.id === stdioInstallId("npx", args) ||
      isPreviousInstall(server.id, { kind: "mcp_stdio", command: "npx", args }));
  if (!isLelu) return testMcpConnection(server, send);
  return testMcpConnection(server, send, async (client, signal) => {
    const result = await client.callTool({ name: "lelu_health", arguments: {} }, undefined, { signal });
    if (result.isError || !Array.isArray(result.content)) return false;
    const response = result.content.find((c) => c.type === "text");
    return typeof response?.text === "string" && JSON.parse(response.text)?.healthy === true;
  });
}
export async function probeLocalMcp(
  pluginKey: string,
  target: McpServerConfig,
  send: typeof fetch
): Promise<PluginAuthProbeResult> {
  const missingConfigKeys = findMissingStdioEnvKeys(target.env);
  if (missingConfigKeys.length)
    return {
      pluginKey,
      state: "needs_config",
      missingConfigKeys,
      detail: "请先在「配置」中填写必填环境变量：" + missingConfigKeys.join("、"),
    };
  const tested = await probeInstalledMcp(target, send);
  if (tested.ok && tested.tools.length) return { pluginKey, state: "ready", detail: mcpProbeSummary(tested) };
  return {
    pluginKey,
    state: "needs_config",
    detail:
      formatRuntimePrerequisiteGuidance(target.command, tested.error) ??
      tested.error ??
      "本机 MCP 启动失败，请检查命令或环境变量",
  };
}
