import type { ApiTurnCallbacks, NormalizedAcpEvent } from "@veloom/acp-gateway";
import type { StreamEvent } from "@veloom/shared/Types.js";

export const DEFAULT_DELTA_COALESCE_WINDOW_MS = 20;

interface PendingDeltaEntry {
  type: "text_delta" | "thought_delta";
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Coalesces consecutive `text_delta` / `thought_delta` events per `sessionId` over a short
 * window (default 20ms) while flushing IMMEDIATELY before any non-delta event or delta-type
 * switch so event ordering and lifecycle boundaries remain exact.
 */
export class StreamingDeltaCoalescer {
  private readonly pending = new Map<string, PendingDeltaEntry>();

  constructor(
    private readonly emit: (event: StreamEvent) => void,
    private readonly windowMs = DEFAULT_DELTA_COALESCE_WINDOW_MS
  ) {}

  push(event: StreamEvent): void {
    if (event.type === "text_delta" || event.type === "thought_delta") {
      if (!event.text) return;
      if (this.windowMs <= 0) {
        this.emit(event);
        return;
      }
      const existing = this.pending.get(event.sessionId);
      if (existing && existing.type !== event.type) {
        this.flush(event.sessionId);
      }
      const current = this.pending.get(event.sessionId);
      if (current) {
        current.text += event.text;
        return;
      }
      const entry: PendingDeltaEntry = {
        type: event.type,
        text: event.text,
        timer: setTimeout(() => {
          this.flush(event.sessionId);
        }, this.windowMs),
      };
      entry.timer?.unref?.();
      this.pending.set(event.sessionId, entry);
      return;
    }

    if ("sessionId" in event && typeof event.sessionId === "string" && event.sessionId) {
      this.flush(event.sessionId);
    }
    this.emit(event);
  }

  flush(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.emit({ type: entry.type, sessionId, text: entry.text });
  }

  flushAll(): void {
    for (const sessionId of [...this.pending.keys()]) {
      this.flush(sessionId);
    }
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}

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
