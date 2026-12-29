import { t } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { QuickSourceItem } from "./AppTypes.js";
import type { UseChatActionsParams } from "./UseChatActions.js";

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
  const create = getVeloomClient().sessions.create;
  const created = brief
    ? await create(projectId, providerId, undefined, "fresh")
    : await create(projectId, providerId, todo?.label.slice(0, 36));
  if (created.projectId !== projectId || (brief && created.id === p.activeSessionId)) {
    throw new Error(t("ah.send.targetChanged"));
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
  const { session } = await getVeloomClient().sessions.updateConfig(created.id, {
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
    throw new Error(t("ah.send.configUnconfirmed"));
  }
  return session;
}
