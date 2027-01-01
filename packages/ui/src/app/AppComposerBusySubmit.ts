import type { PromptAttachment, TurnSteerMode } from "@veloom/shared";
import type { I18nKey } from "@veloom/shared/I18n.js";
import { MIND_MAP_BRANCH_ERROR } from "@veloom/shared/Mindmap.js";
import { parseReplicationCommand, type ReplaySelection } from "@veloom/shared/Replication.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { useCallback, useEffect, useRef } from "react";
import { parseControlSlashCommand, parsePlanPromptSlashCommand } from "../components/ComposerHelpers.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { disposeImageAnnotateDrafts } from "../components/ImageAnnotateTypes.js";
import { invalidMindMapBranch } from "../components/mindmap/MindMapBranchSelection.js";
import { chatScope, references } from "../components/surface/SurfaceReferences.js";
import type { AgentWorkflowController } from "./UseAgentWorkflow.js";
import { loadSessionDraft, saveSessionDraft } from "./WorkspaceSessionStorage.js";

function hasRestrictiveAccess(access?: TaskAccess | null): boolean {
  if (!access) return false;
  return Boolean(
    access.readOnly || access.noNetwork || access.noCommands || access.noExtensions || access.noDesktop
  );
}

export interface UseComposerBusySubmitParams {
  inline?: boolean;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  attachments: PromptAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  replay?: ReplaySelection;
  effectiveBusyMode: "steer" | "queue";
  effectiveSteerMode: TurnSteerMode;
  agentWorkflow?: AgentWorkflowController | null;
  taskAccess?: TaskAccess;
  privacyModeEnabled: boolean;
  turnPrivacyProtected: boolean;
  onClearTurnPrivacy?: () => void;
  enqueueFollowUp: (replay?: ReplaySelection, privacyProtected?: boolean) => void;
  handleStartSidechat?: (opts?: {
    initialPrompt?: string;
  }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string } | void;
  handleControlSlashCommand?: (text: string) => Promise<boolean> | boolean;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

export function useComposerBusySubmit({
  inline,
  input,
  setInput,
  activeProjectId,
  activeSessionId,
  attachments,
  setAttachments,
  replay,
  effectiveBusyMode,
  effectiveSteerMode,
  agentWorkflow,
  taskAccess,
  privacyModeEnabled,
  turnPrivacyProtected,
  onClearTurnPrivacy,
  enqueueFollowUp,
  handleStartSidechat,
  handleControlSlashCommand,
  tr,
}: UseComposerBusySubmitParams) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const busySubmittingSessionsRef = useRef<Set<string>>(new Set());

  const clearSubmittedDraft = useCallback(
    (targetProjectId: string | null, targetSessionId: string, rawInput: string) => {
      const submittedTrimmed = rawInput.trim();
      if (
        mountedRef.current &&
        activeProjectIdRef.current === targetProjectId &&
        activeSessionIdRef.current === targetSessionId
      ) {
        setInput((prev) => (prev === rawInput || prev.trim() === submittedTrimmed ? "" : prev));
      }
      if (loadSessionDraft(targetProjectId, targetSessionId).trim() === submittedTrimmed) {
        saveSessionDraft(targetProjectId, targetSessionId, "");
      }
    },
    [setInput]
  );

