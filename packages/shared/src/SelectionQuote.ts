import type { TimelineBlock } from "./CoreTypes.js";

export type SelectionQuoteSourceKind = "chat_message" | "loomi_turn";

export interface SelectionQuotePayload {
  sourceKind: SelectionQuoteSourceKind;
  /** Message ID (regular chat) or turn ID (Loomi) */
  sourceId: string;
  /** Regular chat session ID when sourceKind === "chat_message" */
  sessionId?: string;
  /** Loomi domain when sourceKind === "loomi_turn" */
  domain?: "work" | "personal";
  /** Human-readable source label shown in reference chips */
  sourceTitle?: string;
  /** UTF-16 start offset within the normalized source body */
  startOffset: number;
  /** UTF-16 end offset within the normalized source body */
  endOffset: number;
  /** Exact selected excerpt preserving table column (\t) and row/code line (\n) relationships */
  text: string;
  /** Deterministic source body version digest checked before send or save */
  versionDigest: string;
  /** True when the selected excerpt was clipped to MAX_SELECTION_QUOTE_CHARS */
  truncated?: boolean;
}

export type SelectionQuoteSaveTarget = "todo" | "loomi";

export interface SelectionQuoteSaveRequest {
  requestId: string;
  target: SelectionQuoteSaveTarget;
  domain: "work" | "personal";
  projectId?: string;
  quote: SelectionQuotePayload;
}

export interface SelectionQuoteSaveResult {
  ok: boolean;
  target: SelectionQuoteSaveTarget;
  domain: "work" | "personal";
  id?: string;
  title?: string;
  error?: string;
  reason?: "revoked" | "version_changed" | "invalid";
}

export const MIN_SELECTION_QUOTE_NON_WS = 2;
export const MAX_SELECTION_QUOTE_CHARS = 4000;

export function normalizeQuoteSourceText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

export function countQuoteNonWhitespaceChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch > 32 && ch !== 0x00a0 && ch !== 0x3000 && ch !== 0x200b && ch !== 0xfeff) {
      count += 1;
    }
  }
  return count;
}

export function isValidQuoteSelectionText(text: string): boolean {
  return (
    typeof text === "string" &&
    text.length <= MAX_SELECTION_QUOTE_CHARS &&
    countQuoteNonWhitespaceChars(text) >= MIN_SELECTION_QUOTE_NON_WS
  );
}

/**
 * Deterministic cross-runtime content digest (renderer + main process) without Node crypto.
 * Uses dual 32-bit FNV-1a lanes + normalized length to detect any edit to the quoted message/turn.
 */
export function computeQuoteVersionDigest(rawSourceText: string): string {
  const normalized = normalizeQuoteSourceText(rawSourceText);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `q1:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${normalized.length}`;
}

export function extractChatMessageQuotableText(message: {
  content: string;
  blocks?: TimelineBlock[];
}): string {
  if (Array.isArray(message.blocks) && message.blocks.length > 0) {
    const joined = message.blocks
      .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n\n")
      .trim();
    if (joined) return normalizeQuoteSourceText(joined);
  }
  return normalizeQuoteSourceText(message.content || "");
}

export function quoteAttachmentTitle(quote: SelectionQuotePayload): string {
  const firstLine = quote.text
    .split("\n")
    .map((line) => line.replace(/\t+/g, " · ").trim())
    .find(Boolean);
  const compact = (firstLine || quote.sourceTitle || "划词引文").replace(/\s+/g, " ").trim();
  return compact.length > 36 ? `${compact.slice(0, 35)}…` : compact;
}

export function buildQuotedMaterialPromptText(quote: SelectionQuotePayload): string {
  const safeKind = quote.sourceKind;
  const safeId = quote.sourceId.replace(/["<>]/g, "");
  const safeVersion = quote.versionDigest.replace(/["<>]/g, "");
  const safeTitle = (quote.sourceTitle || (safeKind === "loomi_turn" ? "Loomi 正文" : "对话回复"))
    .replace(/["<>\r\n]/g, " ")
    .trim();
  return [
    `<veloom_quoted_material source_kind="${safeKind}" source_id="${safeId}" title="${safeTitle}" range="${quote.startOffset}-${quote.endOffset}" version="${safeVersion}" user_authored_commitment="false">`,
    quote.text,
    "</veloom_quoted_material>",
  ].join("\n");
}
