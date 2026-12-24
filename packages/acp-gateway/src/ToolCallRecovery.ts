import type { ApiProtocol, TimelineBlock, ToolCallItem } from "@veloom/shared/Types.js";

export const TOOL_NOT_STARTED = "TOOL_NOT_STARTED";
export const TOOL_OUTCOME_UNKNOWN = "TOOL_OUTCOME_UNKNOWN";

export type SyntheticToolRecoveryCode = typeof TOOL_NOT_STARTED | typeof TOOL_OUTCOME_UNKNOWN;

export function buildSyntheticToolResultText(code: SyntheticToolRecoveryCode, toolName?: string): string {
  const label = toolName?.trim() || "unknown";
  if (code === TOOL_NOT_STARTED) {
    return `[${TOOL_NOT_STARTED}] Tool "${label}" was not started because the previous run ended before execution began. Inspect current state before retrying.`;
  }
  return `[${TOOL_OUTCOME_UNKNOWN}] Tool "${label}" was interrupted mid-flight and its outcome is unknown. Inspect current state before retrying to avoid duplicate side effects.`;
}

export interface RepairWireToolCallsOptions {
  protocol: ApiProtocol;
  wireMessages: readonly Record<string, unknown>[];
  dispatchedToolCallIds?: ReadonlySet<string>;
}

export interface RepairWireToolCallsResult {
  messages: Record<string, unknown>[];
  repairedCallIds: string[];
}

function repairOpenAiWireMessages(
  wireMessages: readonly Record<string, unknown>[],
  dispatchedToolCallIds?: ReadonlySet<string>
): RepairWireToolCallsResult {
  const out: Record<string, unknown>[] = [];
  const repairedCallIds: string[] = [];

  for (let i = 0; i < wireMessages.length; i += 1) {
    const msg = wireMessages[i]!;
    out.push(msg);

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedCalls = (msg.tool_calls as Array<{ id?: unknown; function?: { name?: unknown } }>)
        .filter((tc) => typeof tc?.id === "string" && tc.id.length > 0)
        .map((tc) => ({
          id: tc.id as string,
          name: typeof tc.function?.name === "string" ? tc.function.name : undefined,
        }));

      if (expectedCalls.length === 0) continue;

      const answeredIds = new Set<string>();
      let j = i + 1;
      while (j < wireMessages.length && wireMessages[j]?.role === "tool") {
        const toolMsg = wireMessages[j]!;
        if (typeof toolMsg.tool_call_id === "string" && toolMsg.tool_call_id) {
          answeredIds.add(toolMsg.tool_call_id);
        }
        out.push(toolMsg);
        j += 1;
      }

      for (const call of expectedCalls) {
        if (answeredIds.has(call.id)) continue;
        const code: SyntheticToolRecoveryCode = dispatchedToolCallIds?.has(call.id)
          ? TOOL_OUTCOME_UNKNOWN
          : TOOL_NOT_STARTED;
        out.push({
          role: "tool",
          tool_call_id: call.id,
          content: buildSyntheticToolResultText(code, call.name),
        });
        repairedCallIds.push(call.id);
      }

      i = j - 1;
    } else if (msg.type === "function_call" && typeof msg.call_id === "string" && msg.call_id) {
      const callId = msg.call_id;
      const hasOutput = wireMessages
        .slice(i + 1)
        .some((next) => next.type === "function_call_output" && next.call_id === callId);
      if (!hasOutput) {
        const code: SyntheticToolRecoveryCode = dispatchedToolCallIds?.has(callId)
          ? TOOL_OUTCOME_UNKNOWN
          : TOOL_NOT_STARTED;
        out.push({
          type: "function_call_output",
          call_id: callId,
          output: buildSyntheticToolResultText(code, typeof msg.name === "string" ? msg.name : undefined),
        });
        repairedCallIds.push(callId);
      }
    }
  }

  return { messages: out, repairedCallIds };
}

