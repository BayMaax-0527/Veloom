import { useCallback, useRef, useState } from "react";
import { isImageMediaExt } from "../../../shared/src/MediaPortals.js";
import type {
  AppPreferences,
  CanvasDraftRecord,
  FileEntry,
  GlobalSearchItem,
  SearchLocation,
  MessageRecord,
  PermissionRequestPayload,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SessionRecord,
} from "../../../shared/src/Types.js";
import type { LoomSubView } from "../components/LoomWorkbenchV2View.js";
import type { WorkbenchTabs } from "../components/RightWorkbenchPane.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import {
  addReference,
  buildProjectReference,
  type AppNavTab,
  type InlineAiTaskState,
  type ProjectComposerCache,
  type QuickSourceItem,
  type SpaceLocation,
} from "./AppTypes.js";
import { saveSessionDraft } from "./WorkspaceSessionStorage.js";

export interface UseChatActionsParams {
  navTab: AppNavTab;
  preferences: AppPreferences;
  providers: ProviderInfo[];
  setProviders: React.Dispatch<React.SetStateAction<ProviderInfo[]>>;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  displayedProjectId: React.MutableRefObject<string | null>;
  setProjects: React.Dispatch<React.SetStateAction<ProjectRecord[]>>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  sessions: SessionRecord[];
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  activeSessionId: string | null;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  activeSessionRef: React.MutableRefObject<string | null>;
  searchQuery: string;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  pendingJumpSessionIdRef: React.MutableRefObject<string | null>;
  messagesRef: React.MutableRefObject<MessageRecord[]>;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  currentProviderId: ProviderId;
  currentModelId: string | null;
  currentThoughtLevel: string | null;
  currentModeId: string | null;
  draftProviderId: ProviderId;
  setDraftProviderId: React.Dispatch<React.SetStateAction<ProviderId>>;
  draftModelId: string | null;
  setDraftModelId: React.Dispatch<React.SetStateAction<string | null>>;
  draftThoughtLevel: string | null;
  setDraftThoughtLevel: React.Dispatch<React.SetStateAction<string | null>>;
  draftModeId: string | null;
  setDraftModeId: React.Dispatch<React.SetStateAction<string | null>>;
  draftLoomRef: boolean;
  setDraftLoomRef: React.Dispatch<React.SetStateAction<boolean>>;
  setProviderConfigs: React.Dispatch<React.SetStateAction<Partial<Record<ProviderId, ProviderConfigState>>>>;
  setLoadingConfig: React.Dispatch<React.SetStateAction<boolean>>;
  hasNativeCompactCommand: boolean;
  isStreaming: boolean;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachments: PromptAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  quickInput: string;
  setQuickInput: React.Dispatch<React.SetStateAction<string>>;
  quickAttachments: PromptAttachment[];
  setQuickAttachments: React.Dispatch<React.SetStateAction<PromptAttachment[]>>;
  quickSources: QuickSourceItem[];
  setQuickSources: React.Dispatch<React.SetStateAction<QuickSourceItem[]>>;
  quickPrompt: () => string;
  setQuickOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setQuickShowTranscript: React.Dispatch<React.SetStateAction<boolean>>;
  setQuickPinned: React.Dispatch<React.SetStateAction<boolean>>;
  inlineAiTasksByFile: Record<string, InlineAiTaskState>;
  setInlineAiTasksByFile: React.Dispatch<React.SetStateAction<Record<string, InlineAiTaskState>>>;
  pendingPermission: PermissionRequestPayload | null;
  setPendingPermissionsBySession: React.Dispatch<
    React.SetStateAction<Record<string, PermissionRequestPayload[]>>
  >;
  setDrafts: React.Dispatch<React.SetStateAction<CanvasDraftRecord[]>>;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  setSessionToast: React.Dispatch<React.SetStateAction<string | null>>;
  setMessageTarget: React.Dispatch<React.SetStateAction<{ sessionId: string; id: string; query: string } | null>>;
  setShowJumpBottom: React.Dispatch<React.SetStateAction<boolean>>;
  stickToBottomRef: React.MutableRefObject<boolean>;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setNavTab: (tab: AppNavTab) => Promise<boolean>;
  saveTodoBeforeLeaving: () => Promise<boolean>;
  recordVisit: () => void;
  openSpaceFile: (filePath: string, projectId?: string | null, location?: SearchLocation) => void;
  handleSelectLoomFile: (relPath: string) => Promise<void>;
  setLoomSelectedDocId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoomHighlightedAnchorId: React.Dispatch<React.SetStateAction<string | null>>;
  setInboxRequest: (request: { date: string }) => void;
  setLoomSubView: React.Dispatch<React.SetStateAction<LoomSubView>>;
  setSelectedTodoActionId: React.Dispatch<React.SetStateAction<string | null>>;
  focusTodoAction: (actionId: string) => void;
  setTodoFilter: React.Dispatch<React.SetStateAction<"open" | "snoozed" | "closed" | "all">>;
  rightTabsByProject: React.MutableRefObject<Map<string, WorkbenchTabs>>;
  spacesByProject: React.MutableRefObject<Map<string, { space: SpaceLocation; category: SpaceCategory }>>;
  composerByProject: React.MutableRefObject<Map<string, ProjectComposerCache>>;
}

