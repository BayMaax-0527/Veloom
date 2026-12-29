import type { MessageRecord, ProjectRecord, ProviderId, SessionRecord } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { retryAccess } from "@veloom/shared/TaskAccess.js";
import type React from "react";
import type { TaskMenu } from "../components/TaskAccessMenu.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { buildProjectReference, type InlineAiTaskState } from "./AppTypes.js";
import { saveSessionDraft } from "./WorkspaceSessionStorage.js";

export interface InlineAiRewriteContext {
  taskMenu?: TaskMenu;
  activeProjectId: string | null;
  activeProject: ProjectRecord | null;
  activeSessionId: string | null;
  isStreaming: boolean;
  sendingRef: React.MutableRefObject<Set<string>>;
  setSendingKey: React.Dispatch<React.SetStateAction<string | null>>;
  draftProviderId: ProviderId;
  draftModelId: string | null;
  draftThoughtLevel: string | null;
  draftModeId: string | null;
  draftLoomRef: boolean;
  currentProviderId: ProviderId;
  displayedProjectId: React.MutableRefObject<string | null>;
  activeSessionRef: React.MutableRefObject<string | null>;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  promoteDraftRightPane?: (projectId: string | null, sessionId: string) => void;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  setInlineAiTasksByFile: React.Dispatch<React.SetStateAction<Record<string, InlineAiTaskState>>>;
  flashSessionToast: (msg: string) => void;
}

export async function runInlineAiRewriteAction(
  ctx: InlineAiRewriteContext,
  inputPayload: { filePath: string; label: string; prompt: string }
): Promise<{ requestId: string; sessionId: string } | null> {
  const projectId = ctx.activeProjectId;
  if (!projectId || !ctx.activeProject) {
    ctx.flashSessionToast(t("ah.selectProjectFirst"));
    return null;
  }
  const key = ctx.activeSessionId ?? `new:${projectId}`;
  if (ctx.isStreaming || ctx.sendingRef.current.has(key)) {
    ctx.flashSessionToast(t("ah.rewrite.busy"));
    return null;
  }

  const requestId = `rewrite-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  ctx.sendingRef.current.add(key);
  ctx.setSendingKey(key);
  let sessionId = ctx.activeSessionId;
  const ref = buildProjectReference(ctx.activeProject, inputPayload.filePath);
  const sentAttachments = ref ? [ref] : [];
  let optimisticUserId: string | null = null;
  try {
    if (!sessionId) {
      const sessionsApi = getVeloomClient().sessions;
      const created = await sessionsApi.create(projectId, ctx.draftProviderId);
      const cleanupOrphanSession = () => {
        void sessionsApi.delete(created.id).catch(() => {});
      };
      let finalSession = created;
      if (
        created.providerId !== ctx.draftProviderId ||
        ctx.draftModelId ||
        ctx.draftThoughtLevel ||
        ctx.draftModeId ||
        ctx.draftLoomRef
      ) {
        try {
          const res = await sessionsApi.updateConfig(created.id, {
            providerId: ctx.draftProviderId,
            modelId: ctx.draftModelId,
            thoughtLevel: ctx.draftThoughtLevel,
            modeId: ctx.draftModeId,
            loomReferenceEnabled: ctx.draftLoomRef,
          });
          finalSession = res.session;
        } catch (cfgErr) {
          cleanupOrphanSession();
          throw cfgErr;
        }
      }
      if (ctx.displayedProjectId.current !== projectId || ctx.activeSessionRef.current !== null) {
        cleanupOrphanSession();
        return null;
      }
      ctx.setSessions((prev) => [finalSession, ...prev.filter((s) => s.id !== finalSession.id)]);
      saveSessionDraft(projectId, null, "");
      ctx.promoteDraftRightPane?.(projectId, finalSession.id);
      ctx.setActiveSessionId(finalSession.id);
      ctx.activeSessionRef.current = finalSession.id;
      sessionId = finalSession.id;
      ctx.sendingRef.current.add(sessionId);
      ctx.setSendingKey(sessionId);
    }

    optimisticUserId = `local-${Date.now()}`;
    const optimisticUser: MessageRecord = {
      id: optimisticUserId,
      sessionId,
      role: "user",
      content: inputPayload.prompt,
      thought: "",
      toolCalls: [],
      attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
      providerId: ctx.currentProviderId,
      createdAt: new Date().toISOString(),
    };
    if (ctx.activeSessionRef.current === sessionId) {
      ctx.setMessages((prev) => [...prev, optimisticUser]);
    }

    ctx.setInlineAiTasksByFile((prev) => ({
      ...prev,
      [inputPayload.filePath]: {
        requestId,
        filePath: inputPayload.filePath,
        sessionId: sessionId!,
        label: inputPayload.label,
        phase: "running",
        dismissed: false,
      },
    }));

    const inlineAccess = ctx.currentProviderId?.startsWith("api:")
      ? retryAccess(ctx.taskMenu?.value)
      : undefined;
    const outgoing = sentAttachments.length ? sentAttachments : undefined;
    const chatApi = getVeloomClient().chat;
    const result = inlineAccess
      ? await chatApi.send(sessionId, inputPayload.prompt, outgoing, undefined, undefined, inlineAccess)
      : await chatApi.send(sessionId, inputPayload.prompt, outgoing);
    if (!result.ok) {
      throw new Error(result.error || t("ah.rewrite.sendFailed"));
    }
    return { requestId, sessionId };
  } catch (error) {
    if (optimisticUserId && ctx.activeSessionRef.current === sessionId) {
      const dropId = optimisticUserId;
      ctx.setMessages((prev) => prev.filter((m) => m.id !== dropId));
    }
    ctx.setInlineAiTasksByFile((prev) => {
      const cur = prev[inputPayload.filePath];
      if (!cur || cur.requestId !== requestId) return prev;
      const next = { ...prev };
      delete next[inputPayload.filePath];
      return next;
    });
    ctx.flashSessionToast(error instanceof Error ? error.message : String(error));
    return null;
  } finally {
    ctx.sendingRef.current.delete(key);
    if (sessionId) ctx.sendingRef.current.delete(sessionId);
    ctx.setSendingKey((previous) => (previous === key || previous === sessionId ? null : previous));
  }
}