  return useCallback(
    (modeOverride?: "steer" | "queue") => {
      if (inline) return;
      const rawInput = input;
      const trimmed = rawInput.trim();
      const sideMatch = attachments.length === 0 ? /^\/side(?:\s+([\s\S]*))?$/i.exec(trimmed) : null;
      if (sideMatch && handleStartSidechat) {
        if (!activeSessionId) {
          pushFloatingToast(tr("apt.sidechat.noSessionToast"));
          return;
        }
        if (busySubmittingSessionsRef.current.has(activeSessionId)) return;
        const targetProjectId = activeProjectId;
        const targetSessionId = activeSessionId;
        busySubmittingSessionsRef.current.add(targetSessionId);
        void Promise.resolve(handleStartSidechat({ initialPrompt: sideMatch[1]?.trim() || undefined }))
          .then((res) => {
            if (res && typeof res === "object" && "ok" in res && !res.ok) {
              const errMsg = typeof res.error === "string" && res.error ? res.error : tr("ah.sendFailed");
              pushFloatingToast(errMsg, { tone: "error" });
              return;
            }
            clearSubmittedDraft(targetProjectId, targetSessionId, rawInput);
          })
          .catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          })
          .finally(() => {
            busySubmittingSessionsRef.current.delete(targetSessionId);
          });
        return;
      }
      if (attachments.length === 0 && /^\/compact$/i.test(trimmed)) {
        pushFloatingToast(tr(activeSessionId ? "ah.chat.compactBusyToast" : "ah.chat.nothingToCompact"));
        return;
      }
      if (attachments.length === 0 && parseControlSlashCommand(trimmed) && handleControlSlashCommand) {
        if (!activeSessionId) {
          void Promise.resolve(handleControlSlashCommand(trimmed)).catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          });
          return;
        }
        if (busySubmittingSessionsRef.current.has(activeSessionId)) return;
        const targetProjectId = activeProjectId;
        const targetSessionId = activeSessionId;
        busySubmittingSessionsRef.current.add(targetSessionId);
        void Promise.resolve(handleControlSlashCommand(trimmed))
          .then((handled) => {
            if (handled) {
              clearSubmittedDraft(targetProjectId, targetSessionId, rawInput);
            }
          })
          .catch((err) => {
            pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
          })
          .finally(() => {
            busySubmittingSessionsRef.current.delete(targetSessionId);
          });
        return;
      }
      if (attachments.some((a) => a.fileIdentity === "pending")) {
        pushFloatingToast(tr("ah.chat.verifyingAttachments"));
        return;
      }
      const missingAttachment = attachments.find((a) => a.fileIdentity === "missing");
      if (missingAttachment) {
        pushFloatingToast(tr("ah.chat.attachmentMissing", { name: missingAttachment.name }), {
          tone: "error",
        });
        return;
      }
      if (attachments.some(invalidMindMapBranch)) {
        pushFloatingToast(MIND_MAP_BRANCH_ERROR, { tone: "error" });
        return;
      }
      const hasLoomNoteAttachments = attachments.some((a) => a.kind === "loom_note");
      // Privacy-marked follow-ups must wait for a fresh privacy-routed turn rather than steering into an active turn.
      const privacyProtectedBusy = Boolean(privacyModeEnabled && turnPrivacyProtected);
      // Restrictive TaskAccess flags must go through chatMemory.enqueueFollowUp so veloom:chat:send
      // preserves readOnly/noNetwork/noCommands/noExtensions/noDesktop verbatim.
      const hasRestrictedTaskAccess = hasRestrictiveAccess(taskAccess);
      // Selected panel references must also route through chatMemory.enqueueFollowUp so they are captured & cleared.
      const hasPanelReferences = Boolean(
        activeSessionId &&
          !trimmed.startsWith("/") &&
          references(chatScope(activeSessionId, false)).length > 0
      );
      const canRouteNativeInbox = Boolean(
        activeSessionId &&
          agentWorkflow &&
          !hasLoomNoteAttachments &&
          !privacyProtectedBusy &&
          !hasRestrictedTaskAccess &&
          !hasPanelReferences &&
          (trimmed.length > 0 || attachments.length > 0)
      );
      if (!canRouteNativeInbox || !agentWorkflow) {
        enqueueFollowUp(replay, privacyProtectedBusy);
        if (privacyProtectedBusy) onClearTurnPrivacy?.();
        return;
      }
      const targetProjectId = activeProjectId;
      const sid = activeSessionId!;
      if (busySubmittingSessionsRef.current.has(sid)) return;
      // A new replication command needs its own skill context, never a mid-turn injection.
      const mode = parseReplicationCommand(trimmed) ? "queue" : (modeOverride ?? effectiveBusyMode);
      const planPromptCmd = parsePlanPromptSlashCommand(trimmed);
      const outgoingText = planPromptCmd ? planPromptCmd.prompt : trimmed;
      const outgoingAttachments = attachments.length > 0 ? [...attachments] : undefined;
      busySubmittingSessionsRef.current.add(sid);
      const promise = (async () => {
        if (planPromptCmd) {
          const planRes = await agentWorkflow.setPlanMode(sid, true);
          if (!planRes.ok) return planRes;
        }
        if (replay) return agentWorkflow.queueFollowup(sid, outgoingText, outgoingAttachments, replay);
        const submit = mode === "queue" ? agentWorkflow.queueFollowup : agentWorkflow.steer;
        return outgoingAttachments
          ? submit(sid, outgoingText, outgoingAttachments)
          : submit(sid, outgoingText);
      })();
      void promise
        .then((res) => {
          if (!res.ok) {
            pushFloatingToast(res.error || tr("ah.sendFailed"), { tone: "error" });
            return;
          }
          clearSubmittedDraft(targetProjectId, sid, rawInput);
          if (outgoingAttachments) {
            disposeImageAnnotateDrafts(
              outgoingAttachments.flatMap((att) => (att.kind === "image" ? [att.id] : []))
            );
          }
          if (
            outgoingAttachments &&
            mountedRef.current &&
            activeProjectIdRef.current === targetProjectId &&
            activeSessionIdRef.current === sid
          ) {
            setAttachments([]);
          }
          const toastKey =
            mode === "queue"
              ? "aw.busy.queuedToast"
              : effectiveSteerMode === "interrupt_restart"
                ? "aw.busy.interruptedToast"
                : "aw.busy.steeredToast";
          pushFloatingToast(tr(toastKey));
        })
        .catch((err) => {
          pushFloatingToast(err instanceof Error ? err.message : tr("ah.sendFailed"), { tone: "error" });
        })
        .finally(() => {
          busySubmittingSessionsRef.current.delete(sid);
        });
    },
    [
      inline,
      input,
      activeSessionId,
      attachments,
      setAttachments,
      enqueueFollowUp,
      replay,
      effectiveBusyMode,
      effectiveSteerMode,
      clearSubmittedDraft,
      activeProjectId,
      agentWorkflow,
      taskAccess,
      handleStartSidechat,
      handleControlSlashCommand,
      tr,
      privacyModeEnabled,
      turnPrivacyProtected,
      onClearTurnPrivacy,
    ]
  );
}
