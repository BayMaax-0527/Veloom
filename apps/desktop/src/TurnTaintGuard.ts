import { AsyncLocalStorage } from "node:async_hooks";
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
  "web_fetch",
]);

const TAINT_GATED_BROWSER_ACTIONS = new Set([
  "veloom_browser_navigate",
  "veloom_browser_act",
  "veloom_browser_type",
  "veloom_browser_click",
  "veloom_browser_eval",
]);

const activeTaintGuardStorage = new AsyncLocalStorage<TurnTaintGuard>();

export const LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE = "loom:preinjected_external_original";
export const LOOM_SEARCH_EXTERNAL_TAINT_SOURCE = "loom:search_external_original";

/**
 * Classifies whether a Loom original contains untrusted external content
 * (any non-owner original or an owner-saved external clip).
 */
export function isExternalLoomOriginal(original: {
  origin_class?: string | null;
  metadata_json?: string | null;
}): boolean {
  if (original.origin_class !== "owner") return true;
  if (!original.metadata_json) return false;
  try {
    const meta = JSON.parse(original.metadata_json) as { captureRole?: unknown };
    return meta.captureRole === "external_clip";
  } catch {
    return false;
  }
}

export function runWithActiveTaintGuard<T>(guard: TurnTaintGuard, fn: () => T): T {
  return activeTaintGuardStorage.run(guard, fn);
}

export function getActiveTaintGuard(): TurnTaintGuard | undefined {
  return activeTaintGuardStorage.getStore();
}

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
    lower.includes("calendar_list_events") ||
    lower.includes("calendar_read") ||
    lower.includes("web_search")
  ) {
    return true;
  }
  return false;
}

export function isHighRiskExportAction(
  toolName: string,
  permissionKind?: string,
  isOutsideProject = false,
  isReadOnly?: boolean
): boolean {
  const lower = toolName.toLowerCase();
  if (isOutsideProject && permissionKind === "edit") return true;
  if (HIGH_RISK_EXPORT_TOOLS.has(lower)) return true;
  if (TAINT_GATED_BROWSER_ACTIONS.has(lower)) return true;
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
  if (lower.startsWith("mcp__")) {
    const effectivelyReadOnly =
      isReadOnly === true || (isReadOnly === undefined && permissionKind === "read");
    if (!effectivelyReadOnly) return true;
  }
  return false;
}

/**
 * Runtime Lethal-Trifecta taint guard: once a turn ingests untrusted external data
 * (web pages, search results, external mail, third-party MCP, browser content),
 * subsequent high-risk egress actions (shell, Python, outbound send, CUA, outside-root
 * writes, non-read-only external MCP, mutating/navigating browser actions) downgrade to
 * mandatory single-shot human confirmation (`onceOnly: true`, `requireLiveConfirm: true`).
 */
export class TurnTaintGuard {
  private readonly sources = new Set<string>();

  constructor(initialSources?: Iterable<string> | null) {
    if (initialSources) this.seedSources(initialSources);
  }

  seedSources(sources?: Iterable<string> | null): void {
    if (!sources) return;
    for (const source of sources) {
      this.markTainted(source);
    }
  }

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

  getTaintedSources(): string[] {
    return this.getSources();
  }
}

export function applyTaintGateToPermission(
  guard: TurnTaintGuard | null | undefined,
  toolName: string,
  permission: ToolPermission,
  isOutsideProject = false
): ToolPermission {
  if (!guard || !guard.isTainted()) return permission;
  if (!isHighRiskExportAction(toolName, permission.kind, isOutsideProject, permission.isReadOnly)) {
    return permission;
  }
  const srcList = guard.getTaintedSources().slice(0, 4).join(", ");
  const note = `[Taint Gate: this turn read external untrusted input (${srcList}); single-use confirmation required]`;
  return {
    ...permission,
    onceOnly: true,
    allowSessionRemember: false,
    requireLiveConfirm: true,
    summary: permission.summary ? `${permission.summary}\n${note}` : note,
  };
}
