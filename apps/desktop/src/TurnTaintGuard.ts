import type { ToolPermission } from "./ExternalToolPermissions.js";

const UNTRUSTED_EXTERNAL_TOOLS = new Set([
  "web_fetch",
  "veloom_web_search",
  "veloom_browser_navigate",
  "veloom_browser_snapshot",
  "veloom_browser_eval",
  "veloom_browser_click",
  "veloom_browser_type",
]);

const HIGH_RISK_EXPORT_TOOLS = new Set([
  "veloom_run_command",
  "veloom_run_python",
  "veloom_session_send_message",
  "veloom_send_session_message",
]);

export function isUntrustedExternalTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (UNTRUSTED_EXTERNAL_TOOLS.has(lower)) return true;
  if (
    lower.startsWith("veloom_browser_") ||
    lower.startsWith("browser_") ||
    lower.startsWith("mcp__") ||
    lower.includes("mail_read") ||
    lower.includes("mail_search") ||
    lower.includes("mail_fetch") ||
    lower.includes("web_search")
  ) {
    return true;
  }
  return false;
}

export function isHighRiskExportAction(
  toolName: string,
  permissionKind?: string,
  isOutsideProject = false
): boolean {
  const lower = toolName.toLowerCase();
  if (isOutsideProject && permissionKind === "edit") return true;
  if (HIGH_RISK_EXPORT_TOOLS.has(lower)) return true;
  if (
    lower.startsWith("veloom_send_") ||
    lower.includes("computer_use") ||
    lower.includes("dsh_cua") ||
    lower.includes("cua_") ||
    lower.includes("mail_send") ||
    lower.includes("send_message") ||
    lower.includes("post_message") ||
    lower.includes("webhook")
  ) {
    return true;
  }
  return false;
}

/**
 * Runtime Lethal-Trifecta taint guard: once a turn ingests untrusted external data
 * (web pages, search results, external mail, third-party MCP, browser content),
 * subsequent high-risk egress actions (shell, Python, outbound send, CUA, outside-root
 * writes) downgrade to mandatory single-shot human confirmation (`onceOnly: true`).
 */
export class TurnTaintGuard {
  private readonly sources = new Set<string>();

  markTainted(source: string): void {
    const clean = source.trim();
    if (clean) this.sources.add(clean);
  }

  isTainted(): boolean {
    return this.sources.size > 0;
  }

  getSources(): string[] {
    return Array.from(this.sources);
  }
}

export function applyTaintGateToPermission(
  guard: TurnTaintGuard | null | undefined,
  toolName: string,
  permission: ToolPermission,
  isOutsideProject = false
): ToolPermission {
  if (!guard || !guard.isTainted()) return permission;
  if (!isHighRiskExportAction(toolName, permission.kind, isOutsideProject)) {
    return permission;
  }
  const srcList = guard.getSources().slice(0, 4).join(", ");
  const note = `[Taint Gate: this turn read external untrusted input (${srcList}); single-use confirmation required]`;
  return {
    ...permission,
    onceOnly: true,
    requireLiveConfirm: true,
    summary: permission.summary ? `${permission.summary}\n${note}` : note,
  };
}