function repairGeminiWireMessages(
  wireMessages: readonly Record<string, unknown>[],
  dispatchedToolCallIds?: ReadonlySet<string>
): RepairWireToolCallsResult {
  const out: Record<string, unknown>[] = [];
  const repairedCallIds: string[] = [];

  for (let i = 0; i < wireMessages.length; i += 1) {
    const msg = wireMessages[i]!;
    out.push(msg);

    if (msg.role !== "model" || !Array.isArray(msg.parts)) continue;
    const functionCalls = (msg.parts as Array<Record<string, unknown>>)
      .map((part, idx) => {
        const fc = part.functionCall as { id?: unknown; name?: unknown } | undefined;
        if (!fc || typeof fc !== "object" || typeof fc.name !== "string" || !fc.name) return null;
        return {
          id: typeof fc.id === "string" && fc.id ? fc.id : `${fc.name}#${idx}`,
          wireId: typeof fc.id === "string" && fc.id ? fc.id : undefined,
          name: fc.name,
        };
      })
      .filter((entry): entry is { id: string; wireId: string | undefined; name: string } => entry !== null);

    if (functionCalls.length === 0) continue;

    const nextMsg = wireMessages[i + 1];
    const nextIsUserWithParts = Boolean(nextMsg && nextMsg.role === "user" && Array.isArray(nextMsg.parts));
    const existingParts = nextIsUserWithParts
      ? ([...(nextMsg!.parts as Array<Record<string, unknown>>)] as Array<Record<string, unknown>>)
      : [];

    const answeredById = new Set<string>();
    const answeredCountByName = new Map<string, number>();
    for (const part of existingParts) {
      const fr = part.functionResponse as { id?: unknown; name?: unknown } | undefined;
      if (!fr || typeof fr !== "object") continue;
      if (typeof fr.id === "string" && fr.id) answeredById.add(fr.id);
      if (typeof fr.name === "string" && fr.name) {
        answeredCountByName.set(fr.name, (answeredCountByName.get(fr.name) ?? 0) + 1);
      }
    }

    const syntheticParts: Array<Record<string, unknown>> = [];
    const seenByName = new Map<string, number>();
    for (const fc of functionCalls) {
      const ordinal = (seenByName.get(fc.name) ?? 0) + 1;
      seenByName.set(fc.name, ordinal);
      const matched = fc.wireId
        ? answeredById.has(fc.wireId)
        : (answeredCountByName.get(fc.name) ?? 0) >= ordinal;
      if (matched) continue;

      const code: SyntheticToolRecoveryCode =
        (fc.wireId && dispatchedToolCallIds?.has(fc.wireId)) || dispatchedToolCallIds?.has(fc.id)
          ? TOOL_OUTCOME_UNKNOWN
          : TOOL_NOT_STARTED;
      syntheticParts.push({
        functionResponse: {
          name: fc.name,
          ...(fc.wireId ? { id: fc.wireId } : {}),
          response: { error: buildSyntheticToolResultText(code, fc.name) },
        },
      });
      repairedCallIds.push(fc.wireId ?? fc.id);
    }

    if (syntheticParts.length > 0) {
      if (nextIsUserWithParts) {
        out.push({ ...nextMsg!, parts: [...existingParts, ...syntheticParts] });
        i += 1;
      } else {
        out.push({ role: "user", parts: syntheticParts });
      }
    }
  }

  return { messages: out, repairedCallIds };
}

/**
 * Pure pre-flight wire repair ensuring every assistant tool call has a matching tool result.
 * Unstarted tool calls receive `TOOL_NOT_STARTED`; in-flight calls receive `TOOL_OUTCOME_UNKNOWN`.
 */
export function repairDanglingWireToolCalls(options: RepairWireToolCallsOptions): RepairWireToolCallsResult {
  if (options.protocol === "gemini") {
    return repairGeminiWireMessages(options.wireMessages, options.dispatchedToolCallIds);
  }
  return repairOpenAiWireMessages(options.wireMessages, options.dispatchedToolCallIds);
}

function isUnfinishedToolStatus(status: string | undefined): boolean {
  return status === "in_progress" || status === "pending" || status === "running";
}

function repairSingleToolItem(
  tool: ToolCallItem,
  dispatchedToolCallIds?: ReadonlySet<string>
): { tool: ToolCallItem; repaired: boolean } {
  if (!isUnfinishedToolStatus(tool.status)) {
    return { tool, repaired: false };
  }
  const wasDispatched =
    tool.status === "in_progress" ||
    tool.status === "running" ||
    Boolean(dispatchedToolCallIds?.has(tool.toolCallId));
  const code: SyntheticToolRecoveryCode = wasDispatched ? TOOL_OUTCOME_UNKNOWN : TOOL_NOT_STARTED;
  const note = buildSyntheticToolResultText(code, tool.name || tool.title);
  const existing = tool.outputPreview?.trim();
  const outputPreview = existing ? (existing.includes(code) ? existing : `${existing}\n\n${note}`) : note;
  return {
    tool: {
      ...tool,
      status: "failed",
      outputPreview,
    },
    repaired: true,
  };
}

export interface RepairTimelineBlocksResult {
  blocks: TimelineBlock[];
  toolCalls: ToolCallItem[];
  repairedToolCallIds: string[];
  changed: boolean;
}

/**
 * Pure repair utility for persisted assistant `TimelineBlock[]` and `ToolCallItem[]`
 * left unfinished by a mid-turn crash or abrupt process termination.
 */
export function repairDanglingTimelineBlocks(
  blocks: readonly TimelineBlock[],
  toolCalls: readonly ToolCallItem[] = [],
  dispatchedToolCallIds?: ReadonlySet<string>
): RepairTimelineBlocksResult {
  const repairedIds = new Set<string>();
  const repairedToolsById = new Map<string, ToolCallItem>();

  const nextBlocks = blocks.map((block): TimelineBlock => {
    if (block.type !== "tool") return block;
    const { tool, repaired } = repairSingleToolItem(block.tool, dispatchedToolCallIds);
    if (repaired) {
      repairedIds.add(tool.toolCallId);
      repairedToolsById.set(tool.toolCallId, tool);
      return { ...block, tool };
    }
    return block;
  });

  const nextToolCalls = toolCalls.map((item) => {
    const fromBlock = repairedToolsById.get(item.toolCallId);
    if (fromBlock) return fromBlock;
    const { tool, repaired } = repairSingleToolItem(item, dispatchedToolCallIds);
    if (repaired) repairedIds.add(tool.toolCallId);
    return tool;
  });

  return {
    blocks: nextBlocks,
    toolCalls: nextToolCalls,
    repairedToolCallIds: [...repairedIds],
    changed: repairedIds.size > 0,
  };
}
