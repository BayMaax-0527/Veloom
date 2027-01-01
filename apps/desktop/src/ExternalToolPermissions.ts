import type { ApiToolExecResult, ExternalMcpBridge } from "@veloom/acp-gateway";
import { sanitizeApprovalText, sanitizeJsonForApprovalDisplay } from "./ApprovalTextSanitizer.js";
import { type ChartWorkspace, checkChartFiles } from "./ChartWorkspace.js";

export interface ToolPermission {
  kind: string;
  title: string;
  summary: string;
  permKey: string;
  file?: { path: string; create: boolean };
  grantTask?: () => void;
  searchQuery?: string;
  page?: string;
  rememberKey?: string;
  isReadOnly?: boolean;
  onceOnly?: boolean;
  /** Allows session-level remembering even for kind="execute" (e.g. Tier 1 browser bridge grant). */
  allowSessionRemember?: boolean;
  /** Forces live interactive confirmation even in elevated ("full"/"assist") presets (e.g. Tier 2 high-risk browser actions or package installs). */
  requireLiveConfirm?: boolean;
  readTrustKey?: string;
  cua?: {
    targetApp?: string;
    highRisk?: boolean;
  };
}

interface ScheduledReadGrants {
  hasScheduledReadGrant(taskId: string, toolKey: string): boolean;
  grantScheduledRead(taskId: string, toolKey: string): void;
}

export async function approveScheduledExternal(
  grants: ScheduledReadGrants,
  taskId: string,
  request: ToolPermission,
  signal: AbortSignal,
  ask: () => Promise<"deny" | "once" | "trust">
): Promise<boolean> {
  if (signal.aborted) return false;
  const key = request.readTrustKey;
  if (key && grants.hasScheduledReadGrant(taskId, key)) return true;
  const choice = await ask();
  if (signal.aborted) return false;
  if (choice === "once") return true;
  if (choice !== "trust" || !key) return false;
  grants.grantScheduledRead(taskId, key);
  return true;
}

export async function callExternalTool(
  bridge: Pick<ExternalMcpBridge, "describeTool" | "callTool">,
  name: string,
  args: Record<string, unknown>,
  options: {
    scheduled: boolean;
    managedComputerUse?: boolean;
    workspace?: ChartWorkspace;
    authorize?: (request: ToolPermission, signal?: AbortSignal) => Promise<boolean>;
    signal?: AbortSignal;
  }
): Promise<ApiToolExecResult> {
  const route = bridge.describeTool(name);
  if (!route) return { outputText: "外部工具不可用", isError: true };
  options.signal?.throwIfAborted();
  // The reviewed arguments are also the arguments dispatched after approval.
  const payload = structuredClone(args);
  // Fail fast on illegal workspace paths or disallowed writes before prompting the user.
  try {
    await checkChartFiles(route.serverId, route.originalToolName, payload, options.workspace);
  } catch (error) {
    return { outputText: error instanceof Error ? error.message : String(error), isError: true };
  }
  options.signal?.throwIfAborted();
  // Veloom's managed Computer Use proxy enforces un-bypassable protocol-level MCP elicitation
  // approval (per-app + self-block + high-risk guard + ActiveTaintRegistry taint gate + Kill Switch)
  // inside ComputerUseApprovalBridge.
  const managedCuaProxy =
    options.managedComputerUse &&
    !options.scheduled &&
    route.serverId === "plugin:veloom.tool.computer-use:cua";
  if (!managedCuaProxy) {
    const safeServerName = sanitizeApprovalText(route.serverName).trim() || route.serverId;
    const safeToolName = sanitizeApprovalText(route.originalToolName).trim() || name;
    const approved = await options.authorize?.(
      {
        kind: "other",
        title: `${safeServerName} / ${safeToolName}`,
        summary: sanitizeJsonForApprovalDisplay(payload),
        permKey: JSON.stringify(["mcp", route.serverId, route.originalToolName, route.readTrustKey]),
        rememberKey: JSON.stringify([route.serverId, route.originalToolName, route.readTrustKey, payload]),
        isReadOnly: Boolean(route.readTrustKey),
        onceOnly: !route.readTrustKey,
        readTrustKey: options.scheduled ? route.readTrustKey : undefined,
      },
      options.signal
    );
    if (!approved) return { outputText: "本次外部操作未获授权", isError: true };
  }
  options.signal?.throwIfAborted();
  let checked: { savePath?: string };
  try {
    checked = await checkChartFiles(route.serverId, route.originalToolName, payload, options.workspace);
  } catch (error) {
    return { outputText: error instanceof Error ? error.message : String(error), isError: true };
  }
  options.signal?.throwIfAborted();
  const result = await bridge.callTool(name, payload, options.signal);
  if (!result.isError && checked.savePath) {
    options.workspace?.onWrite?.(checked.savePath);
  }
  return result;
}
