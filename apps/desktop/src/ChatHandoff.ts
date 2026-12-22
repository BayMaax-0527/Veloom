import { createHash, randomUUID } from "node:crypto";
import { resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import type {
  ApiProviderProfile,
  HistoryPreviewEvent,
  MessageRecord,
  PromptAttachment,
  SessionRecord,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import { historyId, historyText, scopedHistory, type HistoryScope } from "./ConversationHistory.js";
import { type MainRuntime, sendEvent } from "./MainRuntime.js";

function recipient(stream: string, profile?: ApiProviderProfile | null) {
  return profile
    ? createHash("sha256")
        .update(
          JSON.stringify([
            stream,
            profile.id,
            profile.baseUrl,
            profile.protocol,
            profile.apiKey,
            Object.entries(profile.headers ?? {}).sort(),
          ])
        )
        .digest("hex")
    : "cli";
}
function transcript(items: MessageRecord[], excerpt = false) {
  return items
    .map((m) => {
      const text = historyText(m);
      const body = excerpt && text.length > 320 ? text.slice(0, 192) + " … " + text.slice(-128) : text;
      return "[" + m.role + "] " + body;
    })
    .join("\n\n");
}
export function localExcerpt(items: MessageRecord[]) {
  let last = items.findLastIndex((m) => m.role === "user");
  if (last < 0) last = Math.max(0, items.length - 1);
  const earlier = items.slice(0, last);
  const excerpt = earlier.length > 8 ? [...earlier.slice(0, 2), ...earlier.slice(-6)] : earlier;
  return [
    earlier.length ? "[本机摘录，省略部分早期内容]\n" + transcript(excerpt, true) : "",
    transcript(items.slice(last)),
  ]
    .filter(Boolean)
    .join("\n\n");
}
async function decide(rt: MainRuntime, event: HistoryPreviewEvent, signal: AbortSignal) {
  signal.throwIfAborted();
  const { requestId, sessionId } = event;
  const raw = await new Promise<string | null>((resolve) => {
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, 180000);
    function finish(value: string | null) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (rt.pendingPermissions.delete(requestId))
        sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      resolve(value);
    }
    rt.pendingPermissions.set(requestId, { sessionId, resolve: finish });
    signal.addEventListener("abort", cancel, { once: true });
    sendEvent(rt, event);
  });
  signal.throwIfAborted();
  if (!raw) throw new Error("已取消交接，本次没有发送。");
  const choice = JSON.parse(raw);
  if (!["full", "summary", "independent"].includes(choice?.mode) || !Array.isArray(choice.selected))
    throw new Error("交接选择无效");
  if (
    (choice.mode === "full" ? event.full : choice.mode === "summary" ? event.summary : "").length >
    event.limit
  )
    throw new Error("所选历史超过容量，请缩小范围。");
  return choice as { mode: "full" | "summary" | "independent"; selected: string[] };
}

function safeOrigin(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed) ?? URL.parse(`https://${trimmed}`);
  return parsed?.origin ?? null;
}

