import type { ApiTurnCallbacks, NormalizedAcpEvent } from "../../../packages/acp-gateway/src/Index.js";
import type { StreamEvent } from "@veloom/shared/Types.js";

export function acpTurnEvent(event: NormalizedAcpEvent, sessionId: string): StreamEvent | null {
  switch (event.type) {
    case "text_delta":
    case "thought_delta":
      return event.text ? { ...event, sessionId } : null;
    case "image_block":
      return event.dataBase64 || event.url || event.localPath ? { ...event, sessionId } : null;
    case "tool_call": {
      const { type, sessionId: _providerSessionId, ...tool } = event;
      return { type, sessionId, tool };
    }
    case "tool_call_update":
    case "plan_update":
    case "plan_removed":
    case "notice":
    case "compaction_update":
      return { ...event, sessionId };
    default:
      return null;
  }
}

export function apiTurnEvents(sessionId: string, emit: (event: StreamEvent) => void): ApiTurnCallbacks {
  return {
    onStage: (stage, label) => emit({ type: "turn_stage", sessionId, stage, label }),
    onTextDelta: (text) => emit({ type: "text_delta", sessionId, text }),
    onThoughtDelta: (text) => emit({ type: "thought_delta", sessionId, text }),
    onToolCall: (tool) => emit({ type: "tool_call", sessionId, tool }),
    onToolCallUpdate: (update) => emit({ ...update, type: "tool_call_update", sessionId }),
    onUsage: (usage) => emit({ type: "usage_update", sessionId, usage }),
    onWebGrounding: (grounding) => emit({ type: "web_grounding", sessionId, grounding }),
  };
}
