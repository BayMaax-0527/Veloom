import { open } from "node:fs/promises";
import type { ApiChatTurnMessage } from "../../../packages/acp-gateway/src/Index.js";
import type { MessageRecord, PromptAttachment } from "../../../packages/shared/src/Types.js";
import {
  inferImageMimeType,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGE_BASE64_LENGTH,
  MAX_CHAT_IMAGES_PER_MESSAGE,
} from "./ChatAttachments.js";
import { resolveAuthorizedReadableFile } from "./DocumentPromptExtractors.js";
import { isChatMention } from "./ChatMentionReferences.js";
import { isFailedUserTurnMessage } from "./DatabaseMessages.js";

interface ImageAccess {
  projectRoot: string;
  authorizedLocalPaths: Set<string>;
  assertInsideProject: (targetPath: string, projectRoot: string) => Promise<string>;
}

export interface ApiHistoryBudgetOptions {
  maxMessages?: number;
  maxTotalChars?: number;
  maxMessageChars?: number;
  maxHistoricalImages?: number;
  maxRecentImageMessages?: number;
  maxOlderRefChars?: number;
}

const DEFAULT_MAX_HISTORY_MESSAGES = 32;
const DEFAULT_MAX_HISTORY_CHARS = 64_000;
const DEFAULT_MAX_SINGLE_MSG_CHARS = 12_000;
const DEFAULT_MAX_HISTORICAL_IMAGES = 4;
const DEFAULT_MAX_RECENT_IMAGE_MESSAGES = 4;
const DEFAULT_MAX_OLDER_REF_CHARS = 2_400;

const SUPPORTED_VISION_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function normalizeSupportedVisionMime(raw?: string | null): string | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  return SUPPORTED_VISION_MIMES.has(lower) ? lower : null;
}

export async function restoreChatImageAttachments(
  items: PromptAttachment[],
  access: ImageAccess
): Promise<PromptAttachment[]> {
  const restored: PromptAttachment[] = [];
  let imageCount = 0;
  for (const item of items) {
    if (item.kind !== "image") {
      restored.push(item);
      continue;
    }
    if (++imageCount > MAX_CHAT_IMAGES_PER_MESSAGE) {
      restored.push({ ...item, dataBase64: undefined });
      continue;
    }
    if (item.dataBase64) {
      if (item.dataBase64.length > MAX_CHAT_IMAGE_BASE64_LENGTH) throw new Error("对话图片超过 15 MB");
      const validMime = normalizeSupportedVisionMime(item.mimeType);
      if (validMime) {
        restored.push({ ...item, mimeType: validMime });
      } else {
        restored.push({ ...item, dataBase64: undefined });
      }
      continue;
    }
    const source = item.path || item.relativePath;
    const file =
      source && (await resolveAuthorizedReadableFile({ ...access, rawTarget: source, baseDir: null }));
    const mimeType = file && normalizeSupportedVisionMime(inferImageMimeType(file.readablePath));
    if (file && mimeType) {
      const handle = await open(file.readablePath, "r").catch(() => null);
      if (handle) {
        try {
          const info = await handle.stat();
          if (info.isFile() && info.size > 0 && info.size <= MAX_CHAT_IMAGE_BYTES) {
            const bytes = Buffer.alloc(info.size);
            let read = 0;
            while (read < bytes.length) {
              const chunk = await handle.read(bytes, read, bytes.length - read, read);
              if (!chunk.bytesRead) break;
              read += chunk.bytesRead;
            }
            if (read === bytes.length) {
              restored.push({ ...item, mimeType, dataBase64: bytes.toString("base64") });
              continue;
            }
          }
        } catch {
          // Historical path-only attachments may have been removed or become unreadable.
        } finally {
          await handle.close();
        }
      }
    }
    restored.push(item);
  }
  return restored;
}

function clipHistoricalText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.72);
  const tail = Math.max(0, maxChars - head - 32);
  return `${text.slice(0, head)}\n…（历史消息过长，已折叠中间部分）…\n${tail > 0 ? text.slice(-tail) : ""}`;
}