export async function prepareHandoff(
  rt: MainRuntime,
  session: SessionRecord,
  profile: ApiProviderProfile | null | undefined,
  raw: MessageRecord[],
  handles: PromptAttachment[],
  text: string,
  signal: AbortSignal,
  brief: boolean,
  retry?: MessageRecord,
  skipForNativeCommand = false
) {
  const id = session.id;
  const hasScopeSupport = typeof rt.db.historyScope === "function";
  const previous = hasScopeSupport ? rt.db.historyScope(id) : undefined;
  const model = session.modelId || profile?.defaultModel || profile?.models[0] || null;
  const old = previous?.stream ?? randomUUID();
  const salt = previous?.salt ?? old;
  const visible = scopedHistory(raw, previous);
  const source = previous?.provider ?? visible.findLast((m) => m.providerId)?.providerId ?? retry?.providerId;
  const retryId = retry && historyId(retry);
  const removed = retryId && previous?.materials[retryId];
  const outside =
    retryId && (previous?.exclude.includes(retryId) || (removed && removed.length !== handles.length));
  const changed =
    !brief &&
    !skipForNativeCommand &&
    (outside ||
      ((visible.length > 0 || retry) &&
        ((source && source !== session.providerId) ||
          (previous && (previous.model !== model || previous.recipient !== recipient(salt, profile))))));
  const stream = changed || retry ? randomUUID() : old;
  const scope: HistoryScope = {
    ...previous,
    provider: session.providerId,
    model,
    stream,
    salt,
    recipient: recipient(salt, profile),
    exclude: previous?.exclude ?? [],
    materials: { ...previous?.materials },
  };
  let notice: TimelineBlock | undefined;
  let restrictsHistory = false;
  if (changed) {
    const snapshot = JSON.stringify([rt.db.historyScope(id), rt.db.listMessages(id)]);
    const byId = new Map(raw.map((m) => [m.id, m]));
    const materials = visible.flatMap((m) => {
      const original = byId.get(m.id)!;
      const prior = previous?.materials[historyId(m)];
      if (m.role !== "user") return [];
      return (original.attachments ?? []).flatMap((a, i) =>
        prior && !prior.includes(i)
          ? []
          : [
              {
                id: historyId(m) + ":" + i,
                name: a.name,
                selectable: Boolean(profile && !a.path && (a.kind === "pasted_text" || a.kind === "image")),
              },
            ]
      );
    });
    const full = transcript(visible);
    const summary = localExcerpt(visible);
    const limit = Math.max(
      0,
      Math.min(
        profile ? 96000 : 23500,
        resolveModelContextWindow(model) - 12288 - text.length - 2048 * handles.length
      )
    );
    const target = [
      profile?.name ? profile.name + " (" + session.providerId + ")" : session.providerId,
      model,
      profile ? safeOrigin(profile.baseUrl) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const projectName = rt.db.getProject?.(session.projectId)?.name;
    const choice = await decide(
      rt,
      {
        type: "history_preview",
        sessionId: id,
        sessionTitle: session.title,
        ...(projectName ? { projectName } : {}),
        requestId: randomUUID(),
        source: source || "旧对话",
        target,
        full,
        summary,
        limit,
        ...(retry ? { retryText: text } : {}),
        current: handles.map((a) => a.name),
        materials,
      },
      signal
    );
    if (snapshot !== JSON.stringify([rt.db.historyScope(id), rt.db.listMessages(id)]))
      throw new Error("对话已更改，请重新确认。");
    for (const m of visible) {
      const key = historyId(m);
      if (m.attachments?.length)
        scope.materials[key] = materials
          .filter(
            (item) =>
              item.selectable &&
              item.id.startsWith(key + ":") &&
              choice.mode === "full" &&
              choice.selected.includes(item.id)
          )
          .map((item) => Number(item.id.split(":").at(-1)));
    }
    restrictsHistory = choice.mode !== "full";
    if (restrictsHistory) {
      scope.exclude = [...new Set([...scope.exclude, ...raw.map(historyId)])];
      scope.summary =
        choice.mode === "summary" && visible.length
          ? { through: historyId(visible.at(-1)!), text: summary }
          : undefined;
    }
    if (retryId) {
      // A fork keeps the original id of the question being explicitly resent. Only
      // this anchor is back in scope, never the other messages before the boundary.
      scope.exclude = scope.exclude.filter((key) => key !== retryId);
      delete scope.materials[retryId];
      if (scope.summary?.through === retryId) scope.summary = undefined;
    }
    notice = {
      id: "handoff-" + stream,
      type: "notice",
      severity: "info",
      title: { full: "带入历史正文", summary: "带入本机摘录", independent: "从这里独立开始" }[choice.mode],
      description: [
        target,
        choice.mode === "independent"
          ? "不带入旧记录"
          : "历史 " + visible.length + " 条" + (choice.mode === "summary" ? "（摘录）" : ""),
        "历史附件 " +
          materials.filter((a) => choice.mode === "full" && a.selectable && choice.selected.includes(a.id))
            .length +
          "/" +
          materials.length,
      ].join(" · "),
    };
  }
  const attachments = (m: MessageRecord) => {
    const indices = scope.materials[historyId(m)];
    if (!indices) return rt.db.getMessageAttachmentsForPrompt(m);
    if (!indices.length || !m.attachments?.length) return [];
    return rt.db
      .getMessageAttachmentsForPrompt(raw.find((r) => r.id === m.id)!)
      .filter((_, i) => indices.includes(i));
  };
  return {
    prior: brief ? [] : scopedHistory(raw, scope),
    stream,
    attachments,
    notice,
    restrictsHistory,
    needFreshAcpSession: Boolean(
      !brief && !skipForNativeCommand && (restrictsHistory || (previous && previous.stream !== stream))
    ),
    commit(opts?: { unverified?: boolean; model?: string | null }) {
      if (brief || skipForNativeCommand) return;
      const nextModel = opts?.model !== undefined ? opts.model : scope.model;
      const nextScope: HistoryScope = {
        ...scope,
        model: nextModel,
        ...(opts?.unverified ? { recipient: "unverified" } : {}),
      };
      if (
        opts?.unverified ||
        notice ||
        !previous ||
        previous.stream !== nextScope.stream ||
        previous.recipient !== nextScope.recipient ||
        previous.provider !== nextScope.provider ||
        previous.model !== nextScope.model
      ) {
        rt.db.saveHistoryScope?.(id, nextScope);
      }
    },
  };
}
