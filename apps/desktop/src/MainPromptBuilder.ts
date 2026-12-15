import { matterSelectionKey } from "../../../packages/shared/src/MatterAttachment.js";
import type * as acp from "@agentclientprotocol/sdk";
import type { MessageRecord, PromptAttachment } from "../../../packages/shared/src/Types.js";
import { MAX_CHAT_IMAGES_PER_MESSAGE } from "./ChatAttachments.js";
import { prepareChatMatters, type ChatMatterReferences } from "./ChatMatterReferences.js";
import { normalizeSupportedVisionMime } from "./ChatImageHistory.js";
import { compileFileAttachmentForPrompt } from "./DocumentPromptCompiler.js";
import { assemblePromptContentBlocks } from "./SessionAutoTitle.js";
import { assertInsideProject, type MainRuntime } from "./MainRuntime.js";

export function buildConversationHandoff(all: MessageRecord[]): string | null {
  if (all.length === 0) return null;
  const recent = all.slice(-8);
  const lines: string[] = [];
  let totalChars = 0;
  const MAX_TOTAL = 6000;
  const MAX_TURN = 750;
  for (const msg of recent) {
    const roleLabel = msg.role === "user" ? "用户" : msg.role === "assistant" ? "助手" : "系统";
    const body = (msg.content || "").trim();
    if (!body) continue;
    const clipped = body.length > MAX_TURN ? `${body.slice(0, MAX_TURN)}…` : body;
    const line = `[${roleLabel}]: ${clipped}`;
    if (totalChars + line.length > MAX_TOTAL) break;
    lines.push(line);
    totalChars += line.length;
  }
  if (lines.length === 0) return null;
  return [
    "<veloom_conversation_handoff>",
    "以下是当前对话在此前的历史摘要（因切换 AI 引擎或重启应用重新建立了 ACP 会话）。请自然承接上下文继续回答用户的最新请求，无需重复开场白：",
    ...lines,
    "</veloom_conversation_handoff>",
  ].join("\n");
}

export async function buildPromptBlocks(
  rt: MainRuntime,
  params: {
    text: string;
    attachments?: PromptAttachment[];
    matters?: ChatMatterReferences;
    projectRoot: string;
    projectId?: string;
    loomInjection?: string | null;
    handoff?: string | null;
  }
): Promise<acp.ContentBlock[]> {
  const refLines: string[] = [];
  const imageBlocks: acp.ContentBlock[] = [];
  const attachments = params.attachments ?? [];
  let matters = params.matters;
  const assertInside = (targetPath: string, projectRoot: string, allowMissing?: boolean) =>
    assertInsideProject(rt, targetPath, projectRoot, allowMissing);

  for (const att of attachments) {
    if (att.kind === "image" && att.dataBase64) {
      const validMime = normalizeSupportedVisionMime(att.mimeType || "image/png");
      if (validMime && imageBlocks.length < MAX_CHAT_IMAGES_PER_MESSAGE) {
        imageBlocks.push({
          type: "image",
          mimeType: validMime,
          data: att.dataBase64,
        });
      } else if (!validMime) {
        refLines.push(
          `[图片文件（模型不直接支持该图像编码 ${att.mimeType || "unknown"}）：${att.relativePath || att.name}]`
        );
      }
    } else if (att.kind === "file" && att.path) {
      const remainingBudget = Math.max(0, MAX_CHAT_IMAGES_PER_MESSAGE - imageBlocks.length);
      const compiled = await compileFileAttachmentForPrompt({
        attachment: att,
        projectRoot: params.projectRoot,
        authorizedLocalPaths: rt.authorizedChatLocalPaths,
        assertInsideProject: assertInside,
        remainingImageBudget: remainingBudget,
        imageIndexOffset: imageBlocks.length,
      });
      refLines.push(compiled.textRef);
      for (const img of compiled.images) {
        imageBlocks.push({
          type: "image",
          mimeType: img.mimeType,
          data: img.data,
        });
      }
    } else if (att.kind === "pasted_text" && att.previewText) {
      const safeName = (att.name || "粘贴文本").replace(/"/g, "'");
      refLines.push(`<veloom_pasted_text name="${safeName}">\n${att.previewText}\n</veloom_pasted_text>`);
    } else if (att.kind === "loom_note") {
      matters ??= await prepareChatMatters(rt, attachments);
      if (!matters) throw new Error("请重新选择脉络事项");
      refLines.push(att.brief ? matters.prompt(matterSelectionKey(att)) : matters.prompt(att.id));
    } else if (
      (att.kind === "rule" || att.kind === "conversation" || att.kind === "plugin") &&
      att.resolvedReferenceText
    ) {
      refLines.push(att.resolvedReferenceText);
    }
  }

  if (!params.matters && matters) await matters.assertCurrent();
  return assemblePromptContentBlocks({
    text: params.text,
    refLines,
    handoff: params.handoff,
    loomInjection: params.loomInjection,
    imageBlocks,
  });
}
