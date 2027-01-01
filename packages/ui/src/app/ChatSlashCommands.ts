import type { PromptAttachment, ProviderId } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { briefTurnIssue, hasBrief } from "@veloom/shared/MatterAttachment.js";
import type React from "react";
import { parseControlSlashCommand, parsePlanPromptSlashCommand } from "../components/ComposerHelpers.js";
import type { QuickSourceItem } from "./AppTypes.js";
import type { UseChatActionsParams } from "./UseChatActionsTypes.js";

/**
 * Validates attachments before dispatching a chat turn.
 * Returns `{ ok: true, brief }` or `{ ok: false }` after showing a toast.
 */
export function validateChatSendAttachments(params: {
  sentAttachments: PromptAttachment[];
  inline: boolean;
  quickSources: QuickSourceItem[];
  activeSessionId: string | null;
  activeSessionLoomRef: boolean | undefined;
  draftLoomRef: boolean;
  currentProviderId: ProviderId;
  access: UseChatActionsParams["access"] | undefined;
  flashSessionToast: (msg: string) => void;
}): { ok: true; brief: boolean } | { ok: false } {
  const {
    sentAttachments,
    inline,
    quickSources,
    activeSessionId,
    activeSessionLoomRef,
    draftLoomRef,
    currentProviderId,
    access,
    flashSessionToast,
  } = params;
  if (sentAttachments.some((a) => a.fileIdentity === "pending")) {
    flashSessionToast(t("ah.chat.verifyingAttachments"));
    return { ok: false };
  }
  const missing = sentAttachments.find((a) => a.fileIdentity === "missing");
  if (missing) {
    flashSessionToast(t("ah.chat.attachmentMissing", { name: missing.name }));
    return { ok: false };
  }
  const brief = hasBrief(sentAttachments);
  if (
    sentAttachments.some((a) => a.library?.anchor) &&
    (sentAttachments.length !== 1 ||
      !(activeSessionId ? activeSessionLoomRef : draftLoomRef) ||
      !access?.instances?.[currentProviderId])
  ) {
    flashSessionToast(t("ah.chat.libraryAnchorInvalid"));
    return { ok: false };
  }
  if (brief) {
    const issue =
      briefTurnIssue(sentAttachments, currentProviderId) ||
      (inline && quickSources.length ? t("ah.chat.briefOtherSourcesBlocked") : "");
    if (issue) {
      flashSessionToast(issue);
      return { ok: false };
    }
  }
  return { ok: true, brief };
}

/**
 * Intercepts client-side slash commands (`/side`, `/plan`, control commands, `/compact`)
 * before sending a regular chat turn. Returns `true` if handled (stop send flow).
 */
export async function tryHandleChatSlashCommand(params: {
  text: string;
  inline: boolean;
  hasAttachments: boolean;
  activeSessionId: string | null;
  hasNativeCompactCommand: boolean;
  isStreaming: boolean;
  controlCommandInFlightRef: React.MutableRefObject<Set<string>>;
  changeInput: React.Dispatch<React.SetStateAction<string>>;
  flashSessionToast: (msg: string) => void;
  onOpenSidechat?: UseChatActionsParams["onOpenSidechat"];
  onControlSlashCommand?: (text: string) => Promise<boolean | void>;
  onCompactSession: () => Promise<void>;
}): Promise<boolean> {
  const {
    text,
    inline,
    hasAttachments,
    activeSessionId,
    hasNativeCompactCommand,
    isStreaming,
    controlCommandInFlightRef,
    changeInput,
    flashSessionToast,
    onOpenSidechat,
    onControlSlashCommand,
    onCompactSession,
  } = params;

  const sideMatch = !inline && !hasAttachments ? /^\/side(?:\s+([\s\S]*))?$/i.exec(text) : null;
  if (sideMatch) {
    if (!activeSessionId) {
      flashSessionToast(t("apt.sidechat.noSessionToast"));
      return true;
    }
    if (!onOpenSidechat) return true;
    const lockKey = `side:${activeSessionId}`;
    if (controlCommandInFlightRef.current.has(lockKey)) return true;
    controlCommandInFlightRef.current.add(lockKey);
    const initialPrompt = sideMatch[1]?.trim() || undefined;
    try {
      const res = await onOpenSidechat({ initialPrompt });
      if (res && !res.ok) return true;
      changeInput((previous) => (previous.trim() === text ? "" : previous));
    } catch (err) {
      flashSessionToast(err instanceof Error ? err.message : t("apt.sidechat.createFailedToast"));
    } finally {
      controlCommandInFlightRef.current.delete(lockKey);
    }
    return true;
  }

  const planPromptCmd = inline && !hasAttachments ? parsePlanPromptSlashCommand(text) : null;
  if (planPromptCmd) {
    flashSessionToast(t("aw.plan.quickChatUnsupported"));
    return true;
  }

  const controlCmd = !hasAttachments ? parseControlSlashCommand(text) : null;
  if (controlCmd && (activeSessionId || controlCmd.kind !== "goal_create")) {
    if (!activeSessionId || inline) {
      flashSessionToast(
        t(
          controlCmd.kind === "plan_set"
            ? inline
              ? "aw.plan.quickChatUnsupported"
              : "aw.plan.noSessionToast"
            : "ac.goal.noSessionToast"
        )
      );
      return true;
    }
    const lockKey = `ctrl:${activeSessionId}`;
    if (controlCommandInFlightRef.current.has(lockKey)) return true;
    controlCommandInFlightRef.current.add(lockKey);
    try {
      const handled = await onControlSlashCommand?.(text);
      if (handled !== false) {
        changeInput((previous) => (previous.trim() === text ? "" : previous));
      }
    } finally {
      controlCommandInFlightRef.current.delete(lockKey);
    }
    return true;
  }

  if (/^\/compact$/i.test(text) && !hasAttachments && !hasNativeCompactCommand) {
    if (isStreaming) {
      flashSessionToast(t("ah.chat.compactBusyToast"));
      return true;
    }
    if (!activeSessionId) {
      flashSessionToast(t("ah.chat.nothingToCompact"));
      return true;
    }
    const lockKey = `compact:${activeSessionId}`;
    if (controlCommandInFlightRef.current.has(lockKey)) return true;
    controlCommandInFlightRef.current.add(lockKey);
    try {
      changeInput("");
      await onCompactSession();
    } finally {
      controlCommandInFlightRef.current.delete(lockKey);
    }
    return true;
  }

  return false;
}
