import { retryAccess } from "@veloom/shared/TaskAccess.js";
import type React from "react";
import { isImageMediaExt } from "../../../shared/src/MediaPortals.js";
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
import { confirmAction } from "../components/ConfirmDialog.js";
import type { LoomSubView } from "../components/LoomWorkbenchV2View.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import type { SetChatAttachments } from "./UseMatterDrafts.js";
import type { AgentSelection, AgentTurnTarget } from "./UseProactiveAgent.js";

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
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  messages?: MessageRecord[];
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  setAttachments: SetChatAttachments;
  isStreaming: boolean;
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
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setNavTab: (tab: AppNavTab, projectId?: string | null) => Promise<boolean>;
  recordVisit: () => void;
  openSpaceFile: (filePath: string, projectId?: string | null, location?: SearchLocation) => void;
  handleSelectLoomFile: (relPath: string) => Promise<void>;
  setLoomSelectedDocId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoomHighlightedAnchorId: (id: string | null) => void;
  setLoomDocReturnTarget?: (value: "list" | "graph") => void;
  openInboxDate: (date: string) => void;
  setLoomSubView: React.Dispatch<React.SetStateAction<LoomSubView>>;
  focusTodoAction: (actionId: string) => void;
  focusLoomSelection?: (target?: AgentSelection) => void;
  focusLoomTurn?: (target: AgentTurnTarget) => Promise<{ found: boolean }>;
  setTodoFilter: React.Dispatch<React.SetStateAction<"open" | "snoozed" | "closed" | "all">>;
  flashSessionToast: (msg: string) => void;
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
    setRequestedFilePath,
    setNavTab,
    recordVisit,
    openSpaceFile,
    handleSelectLoomFile,
    setLoomSelectedDocId,
    setLoomHighlightedAnchorId,
    setLoomDocReturnTarget,
    openInboxDate,
    setLoomSubView,
    focusTodoAction,
    setTodoFilter,
    flashSessionToast,
  } = params;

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
      title: `${actionLabel}将替换后续 ${subsequentTurns} 轮历史对话`,
      description: `该消息之后还有 ${subsequentTurns} 轮对话与附件记录。继续后系统会自动将完整原对话另存为「（重发前备份）」分支会话，并在当前会话重新生成；如需直接在新分支继续，也可先取消并点击消息旁「分支新建对话」。`,
      confirmLabel: "备份原对话并继续",
      cancelLabel: "取消",
    });
  }

  function resend(id: string, message: string, text?: string) {
    const access = retryAccess(params.taskMenu?.value);
    if (access) params.taskMenu?.consume();
    return window.veloom.chat.retryFromMessage(id, message, text, undefined, access);
  }

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isStreaming || sendingRef.current.has(activeSessionId)) return;
    const targetSessionId = activeSessionId;
    const subsequentTurns = countSubsequentUserTurns(messageId);
    if (!(await confirmOverwriteSubsequentTurns(messageId, "重新生成"))) return;
    if (
      activeSessionRef.current !== targetSessionId ||
      isStreaming ||
      sendingRef.current.has(targetSessionId)
    ) {
      return;
    }
    sendingRef.current.add(targetSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await resend(targetSessionId, messageId);
      if (!res.ok && res.error && activeSessionRef.current === targetSessionId) {
        setErrorText(res.error);
      } else if (res.ok && subsequentTurns > 0) {
        flashSessionToast("已将重发前完整对话自动归档为备份分支会话");
      }
    } finally {
      sendingRef.current.delete(targetSessionId);
    }
  }

  async function handleEditResend(messageId: string, rawText: string): Promise<boolean> {
    if (!activeSessionId || isStreaming || sendingRef.current.has(activeSessionId)) return false;
    const targetSessionId = activeSessionId;
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    const subsequentTurns = countSubsequentUserTurns(messageId);
    if (!(await confirmOverwriteSubsequentTurns(messageId, "编辑并重发"))) return false;
    if (
      activeSessionRef.current !== targetSessionId ||
      isStreaming ||
      sendingRef.current.has(targetSessionId)
    ) {
      return false;
    }
    sendingRef.current.add(targetSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await resend(targetSessionId, messageId, trimmed);
      if (activeSessionRef.current !== targetSessionId) return false;
      if (res.ok) {
        if (subsequentTurns > 0) {
          flashSessionToast("已将重发前完整对话自动归档为备份分支会话");
        }
        return true;
      }
      if (res.error) setErrorText(res.error);
      return false;
    } finally {
      sendingRef.current.delete(targetSessionId);
    }
  }

  async function handleCompactSession() {
    if (!activeSessionId || isStreaming || compactingSession) return;
    const targetSessionId = activeSessionId;
    setCompactingSession(true);
    setErrorText(null);
    try {
      const res = await window.veloom.sessions.compact(targetSessionId);
      if (activeSessionRef.current !== targetSessionId) return;
      if (!res.ok) {
        setErrorText(res.error || "压缩上下文失败");
        return;
      }
      const nextMsgs = await window.veloom.sessions.getMessages(targetSessionId);
      if (activeSessionRef.current !== targetSessionId) return;
      setMessages(nextMsgs);
      flashSessionToast(
        "extractiveFallback" in res && res.extractiveFallback
          ? `已将 ${res.compactedCount} 条历史消息整理为原文摘录摘要（未检测到可用模型，未做语义改写）`
          : `已将 ${res.compactedCount} 条历史消息压缩为精简摘要`
      );
    } catch (err) {
      if (activeSessionRef.current === targetSessionId) {
        setErrorText(err instanceof Error ? err.message : "压缩上下文失败");
      }
    } finally {
      setCompactingSession(false);
    }
  }

  async function handleExportConversation(messageId?: string) {
    if (!activeSessionId) return;
    const res = await window.veloom.sessions.exportMarkdown({
      sessionId: activeSessionId,
      messageId,
      saveToSpace: Boolean(activeProject),
    });
    if (res.canceled) return;
    if (!res.ok) {
      setErrorText(res.error || "导出 Markdown 失败");
      return;
    }
    if (
      res.savedPath &&
      activeProject &&
      res.savedPath.startsWith(`${activeProject.path.replace(/\/$/, "")}/`)
    ) {
      void setNavTab("chat");
      setShowRightPane(true);
      setRequestedFilePath(res.savedPath);
      flashSessionToast(messageId ? "已将该条回复存为空间文档" : "已将完整对话归档到空间");
    } else if (res.savedPath) {
      flashSessionToast("已导出 Markdown 文件");
    }
  }

  async function handleExportConversationDocx(messageId?: string) {
    if (!activeSessionId) return;
    const res = await window.veloom.sessions.exportDocx({
      sessionId: activeSessionId,
      messageId,
      saveToSpace: Boolean(activeProject),
    });
    if (res.canceled) return;
    if (!res.ok) {
      setErrorText(res.error || "导出 Word (.docx) 失败");
      return;
    }
    if (
      res.savedPath &&
      activeProject &&
      res.savedPath.startsWith(`${activeProject.path.replace(/\/$/, "")}/`)
    ) {
      if (await setNavTab("chat")) {
        setShowRightPane(true);
        setRequestedFilePath(res.savedPath);
      }
      flashSessionToast("已将对话导出为 Word (.docx) 并归档到空间");
    } else if (res.savedPath) {
      flashSessionToast("已导出 Word (.docx) 文档");
    }
  }

  async function handleForkFromMessage(messageId: string) {
    if (!activeSessionId || !activeProjectId || isStreaming) return;
    const owns = () =>
      displayedProjectId.current === activeProjectId && activeSessionRef.current === activeSessionId;
    try {
      const forked = await window.veloom.sessions.forkFromMessage(activeSessionId, messageId);
      if (!owns() || forked.projectId !== activeProjectId) return;
      const nextSessions = await window.veloom.sessions.list(activeProjectId, searchQuery);
      if (!owns()) return;
      setSessions(nextSessions.some((s) => s.id === forked.id) ? nextSessions : [forked, ...nextSessions]);
      activeSessionRef.current = forked.id;
      setActiveSessionId(forked.id);
      flashSessionToast(`已创建分支对话「${forked.title}」`);
    } catch (err) {
      if (owns()) setErrorText(err instanceof Error ? err.message : String(err));
    }
  }

  function handleJumpToSessionMessage(targetSessionId: string, targetMessageId: string | null) {
    if (!targetSessionId) return;
    if (navTab === "chat" && targetSessionId !== activeSessionId) recordVisit();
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
    sendingRef.current.add(dedupeKey);
    sendingRef.current.add(req.sessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    let switchedBranch = false;
    const stopWatching =
      req.mode === "new_branch"
        ? client.chat.onEvent((ev) => {
            if (
              !switchedBranch &&
              ev.type === "session_updated" &&
              ev.session.parentSessionId === req.sessionId
            ) {
              switchedBranch = true;
              const forked = ev.session;
              setSessions((prev) =>
                prev.some((s) => s.id === forked.id)
                  ? prev.map((s) => (s.id === forked.id ? forked : s))
                  : [forked, ...prev]
              );
              activeSessionRef.current = forked.id;
              setActiveSessionId(forked.id);
            }
          })
        : null;
    try {
      const access = retryAccess(params.taskMenu?.value, req.target);
      params.taskMenu?.consume();
      const res = await client.chat.retryWithModel({ ...req, access });
      if (res.deduplicated) return false;
      if (res.mode === "new_branch" && res.session) {
        const forked = res.session;
        setSessions((prev) =>
          prev.some((s) => s.id === forked.id)
            ? prev.map((s) => (s.id === forked.id ? forked : s))
            : [forked, ...prev]
        );
        if (!switchedBranch) {
          activeSessionRef.current = forked.id;
          setActiveSessionId(forked.id);
        }
      }
      if (!res.ok) {
        if (res.error) setErrorText(res.error);
        return false;
      }
      if (res.mode === "in_place" && res.backupSessionCreated) {
        flashSessionToast("已自动备份原对话为独立分支，并切换至新模型重答");
      }
      return true;
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      stopWatching?.();
      sendingRef.current.delete(dedupeKey);
      sendingRef.current.delete(req.sessionId);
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
      setTodoFilter("all");
      focusTodoAction(item.targetId);
      setShowRightPane(true);
      return;
    }
    if (item.kind === "quick_inbox") {
      openInboxDate(item.targetId);
      return;
    }
    if (item.kind === "loom_note") {
      if (!(await setNavTab("loom"))) return;
      if (item.id.startsWith("loom2:")) {
        setLoomSelectedDocId(item.targetId);
        setLoomHighlightedAnchorId(item.anchorId ?? null);
        setLoomDocReturnTarget?.("list");
        setLoomSubView(item.targetId.startsWith("track:") ? "matters" : "docs");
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
            flashSessionToast("该记录的来源权限已撤回或内容已清除");
            return;
          }
          if (item.cardId || item.productId || item.workId) {
            setShowRightPane(true);
          }
          return;
        }
        if (item.targetId.startsWith("card:")) {
          params.focusLoomSelection?.({
            cardId: item.targetId.slice("card:".length),
            productId: item.productId,
          });
          setShowRightPane(true);
        } else if (!item.targetId.startsWith("fact:") && !item.targetId.startsWith("turn:")) {
          focusTodoAction(item.targetId);
          setShowRightPane(true);
        } else {
          params.focusLoomSelection?.(undefined);
        }
        return;
      }
      await handleSelectLoomFile(item.targetId);
    }
  }

  async function handlePermissionDecision(optionId: string | null) {
    if (!pendingPermission) return;
    const itemToResolve = pendingPermission;
    const { requestId, sessionId } = itemToResolve;
    const restoreItem = () => {
      setPendingPermissionsBySession((prev) => {
        const queue = prev[sessionId] ?? [];
        if (queue.some((item) => item.requestId === requestId)) return prev;
        return { ...prev, [sessionId]: [itemToResolve, ...queue] };
      });
    };
    setPendingPermissionsBySession((prev) => {
      const queue = prev[sessionId];
      if (!queue) return prev;
      const remaining = queue.filter((item) => item.requestId !== requestId);
      const next = { ...prev };
      if (remaining.length === 0) delete next[sessionId];
      else next[sessionId] = remaining;
      return next;
    });
    try {
      const res = await window.veloom.chat.respondPermission(requestId, optionId);
      if (res && typeof res === "object" && "ok" in res && !res.ok) {
        restoreItem();
        setErrorText("提交审批结果失败，请重试");
      }
    } catch (err) {
      restoreItem();
      setErrorText(err instanceof Error ? err.message : "提交审批结果失败，请重试");
    }
  }

  async function handleAttachMediaAssetToChat(entry: FileEntry) {
    const modelSupportedImageExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
    if (activeProject && isImageMediaExt(entry.ext) && modelSupportedImageExts.has(entry.ext.toLowerCase())) {
      try {
        const img = await window.veloom.files.readImageDataUrl(entry.path, activeProject.path);
        if (activeProjectPathRef.current !== activeProject.path) return;
        const commaIdx = img.dataUrl.indexOf(",");
        const dataBase64 = commaIdx >= 0 ? img.dataUrl.slice(commaIdx + 1) : "";
        if (dataBase64) {
          setAttachments((prev) => [
            ...prev,
            {
              id: `media-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "image",
              name: entry.name,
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
    void setNavTab("chat");
    setShowRightPane(true);
    setRequestedFilePath(entry.path);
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
