/**
 * Per-session ACP tool-call state tracker.
 *
 * Mirrors T3 Code's `withTrackedPermissionToolCall` (`pingdotgg/t3code`, MIT License):
 * merges `tool_call` and `tool_call_update` payloads by `toolCallId` so that when an
 * external CLI (such as OpenCode `external_directory`) sends a permission prompt with
 * an empty `rawInput: {}` or omitted `locations`, Veloom still recovers the exact
 * target paths, command text, title, and kind before running boundary & redline checks.
 */
import type * as acp from "@agentclientprotocol/sdk";
import {
  extractChangedPathsOfToolCall,
  mergeChangedPaths,
  type ScopeChangedPaths,
} from "./AcpScopePolicy.js";

const MAX_TRACKED_TOOL_CALLS = 500;

export interface TrackedAcpToolCall {
  readonly toolCallId: string;
  readonly kind?: acp.ToolKind | null;
  readonly title?: string | null;
  readonly locations?: acp.ToolCallLocation[];
  readonly rawInput?: unknown;
  readonly content?: acp.ToolCallContent[];
  readonly changedPaths: ScopeChangedPaths;
}

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

function mergeLocations(
  existing: readonly acp.ToolCallLocation[] | undefined,
  incoming: readonly acp.ToolCallLocation[] | undefined | null
): acp.ToolCallLocation[] | undefined {
  const list = [...(existing ?? []), ...(Array.isArray(incoming) ? incoming : [])];
  if (list.length === 0) return undefined;
  const seen = new Set<string>();
  const merged: acp.ToolCallLocation[] = [];
  for (const loc of list) {
    if (!loc || typeof loc.path !== "string" || !loc.path.trim()) continue;
    const key = `${loc.path}::${loc.line ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(loc);
  }
  return merged.length > 0 ? merged : undefined;
}

function mergeRawInput(existing: unknown, incoming: unknown): unknown {
  if (isNonEmptyRecord(existing) && isNonEmptyRecord(incoming)) {
    return { ...existing, ...incoming };
  }
  if (isNonEmptyRecord(incoming)) return incoming;
  if (incoming !== undefined && incoming !== null && typeof incoming !== "object") {
    return incoming;
  }
  return existing ?? incoming;
}

export interface AcpToolCallTracker {
  observe(notification: acp.SessionNotification, expectedSessionId?: string | null): void;
  get(toolCallId?: string | null): TrackedAcpToolCall | undefined;
  enrichPermissionRequest(params: acp.RequestPermissionRequest): {
    params: acp.RequestPermissionRequest;
    changedPaths: ScopeChangedPaths;
  };
  clear(): void;
}

export function createAcpToolCallTracker(): AcpToolCallTracker {
  const calls = new Map<string, TrackedAcpToolCall>();

  function remember(entry: TrackedAcpToolCall): void {
    if (calls.has(entry.toolCallId)) {
      calls.delete(entry.toolCallId);
    } else if (calls.size >= MAX_TRACKED_TOOL_CALLS) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    calls.set(entry.toolCallId, entry);
  }

  function observe(notification: acp.SessionNotification, expectedSessionId?: string | null): void {
    if (expectedSessionId && notification?.sessionId && notification.sessionId !== expectedSessionId) {
      return;
    }
    const update = notification?.update;
    if (!update || typeof update !== "object") return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (!id) return;

    if (update.status === "completed" || update.status === "failed") {
      calls.delete(id);
      return;
    }

    const existing = calls.get(id);
    const incomingPaths = extractChangedPathsOfToolCall({
      locations: update.locations,
      content: update.content,
      rawInput: update.rawInput,
    });
    const nextLocations = mergeLocations(existing?.locations, update.locations);
    const nextRawInput = mergeRawInput(existing?.rawInput, update.rawInput);
    const nextContent =
      Array.isArray(update.content) && update.content.length > 0 ? update.content : existing?.content;
    const nextTitle =
      typeof update.title === "string" && update.title.trim() ? update.title : existing?.title;
    const nextKind = update.kind ?? existing?.kind;

    remember({
      toolCallId: id,
      kind: nextKind,
      title: nextTitle,
      locations: nextLocations,
      rawInput: nextRawInput,
      content: nextContent,
      changedPaths: mergeChangedPaths(existing?.changedPaths, incomingPaths),
    });
  }

  function get(toolCallId?: string | null): TrackedAcpToolCall | undefined {
    if (!toolCallId) return undefined;
    return calls.get(toolCallId);
  }

  function enrichPermissionRequest(params: acp.RequestPermissionRequest): {
    params: acp.RequestPermissionRequest;
    changedPaths: ScopeChangedPaths;
  } {
    const tc = params.toolCall;
    const tracked = tc?.toolCallId ? calls.get(tc.toolCallId) : undefined;
    const requestPaths = extractChangedPathsOfToolCall({
      locations: tc?.locations,
      content: tc?.content,
      rawInput: tc?.rawInput,
    });
    const changedPaths = mergeChangedPaths(tracked?.changedPaths, requestPaths);

    if (!tracked) {
      return { params, changedPaths };
    }

    const mergedLocations = mergeLocations(tracked.locations, tc?.locations);
    const mergedRawInput = mergeRawInput(tracked.rawInput, tc?.rawInput);
    const mergedTitle =
      typeof tc?.title === "string" && tc.title.trim() ? tc.title : (tracked.title ?? tc?.title);
    const mergedKind = tc?.kind ?? tracked.kind;
    const mergedContent = Array.isArray(tc?.content) && tc.content.length > 0 ? tc.content : tracked.content;

    return {
      params: {
        ...params,
        toolCall: {
          ...tc,
          ...(mergedKind ? { kind: mergedKind } : {}),
          ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
          ...(mergedLocations ? { locations: mergedLocations } : {}),
          ...(mergedRawInput !== undefined ? { rawInput: mergedRawInput } : {}),
          ...(mergedContent ? { content: mergedContent } : {}),
        },
      },
      changedPaths,
    };
  }

  function clear(): void {
    calls.clear();
  }

  return { observe, get, enrichPermissionRequest, clear };
}
