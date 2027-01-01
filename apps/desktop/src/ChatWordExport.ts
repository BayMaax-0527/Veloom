import { chatPanelExport, type PanelReader } from "./LoomiBriefContent.js";
import { fileURLToPath } from "node:url";
import { getActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import { nativeImage } from "electron";
import {
  generateDocxBuffer,
  markdownToDocxSections,
  type DocxSectionSpec,
} from "@veloom/shared/OfficeDeliverables.js";
import { getRenderableBlocks, summaryBlocks } from "@veloom/shared/Timeline.js";
import { sanitizeWindowsSafeFilename } from "@veloom/shared/WinFsHelpers.js";
import type { MessageRecord, PromptAttachment, SessionRecord } from "@veloom/shared";
import { restoreChatImageAttachments } from "./ChatImageHistory.js";
import { readCliScreenshotDataUrl } from "./CliToolMediaStore.js";
import { isCancelledAssistantMessage, isFailedUserTurnMessage } from "./DatabaseMessages.js";
import { assertInsideProject, type MainRuntime } from "./MainRuntime.js";

export function formatSessionMarkdownExport(params: {
  sess: SessionRecord;
  projectName?: string | null;
  messages: MessageRecord[];
  readPanel?: PanelReader;
  messageId?: string;
}): { ok: true; markdown: string; defaultName: string } | { ok: false; error: string } {
  const { sess, projectName, messages, messageId } = params;
  const safeFileTitle = (raw: string): string =>
    sanitizeWindowsSafeFilename(raw, {
      fallback: t("rt.export.defaultFileTitle"),
      maxLength: 48,
    });
  const locale = getActiveLocale();
  const formatBody = (msg: MessageRecord): string => {
    let base = msg.content.trim() || t("rt.export.emptyBody");
    const read = params.readPanel;
    if (read && msg.role === "assistant") {
      const panels = summaryBlocks(getRenderableBlocks(msg)).flatMap((b) =>
        b.type === "text"
          ? chatPanelExport(
              read,
              { kind: "chat", messageId: msg.id, sessionId: msg.sessionId, blockId: b.id },
              b.text
            ).snapshots
          : []
      );
      if (panels.length) base += "\n\n" + panels.join("\n\n");
    }
    if (isCancelledAssistantMessage(msg)) return `${base}\n\n> ${t("rt.export.cancelledTag")}`;
    if (isFailedUserTurnMessage(msg)) return `${base}\n\n> ${t("rt.export.failedTag")}`;
    return base;
  };
  if (messageId) {
    const msg = messages.find((m) => m.id === messageId);
    if (!msg) return { ok: false, error: "未找到该条消息" };
    const heading = msg.content
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find(Boolean);
    return {
      ok: true,
      defaultName: `${safeFileTitle(heading || sess.title)}.md`,
      markdown: [
        `# ${heading || sess.title}`,
        "",
        t("rt.export.singleQuoteHeader", {
          title: sess.title,
          time: new Date(msg.createdAt).toLocaleString(locale),
        }),
        "",
        formatBody(msg),
        "",
      ].join("\n"),
    };
  }
  const lines: string[] = [
    `# ${sess.title}`,
    "",
    t("rt.export.metaProject", { name: projectName ?? t("rt.export.localWorkspace") }),
    t("rt.export.metaEngine", {
      engine: `${sess.providerId}${sess.modelId ? ` (${sess.modelId})` : ""}`,
    }),
    t("rt.export.metaTime", { time: new Date().toLocaleString(locale) }),
    "",
    "---",
    "",
  ];
  for (const msg of messages) {
    const roleName =
      msg.role === "user"
        ? t("rt.export.roleUser")
        : msg.role === "assistant"
          ? t("rt.export.roleAssistant")
          : t("rt.export.roleSummary");
    const ts = new Date(msg.createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    lines.push(`## ${t("rt.export.turnHeading", { role: roleName, time: ts })}`, "");
    lines.push(formatBody(msg), "", "---", "");
  }
  return { ok: true, defaultName: `${safeFileTitle(sess.title)}.md`, markdown: lines.join("\n") };
}

function imageSection(attachment: PromptAttachment): DocxSectionSpec {
  const { dataBase64, name } = attachment;
  const fallback = { paragraphs: [t("rt.export.imageLine", { name })] };
  if (!dataBase64) return fallback;
  const bytes = Buffer.from(dataBase64.replace(/^data:[^,]*;base64,/i, ""), "base64");
  let image: DocxSectionSpec["image"];
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    image = {
      format: "png",
      bytes,
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      alt: name,
    };
  } else if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) {
    image = { format: "gif", bytes, width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), alt: name };
  } else if (bytes.length >= 26 && bytes.toString("ascii", 0, 2) === "BM" && bytes.readUInt32LE(14) >= 40) {
    image = {
      format: "bmp",
      bytes,
      width: bytes.readInt32LE(18),
      height: Math.abs(bytes.readInt32LE(22)),
      alt: name,
    };
  } else {
    const decoded = nativeImage.createFromBuffer(bytes);
    if (!decoded.isEmpty()) {
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
      image = {
        format: jpeg ? "jpg" : "png",
        bytes: jpeg ? bytes : decoded.toPNG(),
        ...decoded.getSize(),
        alt: name,
      };
    }
  }
  return image && image.width > 0 && image.height > 0 ? { image } : fallback;
}

