import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type {
  MessageRecord,
  PromptAttachment,
  ProviderId,
  ProviderMentionRuleItem,
} from "../../../packages/shared/src/Types.js";
import type { VeloomDatabase } from "./Database.js";
import { collectProviderRules, findProviderRule } from "./ProviderMentionHelpers.js";

export function isChatMention(item: PromptAttachment): boolean {
  return item.kind === "rule" || item.kind === "conversation" || item.kind === "plugin";
}

async function readRuleReference(candidate: ProviderMentionRuleItem): Promise<string> {
  const canonical = candidate.id.slice("rule:".length);
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return "";
  try {
    if ((await realpath(candidate.path)) !== canonical) return "";
    const opened = await handle.stat();
    const current = await stat(canonical);
    if (!opened.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) return "";
    const maxChars = 16_000;
    const buffer = Buffer.alloc(Math.min(opened.size, maxChars * 4 + 4));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead).trim();
    const clipped =
      text.length > maxChars || opened.size > bytesRead
        ? `${text.slice(0, maxChars)}\n…（规则正文已截断）`
        : text;
    return `<referenced_rule name="${candidate.name}" scope="${candidate.sourceLabel}" path="${candidate.relativePath}">\n${clipped}\n</referenced_rule>`;
  } catch {
    return "";
  } finally {
    await handle.close();
  }
}

function conversationReference(title: string, sessionId: string, messages: MessageRecord[]): string {
  const turns: string[] = [];
  let chars = 0;
  for (const message of messages.slice(-12)) {
    const text = message.content.trim();
    if (!text) continue;
    const role = message.role === "system" ? "系统摘要" : message.role === "user" ? "用户" : "助手";
    const line = `${role}：${text.length > 900 ? text.slice(0, 900) + "…" : text}`;
    if (turns.length && chars + line.length > 6000) break;
    chars += line.length;
    turns.push(line);
  }
  return `<referenced_conversation title="${title}" session_id="${sessionId}">\n${turns.join("\n\n") || "（该历史对话暂无可提取正文）"}\n</referenced_conversation>`;
}

export function createChatMentionResolver(db: VeloomDatabase, providerId: ProviderId, projectRoot: string) {
  let rules: Promise<ProviderMentionRuleItem[]> | undefined;
  return async (items: PromptAttachment[], fromHistory: boolean): Promise<PromptAttachment[]> => {
    return Promise.all(
      items.map(async (item) => {
        if (!isChatMention(item)) return item;
        if (fromHistory && typeof item.resolvedReferenceText === "string") return item;
        // The renderer supplies the reference identity. Only the desktop resolves its model-facing contents.
        let text = "";
        if (item.kind === "rule" && item.path) {
          rules ??= collectProviderRules(providerId, projectRoot);
          const candidate = findProviderRule(await rules, item.path, item.id);
          if (candidate) text = await readRuleReference(candidate);
        } else if (item.kind === "conversation" && item.sessionId) {
          const session = db.getSession(item.sessionId);
          if (session)
            text = conversationReference(session.title || item.name, session.id, db.listMessages(session.id));
        } else if (item.kind === "plugin") {
          const description = (item.previewText || item.name).trim();
          text = `<referenced_plugin name="${item.name}" source="${item.sourceLabel || "插件"}">\n${description}\n用户已显式引用该插件/MCP 能力，请优先结合其提供的工具、技能或数据接口完成本次任务。\n</referenced_plugin>`;
        }
        return { ...item, resolvedReferenceText: text };
      })
    );
  };
}
