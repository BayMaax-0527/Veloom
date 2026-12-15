import type { UseChatActionsParams } from "./UseChatActions.js";
import type { QuickSourceItem } from "./AppTypes.js";

/** A brief is an independent review, including when launched from Quick Chat.
 * Preserve the model shown by the composer. No previous transcript, linked task,
 * auto-collection or empty draft from another session belongs to this turn. */
export async function createSendingSession(
  p: UseChatActionsParams,
  projectId: string,
  brief: boolean,
  todo?: QuickSourceItem
) {
  const providerId = brief ? p.currentProviderId : p.draftProviderId;
  const modelId = brief ? p.visibleModelId : p.draftModelId;
  const thoughtLevel = brief ? p.currentThoughtLevel : p.draftThoughtLevel;
  const modeId = brief ? p.currentModeId : p.draftModeId;
  const loomReferenceEnabled = !brief && (p.draftLoomRef || !!todo);
  const linkedActionId = (!brief && todo?.actionId) || null;
  const create = window.veloom.sessions.create;
  const created = brief
    ? await create(projectId, providerId, undefined, "fresh")
    : await create(projectId, providerId, todo?.label.slice(0, 36));
  if (created.projectId !== projectId || (brief && created.id === p.activeSessionId)) {
    throw new Error("对话目标已变化，请重新打开简报");
  }
  if (
    !brief &&
    created.providerId === providerId &&
    !modelId &&
    !thoughtLevel &&
    !modeId &&
    !loomReferenceEnabled &&
    !linkedActionId
  )
    return created;
  const { session } = await window.veloom.sessions.updateConfig(created.id, {
    providerId,
    modelId,
    thoughtLevel,
    modeId,
    loomReferenceEnabled,
    linkedActionId,
  });
  if (
    session.id !== created.id ||
    session.projectId !== projectId ||
    (brief && (session.providerId !== providerId || session.loomReferenceEnabled || session.linkedActionId))
  ) {
    throw new Error("未能确认新对话的设置，请重新核对");
  }
  return session;
}
