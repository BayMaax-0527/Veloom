import { buildQuotedMaterialPromptText } from "@veloom/shared/SelectionQuote.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { isHeicImageExt } from "@veloom/shared/AttachmentTypes.js";
import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import type { MessageRecord, PromptAttachment } from "@veloom/shared/Types.js";
import { inferImageMimeType, isChatImageBase64WithinLimit, MAX_CHAT_IMAGE_BYTES } from "./ChatAttachments.js";
import { documentIdentity } from "@veloom/shared/DocumentReader.js";
import { detectImageMime } from "@veloom/shared/DocumentVisual.js";
import {
  type DocumentAccess,
  imageMatchesSource,
  inlineVersion,
  readHeicChatImage,
  resolveAttachmentPath,
} from "./DocumentPromptAccess.js";
import { explicitImage } from "./DocumentPromptBlocks.js";
export { bindDocumentScopes } from "./DocumentPromptAccess.js";
import { isChatMention } from "./ChatMentionReferences.js";
import { effectiveHistory, historyText } from "./ConversationHistory.js";

export interface ApiHistoryBudgetOptions {
  maxMessages?: number;
  maxTotalChars?: number;
  maxMessageChars?: number;
  maxHistoricalImages?: number;
  maxRecentImageMessages?: number;
  maxOlderRefChars?: number;
  modelId?: string | null;
}

const SUPPORTED_VISION_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function normalizeSupportedVisionMime(raw?: string | null): string | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  return SUPPORTED_VISION_MIMES.has(lower) ? lower : null;
}