export function useChatActions(params: UseChatActionsParams) {
  const {
    navTab,
    preferences,
    providers,
    setProviders,
    activeProject,
    activeProjectId,
    activeProjectPathRef,
    displayedProjectId,
    setProjects,
    setActiveProjectId,
    sessions,
    setSessions,
    activeSessionId,
    setActiveSessionId,
    activeSessionRef,
    searchQuery,
    setSearchQuery,
    pendingJumpSessionIdRef,
    messagesRef,
    setMessages,
    currentProviderId,
    currentModelId,
    currentThoughtLevel,
    currentModeId,
    draftProviderId,
    setDraftProviderId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftModeId,
    setDraftModeId,
    draftLoomRef,
    setDraftLoomRef,
    setProviderConfigs,
    setLoadingConfig,
    hasNativeCompactCommand,
    isStreaming,
    input,
    setInput,
    attachments,
    setAttachments,
    quickInput,
    setQuickInput,
    quickAttachments,
    setQuickAttachments,
    quickSources,
    setQuickSources,
    quickPrompt,
    setQuickOpen,
    setQuickShowTranscript,
    setQuickPinned,
    inlineAiTasksByFile,
    setInlineAiTasksByFile,
    pendingPermission,
    setPendingPermissionsBySession,
    setDrafts,
    setErrorText,
    setSessionToast,
    setMessageTarget,
    setShowJumpBottom,
    stickToBottomRef,
    setShowRightPane,
    setRequestedFilePath,
    setNavTab,
    saveTodoBeforeLeaving,
    recordVisit,
    openSpaceFile,
    handleSelectLoomFile,
    setLoomSelectedDocId,
    setLoomHighlightedAnchorId,
    setInboxRequest,
    setLoomSubView,
    setSelectedTodoActionId,
    focusTodoAction,
    setTodoFilter,
    rightTabsByProject,
    spacesByProject,
    composerByProject,
  } = params;

  const sending = useRef(new Set<string>());
  const creatingSession = useRef(false);
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [compactingSession, setCompactingSession] = useState(false);

  const flashSessionToast = useCallback(
    (msg: string) => {
      setSessionToast(msg);
      window.setTimeout(() => {
        setSessionToast((cur) => (cur === msg ? null : cur));
      }, 3000);
    },
    [setSessionToast]
  );

  const refreshSessions = useCallback(async () => {
    if (!activeProjectId) return;
    const list = await window.veloom.sessions.list(activeProjectId, searchQuery);
    setSessions(list);
  }, [activeProjectId, searchQuery, setSessions]);

  const refreshDrafts = useCallback(async () => {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await window.veloom.files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, [activeProjectPathRef, setDrafts]);

  const refreshProviders = useCallback(async () => {
    const provs = await window.veloom.providers.list();
    setProviders(provs);
    const activeProv = provs.find((p) => p.id === currentProviderId);
    if (activeProv?.ready) {
      const cfg = await window.veloom.providers.getConfig(currentProviderId, activeSessionId, activeProjectId);
      setProviderConfigs((prev) => ({ ...prev, [currentProviderId]: cfg }));
    }
  }, [activeProjectId, activeSessionId, currentProviderId, setProviderConfigs, setProviders]);

  const handleToggleLoomReference = useCallback(async (): Promise<boolean> => {
    if (isStreaming) return false;
    if (!activeSessionId) {
      setDraftLoomRef((v) => !v);
      return true;
    }
    const current = sessions.find((s) => s.id === activeSessionId);
    const prevEnabled = Boolean(current?.loomReferenceEnabled);
    const next = !prevEnabled;
    setSessions((prev) =>
      prev.map((s) => (s.id === activeSessionId ? { ...s, loomReferenceEnabled: next } : s))
    );
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, {
        loomReferenceEnabled: next,
      });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      setSessionToast(
        next
          ? "已为本会话开启「脉络」：将按需只读查阅个人脉络，并在对话结束后自动沉淀新增要点与衍生品摘要。"
          : "已关闭本会话「脉络」：恢复为临时对话。"
      );
      return true;
    } catch (reason) {
      setSessions((prev) =>
        prev.map((s) => (s.id === activeSessionId ? { ...s, loomReferenceEnabled: prevEnabled } : s))
      );
      setErrorText(reason instanceof Error ? reason.message : String(reason));
      return false;
    }
  }, [activeSessionId, isStreaming, sessions, setDraftLoomRef, setErrorText, setSessions, setSessionToast]);

  async function handlePickProject() {
    if (!(await saveTodoBeforeLeaving())) return;
    const proj = await window.veloom.projects.pickAndOpen();
    if (!proj) return;
    const list = await window.veloom.projects.list();
    if (!(await setNavTab("chat"))) return;
    setProjects(list);
    setActiveProjectId(proj.id);
    setSearchQuery("");
  }

  async function handleRemoveProject(projectId: string) {
    if (activeProjectId === projectId && !(await saveTodoBeforeLeaving())) return;
    await window.veloom.projects.remove(projectId);
    rightTabsByProject.current.delete(projectId);
    spacesByProject.current.delete(projectId);
    composerByProject.current.delete(projectId);
    const list = await window.veloom.projects.list();
    setProjects(list);
    if (activeProjectId === projectId) {
      setActiveProjectId(list[0]?.id ?? null);
    }
  }

  async function handleNewSession() {
    const projectId = activeProjectId;
    if (!projectId || creatingSession.current) return;
    creatingSession.current = true;
    try {
      if (!(await setNavTab("chat"))) return;
      const preferredProvider =
        preferences.defaultProviderId && providers.some((p) => p.id === preferences.defaultProviderId && p.ready)
          ? preferences.defaultProviderId
          : currentProviderId;
      const preferredModel =
        preferredProvider === preferences.defaultProviderId ? preferences.defaultModelId : currentModelId;
      const preferredThought =
        preferredProvider === preferences.defaultProviderId ? preferences.defaultThoughtLevel : currentThoughtLevel;
      const preferredMode =
        preferences.defaultModesByProvider?.[preferredProvider] ??
        (preferredProvider === currentProviderId ? currentModeId : null);
      const defaultLoom = Boolean(preferences.defaultLoomReferenceEnabled);
      const created = await window.veloom.sessions.create(projectId, preferredProvider);
      if (displayedProjectId.current !== projectId) return;
      const wasExisting = (sessions ?? []).some((s) => s.id === created.id);
      let finalSession = created;
      if (!wasExisting && (preferredModel || preferredThought || preferredMode || defaultLoom)) {
        const updated = await window.veloom.sessions.updateConfig(created.id, {
          modelId: preferredModel,
          thoughtLevel: preferredThought,
          modeId: preferredMode,
          loomReferenceEnabled: defaultLoom,
        });
        if (displayedProjectId.current !== projectId) return;
        finalSession = updated.session;
      }
      if (navTab === "chat" && activeSessionId && activeSessionId !== finalSession.id) recordVisit();
      setMessageTarget(null);
      setSessions((prev) => [finalSession, ...prev.filter((s) => s.id !== finalSession.id)]);
      setActiveSessionId(finalSession.id);
    } finally {
      creatingSession.current = false;
    }
  }

  async function handleSelectProvider(providerId: ProviderId): Promise<boolean> {
    if (isStreaming) return false;
    if (!activeSessionId) {
      setDraftProviderId(providerId);
      setDraftModelId(null);
      setDraftThoughtLevel(null);
      setDraftModeId(preferences.defaultModesByProvider?.[providerId] ?? null);
      return true;
    }
    setLoadingConfig(true);
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, { providerId });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config) {
        setProviderConfigs((prev) => ({ ...prev, [providerId]: res.config! }));
      }
      return true;
    } catch (reason) {
      setErrorText(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setLoadingConfig(false);
    }
  }

  async function handleSelectModel(modelId: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftModelId(modelId);
      return;
    }
    const res = await window.veloom.sessions.updateConfig(activeSessionId, { modelId });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    if (res.config) {
      setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
    }
  }

  async function handleSelectThoughtLevel(thoughtLevel: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftThoughtLevel(thoughtLevel);
      return;
    }
    const res = await window.veloom.sessions.updateConfig(activeSessionId, { thoughtLevel });
    setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    if (res.config) {
      setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
    }
  }

  async function handleSelectMode(modeId: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftModeId(modeId);
      return;
    }
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, { modeId });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config) {
        setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
      }
    } catch (error) {
      flashSessionToast(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleSend(inline = false) {
    const text = (inline ? quickPrompt() : input).trim();
    const sentAttachments = inline
      ? quickSources.reduce((list, source) => addReference(list, source.reference), quickAttachments)
      : attachments;
    const todoSource = inline ? quickSources.find((s) => s.kind === "todo" && s.actionId) : undefined;
    const changeInput = inline ? setQuickInput : setInput;
    const changeAttachments = inline ? setQuickAttachments : setAttachments;
    if (/^\/compact$/i.test(text) && sentAttachments.length === 0 && !hasNativeCompactCommand) {
      if (isStreaming) return;
      changeInput("");
      if (!activeSessionId) {
        flashSessionToast("当前还没有可压缩的历史对话");
        return;
      }
      await handleCompactSession();
      return;
    }
    const initialKey = activeSessionId ?? "new:" + (activeProjectId ?? "personal");
    let projectId = activeProjectId;
    if ((!text && !sentAttachments.length) || isStreaming || sending.current.has(initialKey)) return;
    if (!projectId && !inline) return;
    sending.current.add(initialKey);
    setSendingKey(initialKey);
    let sessionId = activeSessionId;
    let optimisticId: string | undefined;
    try {
      let ensuredProject: ProjectRecord | null = null;
      if (!projectId) {
        ensuredProject = await window.veloom.projects.ensureDefault();
        projectId = ensuredProject.id;
        if (displayedProjectId.current !== activeProjectId || activeSessionRef.current !== sessionId) return;
      }

      if (!sessionId) {
        const initialTitle = todoSource ? todoSource.label.slice(0, 36) : undefined;
        const created = await window.veloom.sessions.create(projectId, draftProviderId, initialTitle);
        let finalSession = created;
        const needLoomRef = draftLoomRef || Boolean(todoSource);
        if (
          created.providerId !== draftProviderId ||
          draftModelId ||
          draftThoughtLevel ||
          draftModeId ||
          needLoomRef ||
          todoSource?.actionId
        ) {
          const res = await window.veloom.sessions.updateConfig(created.id, {
            providerId: draftProviderId,
            modelId: draftModelId,
            thoughtLevel: draftThoughtLevel,
            modeId: draftModeId,
            loomReferenceEnabled: needLoomRef,
            linkedActionId: todoSource?.actionId ?? null,
          });
          finalSession = res.session;
        }
        if (displayedProjectId.current !== activeProjectId || activeSessionRef.current !== null) return;
        if (ensuredProject) {
          activeProjectPathRef.current = ensuredProject.path;
          displayedProjectId.current = ensuredProject.id;
          pendingJumpSessionIdRef.current = finalSession.id;
          setProjects((prev) =>
            prev.some((p) => p.id === ensuredProject!.id) ? prev : [ensuredProject!, ...prev]
          );
          setActiveProjectId(ensuredProject.id);
        }
        setSessions((prev) => [finalSession, ...prev.filter((s) => s.id !== finalSession.id)]);
        saveSessionDraft(projectId, null, "");
        setActiveSessionId(finalSession.id);
        activeSessionRef.current = finalSession.id;
        sessionId = finalSession.id;
        sending.current.add(sessionId);
        setSendingKey(sessionId);
      } else if (ensuredProject) {
        setProjects((prev) =>
          prev.some((p) => p.id === ensuredProject!.id) ? prev : [ensuredProject!, ...prev]
        );
        setActiveProjectId(ensuredProject.id);
      }

      const optimisticUser: MessageRecord = {
        id: `local-${Date.now()}`,
        sessionId,
        role: "user",
        content: text,
        thought: "",
        toolCalls: [],
        attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
        providerId: currentProviderId,
        createdAt: new Date().toISOString(),
      };
      optimisticId = optimisticUser.id;
      setMessages((prev) => [...prev, optimisticUser]);
      setMessageTarget(null);
      stickToBottomRef.current = true;
      setShowJumpBottom(false);
      changeInput("");
      changeAttachments([]);
      if (inline) {
        setQuickSources([]);
        setQuickShowTranscript(true);
      }
      setErrorText(null);
      const result = await window.veloom.chat.send(
        sessionId,
        text,
        sentAttachments.length ? sentAttachments : undefined
      );
      if (!result.ok) throw new Error(result.error || "发送失败");
    } catch (error) {
      if ((displayedProjectId.current === projectId || displayedProjectId.current === activeProjectId) && activeSessionRef.current === sessionId) {
        setErrorText(error instanceof Error ? error.message : String(error));
        if (optimisticId) {
          const wasStillOptimistic = messagesRef.current.some((m) => m.id === optimisticId);
          setMessages((previous) => previous.filter((m) => m.id !== optimisticId));
          if (wasStillOptimistic) {
            changeInput((previous) => previous || (inline ? quickInput : text));
            changeAttachments((previous) => (inline ? quickAttachments : sentAttachments).reduce(addReference, previous));
            if (inline) {
              setQuickSources((previous) => [
                ...quickSources,
                ...previous.filter((item) => !quickSources.some((source) => source.text === item.text)),
              ]);
            }
          }
        }
      }
    } finally {
      sending.current.delete(initialKey);
      if (sessionId) sending.current.delete(sessionId);
      setSendingKey((previous) => (previous === initialKey || previous === sessionId ? null : previous));
    }
  }

  async function handleRunInlineAiRewrite(inputPayload: {
    filePath: string;
    label: string;
    prompt: string;
  }): Promise<{ requestId: string; sessionId: string } | null> {
    const projectId = activeProjectId;
    if (!projectId || !activeProject) {
      flashSessionToast("请先选择一个项目");
      return null;
    }
    const key = activeSessionId ?? `new:${projectId}`;
    if (isStreaming || sending.current.has(key)) {
      flashSessionToast("当前对话正在运行中，请稍候再发起改写");
      return null;
    }

    const requestId = `rewrite-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    sending.current.add(key);
    setSendingKey(key);
    let sessionId = activeSessionId;
    const ref = buildProjectReference(activeProject, inputPayload.filePath);
    const sentAttachments = ref ? [ref] : [];
    try {
      if (!sessionId) {
        const created = await window.veloom.sessions.create(projectId, draftProviderId);
        let finalSession = created;
        if (
          created.providerId !== draftProviderId ||
          draftModelId ||
          draftThoughtLevel ||
          draftModeId ||
          draftLoomRef
        ) {
          const res = await window.veloom.sessions.updateConfig(created.id, {
            providerId: draftProviderId,
            modelId: draftModelId,
            thoughtLevel: draftThoughtLevel,
            modeId: draftModeId,
            loomReferenceEnabled: draftLoomRef,
          });
          finalSession = res.session;
        }
        if (displayedProjectId.current !== projectId || activeSessionRef.current !== null) return null;
        setSessions((prev) => [finalSession, ...prev.filter((s) => s.id !== finalSession.id)]);
        saveSessionDraft(projectId, null, "");
        setActiveSessionId(finalSession.id);
        activeSessionRef.current = finalSession.id;
        sessionId = finalSession.id;
        sending.current.add(sessionId);
        setSendingKey(sessionId);
      }

      const optimisticUser: MessageRecord = {
        id: `local-${Date.now()}`,
        sessionId,
        role: "user",
        content: inputPayload.prompt,
        thought: "",
        toolCalls: [],
        attachments: sentAttachments.length > 0 ? sentAttachments : undefined,
        providerId: currentProviderId,
        createdAt: new Date().toISOString(),
      };
      if (activeSessionRef.current === sessionId) {
        setMessages((prev) => [...prev, optimisticUser]);
      }

      setInlineAiTasksByFile((prev) => ({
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

      const result = await window.veloom.chat.send(
        sessionId,
        inputPayload.prompt,
        sentAttachments.length ? sentAttachments : undefined
      );
      if (!result.ok) {
        throw new Error(result.error || "发送改写指令失败");
      }
      return { requestId, sessionId };
    } catch (error) {
      setInlineAiTasksByFile((prev) => {
        const cur = prev[inputPayload.filePath];
        if (!cur || cur.requestId !== requestId) return prev;
        const next = { ...prev };
        delete next[inputPayload.filePath];
        return next;
      });
      flashSessionToast(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      sending.current.delete(key);
      if (sessionId) sending.current.delete(sessionId);
      setSendingKey((previous) => (previous === key || previous === sessionId ? null : previous));
    }
  }

  function handleOpenInlineAiReply(filePath: string) {
    const task = inlineAiTasksByFile[filePath];
    if (task?.sessionId) {
      activeSessionRef.current = task.sessionId;
      setActiveSessionId(task.sessionId);
      if (task.phase === "reply") {
        setInlineAiTasksByFile((prev) => {
          const cur = prev[filePath];
          if (!cur) return prev;
          return { ...prev, [filePath]: { ...cur, dismissed: true } };
        });
      }
    }
    if (navTab !== "chat") {
      setQuickOpen(true);
      setQuickShowTranscript(true);
    }
  }

  function handleOpenPlanQuickPanel(sessionId: string, pinned = false) {
    if (!activeProject) return;
    if (!sessions.some((s) => s.id === sessionId)) {
      void refreshSessions();
    }
    activeSessionRef.current = sessionId;
    setActiveSessionId(sessionId);
    setQuickOpen(true);
    setQuickShowTranscript(true);
    if (pinned) setQuickPinned(true);
  }

  async function handleStageDraftToRevision(actionId: string) {
    if (!activeProjectId) throw new Error("请先打开一个项目空间");
    const res = await window.veloom.loom2.stageDraftToWorkspaceRevision(activeProjectId, actionId);
    if (!res.ok || !res.filePath) {
      throw new Error(res.error || "无法将草稿推送至空间修订视图");
    }
    await refreshDrafts();
    openSpaceFile(res.filePath);
  }

  async function handleRegenerate(messageId: string) {
    if (!activeSessionId || isStreaming || sending.current.has(activeSessionId)) return;
    sending.current.add(activeSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId);
      if (!res.ok && res.error && activeSessionRef.current === activeSessionId) {
        setErrorText(res.error);
      }
    } finally {
      sending.current.delete(activeSessionId);
    }
  }

  async function handleEditResend(messageId: string, rawText: string): Promise<boolean> {
    if (!activeSessionId || isStreaming || sending.current.has(activeSessionId)) return false;
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    sending.current.add(activeSessionId);
    setErrorText(null);
    stickToBottomRef.current = true;
    try {
      const res = await window.veloom.chat.retryFromMessage(activeSessionId, messageId, trimmed);
      if (activeSessionRef.current !== activeSessionId) return false;
      if (res.ok) return true;
      if (res.error) setErrorText(res.error);
      return false;
    } finally {
      sending.current.delete(activeSessionId);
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
    if (res.savedPath && activeProject && res.savedPath.startsWith(activeProject.path.replace(/\/$/, "") + "/")) {
      setNavTab("chat");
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
    if (res.savedPath && activeProject && res.savedPath.startsWith(activeProject.path.replace(/\/$/, "") + "/")) {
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
    try {
      const forked = await window.veloom.sessions.forkFromMessage(activeSessionId, messageId);
      const nextSessions = await window.veloom.sessions.list(activeProjectId, searchQuery);
      setSessions(nextSessions);
      activeSessionRef.current = forked.id;
      setActiveSessionId(forked.id);
      const nextMsgs = await window.veloom.sessions.getMessages(forked.id);
      setMessages(nextMsgs);
      flashSessionToast(`已创建分支对话「${forked.title}」`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleOpenSearchItem(item: GlobalSearchItem, query: string) {
    if (item.kind === "session" || item.kind === "message") {
      const targetSessionId = item.sessionId || item.targetId;
      if (!(await setNavTab("chat"))) return;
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
        setLoomHighlightedAnchorId(null);
        setLoomSubView("docs");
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
          setNavTab("chat");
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
    setNavTab("chat");
    setShowRightPane(true);
    setRequestedFilePath(entry.path);
  }

  return {
    sendingKey,
    compactingSession,
    flashSessionToast,
    refreshSessions,
    refreshDrafts,
    refreshProviders,
    handleToggleLoomReference,
    handlePickProject,
    handleRemoveProject,
    handleNewSession,
    handleSelectProvider,
    handleSelectModel,
    handleSelectThoughtLevel,
    handleSelectMode,
    handleSend,
    handleRunInlineAiRewrite,
    handleOpenInlineAiReply,
    handleOpenPlanQuickPanel,
    handleStageDraftToRevision,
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
