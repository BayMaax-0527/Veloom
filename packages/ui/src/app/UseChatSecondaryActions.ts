import { formatSessionTitle, t } from "@veloom/shared/I18n.js";
import { isImageMediaExt } from "@veloom/shared/MediaPortals.js";
import { retryAccess } from "@veloom/shared/TaskAccess.js";
import type {
  FileEntry,
  GlobalSearchItem,
  MessageRecord,
  ModelRetryExecuteRequest,
  PermissionRequestPayload,
  ProjectRecord,
  SearchLocation,
  SessionRecord,
} from "@veloom/shared/Types.js";
import { isPathWithinRoot } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { confirmAction } from "../components/ConfirmDialog.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import type { SetChatAttachments } from "./UseMatterDrafts.js";
import type { AgentSelection, AgentTurnTarget } from "./UseProactiveAgent.js";
import { resolveSharedMessagesFetchSeqRef } from "./UseWorkspaceBootstrap.js";

export interface UseChatSecondaryActionsParams {
  taskMenu?: import("../components/TaskAccessMenu.js").TaskMenu;
  navTab: AppNavTab;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  displayedProjectId: React.MutableRefObject<string | null>;
  activeSessionId: string | null;
  activeSessionRef: React.MutableRefObject<string | null>;
  searchQuery: string;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  pendingJumpSessionIdRef: React.MutableRefObject<string | null>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setSendingKey?: React.Dispatch<React.SetStateAction<string | null>>;
  sessions?: SessionRecord[];
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  messages?: MessageRecord[];
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  setAttachments: SetChatAttachments;
  isStreaming: boolean;
  isStreamingRef?: React.MutableRefObject<boolean>;
  sendingRef: React.MutableRefObject<Set<string>>;
  compactingSession: boolean;
  setCompactingSession: React.Dispatch<React.SetStateAction<boolean>>;
  pendingPermission: PermissionRequestPayload | null;
  setPendingPermissionsBySession: React.Dispatch<
    React.SetStateAction<Record<string, PermissionRequestPayload[]>>
  >;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  setMessageTarget: React.Dispatch<
    React.SetStateAction<{ sessionId: string; id: string; query: string } | null>
  >;
  stickToBottomRef: React.MutableRefObject<boolean>;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRightPaneOpenForScope?: (
    scopeKey: import("./UseRightPaneState.js").RightPaneScopeKey | null,
    next: React.SetStateAction<boolean>
  ) => void;
  setChatRightPaneOpen?: (next: React.SetStateAction<boolean>, sessionId?: string | null) => void;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setNavTab: (tab: AppNavTab, projectId?: string | null) => Promise<boolean>;
  recordVisit: () => void;
  openSpaceFile: (filePath: string, projectId?: string | null, location?: SearchLocation) => void;
  openInboxDate: (date: string) => void;
  focusTodoAction: (actionId: string) => void;
  focusLoomSelection?: (target?: AgentSelection) => void;
  focusLoomTurn?: (target: AgentTurnTarget) => Promise<{ found: boolean }>;
  refreshLoom?: () => void | Promise<void>;
  flashSessionToast: (msg: string) => void;
  messagesFetchSeqRef?: React.MutableRefObject<number>;
}

