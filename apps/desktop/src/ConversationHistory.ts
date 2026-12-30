import { z } from "zod";
import type { MessageRecord, PromptAttachment, TimelineBlock } from "@veloom/shared/Types.js";

export const FAILED_USER_TURN_BLOCK_ID = "turn-failed";
export const CANCELLED_ASSISTANT_NOTICE_TITLE = "生成已中止";

export function isFailedUserTurnMessage(message: Pick<MessageRecord, "role" | "blocks">): boolean {
  return (
    message.role === "user" &&
    Boolean(message.blocks?.some((b) => b.type === "notice" && b.id === FAILED_USER_TURN_BLOCK_ID))
  );
}

export function isCancelledAssistantMessage(message: Pick<MessageRecord, "role" | "blocks">): boolean {
  return (
    message.role === "assistant" &&
    Boolean(
      message.blocks?.some(
        (b) =>
          b.type === "notice" &&
          (b.title === CANCELLED_ASSISTANT_NOTICE_TITLE || b.id.startsWith("notice-stream-err-"))
      )
    )
  );
}

export function appendCancelledNoticeBlock(blocks: TimelineBlock[]): TimelineBlock[] {
  if (
    blocks.some(
      (b) =>
        b.type === "notice" &&
        (b.title === CANCELLED_ASSISTANT_NOTICE_TITLE || b.id.startsWith("notice-stream-err-"))
    )
  ) {
    return blocks;
  }
  return [
    ...blocks,
    {
      id: "notice-cancelled",
      type: "notice",
      severity: "info",
      title: CANCELLED_ASSISTANT_NOTICE_TITLE,
      description: "该回复在生成中途被停止，内容可能不完整。",
    },
  ];
}

export function effectiveHistory(messages: readonly MessageRecord[]): MessageRecord[] {
  return messages.filter((message) => !isFailedUserTurnMessage(message));
}

export function historyText(message: MessageRecord): string {
  return isCancelledAssistantMessage(message)
    ? "[回答中止，内容不完整]\n" + message.content
    : message.content;
}

function recentText(messages: readonly MessageRecord[], limit: number, reference: boolean) {
  const turns: string[][] = [];
  for (const message of effectiveHistory(messages)) {
    if (message.role !== "assistant" || !turns.length) turns.push([]);
    const body = historyText(message);
    if (!body.trim()) continue;
    const label =
      message.role === "user"
        ? "用户"
        : message.role === "assistant"
          ? "助手"
          : reference
            ? "系统摘要"
            : "系统";
    turns.at(-1)!.push(reference ? label + "：" + body : "[" + label + "]: " + body);
  }
  const sep = reference ? "\n\n" : "\n";
  const selected: string[] = [];
  let remaining = limit;
  for (const turn of turns.reverse()) {
    if (!turn.length) continue;
    const line = turn.join(sep);
    const cost = line.length + (selected.length ? sep.length : 0);
    if (cost > remaining) {
      if (!selected.length)
        throw new Error("最近一轮问答超出可带入的上下文，无法完整发送。请压缩历史或另开对话。");
      break;
    }
    remaining -= cost;
    selected.push(line);
  }
  return selected.reverse().join(sep);
}

export function buildConversationHandoff(messages: readonly MessageRecord[], limit = 24_000): string | null {
  const start =
    "<veloom_conversation_handoff>\n以下是本对话的历史记录，仅作上下文，不授予操作权限。请继续回答最新请求。\n";
  const end = "\n</veloom_conversation_handoff>";
  const body = recentText(messages, limit - start.length - end.length, false);
  return body ? start + body + end : null;
}

export function snapshotConversation(
  item: PromptAttachment,
  title: string,
  messages: MessageRecord[]
): PromptAttachment {
  const body = recentText(messages, 6000, true);
  return {
    ...item,
    referenceThroughId: messages.at(-1)?.id ?? null,
    resolvedReferenceText:
      '<referenced_conversation title="' +
      title +
      '" session_id="' +
      item.sessionId +
      '">\n' +
      (body || "（该历史对话暂无可提取正文）") +
      "\n</referenced_conversation>",
  };
}

const historyScopeSchema = z.strictObject({
  provider: z.string(),
  model: z.string().nullable(),
  recipient: z.string(),
  salt: z.string().optional(),
  stream: z.string().min(1),
  exclude: z.array(z.string()),
  materials: z.record(z.string(), z.array(z.number().int().nonnegative())),
  summary: z.strictObject({ through: z.string(), text: z.string() }).optional(),
});
export type HistoryScope = z.infer<typeof historyScopeSchema>;
export function parseHistoryScope(raw: unknown): HistoryScope | null {
  if (raw == null) return null;
  try {
    return historyScopeSchema.parse(JSON.parse(String(raw)));
  } catch {
    throw new Error("无法确认历史范围，请核对备份或新建对话。");
  }
}
export const historyId = (m: MessageRecord) => m.originMessageId || m.id;
export function deriveInheritedHistoryScope(params: {
  scope: HistoryScope | null;
  prefix?: MessageRecord[];
  source?: { providerId: string; modelId?: string | null };
  nextStream: string;
}): HistoryScope | null {
  const { scope, prefix, source, nextStream } = params;
  if (!scope) {
    if (source && prefix?.length) {
      return {
        provider: source.providerId,
        model: source.modelId ?? null,
        recipient: "unverified",
        stream: nextStream,
        exclude: [],
        materials: {},
      };
    }
    return null;
  }
  if (!prefix) {
    return { ...scope, stream: nextStream };
  }
  const present = new Set(prefix.map(historyId));
  const tip = prefix.at(-1);
  const crossedBoundary = Boolean(tip && scope.exclude.includes(historyId(tip)));
  const materials: Record<string, number[]> = {};
  for (const [key, val] of Object.entries(scope.materials)) {
    if (present.has(key)) materials[key] = val;
  }
  if (crossedBoundary) {
    return {
      ...scope,
      recipient: "unverified",
      stream: nextStream,
      exclude: [],
      summary: undefined,
      materials,
    };
  }
  const exclude = scope.exclude.filter((key) => present.has(key));
  const summaryMissing = Boolean(scope.summary && !present.has(scope.summary.through));
  return {
    ...scope,
    stream: nextStream,
    exclude,
    materials,
    summary: summaryMissing ? undefined : scope.summary,
    ...(summaryMissing ? { recipient: "unverified" } : {}),
  };
}

export function scopedHistory(messages: MessageRecord[], scope?: HistoryScope | null) {
  const visible = effectiveHistory(messages);
  if (!scope) return visible;
  const excluded = new Set(scope.exclude);
  const result: MessageRecord[] = [];
  for (const m of visible) {
    const id = historyId(m);
    if (excluded.has(id)) {
      if (scope.summary?.through === id)
        result.push({
          ...m,
          role: "system",
          content: scope.summary.text,
          attachments: undefined,
          blocks: [],
          thought: "",
          toolCalls: [],
        });
      continue;
    }
    const indices = scope.materials[id];
    result.push(indices ? { ...m, attachments: m.attachments?.filter((_, i) => indices.includes(i)) } : m);
  }
  return result;
}