export async function generateChatWord(
  rt: MainRuntime,
  project: { path: string; name: string } | null | undefined,
  messages: MessageRecord[],
  title: string,
  wholeSession: boolean
): Promise<Buffer> {
  const sections: DocxSectionSpec[] = [];
  const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
  const customCodexHome = rt.cachedPreferences.runtimeEnv?.customVars?.CODEX_HOME?.trim() || undefined;
  const loadImages = (items: PromptAttachment[]) =>
    project
      ? restoreChatImageAttachments(items, {
          projectRoot: project.path,
          authorizedLocalPaths: rt.authorizedChatLocalPaths,
          assertInsideProject: (path, root) => assertInsideProject(rt, path, root),
          dataDir: rt.dataDir,
          protectedFilePatterns: policy?.protectedFilePatterns,
        })
      : Promise.resolve(items);
  const locale = getActiveLocale();
  for (const message of messages) {
    if (wholeSession) {
      const role =
        message.role === "user"
          ? t("rt.export.roleUser")
          : message.role === "assistant"
            ? t("rt.export.roleAssistant")
            : t("rt.export.roleSummary");
      const time = new Date(message.createdAt).toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
      });
      sections.push({ heading: t("rt.export.turnHeading", { role, time }), level: 2 });
    }
    const start = sections.length;
    const items = message.attachments?.length ? rt.db.getMessageAttachmentsForPrompt(message) : [];
    for (const att of await loadImages(items)) {
      sections.push(
        att.kind === "image"
          ? imageSection(att)
          : { paragraphs: [t("rt.export.attachmentLine", { name: att.name })] }
      );
    }
    const blocks = summaryBlocks(getRenderableBlocks(message));
    for (const block of blocks) {
      if (block.type === "text") {
        const content =
          message.role === "assistant"
            ? chatPanelExport(
                (request) => rt.db.surface(request),
                { kind: "chat", messageId: message.id, sessionId: message.sessionId, blockId: block.id },
                block.text
              ).text
            : block.text;
        sections.push(...markdownToDocxSections(content));
      }
      if (block.type !== "image") continue;
      const url = block.url ?? "";
      const alt = block.alt || t("rt.export.chatImageAlt");
      const image: PromptAttachment = {
        id: block.id,
        kind: "image",
        name: alt,
        mimeType: block.mimeType,
        dataBase64: block.dataBase64 || /^data:image\/[^,]+;base64,(.+)$/i.exec(url)?.[1],
      };
      const localCandidate = block.localPath || block.relativePath || "";
      if (!image.dataBase64 && localCandidate) {
        if (block.storageScope === "cli_temp" && block.localPath) {
          const cliLoaded = await readCliScreenshotDataUrl(block.localPath, {
            dataDir: rt.dataDir,
            codexHome: customCodexHome,
          }).catch(() => null);
          if (cliLoaded?.dataUrl) {
            image.dataBase64 = cliLoaded.dataUrl.replace(/^data:[^,]*;base64,/i, "");
            image.mimeType = cliLoaded.mimeType;
          }
        }
        if (!image.dataBase64) {
          image.path = localCandidate;
        }
      } else if (!image.dataBase64 && url && !/^https?:\/\//i.test(url)) {
        try {
          image.path = url.startsWith("file:") ? fileURLToPath(url) : url;
        } catch {
          /* unusable local URI */
        }
      }
      if (!image.dataBase64 && !image.path && /^https?:\/\//i.test(url))
        sections.push({ paragraphs: [`${alt}：${url}`] });
      else sections.push(imageSection((await loadImages([image]))[0]));
    }
    if (!blocks.some((block) => block.type === "text") && message.content.trim()) {
      sections.push(...markdownToDocxSections(message.content));
    }
    if (isCancelledAssistantMessage(message)) {
      sections.push({ paragraphs: [t("rt.export.cancelledTag")] });
    }
    if (isFailedUserTurnMessage(message)) {
      sections.push({ paragraphs: [t("rt.export.failedTag")] });
    }
    if (start === sections.length) sections.push({ paragraphs: [t("rt.export.emptyBody")] });
  }
  return generateDocxBuffer({
    title,
    subtitle: t("rt.export.wordSubtitle", { name: project?.name ?? t("rt.export.localWorkspace") }),
    sections,
  });
}
