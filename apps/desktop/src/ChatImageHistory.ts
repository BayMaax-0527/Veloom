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

export async function buildApiChatHistory(
  messages: MessageRecord[],
  getAttachments: (message: MessageRecord) => PromptAttachment[],
  access: ImageAccess,
  restoreMentions?: (items: PromptAttachment[], fromHistory: boolean) => Promise<PromptAttachment[]>
): Promise<ApiChatTurnMessage[]> {
  const history: ApiChatTurnMessage[] = [];
  for (const message of messages.slice(-18)) {
    const entry: ApiChatTurnMessage = {
      role: message.role === "assistant" ? "assistant" : "user",
      content: message.role === "system"
        ? `<veloom_compacted_history>\n${message.content}\n</veloom_compacted_history>`
        : message.content,
    };
    if (message.role === "user" && message.attachments?.some((item) => item.kind === "image")) {
      const items = await restoreChatImageAttachments(getAttachments(message), access);
      entry.images = items.flatMap((item) => item.kind === "image" && item.dataBase64
        ? [{ mimeType: item.mimeType || "image/png", dataBase64: item.dataBase64 }] : []);
    }
    if (message.role === "user" && restoreMentions && message.attachments?.some(isChatMention)) {
      const references = await restoreMentions(message.attachments.filter(isChatMention), true);
      const body = references.map((item) => item.resolvedReferenceText).filter(Boolean).join("\n\n");
      if (body) entry.content = `<veloom_referenced_context>\n${body}\n</veloom_referenced_context>\n\n${message.content}`;
    }
    history.push(entry);
  }
  return history;
}
