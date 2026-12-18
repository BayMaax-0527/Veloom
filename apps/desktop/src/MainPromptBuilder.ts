import { assertProjectFileIdentities } from "./ProjectFileIdentity.js";
import { matterSelectionKey } from "../../../packages/shared/src/MatterAttachment.js";
import type * as acp from "@agentclientprotocol/sdk";
import type { PromptAttachment } from "../../../packages/shared/src/Types.js";
import { MAX_CHAT_IMAGES_PER_MESSAGE } from "./ChatAttachments.js";
import { prepareChatMatters, type ChatMatterReferences } from "./ChatMatterReferences.js";
import { isChatMention } from "./ChatMentionReferences.js";
import { normalizeSupportedVisionMime } from "./ChatImageHistory.js";
import { compileFileAttachmentForPrompt } from "./DocumentPromptCompiler.js";
import { assemblePromptContentBlocks } from "./SessionAutoTitle.js";
export { buildConversationHandoff } from "./DatabaseMessages.js";
import { assertInsideProject, type MainRuntime } from "./MainRuntime.js";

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
    } else if (isChatMention(att) && att.resolvedReferenceText) {
      refLines.push(att.resolvedReferenceText);
    }
  }

  // A file can be replaced while the provider or tools are starting up. Recheck the
  // complete batch before any compiled data is allowed to leave the host.
  await assertProjectFileIdentities(attachments, {
    projectRoot: params.projectRoot,
    assertInsideProject: assertInside,
  });
  if (!params.matters && matters) await matters.assertCurrent();
  return assemblePromptContentBlocks({
    text: params.text,
    refLines,
    handoff: params.handoff,
    loomInjection: params.loomInjection,
    imageBlocks,
  });
}
