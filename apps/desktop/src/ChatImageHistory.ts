import { open } from "node:fs/promises";
import type { ApiChatTurnMessage } from "../../../packages/acp-gateway/src/Index.js";
import type { MessageRecord, PromptAttachment } from "../../../packages/shared/src/Types.js";
import { inferImageMimeType, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_BASE64_LENGTH, MAX_CHAT_IMAGES_PER_MESSAGE } from "./ChatAttachments.js";
import { resolveAuthorizedReadableFile } from "./DocumentPromptExtractors.js";
import { isChatMention } from "./ChatMentionReferences.js";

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

export async function restoreChatImageAttachments(items: PromptAttachment[], access: ImageAccess): Promise<PromptAttachment[]> {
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
      restored.push(item);
      continue;
    }
    const source = item.path || item.relativePath;
    const file = source && await resolveAuthorizedReadableFile({ ...access, rawTarget: source, baseDir: null });
    const mimeType = file && inferImageMimeType(file.readablePath);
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

/**
 * Builds Direct API conversation history with character & multimodal image budgets:
 * - Walks newest-to-oldest so recent turns are preserved cleanly.
 * - Retains the latest compacted system summary when present.
 * - Limits historical base64 images to recent turns and replaces older images with concise text placeholders.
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
  const maxRecentImageMessages = Math.max(0, budget?.maxRecentImageMessages ?? DEFAULT_MAX_RECENT_IMAGE_MESSAGES);
  const maxOlderRefChars = Math.max(400, budget?.maxOlderRefChars ?? DEFAULT_MAX_OLDER_REF_CHARS);

  const candidates = messages.slice(-maxMessages);
  const selectedReverse: ApiChatTurnMessage[] = [];
  let remainingChars = maxTotalChars;
  let remainingImages = maxHistoricalImages;
  let seenUserMessagesFromEnd = 0;

  // Locate latest system compaction summary so it survives even if long recent turns fill budget
  let latestSystemSummaryIdx = -1;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (candidates[i].role === "system") {
      latestSystemSummaryIdx = i;
      break;
    }
  }
  const reservedSummaryBudget = latestSystemSummaryIdx >= 0 ? Math.min(4_800, Math.floor(maxTotalChars * 0.15)) : 0;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const message = candidates[i];
    const ageFromEnd = candidates.length - 1 - i;
    const isLatestSummary = i === latestSystemSummaryIdx;
    if (message.role === "user") seenUserMessagesFromEnd += 1;

    const rawContent = message.role === "system"
      ? `<veloom_compacted_history>\n${message.content}\n</veloom_compacted_history>`
      : message.content;

    let content = clipHistoricalText(rawContent, isLatestSummary ? 6_000 : maxSingleMsgChars);
    let images: Array<{ mimeType: string; dataBase64: string }> | undefined;

    if (message.role === "user" && message.attachments?.some((item) => item.kind === "image")) {
      const imgAttachments = message.attachments.filter((item) => item.kind === "image");
      const canAttachImages = seenUserMessagesFromEnd <= maxRecentImageMessages && remainingImages > 0;
      if (canAttachImages) {
        const items = await restoreChatImageAttachments(getAttachments(message), access);
        const restoredImgs = items
          .flatMap((item) =>
            item.kind === "image" && item.dataBase64
              ? [{ mimeType: item.mimeType || "image/png", dataBase64: item.dataBase64 }]
              : []
          )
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
        const names = imgAttachments.map((img) => img.name || "图片").slice(0, 3).join("、");
        content = `${content}\n[历史图片附件已省略：${names}${imgAttachments.length > 3 ? ` 等 ${imgAttachments.length} 张` : ""}]`.trim();
      }
    }

    if (message.role === "user" && restoreMentions && message.attachments?.some(isChatMention)) {
      const references = await restoreMentions(message.attachments.filter(isChatMention), true);
      let body = references.map((item) => item.resolvedReferenceText).filter(Boolean).join("\n\n");
      if (body) {
        const refLimit = ageFromEnd >= 4 ? maxOlderRefChars : Math.min(maxSingleMsgChars, 6_000);
        if (body.length > refLimit) {
          body = `${body.slice(0, refLimit)}\n…（历史引用上下文已裁剪）`;
        }
        content = `<veloom_referenced_context>\n${body}\n</veloom_referenced_context>\n\n${content}`;
      }
    }

    const effectiveCost = content.length + (images?.length ?? 0) * 1_200;
    const minBudgetNeeded = isLatestSummary ? 0 : reservedSummaryBudget;
    if (selectedReverse.length > 0 && remainingChars - effectiveCost < minBudgetNeeded) {
      if (isLatestSummary && remainingChars > 400) {
        content = clipHistoricalText(content, Math.max(400, remainingChars));
      } else if (!isLatestSummary) {
        continue;
      }
    }

    remainingChars = Math.max(0, remainingChars - effectiveCost);
    selectedReverse.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content,
      images: images && images.length > 0 ? images : undefined,
    });
  }

  return selectedReverse.reverse();
}
