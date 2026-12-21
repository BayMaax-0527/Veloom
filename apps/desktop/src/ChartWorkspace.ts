import { basename } from "node:path";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { VELOOM_CHARTS_PLUGIN_ID, type McpServerConfig } from "@veloom/shared/Types.js";

export interface ChartWorkspace {
  root: string;
  writable: boolean;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  getProtectedFilePatterns?: () => Promise<string[] | undefined>;
  onWrite?: (path: string) => void;
}

const chartServerId = `plugin:${VELOOM_CHARTS_PLUGIN_ID}:charts`;

// Scope this per connection. Never persist a workspace path or pass it to unrelated plugins.
export function bindChartWorkspace(servers: McpServerConfig[], workspace?: ChartWorkspace) {
  return servers.map((server) =>
    server.source === "plugin" && server.id === chartServerId && server.transport === "stdio"
      ? { ...server, env: { ...server.env, VELOOM_PROJECT_ROOT: workspace?.root ?? "" } }
      : server
  );
}

export async function checkChartFiles(
  serverId: string,
  tool: string,
  args: Record<string, unknown>,
  workspace?: ChartWorkspace
): Promise<{ savePath?: string }> {
  if (serverId !== chartServerId || tool !== "veloom_chart_render") return {};
  const patterns = workspace?.getProtectedFilePatterns
    ? await workspace.getProtectedFilePatterns()
    : workspace?.protectedFilePatterns;
  let savePath: string | undefined;
  for (const key of ["sourceFile", "saveAs"] as const) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim()) continue;
    if (!workspace?.root?.trim()) throw new Error("图表未绑定工作空间");
    const write = key === "saveAs";
    if (write && !workspace.writable) throw new Error("当前任务未获项目写入权限");
    const file = value.trim();
    if (file.endsWith("/") || file.endsWith("\\")) {
      throw new Error("图表文件路径无效");
    }
    const target = write && !file.toLowerCase().endsWith(".vchart") ? `${file}.vchart` : file;
    if (write) {
      const base = basename(target);
      if (!base || base === ".vchart" || base === "." || base === "..") {
        throw new Error("图表保存文件名无效");
      }
    }
    const safe = await resolveProjectPath(workspace.root, target, write);
    const guard = isBlockedSensitiveHostPath({
      realTargetPath: safe,
      dataDir: workspace.dataDir,
      allowedDataSubdirs: [workspace.root],
      protectedFilePatterns: patterns,
    });
    if (guard.blocked) throw new Error(guard.reason);
    if (write) savePath = safe;
  }
  return { savePath };
}
