import type React from "react";
import { isImageMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  FileEntry,
  GlobalSearchItem,
  MessageRecord,
  PermissionRequestPayload,
  ProjectRecord,
  SearchLocation,
  SessionRecord,
} from "../../../shared/src/Types.js";
import type { LoomSubView } from "../components/LoomWorkbenchV2View.js";
import type { AppNavTab } from "./AppTypes.js";
import type { SetChatAttachments } from "./UseMatterDrafts.js";

export interface UseChatSecondaryActionsParams {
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
  setInboxRequest: (request: { date: string }) => void;
  setLoomSubView: React.Dispatch<React.SetStateAction<LoomSubView>>;
  focusTodoAction: (actionId: string) => void;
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
    setInboxRequest,
    setLoomSubView,
    focusTodoAction,
    setTodoFilter,
    flashSessionToast,
  } = params;

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isStreaming || sendingRef.current.has(activeSessionId)) return;
    sendingRef.current.add(activeSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId);
      if (!res.ok && res.error && activeSessionRef.current === activeSessionId) {
        setErrorText(res.error);
      }
    } finally {
      sendingRef.current.delete(activeSessionId);
    }
  }

  async function handleEditResend(messageId: string, rawText: string): Promise<boolean> {
    if (!activeSessionId || isStreaming || sendingRef.current.has(activeSessionId)) return false;
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    sendingRef.current.add(activeSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId, trimmed);
      if (activeSessionRef.current !== activeSessionId) return false;
      if (res.ok) return true;
      if (res.error) setErrorText(res.error);
      return false;
    } finally {
      sendingRef.current.delete(activeSessionId);
    }
  }

  async function handleCompactSession() {
    if (!activeSessionId || isStreaming || compactingSession) return;
    setCompactingSession(true);
    setErrorText(null);
    try {
      const res = await window.veloom.sessions.compact(activeSessionId);
      if (!res.ok) {
        setErrorText(res.error || "压缩上下文失败");
        return;
      }
      const nextMsgs = await window.veloom.sessions.getMessages(activeSessionId);
      setMessages(nextMsgs);
      flashSessionToast(`已将 ${res.compactedCount} 条历史消息压缩为精简摘要`);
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
      if (!(await setNavTab("todo"))) return;
      setTodoFilter("all");
      focusTodoAction(item.targetId);
      return;
    }
    if (item.kind === "quick_inbox") {
      if (!(await setNavTab("loom"))) return;
      setInboxRequest({ date: item.targetId });
      return;
    }
    if (item.kind === "loom_note") {
      if (!(await setNavTab("loom"))) return;
      if (item.id.startsWith("loom2:")) {
        setLoomSelectedDocId(item.targetId);
        setLoomHighlightedAnchorId(item.anchorId ?? null);
        setLoomDocReturnTarget?.("list");
        setLoomSubView(item.targetId.startsWith("track:") ? "matters" : "docs");
        return;
      }
      await handleSelectLoomFile(item.targetId);
    }
  }

  async function handlePermissionDecision(optionId: string | null) {
    if (!pendingPermission) return;
    const { requestId, sessionId } = pendingPermission;
    setPendingPermissionsBySession((prev) => {
      const queue = prev[sessionId];
      if (!queue) return prev;
      const remaining = queue.filter((item) => item.requestId !== requestId);
      const next = { ...prev };
      if (remaining.length === 0) delete next[sessionId];
      else next[sessionId] = remaining;
      return next;
    });
    await window.veloom.chat.respondPermission(requestId, optionId);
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
    handleOpenSearchItem,
    handlePermissionDecision,
    handleAttachMediaAssetToChat,
  };
}
