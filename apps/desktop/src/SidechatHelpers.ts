import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import type { MessageRecord, SidechatCreateInput, SidechatMessage } from "@veloom/shared/Types.js";

const MAX_PARENT_HISTORY_MESSAGES = 12;
const MAX_PARENT_HISTORY_CHARS = 16_000;
const MAX_SINGLE_HISTORY_MSG_CHARS = 2_400;
const MAX_QUOTE_CHARS = 4_000;

export function deriveSidechatTitle(input: SidechatCreateInput): string {
  const explicit = input.title?.trim();
  if (explicit) return explicit.slice(0, 80);
  const basis = (input.initialPrompt?.trim() || input.quoteText?.trim() || "").split(/\r?\n/)[0]?.trim();
  if (basis) {
    return basis.length > 48 ? `${basis.slice(0, 48)}…` : basis;
  }
  return "Sidechat";
}

export function buildParentHistorySnapshot(
  messages: readonly MessageRecord[],
  sourceMessageId?: string
): ApiChatTurnMessage[] {
  let scope = messages.filter(
    (m) => (m.role === "user" || m.role === "assistant") && m.content.trim().length > 0
  );
  if (sourceMessageId) {
    const idx = scope.findIndex((m) => m.id === sourceMessageId);
    if (idx >= 0) {
      scope = scope.slice(0, idx + 1);
    }
  }
  const recent = scope.slice(-MAX_PARENT_HISTORY_MESSAGES);
  const out: ApiChatTurnMessage[] = [];
  let totalChars = 0;

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    const trimmed = msg.content.trim();
    const clipped =
      trimmed.length > MAX_SINGLE_HISTORY_MSG_CHARS
        ? `${trimmed.slice(0, MAX_SINGLE_HISTORY_MSG_CHARS)}…`
        : trimmed;
    if (totalChars + clipped.length > MAX_PARENT_HISTORY_CHARS && out.length > 0) break;
    totalChars += clipped.length;
    out.unshift({
      role: msg.role === "user" ? "user" : "assistant",
      content: clipped,
    });
  }
  return out;
}

export function buildSidechatSystemPrompt(quoteText?: string): string {
  const parts = [
    "You are answering inside a lightweight forked sidechat thread attached to a parent conversation.",
    "Use the inherited parent conversation context to answer follow-up questions concisely and accurately.",
    "Do not claim to modify files or execute commands; this sidechat is purely for fast explanation, clarification, and brainstorming.",
  ];
  if (quoteText) {
    const clippedQuote =
      quoteText.length > MAX_QUOTE_CHARS ? `${quoteText.slice(0, MAX_QUOTE_CHARS)}…` : quoteText;
    parts.push(`<sidechat_quote>\n${clippedQuote}\n</sidechat_quote>`);
  }
  return parts.join("\n\n");
}

export function formatAcpSidechatTranscript(
  parentSnapshot: readonly ApiChatTurnMessage[],
  sidechatMessages: readonly SidechatMessage[]
): string {
  const lines: string[] = [];
  if (parentSnapshot.length > 0) {
    lines.push("<parent_conversation_snapshot>");
    for (const msg of parentSnapshot) {
      lines.push(`[${msg.role}]: ${msg.content}`);
    }
    lines.push("</parent_conversation_snapshot>");
  }
  if (sidechatMessages.length > 1) {
    lines.push("<sidechat_history>");
    for (const msg of sidechatMessages.slice(0, -1)) {
      if (msg.status !== "completed" || !msg.content.trim()) continue;
      lines.push(`[${msg.role}]: ${msg.content}`);
    }
    lines.push("</sidechat_history>");
  }
  const latest = sidechatMessages[sidechatMessages.length - 1];
  if (latest) {
    lines.push(`User follow-up question:\n${latest.content}`);
  }
  return lines.join("\n\n");
}