export function createChatSecondaryActions(params: UseChatSecondaryActionsParams) {
  const {
    navTab,
    activeProject,
    activeProjectId,
    activeProjectPathRef,
    displayedProjectId,
    activeSessionId,
    activeSessionRef,
    searchQuery,
    setSearchQuery,
    pendingJumpSessionIdRef,
    setActiveProjectId,
    setActiveSessionId,
    sessions = [],
    setSessions,
    messages = [],
    setMessages,
    setAttachments,
    isStreaming,
    sendingRef,
    compactingSession,
    setCompactingSession,
    pendingPermission,
    setPendingPermissionsBySession,
    setErrorText,
    setMessageTarget,
    stickToBottomRef,
    setShowRightPane,
    setRightPaneOpenForScope,
    setChatRightPaneOpen,
    setRequestedFilePath,
    setNavTab,
    recordVisit,
    openSpaceFile,
    openInboxDate,
    focusTodoAction,
    flashSessionToast,
  } = params;

  const messagesFetchSeqRef = resolveSharedMessagesFetchSeqRef(activeSessionRef, params.messagesFetchSeqRef);
  const isCurrentlyStreaming = () => (params.isStreamingRef ? params.isStreamingRef.current : isStreaming);

  function countSubsequentUserTurns(messageId: string): number {
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return 0;
    let userIdx = messages[idx]?.role === "user" ? idx : -1;
    if (userIdx < 0) {
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "user") {
          userIdx = i;
          break;
        }
      }
    }
    if (userIdx < 0) return 0;
    return messages.slice(userIdx + 1).filter((m) => m.role === "user").length;
  }

  async function confirmOverwriteSubsequentTurns(messageId: string, actionLabel: string): Promise<boolean> {
    const subsequentTurns = countSubsequentUserTurns(messageId);
    if (subsequentTurns <= 0) return true;
    return confirmAction({
      title: t("ah.chat.overwriteTurnsTitle", { action: actionLabel, count: subsequentTurns }),
      description: t("ah.chat.overwriteTurnsDesc", { count: subsequentTurns }),
      confirmLabel: t("ah.chat.overwriteTurnsConfirm"),
      cancelLabel: t("ah.cancel"),
    });
  }

  function resend(id: string, message: string, text?: string) {
    const access = retryAccess(params.taskMenu?.value);
    return getVeloomClient().chat.retryFromMessage(id, message, text, undefined, access);
  }

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isCurrentlyStreaming() || sendingRef.current.has(activeSessionId)) return;
    const targetSessionId = activeSessionId;
    const subsequentTurns = countSubsequentUserTurns(messageId);
    if (!(await confirmOverwriteSubsequentTurns(messageId, t("ah.chat.regenerate")))) return;
    if (
      activeSessionRef.current !== targetSessionId ||
      isCurrentlyStreaming() ||
      sendingRef.current.has(targetSessionId)
    ) {
      return;
    }
    sendingRef.current.add(targetSessionId);
    params.setSendingKey?.(targetSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await resend(targetSessionId, messageId);
      if (!res.ok && res.error && activeSessionRef.current === targetSessionId) {
        setErrorText(res.error);
      } else if (res.ok && subsequentTurns > 0) {
        flashSessionToast(t("ah.chat.backupBranchCreated"));
      }
    } finally {
      sendingRef.current.delete(targetSessionId);
      params.setSendingKey?.((prev) => (prev === targetSessionId ? null : prev));
    }
  }

  async function handleEditResend(messageId: string, rawText: string): Promise<boolean> {
    if (!activeSessionId || isCurrentlyStreaming() || sendingRef.current.has(activeSessionId)) return false;
    const targetSessionId = activeSessionId;
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    const subsequentTurns = countSubsequentUserTurns(messageId);
    if (!(await confirmOverwriteSubsequentTurns(messageId, t("ah.editAndResend")))) return false;
    if (
      activeSessionRef.current !== targetSessionId ||
      isCurrentlyStreaming() ||
      sendingRef.current.has(targetSessionId)
    ) {
      return false;
    }
    sendingRef.current.add(targetSessionId);
    params.setSendingKey?.(targetSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await resend(targetSessionId, messageId, trimmed);
      if (activeSessionRef.current !== targetSessionId) return false;
      if (res.ok) {
        if (subsequentTurns > 0) {
          flashSessionToast(t("ah.chat.backupBranchCreated"));
        }
        return true;
      }
      if (res.error) setErrorText(res.error);
      return false;
    } finally {
      sendingRef.current.delete(targetSessionId);
      params.setSendingKey?.((prev) => (prev === targetSessionId ? null : prev));
    }
  }

  async function handleCompactSession() {
    if (!activeSessionId || isStreaming || compactingSession) return;
    const targetSessionId = activeSessionId;
    setCompactingSession(true);
    setErrorText(null);
    try {
      const sessionsApi = getVeloomClient().sessions;
      const res = await sessionsApi.compact(targetSessionId);
      if (activeSessionRef.current !== targetSessionId) return;
      if (!res.ok) {
        setErrorText(res.error || t("ah.chat.compactFailed"));
        return;
      }
      const seq = ++messagesFetchSeqRef.current;
      const nextMsgs = await sessionsApi.getMessages(targetSessionId);
      if (seq !== messagesFetchSeqRef.current || activeSessionRef.current !== targetSessionId) return;
      setMessages(nextMsgs);
      flashSessionToast(
        "extractiveFallback" in res && res.extractiveFallback
          ? t("ah.chat.compactedExtractive", { count: res.compactedCount })
          : t("ah.chat.compactedSummary", { count: res.compactedCount })
      );
    } catch (err) {
      if (activeSessionRef.current === targetSessionId) {
        setErrorText(err instanceof Error ? err.message : t("ah.chat.compactFailed"));
      }
    } finally {
      setCompactingSession(false);
    }
  }

  async function handleExportConversation(messageId?: string) {
    if (!activeSessionId) return;
    const res = await getVeloomClient().sessions.exportMarkdown({
      sessionId: activeSessionId,
      messageId,
      saveToSpace: Boolean(activeProject),
    });
    if (res.canceled) return;
    if (!res.ok) {
      setErrorText(res.error || t("ah.chat.exportMdFailed"));
      return;
    }
    if (res.savedPath && activeProject && isPathWithinRoot(res.savedPath, activeProject.path)) {
      if (await setNavTab("chat")) {
        if (setChatRightPaneOpen) setChatRightPaneOpen(true);
        else setShowRightPane(true);
        setRequestedFilePath(res.savedPath);
      }
      flashSessionToast(messageId ? t("ah.chat.savedReplyToSpace") : t("ah.chat.archivedChatToSpace"));
    } else if (res.savedPath) {
      flashSessionToast(t("ah.chat.exportedMd"));
    }
  }

  async function handleExportConversationDocx(messageId?: string) {
    if (!activeSessionId) return;
    const res = await getVeloomClient().sessions.exportDocx({
      sessionId: activeSessionId,
      messageId,
      saveToSpace: Boolean(activeProject),
    });
    if (res.canceled) return;
    if (!res.ok) {
      setErrorText(res.error || t("ah.chat.exportDocxFailed"));
      return;
    }
    if (res.savedPath && activeProject && isPathWithinRoot(res.savedPath, activeProject.path)) {
      if (await setNavTab("chat")) {
        if (setChatRightPaneOpen) setChatRightPaneOpen(true);
        else setShowRightPane(true);
        setRequestedFilePath(res.savedPath);
      }
      flashSessionToast(t("ah.chat.exportedDocxToSpace"));
    } else if (res.savedPath) {
      flashSessionToast(t("ah.chat.exportedDocx"));
    }
  }

  async function handleForkFromMessage(messageId: string) {
    if (!activeSessionId || !activeProjectId || isStreaming) return;
    const owns = () =>
      displayedProjectId.current === activeProjectId && activeSessionRef.current === activeSessionId;
    try {
      const sessionsApi = getVeloomClient().sessions;
      const forked = await sessionsApi.forkFromMessage(activeSessionId, messageId);
      if (!owns() || forked.projectId !== activeProjectId) return;
      const nextSessions = await sessionsApi.list(activeProjectId, searchQuery);
      if (!owns()) return;
      setSessions(nextSessions.some((s) => s.id === forked.id) ? nextSessions : [forked, ...nextSessions]);
      activeSessionRef.current = forked.id;
      setActiveSessionId(forked.id);
      flashSessionToast(t("ah.chat.forkCreated", { title: formatSessionTitle(forked.title) }));
    } catch (err) {
      if (owns()) setErrorText(err instanceof Error ? err.message : String(err));
    }
  }

  async function resolveSessionProjectId(targetSessionId: string): Promise<string | null> {
    const localMatch = sessions.find((s) => s.id === targetSessionId);
    if (localMatch) return localMatch.projectId;

    const client = tryGetVeloomClient();
    if (!client) return activeProjectId;

    if (typeof client.agent?.listSessionCandidates === "function") {
      try {
        const candidates = await client.agent.listSessionCandidates(targetSessionId);
        const match = candidates.find((c) => c.sessionId === targetSessionId);
        if (match?.projectId) return match.projectId;
      } catch {
        // Fall through to sessions/projects scan
      }
    }

    if (activeProjectId && typeof client.sessions?.list === "function") {
      try {
        const currentList = await client.sessions.list(activeProjectId);
        const match = currentList.find((s) => s.id === targetSessionId);
        if (match) return match.projectId;
      } catch {
        // Fall through to cross-project scan
      }
    }

    if (typeof client.projects?.list === "function" && typeof client.sessions?.list === "function") {
      try {
        const allProjects = await client.projects.list();
        for (const project of allProjects) {
          if (project.id === activeProjectId) continue;
          const projectSessions = await client.sessions.list(project.id);
          const match = projectSessions.find((s) => s.id === targetSessionId);
          if (match) return match.projectId;
        }
      } catch {
        // Missing or unreadable project list
      }
    }

    return null;
  }

  async function handleJumpToSessionMessage(targetSessionId: string, targetMessageId: string | null) {
    if (!targetSessionId) return;
    const localMatch = sessions.find((s) => s.id === targetSessionId);
    const originSessionId = activeSessionRef.current;
    const originProjectId = displayedProjectId.current;
    const targetProjectId = localMatch
      ? localMatch.projectId
      : await resolveSessionProjectId(targetSessionId);

    if (
      !localMatch &&
      (activeSessionRef.current !== originSessionId || displayedProjectId.current !== originProjectId)
    ) {
      return;
    }

    if (!targetProjectId) {
      flashSessionToast(t("ah.chat.sessionNotFound"));
      return;
    }

    if (targetProjectId !== activeProjectId) {
      if (!(await setNavTab("chat", targetProjectId))) return;
      if (navTab === "chat" && targetSessionId !== activeSessionId) recordVisit();
      if (searchQuery) setSearchQuery("");
      setMessageTarget(
        targetMessageId ? { sessionId: targetSessionId, id: targetMessageId, query: "" } : null
      );
      pendingJumpSessionIdRef.current = targetSessionId;
      setActiveProjectId(targetProjectId);
      return;
    }

    if (navTab === "chat" && targetSessionId !== activeSessionId) recordVisit();
    if (!localMatch && searchQuery) setSearchQuery("");
    setMessageTarget(targetMessageId ? { sessionId: targetSessionId, id: targetMessageId, query: "" } : null);
    activeSessionRef.current = targetSessionId;
    setActiveSessionId(targetSessionId);
  }

  async function handleRetryWithModel(req: ModelRetryExecuteRequest): Promise<boolean> {
    const dedupeKey = `retry-model:${req.sessionId}:${req.messageId}:${req.mode}:${req.target.providerId}:${req.target.modelId ?? ""}`;
    if (sendingRef.current.has(dedupeKey) || sendingRef.current.has(req.sessionId)) {
      return false;
    }
    const client = getVeloomClient();
    const knownChildIds = new Set<string>(
      (params.sessions ?? []).filter((s) => s.parentSessionId === req.sessionId).map((s) => s.id)
    );
    sendingRef.current.add(dedupeKey);
    sendingRef.current.add(req.sessionId);
    params.setSendingKey?.(req.sessionId);
    let releasedSourceSession = false;
    const releaseSourceSession = () => {
      if (releasedSourceSession) return;
      releasedSourceSession = true;
      sendingRef.current.delete(req.sessionId);
      params.setSendingKey?.((prev) => (prev === req.sessionId ? null : prev));
    };
    setErrorText(null);
    stickToBottomRef.current = true;
    let switchedBranch = false;
    const stopWatching =
      req.mode === "new_branch"
        ? client.chat.onEvent((ev) => {
            if (
              !switchedBranch &&
              ev.type === "session_updated" &&
              ev.session.parentSessionId === req.sessionId &&
              !knownChildIds.has(ev.session.id)
            ) {
              switchedBranch = true;
              knownChildIds.add(ev.session.id);
              const forked = ev.session;
              // Release the idle original session immediately once the forked branch starts.
              releaseSourceSession();
              if (displayedProjectId.current === forked.projectId) {
                setSessions((prev) =>
                  prev.some((s) => s.id === forked.id)
                    ? prev.map((s) => (s.id === forked.id ? forked : s))
                    : [forked, ...prev]
                );
                if (activeSessionRef.current === req.sessionId) {
                  activeSessionRef.current = forked.id;
                  setActiveSessionId(forked.id);
                }
              }
            }
          })
        : null;
    try {
      const access = retryAccess(params.taskMenu?.value, req.target);
      const res = await client.chat.retryWithModel({ ...req, access });
      if (res.deduplicated) return false;
      if (res.mode === "new_branch" && res.session) {
        const forked = res.session;
        releaseSourceSession();
        if (displayedProjectId.current === forked.projectId) {
          setSessions((prev) =>
            prev.some((s) => s.id === forked.id)
              ? prev.map((s) => (s.id === forked.id ? forked : s))
              : [forked, ...prev]
          );
          if (!switchedBranch && activeSessionRef.current === req.sessionId) {
            activeSessionRef.current = forked.id;
            setActiveSessionId(forked.id);
          }
        }
      }
      if (!res.ok) {
        if (res.error) setErrorText(res.error);
        return false;
      }
      if (res.mode === "in_place" && res.backupSessionCreated) {
        flashSessionToast(t("ah.chat.retryModelBackup"));
      }
      return true;
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      stopWatching?.();
      sendingRef.current.delete(dedupeKey);
      releaseSourceSession();
    }
  }

  async function handleOpenSearchItem(item: GlobalSearchItem, query: string) {
    if (item.kind === "session" || item.kind === "message") {
      const targetSessionId = item.sessionId || item.targetId;
      if (!(await setNavTab("chat", item.projectId))) return;
      if (navTab === "chat" && targetSessionId !== activeSessionId) recordVisit();
      setSearchQuery("");
      setMessageTarget(
        item.kind === "message" && item.id.startsWith("message:")
          ? { sessionId: targetSessionId, id: item.id.slice("message:".length), query }
          : null
      );
      if (item.projectId && item.projectId !== activeProjectId) {
        pendingJumpSessionIdRef.current = targetSessionId;
        setActiveProjectId(item.projectId);
      } else {
        setActiveSessionId(targetSessionId);
      }
      return;
    }
    if (item.kind === "file" && item.path) {
      openSpaceFile(item.path, item.projectId, item.location);
      return;
    }
    if (item.kind === "todo") {
      if (!(await setNavTab("loom"))) return;
      focusTodoAction(item.targetId);
      if (setRightPaneOpenForScope) setRightPaneOpenForScope("loomi", true);
      else setShowRightPane(true);
      return;
    }
    if (item.kind === "quick_inbox") {
      openInboxDate(item.targetId);
      return;
    }
    if (item.kind === "loom_note") {
      const wasLoomTab = navTab === "loom";
      if (!(await setNavTab("loom"))) return;
      if (item.id.startsWith("loom2:")) {
        const isFactHit = item.targetId.startsWith("fact:");
        const factId = isFactHit ? item.targetId.slice("fact:".length) : "";
        const turnId =
          item.turnId || (item.targetId.startsWith("turn:") ? item.targetId.slice("turn:".length) : "");
        if (turnId && params.focusLoomTurn) {
          const res = await params.focusLoomTurn({
            turnId,
            cardId: item.cardId,
            workId: item.workId,
            productId: item.productId,
            query,
          });
          if (!res.found) {
            flashSessionToast(t("ah.chat.recordUnavailable"));
            return;
          }
          if (isFactHit && item.cardId) {
            params.focusLoomSelection?.({
              cardId: item.cardId,
              workId: item.workId,
              basis: true,
            });
          }
          if (isFactHit || item.cardId || item.productId || item.workId) {
            if (setRightPaneOpenForScope) setRightPaneOpenForScope("loomi", true);
            else setShowRightPane(true);
          }
          return;
        }
        if (item.targetId.startsWith("card:") || item.cardId) {
          const targetCardId = item.targetId.startsWith("card:")
            ? item.targetId.slice("card:".length)
            : item.cardId!;
          params.focusLoomSelection?.({
            cardId: targetCardId,
            workId: item.workId,
            productId: item.productId,
            ...(isFactHit ? { basis: true } : {}),
          });
          if (wasLoomTab && targetCardId.startsWith("fact-inspect:")) {
            void params.refreshLoom?.();
          }
          if (setRightPaneOpenForScope) setRightPaneOpenForScope("loomi", true);
          else setShowRightPane(true);
        } else if (isFactHit && factId) {
          params.focusLoomSelection?.({
            cardId: `fact-inspect:${factId}`,
            basis: true,
          });
          if (wasLoomTab) {
            void params.refreshLoom?.();
          }
          if (setRightPaneOpenForScope) setRightPaneOpenForScope("loomi", true);
          else setShowRightPane(true);
        } else if (!item.targetId.startsWith("turn:")) {
          focusTodoAction(item.targetId);
          if (setRightPaneOpenForScope) setRightPaneOpenForScope("loomi", true);
          else setShowRightPane(true);
        } else {
          params.focusLoomSelection?.(undefined);
        }
      }
    }
  }

  async function handlePermissionDecision(optionId: string | null, expectedRequestId?: string) {
    if (!pendingPermission) return;
    const itemToResolve = pendingPermission;
    const { requestId, sessionId } = itemToResolve;
    if (expectedRequestId && requestId !== expectedRequestId) return;
    const lockKey = `perm:${requestId}`;
    if (sendingRef.current.has(lockKey)) return;
    sendingRef.current.add(lockKey);
    try {
      const res = await getVeloomClient().chat.respondPermission(requestId, optionId);
      if (res && typeof res === "object" && "ok" in res && !res.ok) {
        setErrorText(t("ah.chat.permissionDecisionFailed"));
        return;
      }
      setPendingPermissionsBySession((prev) => {
        const queue = prev[sessionId];
        if (!queue) return prev;
        const remaining = queue.filter((item) => item.requestId !== requestId);
        const next = { ...prev };
        if (remaining.length === 0) delete next[sessionId];
        else next[sessionId] = remaining;
        return next;
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("ah.chat.permissionDecisionFailed"));
    } finally {
      sendingRef.current.delete(lockKey);
    }
  }

  async function handleAttachMediaAssetToChat(entry: FileEntry) {
    const lowerExt = entry.ext.toLowerCase();
    const isHeic = lowerExt === ".heic" || lowerExt === ".heif";
    const modelSupportedImageExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif"]);
    if (activeProject && isImageMediaExt(entry.ext) && modelSupportedImageExts.has(lowerExt)) {
      try {
        const img = await getVeloomClient().files.readImageDataUrl(entry.path, activeProject.path);
        if (activeProjectPathRef.current !== activeProject.path) return;
        const commaIdx = img.dataUrl.indexOf(",");
        const dataBase64 = commaIdx >= 0 ? img.dataUrl.slice(commaIdx + 1) : "";
        if (dataBase64) {
          const displayName = isHeic ? entry.name.replace(/\.(?:heic|heif)$/i, ".jpg") : entry.name;
          setAttachments((prev) => [
            ...prev,
            {
              id: `media-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "image",
              name: displayName,
              path: entry.path,
              relativePath: entry.relativePath,
              mimeType: img.mimeType,
              dataBase64,
            },
          ]);
          void setNavTab("chat");
          return;
        }
      } catch {
        // Image exceeds 15 MB or failed dataUrl read; fall back to file reference attachment
      }
    }

    if (activeProjectPathRef.current !== activeProject?.path) return;
    setAttachments((prev) =>
      prev.some((a) => a.kind === "file" && a.path === entry.path)
        ? prev
        : [
            ...prev,
            {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "file",
              name: entry.name,
              path: entry.path,
              relativePath: entry.relativePath,
            },
          ]
    );
    if (await setNavTab("chat")) {
      if (setChatRightPaneOpen) setChatRightPaneOpen(true);
      else setShowRightPane(true);
      setRequestedFilePath(entry.path);
    }
  }

  return {
    handleRegenerate,
    handleEditResend,
    handleCompactSession,
    handleExportConversation,
    handleExportConversationDocx,
    handleForkFromMessage,
    handleJumpToSessionMessage,
    handleRetryWithModel,
    handleOpenSearchItem,
    handlePermissionDecision,
    handleAttachMediaAssetToChat,
  };
}