function summarizeNonImageAttachments(attachments: PromptAttachment[], pastedLimit: number): string[] {
  const parts: string[] = [];
  for (const att of attachments) {
    if (att.kind === "pasted_text" && att.previewText) {
      const safeName = (att.name || "粘贴文本").replace(/"/g, "'");
      const clipped = clipHistoricalText(att.previewText, pastedLimit);
      parts.push(`<veloom_pasted_text name="${safeName}">\n${clipped}\n</veloom_pasted_text>`);
    } else if (att.kind === "file") {
      const label = att.relativePath || att.name || att.path || "文件";
      parts.push(`[历史文件附件：${label}]`);
    } else if (att.kind === "loom_note") {
      // Legacy messages can still have cached names. A new turn has no grant to replay them.
      parts.push("[历史脉络引用已省略]");
    }
  }
  return parts;
}

/**
 * Cleans history entries for Direct API consumption:
 * - Drops empty entries without text or images.
 * - Ensures image-only turns have non-empty placeholder text.
 * - Drops orphan leading assistant turns (strict providers require starting with user).
 * Note: Consecutive same-role merging is enforced at wire serialization time inside
 * Anthropic/Gemini providers across the full `[...history, currentUserTurn]` list.
 */
function cleanHistoryEntries(entries: ApiChatTurnMessage[]): ApiChatTurnMessage[] {
  const cleaned: ApiChatTurnMessage[] = [];
  for (const item of entries) {
    const text = item.content.trim();
    const hasImages = Boolean(item.images && item.images.length > 0);
    if (!text && !hasImages) continue;
    if (cleaned.length === 0 && item.role === "assistant") {
      continue;
    }
    cleaned.push({
      role: item.role,
      content: text || "[图片附件]",
      images: hasImages ? item.images : undefined,
    });
  }
  return cleaned;
}

/**
 * Builds Direct API conversation history with character & multimodal image budgets:
 * - Walks newest-to-oldest contiguously (stops on budget exhaustion instead of cherry-picking).
 * - Preserves the latest compacted system summary when present.
 * - Rehydrates pasted_text, file, @mentions and recent vision images. Loom selections are turn-local.
 * - Normalizes non-empty content and strict user/assistant alternation.
 */
export async function buildApiChatHistory(
  messages: MessageRecord[],
  getAttachments: (message: MessageRecord) => PromptAttachment[],
  access: ImageAccess,
  restoreMentions?: (items: PromptAttachment[], fromHistory: boolean) => Promise<PromptAttachment[]>,
  budget?: ApiHistoryBudgetOptions
): Promise<ApiChatTurnMessage[]> {
  const maxMessages = Math.max(2, budget?.maxMessages ?? DEFAULT_MAX_HISTORY_MESSAGES);
  const maxTotalChars = Math.max(4_000, budget?.maxTotalChars ?? DEFAULT_MAX_HISTORY_CHARS);
  const maxSingleMsgChars = Math.max(1_000, budget?.maxMessageChars ?? DEFAULT_MAX_SINGLE_MSG_CHARS);
  const maxHistoricalImages = Math.max(0, budget?.maxHistoricalImages ?? DEFAULT_MAX_HISTORICAL_IMAGES);
  const maxRecentImageMessages = Math.max(
    0,
    budget?.maxRecentImageMessages ?? DEFAULT_MAX_RECENT_IMAGE_MESSAGES
  );
  const maxOlderRefChars = Math.max(400, budget?.maxOlderRefChars ?? DEFAULT_MAX_OLDER_REF_CHARS);

  const candidates = messages.slice(-maxMessages);
  let latestSystemSummaryIdx = -1;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (candidates[i].role === "system") {
      latestSystemSummaryIdx = i;
      break;
    }
  }

  let summaryEntry: ApiChatTurnMessage | null = null;
  let reservedSummaryCost = 0;
  if (latestSystemSummaryIdx >= 0) {
    const sysMsg = candidates[latestSystemSummaryIdx];
    const summaryText = clipHistoricalText(
      `<veloom_compacted_history>\n${sysMsg.content}\n</veloom_compacted_history>`,
      Math.min(5_200, Math.floor(maxTotalChars * 0.25))
    );
    summaryEntry = { role: "user", content: summaryText };
    reservedSummaryCost = summaryText.length;
  }

  const selectedReverse: ApiChatTurnMessage[] = [];
  let remainingChars = Math.max(2_000, maxTotalChars - reservedSummaryCost);
  let remainingImages = maxHistoricalImages;
  let seenUserMessagesFromEnd = 0;
  let includedSummaryIndex = false;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const message = candidates[i];
    if (i === latestSystemSummaryIdx) {
      if (summaryEntry) {
        selectedReverse.push(summaryEntry);
        includedSummaryIndex = true;
      }
      continue;
    }
    if (message.role === "system" || isFailedUserTurnMessage(message)) continue;

    const ageFromEnd = candidates.length - 1 - i;
    if (message.role === "user") seenUserMessagesFromEnd += 1;

    let content = clipHistoricalText(message.content || "", maxSingleMsgChars);
    let images: Array<{ mimeType: string; dataBase64: string }> | undefined;

    const msgAttachments = message.attachments ?? [];
    if (message.role === "user" && msgAttachments.length > 0) {
      const nonImageParts = summarizeNonImageAttachments(
        msgAttachments,
        ageFromEnd >= 4 ? maxOlderRefChars : Math.min(maxSingleMsgChars, 6_000)
      );
      if (nonImageParts.length > 0) {
        content = content ? `${nonImageParts.join("\n\n")}\n\n${content}` : nonImageParts.join("\n\n");
      }

      if (msgAttachments.some((item) => item.kind === "image")) {
        const imgAttachments = msgAttachments.filter((item) => item.kind === "image");
        const canAttachImages = seenUserMessagesFromEnd <= maxRecentImageMessages && remainingImages > 0;
        if (canAttachImages) {
          const items = await restoreChatImageAttachments(getAttachments(message), access);
          const restoredImgs = items
            .flatMap((item) => {
              const validMime = normalizeSupportedVisionMime(item.mimeType || "image/png");
              return item.kind === "image" && item.dataBase64 && validMime
                ? [{ mimeType: validMime, dataBase64: item.dataBase64 }]
                : [];
            })
            .slice(0, remainingImages);
          if (restoredImgs.length > 0) {
            images = restoredImgs;
            remainingImages -= restoredImgs.length;
          }
          const omittedCount = imgAttachments.length - restoredImgs.length;
          if (omittedCount > 0) {
            content = `${content}\n[另有 ${omittedCount} 张历史图片附件未重复发送]`.trim();
          }
        } else {
          const names = imgAttachments
            .map((img) => img.name || "图片")
            .slice(0, 3)
            .join("、");
          content =
            `${content}\n[历史图片附件已省略：${names}${imgAttachments.length > 3 ? ` 等 ${imgAttachments.length} 张` : ""}]`.trim();
        }
      }

      if (restoreMentions && msgAttachments.some(isChatMention)) {
        const references = await restoreMentions(msgAttachments.filter(isChatMention), true);
        let body = references
          .map((item) => item.resolvedReferenceText)
          .filter(Boolean)
          .join("\n\n");
        if (body) {
          const refLimit = ageFromEnd >= 4 ? maxOlderRefChars : Math.min(maxSingleMsgChars, 6_000);
          if (body.length > refLimit) {
            body = `${body.slice(0, refLimit)}\n…（历史引用上下文已裁剪）`;
          }
          content = `<veloom_referenced_context>\n${body}\n</veloom_referenced_context>\n\n${content}`.trim();
        }
      }
    }

    if (message.role === "assistant" && !content.trim()) {
      if (message.toolCalls?.length || message.thought?.trim() || message.blocks?.length) {
        content = "[已执行工具操作]";
      } else {
        continue;
      }
    }

    const effectiveCost = content.length + (images?.length ?? 0) * 1_200;
    if (selectedReverse.length > 0 && remainingChars - effectiveCost < 0) {
      // Stop walking backward to keep a contiguous recent suffix (no cherry-picked gaps)
      break;
    }

    remainingChars = Math.max(0, remainingChars - effectiveCost);
    selectedReverse.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content: content || (images?.length ? "[图片附件]" : ""),
      images: images && images.length > 0 ? images : undefined,
    });
  }

  const ordered = selectedReverse.reverse();
  if (summaryEntry && !includedSummaryIndex) {
    ordered.unshift(summaryEntry);
  }
  return cleanHistoryEntries(ordered);
}
