import { createHash, randomUUID } from "node:crypto";
import { t } from "@veloom/shared/I18nRuntime.js";
import { resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import type {
  ApiProviderProfile,
  HistoryPreviewEvent,
  MessageRecord,
  ModelRetryTarget,
  PromptAttachment,
  SessionRecord,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import { type HistoryScope, historyId, historyText, scopedHistory } from "./ConversationHistory.js";
import { type MainRuntime, sendEvent } from "./MainRuntime.js";

function syncHandoffAttentionBadge(rt: MainRuntime): void {
  void import("./MainRuntimeSystem.js")
    .then((sys) => {
      sys.syncAppAttentionBadge?.(rt);
    })
    .catch(() => {});
}

export function inferModelVendorFamily(modelId?: string | null): string | null {
  const raw = (modelId ?? "").trim().toLowerCase();
  if (!raw) return null;
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0) {
    const prefix = raw.slice(0, slashIdx);
    if (prefix === "openai") return "openai";
    if (prefix === "google" || prefix === "gemini") return "google";
    if (prefix === "deepseek") return "deepseek";
    if (prefix === "qwen" || prefix === "alibaba") return "qwen";
    if (prefix === "moonshot" || prefix === "moonshotai") return "kimi";
    if (prefix === "zhipu" || prefix === "z-ai") return "glm";
    if (prefix === "minimax") return "minimax";
    if (prefix === "mistralai" || prefix === "mistral") return "mistral";
    if (prefix === "meta-llama" || prefix === "meta") return "meta";
    if (prefix === "x-ai" || prefix === "xai") return "xai";
    if (prefix === "bytedance" || prefix === "volcengine") return "doubao";
    return prefix;
  }
  if (/^(?:gpt|o1|o3|o4|chatgpt)/.test(raw)) return "openai";
  if (/^gemini/.test(raw)) return "google";
  if (/^deepseek/.test(raw)) return "deepseek";
  if (/^(?:qwen|qwq)/.test(raw)) return "qwen";
  if (/^(?:kimi|moonshot)/.test(raw)) return "kimi";
  if (/^(?:glm|chatglm)/.test(raw)) return "glm";
  if (/^(?:minimax|abab)/.test(raw)) return "minimax";
  if (/^(?:doubao|seed)/.test(raw)) return "doubao";
  if (/^(?:mistral|mixtral|codestral|pixtral)/.test(raw)) return "mistral";
  if (/^llama/.test(raw)) return "meta";
  if (/^grok/.test(raw)) return "xai";
  return null;
}

export function createContinuationSession(
  rt: MainRuntime,
  params: {
    sessionId: string;
    title?: string;
    target?: ModelRetryTarget;
  }
): { ok: boolean; error?: string; session?: SessionRecord; handoffSummary?: string } {
  const source = rt.db.getSession(params.sessionId);
  if (!source) return { ok: false, error: "原会话不存在" };
  const rawMessages = rt.db.listMessages(params.sessionId);
  const scope = rt.db.historyScope?.(params.sessionId);
  const visible = scopedHistory(rawMessages, scope);
  const handoffSummary = buildStructuredContinuationHandoff(visible);
  const baseTitle = source.title.endsWith("（续）") ? source.title.slice(0, -3).trim() : source.title.trim();
  const nextTitle = params.title?.trim() || `${baseTitle.slice(0, 26) || "对话"}（续）`;
  const nextProviderId = params.target?.providerId ?? source.providerId;
  const created = rt.db.createSession(source.projectId, nextProviderId, nextTitle);
  const updated = rt.db.updateSessionConfig(created.id, {
    providerId: nextProviderId,
    modelId: params.target ? params.target.modelId : source.modelId,
    thoughtLevel:
      params.target?.thoughtLevel !== undefined ? params.target.thoughtLevel : source.thoughtLevel,
    modeId: params.target?.modeId !== undefined ? params.target.modeId : (source.modeId ?? null),
    loomReferenceEnabled: Boolean(source.loomReferenceEnabled),
  });
  if (handoffSummary) {
    rt.db.addMessage({
      sessionId: updated.id,
      role: "system",
      content: handoffSummary,
    });
  }
  return { ok: true, session: updated, handoffSummary };
}

export function computeHistoryRecipient(stream: string, profile?: ApiProviderProfile | null): string {
  return recipient(stream, profile);
}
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
    earlier.length ? t("rt.handoff.excerptHeader") + transcript(excerpt, true) : "",
    transcript(items.slice(last)),
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function buildStructuredContinuationHandoff(items: MessageRecord[], maxChars = 6000): string {
  const limit = Math.max(200, Math.floor(maxChars));
  const userGoals = items
    .filter((m) => m.role === "user")
    .slice(-3)
    .map((m) => {
      const body = historyText(m).trim();
      return body.length > 280 ? `${body.slice(0, 280)}…` : body;
    })
    .filter(Boolean);
  const assistantNotes = items
    .filter((m) => m.role === "assistant")
    .slice(-2)
    .map((m) => {
      const body = historyText(m).trim();
      return body.length > 600 ? `${body.slice(0, 600)}…` : body;
    })
    .filter(Boolean);
  const fileRefs = Array.from(
    new Set(
      items.flatMap((m) =>
        (m.attachments ?? [])
          .filter((a) => typeof a.relativePath === "string" || typeof a.path === "string")
          .map((a) => a.relativePath || a.path || "")
          .filter(Boolean)
      )
    )
  ).slice(0, 24);
  const sections: string[] = [];
  if (userGoals.length > 0) {
    sections.push(["## Goals", ...userGoals.map((g) => `- ${g}`)].join("\n"));
  }
  if (assistantNotes.length > 0) {
    sections.push(["## Recent Conclusions", ...assistantNotes.map((n) => `- ${n}`)].join("\n"));
  }
  if (fileRefs.length > 0) {
    sections.push(["## Referenced Files", ...fileRefs.map((f) => `- ${f}`)].join("\n"));
  }
  const combined = sections.join("\n\n").trim();
  if (!combined) return "";
  return combined.length > limit ? `${combined.slice(0, limit - 1)}…` : combined;
}
async function decide(rt: MainRuntime, event: HistoryPreviewEvent, signal: AbortSignal) {
  signal.throwIfAborted();
  const { requestId, sessionId } = event;
  const notifTag = `handoff:${requestId}`;
  let dismissNotif: ((tag: string) => boolean) | undefined;
  let finished = false;
  const raw = await new Promise<string | null>((resolve) => {
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, 180000);
    function finish(value: string | null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      dismissNotif?.(notifTag);
      if (rt.pendingPermissions.delete(requestId)) {
        syncHandoffAttentionBadge(rt);
        sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      }
      resolve(value);
    }
    rt.pendingPermissions.set(requestId, { sessionId, resolve: finish });
    syncHandoffAttentionBadge(rt);
    signal.addEventListener("abort", cancel, { once: true });
    if (
      rt.cachedPreferences.notifications?.permissionNeededInBackground !== false &&
      rt.mainWindow &&
      !rt.mainWindow.isDestroyed() &&
      (!rt.mainWindow.isFocused() || rt.mainWindow.isMinimized())
    ) {
      void import("./MainRuntimeSystem.js")
        .then((sys) => {
          if (finished) return;
          dismissNotif = sys.dismissDesktopNotification;
          sys.showDesktopNotification?.(
            event.sessionTitle || "Veloom",
            event.target,
            () => {
              if (rt.mainWindow && !rt.mainWindow.isDestroyed()) {
                if (rt.mainWindow.isMinimized()) rt.mainWindow.restore();
                rt.mainWindow.show();
                rt.mainWindow.focus();
              }
            },
            undefined,
            undefined,
            { tag: notifTag }
          );
        })
        .catch(() => {});
    }
    sendEvent(rt, event);
  });
  signal.throwIfAborted();
  if (!raw) throw new Error(t("rt.handoff.cancelled"));
  const choice = JSON.parse(raw);
  if (!["full", "summary", "independent"].includes(choice?.mode) || !Array.isArray(choice.selected))
    throw new Error(t("rt.handoff.invalidChoice"));
  if (
    (choice.mode === "full" ? event.full : choice.mode === "summary" ? event.summary : "").length >
    event.limit
  )
    throw new Error(t("rt.handoff.overLimit"));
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
  const prevVendor = inferModelVendorFamily(previous?.model);
  const nextVendor = inferModelVendorFamily(model);
  const crossVendorAggregatorSwitch = Boolean(
    previous?.model &&
      model &&
      previous.provider === session.providerId &&
      prevVendor &&
      nextVendor &&
      prevVendor !== nextVendor
  );
  const changed =
    !brief &&
    !skipForNativeCommand &&
    (outside ||
      ((visible.length > 0 || retry) &&
        ((source && source !== session.providerId) ||
          crossVendorAggregatorSwitch ||
          (previous && previous.recipient !== recipient(salt, profile)))));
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
    const projectRecord = rt.db.getProject?.(session.projectId);
    const projectRoot = projectRecord?.path ?? null;
    const isSafeCarryoverPath = (rawPath?: string) => {
      const cleaned = rawPath?.trim();
      if (!cleaned) return false;
      if (projectRoot && isContainedPathForPlatform(cleaned, projectRoot)) return true;
      return !isBlockedSensitiveHostPath({
        realTargetPath: cleaned,
        dataDir: rt.dataDir,
        ...(projectRoot ? { allowedDataSubdirs: [projectRoot] } : {}),
      }).blocked;
    };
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
                selectable: Boolean(
                  (a.kind === "file" && (Boolean(a.relativePath) || isSafeCarryoverPath(a.path))) ||
                    (profile &&
                      ((!a.path && (a.kind === "pasted_text" || a.kind === "image")) ||
                        (a.kind === "image" && isSafeCarryoverPath(a.path))))
                ),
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
    const projectName = projectRecord?.name;
    const choice = await decide(
      rt,
      {
        type: "history_preview",
        sessionId: id,
        sessionTitle: session.title,
        ...(projectName ? { projectName } : {}),
        requestId: randomUUID(),
        source: source || t("rt.handoff.priorConversation"),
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
      throw new Error(t("rt.handoff.changedRetry"));
    for (const m of visible) {
      const key = historyId(m);
      const originalAtts = byId.get(m.id)?.attachments;
      if (m.attachments?.length && originalAtts?.length) {
        const kept = materials
          .filter(
            (item) =>
              item.selectable &&
              item.id.startsWith(key + ":") &&
              choice.mode === "full" &&
              choice.selected.includes(item.id)
          )
          .map((item) => Number(item.id.split(":").at(-1)));
        if (choice.mode === "full" && kept.length === originalAtts.length && !previous?.materials[key]) {
          delete scope.materials[key];
        } else {
          scope.materials[key] = kept;
        }
      }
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
      title: {
        full: t("rt.handoff.titleFull"),
        summary: t("rt.handoff.titleSummary"),
        independent: t("rt.handoff.titleIndependent"),
      }[choice.mode],
      description: [
        target,
        choice.mode === "independent"
          ? t("rt.handoff.descNoPrior")
          : t("rt.handoff.descPriorCount", { count: visible.length }) +
            (choice.mode === "summary" ? t("rt.handoff.descExcerptSuffix") : ""),
        t("rt.handoff.descAttachments", {
          selected: materials.filter(
            (a) => choice.mode === "full" && a.selectable && choice.selected.includes(a.id)
          ).length,
          total: materials.length,
        }),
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
  const prior = brief ? [] : scopedHistory(raw, scope);
  return {
    prior,
    materialHistory: scope.exclude.length || Object.keys(scope.materials).length ? prior : undefined,
    stream,
    attachments,
    notice,
    restrictsHistory,
    needFreshAcpSession: Boolean(
      !brief && !skipForNativeCommand && (restrictsHistory || (previous && previous.stream !== stream))
    ),
    commit(opts?: {
      unverified?: boolean;
      model?: string | null;
      provider?: import("@veloom/shared/Types.js").ProviderId;
      profile?: ApiProviderProfile | null;
    }) {
      if (brief || skipForNativeCommand) return;
      const nextProvider = opts?.provider !== undefined ? opts.provider : scope.provider;
      const nextModel = opts?.model !== undefined ? opts.model : scope.model;
      const nextRecipient = opts?.unverified
        ? "unverified"
        : opts?.provider !== undefined || opts?.profile !== undefined
          ? recipient(salt, opts?.profile ?? null)
          : scope.recipient;
      const nextScope: HistoryScope = {
        ...scope,
        provider: nextProvider,
        model: nextModel,
        recipient: nextRecipient,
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