export async function restoreChatImageAttachments(
  items: PromptAttachment[],
  access: DocumentAccess
): Promise<PromptAttachment[]> {
  const restored: PromptAttachment[] = [];

  for (const item of items) {
    if (item.kind !== "image") {
      restored.push(item);
      continue;
    }
    access.signal?.throwIfAborted();
    // Pasted or pre-send redacted images have no path. A path-backed snapshot must still be
    // authorized, even if its original payload is present in history.
    const rawPath = item.path?.trim() || undefined;
    const normalizedItem = rawPath === item.path ? item : { ...item, path: rawPath };
    const file = rawPath ? await resolveAttachmentPath(rawPath, access) : null;
    if (rawPath && !file?.info.isFile()) {
      restored.push({ ...normalizedItem, dataBase64: undefined });
      continue;
    }
    if (file && normalizedItem.documentRef) {
      const ref = await documentIdentity(file.readablePath, access.signal).catch(() => {
        access.signal?.throwIfAborted();
        return null;
      });
      if (
        !ref ||
        ref.revision !== normalizedItem.documentRef.revision ||
        ref.sourceId !== normalizedItem.documentRef.sourceId
      ) {
        restored.push({ ...normalizedItem, dataBase64: undefined });
        continue;
      }
    }
    if (file && isHeicImageExt(extname(file.readablePath))) {
      const { dataBase64, documentRef } = normalizedItem;
      if (
        dataBase64 &&
        documentRef &&
        isChatImageBase64WithinLimit(dataBase64) &&
        normalizeSupportedVisionMime(normalizedItem.mimeType) &&
        imageMatchesSource(documentRef.revision, inlineVersion(normalizedItem, dataBase64, "base64").revision)
      ) {
        restored.push(normalizedItem);
        continue;
      }
      const image = await readHeicChatImage(file.readablePath, { signal: access.signal }).catch(() => {
        access.signal?.throwIfAborted();
        return null;
      });
      if (
        image &&
        (!documentRef ||
          (image.documentRef.revision === documentRef.revision &&
            image.documentRef.sourceId === documentRef.sourceId))
      ) {
        restored.push({ ...normalizedItem, ...image });
      } else restored.push({ ...normalizedItem, dataBase64: undefined });
      continue;
    }
    if (normalizedItem.dataBase64) {
      if (!isChatImageBase64WithinLimit(normalizedItem.dataBase64)) {
        restored.push({ ...normalizedItem, dataBase64: undefined });
        continue;
      }
      const validMime = normalizeSupportedVisionMime(normalizedItem.mimeType || "image/png");
      if (
        validMime &&
        (!file ||
          !normalizedItem.documentRef ||
          inlineVersion(normalizedItem, normalizedItem.dataBase64, "base64").revision ===
            normalizedItem.documentRef.revision)
      ) {
        restored.push({ ...normalizedItem, mimeType: validMime });
      } else {
        restored.push({ ...normalizedItem, dataBase64: undefined });
      }
      continue;
    }
    const mimeType = file && normalizeSupportedVisionMime(inferImageMimeType(file.readablePath));
    if (file && mimeType) {
      const handle = await open(
        file.readablePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      ).catch(() => null);
      if (handle) {
        try {
          const info = await handle.stat();
          if (
            info.isFile() &&
            info.dev === file.info.dev &&
            info.ino === file.info.ino &&
            info.size > 0 &&
            info.size <= MAX_CHAT_IMAGE_BYTES
          ) {
            const bytes = Buffer.alloc(info.size);
            let read = 0;
            while (read < bytes.length) {
              const chunk = await handle.read(bytes, read, bytes.length - read, read);
              if (!chunk.bytesRead) break;
              read += chunk.bytesRead;
            }
            if (read === bytes.length && (await handle.stat()).ctimeMs === info.ctimeMs) {
              let detected = mimeType;
              try {
                detected = normalizeSupportedVisionMime(detectImageMime(bytes)) ?? mimeType;
              } catch {
                // Keep extension-inferred MIME for legacy/synthetic fixtures without a raster header.
              }
              if (
                !item.documentRef ||
                createHash("sha256").update(bytes).digest("hex") === item.documentRef.revision
              ) {
                restored.push({ ...item, mimeType: detected, dataBase64: bytes.toString("base64") });
                continue;
              }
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
    } else if (att.kind === "quote" && att.quote) {
      const clippedQuote = {
        ...att.quote,
        text: clipHistoricalText(att.quote.text, pastedLimit),
      };
      parts.push(buildQuotedMaterialPromptText(clippedQuote));
    } else if (att.kind === "file") {
      const label = att.relativePath || att.name || att.path || "文件";
      const scopeSuffix = att.docScope?.label ? ` · ${att.docScope.label}` : "";
      const ref = att.documentRef
        ? JSON.stringify({
            sourceId: att.documentRef.sourceId,
            revision: att.documentRef.revision,
            path: att.path,
            allowedNodeIds: att.nodeIds,
            ...(att.docScope ? { docScope: att.docScope } : {}),
          })
        : "仅保留历史名称";
      parts.push(`[历史文件附件：${label}${scopeSuffix} · ${ref}]`);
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
 * OpenAI-compatible/Gemini providers across the full `[...history, currentUserTurn]` list.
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
  access: DocumentAccess,
  restoreMentions?: (items: PromptAttachment[], fromHistory: boolean) => Promise<PromptAttachment[]>,
  budget?: ApiHistoryBudgetOptions
): Promise<ApiChatTurnMessage[]> {
  // Unspecified budgets deliberately have no implicit cutoff. Only an
  // actual turn constraint may reduce the selected history.
  const maxMessages = Math.max(0, budget?.maxMessages ?? Infinity);
  const maxTotalChars = Math.max(0, budget?.maxTotalChars ?? Infinity);
  const maxSingleMsgChars = Math.max(0, budget?.maxMessageChars ?? Infinity);
  const maxHistoricalImages = Math.max(0, budget?.maxHistoricalImages ?? Infinity);
  const maxRecentImageMessages = Math.max(0, budget?.maxRecentImageMessages ?? Infinity);
  const maxOlderRefChars = Math.max(0, budget?.maxOlderRefChars ?? Infinity);
  const candidates = maxMessages ? effectiveHistory(messages).slice(-maxMessages) : [];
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
      Math.min(maxSingleMsgChars, maxTotalChars)
    );
    summaryEntry = { role: "user", content: summaryText };
    reservedSummaryCost = summaryText.length;
  }

  const selectedReverse: ApiChatTurnMessage[] = [];
  // The last complete exchange takes precedence over a long summary. Reserve
  // summary space before considering any earlier exchanges.
  let remainingChars = maxTotalChars;
  let completeLength = 0;
  let remainingImages = maxHistoricalImages;
  let seenUserMessagesFromEnd = 0;
  let includedSummaryIndex = false;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const message = candidates[i];
    if (i === latestSystemSummaryIdx) {
      if (summaryEntry && reservedSummaryCost <= maxTotalChars) {
        selectedReverse.push(summaryEntry);
        includedSummaryIndex = true;
      }
      continue;
    }
    if (message.role === "system") continue;

    const ageFromEnd = candidates.length - 1 - i;
    if (message.role === "user") seenUserMessagesFromEnd += 1;

    let content = historyText(message);
    let images: ApiChatTurnMessage["images"];

    const msgAttachments = message.attachments ?? [];
    if (message.role === "user" && msgAttachments.length > 0) {
      const nonImageParts = summarizeNonImageAttachments(
        msgAttachments,
        ageFromEnd > 0 ? Math.min(maxOlderRefChars, maxSingleMsgChars) : maxSingleMsgChars
      );
      if (nonImageParts.length > 0) {
        content = content ? `${nonImageParts.join("\n\n")}\n\n${content}` : nonImageParts.join("\n\n");
      }

      if (msgAttachments.some((item) => item.kind === "image")) {
        const imgAttachments = msgAttachments.filter((item) => item.kind === "image");
        const modelVisionAllowed = !budget?.modelId || modelSupportsVision(budget.modelId) !== false;
        const canAttachImages =
          modelVisionAllowed && seenUserMessagesFromEnd <= maxRecentImageMessages && remainingImages > 0;
        if (canAttachImages) {
          const items = await restoreChatImageAttachments(getAttachments(message), access);
          const selectedImages: NonNullable<ApiChatTurnMessage["images"]> = [];
          const omitted: string[] = [];
          for (const item of items) {
            if (item.kind !== "image") continue;
            const mime = normalizeSupportedVisionMime(item.mimeType || "image/png");
            if (!mime || !item.dataBase64 || remainingImages <= 0) {
              omitted.push(item.name);
              continue;
            }
            selectedImages.push(explicitImage(item, mime, item.dataBase64));
            remainingImages--;
          }
          if (selectedImages.length) images = selectedImages;
          if (omitted.length) {
            content =
              `${content}\n[另有 ${omitted.length} 张历史图片附件未重复发送，文件可能已变化、不可访问或超出本轮预算：${omitted.join("、")}]`.trim();
          }
        } else {
          const names = imgAttachments.map((img) => img.name || "图片").join("、");
          content = `${content}\n[历史图片附件已省略：${names}]`.trim();
        }
      }

      if (restoreMentions && msgAttachments.some(isChatMention)) {
        const references = await restoreMentions(msgAttachments.filter(isChatMention), true);
        let body = references
          .map((item) => item.resolvedReferenceText)
          .filter(Boolean)
          .join("\n\n");
        if (body) {
          const refLimit = ageFromEnd > 0 ? Math.min(maxOlderRefChars, maxSingleMsgChars) : maxSingleMsgChars;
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

    const effectiveCost =
      content.length +
      message.role.length +
      4 +
      (images?.reduce((cost, img) => cost + img.dataBase64.length, 0) ?? 0);
    if (remainingChars < effectiveCost || content.length > maxSingleMsgChars) {
      if (!completeLength)
        throw new Error("最近一轮问答超出可带入的上下文，无法完整发送。请压缩历史或另开对话。");
      // Drop a partially selected older turn, even when a summary would
      // otherwise hide its orphan leading assistant message.
      selectedReverse.length = completeLength;
      break;
    }

    remainingChars -= effectiveCost;
    selectedReverse.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content: content || (images?.length ? "[图片附件]" : ""),
      images: images && images.length > 0 ? images : undefined,
    });
    if (message.role === "user") {
      if (!completeLength && summaryEntry) {
        if (reservedSummaryCost <= remainingChars) remainingChars -= reservedSummaryCost;
        else summaryEntry = null;
      }
      completeLength = selectedReverse.length;
    }
  }

  const ordered = selectedReverse.reverse();
  if (summaryEntry && !includedSummaryIndex) {
    ordered.unshift(summaryEntry);
  }
  return cleanHistoryEntries(ordered);
}
