import { t } from "@veloom/shared/I18n.js";
import {
  chatScope,
  references,
  removeReferences,
  withReferences,
} from "../components/surface/SurfaceReferences.js";
import { runInlineAiRewriteAction } from "./UseChatInlineRewrite.js";
import { createSendingSession } from "./ChatSendSession.js";
import { useSyncDraftProvider } from "./UseAppRestoreSync.js";
import { markSessionSending, unmarkSessionSending } from "./UseWorkspaceBootstrap.js";
import { useCallback, useRef, useState } from "react";
import {
  briefTurnIssue,
  hasBrief,
  matterAttachmentHandle,
  type MatterTurnTarget,
} from "../../../shared/src/MatterAttachment.js";
import type {
  AppPreferences,
  CanvasDraftRecord,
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
import type { WorkbenchTabs } from "../components/RightWorkbenchPane.js";
import type { SpaceCategory } from "../components/SpaceView.js";
import {
  addReference,
  type AppNavTab,
  type InlineAiTaskState,
  type QuickSourceItem,
  type SpaceLocation,
} from "./AppTypes.js";
import { createChatSecondaryActions } from "./UseChatSecondaryActions.js";
import { useRejectedChatDraft, type MatterAccess, type SetChatAttachments } from "./UseMatterDrafts.js";
import type { useChatText, useChatSessionMemory } from "./UseChatSessionMemory.js";
import { invalidMindMapBranch } from "../components/mindmap/MindMapBranchSelection.js";
import { MIND_MAP_BRANCH_ERROR } from "../../../shared/src/Mindmap.js";
import { hasChatPayload, parseControlSlashCommand } from "../components/ComposerHelpers.js";
import { pushFloatingToast } from "../components/FloatingToast.js";

export interface UseChatActionsParams {
  activeSession: SessionRecord | null;
  taskMenu?: import("../components/TaskAccessMenu.js").TaskMenu;
  visibleModelId: string | null;
  access: MatterAccess;
  refreshMatterAccess: () => Promise<void>;
  restoreText: ReturnType<typeof useChatText>["restore"];
  restoreQuickText: ReturnType<typeof useChatText>["restore"];
  retainUnsent: ReturnType<typeof useChatSessionMemory>["retainUnsent"];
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
  messages?: MessageRecord[];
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
  matterSuggestion?: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachments: PromptAttachment[];
  setAttachments: SetChatAttachments;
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
  setMessageTarget: React.Dispatch<
    React.SetStateAction<{ sessionId: string; id: string; query: string } | null>
  >;
  setShowJumpBottom: React.Dispatch<React.SetStateAction<boolean>>;
  stickToBottomRef: React.MutableRefObject<boolean>;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRightPaneOpenForScope?: (
    scopeKey: import("./UseRightPaneState.js").RightPaneScopeKey | null,
    next: React.SetStateAction<boolean>
  ) => void;
  setChatRightPaneOpen?: (next: React.SetStateAction<boolean>, sessionId?: string | null) => void;
  promoteDraftRightPane?: (projectId: string | null, sessionId: string) => void;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setNavTab: (tab: AppNavTab, projectId?: string | null) => Promise<boolean>;
  saveBeforeProjectChange: (removingId?: string) => Promise<boolean>;
  recordVisit: () => void;
  openSpaceFile: (filePath: string, projectId?: string | null, location?: SearchLocation) => void;
  openInboxDate: (date: string) => void;
  focusTodoAction: (actionId: string) => void;
  focusLoomSelection?: (target?: import("./UseProactiveAgent.js").AgentSelection) => void;
  focusLoomTurn?: (target: import("./UseProactiveAgent.js").AgentTurnTarget) => Promise<{ found: boolean }>;
  rightTabsByProject: React.MutableRefObject<Map<string, WorkbenchTabs>>;
  spacesByProject: React.MutableRefObject<Map<string, { space: SpaceLocation; category: SpaceCategory }>>;
  forgetProjectDrafts: (projectId: string) => void;
  onOpenSidechat?: (input?: {
    initialPrompt?: string;
    quoteText?: string;
    sourceMessageId?: string;
  }) => Promise<void> | void;
  onControlSlashCommand?: (rawText: string) => Promise<boolean>;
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
    matterSuggestion,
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
    setDrafts,
    setErrorText,
    setSessionToast,
    setMessageTarget,
    setShowJumpBottom,
    stickToBottomRef,
    setNavTab,
    saveBeforeProjectChange,
    recordVisit,
    rightTabsByProject,
    spacesByProject,
  } = params;

  const sending = useRef(new Set<string>());
  const recoverChatDraft = useRejectedChatDraft(params);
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
    if (displayedProjectId.current === activeProjectId) setSessions(list);
  }, [activeProjectId, displayedProjectId, searchQuery, setSessions]);

  const refreshDrafts = useCallback(async () => {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await window.veloom.files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, [activeProjectPathRef, setDrafts]);

  const { defaultChoice, previousChoice } = useSyncDraftProvider(params);
  const refreshProviders = useCallback(async () => {
    const provs = await window.veloom.providers.list();
    setProviders(provs);
    let targetId = currentProviderId;
    const activeProv = provs.find((p) => p.id === currentProviderId);
    if (
      previousChoice.current === defaultChoice &&
      !activeSessionId &&
      !activeProv?.ready &&
      !activeProv?.credentialsUnavailable &&
      !preferences?.defaultProviderId
    ) {
      const visibleProvs = provs.filter((p) => !p.hidden);
      const fallbackReady = visibleProvs.find((p) => p.ready)?.id;
      if (fallbackReady && fallbackReady !== draftProviderId) {
        targetId = fallbackReady;
        setDraftProviderId(fallbackReady);
        setDraftModelId(null);
        setDraftThoughtLevel(null);
      }
    }
    const resolvedProv = provs.find((p) => p.id === targetId);
    if (resolvedProv?.ready) {
      const cfg = await window.veloom.providers.getConfig(targetId, activeSessionId, activeProjectId);
      setProviderConfigs((prev) => ({ ...prev, [targetId]: cfg }));
    }
  }, [
    activeProjectId,
    activeSessionId,
    currentProviderId,
    draftProviderId,
    defaultChoice,
    previousChoice,
    preferences?.defaultProviderId,
    setDraftModelId,
    setDraftProviderId,
    setDraftThoughtLevel,
    setProviderConfigs,
    setProviders,
  ]);

  const handleToggleLoomReference = useCallback(async (): Promise<boolean> => {
    if (isStreaming) return false;
    const forgetHint = () =>
      setAttachments((list) =>
        list.some((a) => a.library?.anchor) ? list.filter((a) => !a.library?.anchor) : list
      );
    if (!activeSessionId) {
      if (draftLoomRef) forgetHint();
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
      if (!next) forgetHint();
      setSessionToast(next ? t("ah.chat.loomRefEnabledToast") : t("ah.chat.loomRefDisabledToast"));
      return true;
    } catch (reason) {
      setSessions((prev) =>
        prev.map((s) => (s.id === activeSessionId ? { ...s, loomReferenceEnabled: prevEnabled } : s))
      );
      setErrorText(reason instanceof Error ? reason.message : String(reason));
      return false;
    }
  }, [
    activeSessionId,
    draftLoomRef,
    isStreaming,
    sessions,
    setAttachments,
    setDraftLoomRef,
    setErrorText,
    setSessions,
    setSessionToast,
  ]);

  async function handlePickProject() {
    if (!(await saveBeforeProjectChange())) return;
    const proj = await window.veloom.projects.pickAndOpen();
    if (!proj) return;
    const list = await window.veloom.projects.list();
    if (!(await setNavTab("chat", proj.id))) return;
    setProjects(list);
    setActiveProjectId(proj.id);
    setSearchQuery("");
  }

  async function handleRemoveProject(projectId: string) {
    if (!(await saveBeforeProjectChange(projectId))) return;
    await window.veloom.projects.remove(projectId);
    rightTabsByProject.current.delete(projectId);
    spacesByProject.current.delete(projectId);
    params.forgetProjectDrafts(projectId);
    const list = await window.veloom.projects.list();
    setProjects(list);
    if (displayedProjectId.current === projectId) {
      setActiveProjectId(list[0]?.id ?? null);
    }
  }

  async function handleNewSession() {
    const projectId = activeProjectId;
    if (!projectId || creatingSession.current) return;
    creatingSession.current = true;
    try {
      if (!(await setNavTab("chat"))) return;
      if (displayedProjectId.current !== projectId) return;
      const preferredProvider =
        preferences.defaultProviderId &&
        providers.some((p) => p.id === preferences.defaultProviderId && (p.ready || p.credentialsUnavailable))
          ? preferences.defaultProviderId
          : currentProviderId;
      const preferredModel =
        preferredProvider === preferences.defaultProviderId ? preferences.defaultModelId : currentModelId;
      const preferredThought =
        preferredProvider === preferences.defaultProviderId
          ? preferences.defaultThoughtLevel
          : currentThoughtLevel;
      const preferredMode = preferences.defaultModesByProvider?.[preferredProvider] ?? null;
      const defaultLoom = Boolean(preferences.defaultLoomReferenceEnabled);
      setDraftProviderId?.(preferredProvider);
      setDraftModelId?.(preferredModel);
      setDraftThoughtLevel?.(preferredThought);
      setDraftModeId?.(preferredMode);
      setDraftLoomRef?.(defaultLoom);
      if (navTab === "chat" && activeSessionId) recordVisit();
      setErrorText?.(null);
      setMessageTarget(null);
      setActiveSessionId(null);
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
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, { modelId });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config) {
        setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
      }
    } catch (error) {
      flashSessionToast(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleSelectThoughtLevel(thoughtLevel: string) {
    if (isStreaming) return;
    if (!activeSessionId) {
      setDraftThoughtLevel(thoughtLevel);
      return;
    }
    try {
      const res = await window.veloom.sessions.updateConfig(activeSessionId, { thoughtLevel });
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config) {
        setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
      }
    } catch (error) {
      flashSessionToast(error instanceof Error ? error.message : String(error));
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
    if (displayedProjectId.current !== activeProjectId || activeSessionRef.current !== activeSessionId)
      return;
    if (activeSessionId && params.activeSession?.projectId !== activeProjectId) return;
    let text = (inline ? quickPrompt() : input || matterSuggestion || "").trim();
    const sentAttachments = (
      inline
        ? quickSources.reduce((list, source) => addReference(list, source.reference), quickAttachments)
        : attachments
    ).map(matterAttachmentHandle);
    if (sentAttachments.some((a) => a.fileIdentity === "pending")) {
      flashSessionToast(t("ah.chat.verifyingAttachments"));
      return;
    }
    const missing = sentAttachments.find((a) => a.fileIdentity === "missing");
    if (missing) {
      flashSessionToast(t("ah.chat.attachmentMissing", { name: missing.name }));
      return;
    }
    const brief = hasBrief(sentAttachments);
    if (
      sentAttachments.some((a) => a.library?.anchor) &&
      (sentAttachments.length !== 1 ||
        !(activeSessionId ? params.activeSession?.loomReferenceEnabled : draftLoomRef) ||
        !params.access.instances?.[currentProviderId])
    ) {
      flashSessionToast(t("ah.chat.libraryAnchorInvalid"));
      return;
    }
    if (brief) {
      const issue =
        briefTurnIssue(sentAttachments, currentProviderId) ||
        (inline && quickSources.length ? t("ah.chat.briefOtherSourcesBlocked") : "");
      if (issue) {
        flashSessionToast(issue);
        return;
      }
    }
    const todoSource = inline ? quickSources.find((s) => s.kind === "todo" && s.actionId) : undefined;
    const hasMatter = sentAttachments.some((item) => item.kind === "loom_note");
    let expected: MatterTurnTarget | undefined;
    let started = false;
    let stopWatching: (() => void) | undefined;
    const changeInput = inline ? setQuickInput : setInput;
    const changeAttachments = inline ? setQuickAttachments : setAttachments;
    const sideMatch =
      !inline && sentAttachments.length === 0 ? /^\/side(?:\s+([\s\S]*))?$/i.exec(text) : null;
    if (sideMatch) {
      if (!activeSessionId) {
        flashSessionToast(t("apt.sidechat.noSessionToast"));
        return;
      }
      changeInput("");
      const initialPrompt = sideMatch[1]?.trim() || undefined;
      await params.onOpenSidechat?.({ initialPrompt });
      return;
    }
    const controlCmd = !inline && sentAttachments.length === 0 ? parseControlSlashCommand(text) : null;
    if (controlCmd && (activeSessionId || controlCmd.kind !== "goal_create")) {
      if (!activeSessionId) {
        flashSessionToast(
          t(controlCmd.kind === "plan_set" ? "aw.plan.noSessionToast" : "ac.goal.noSessionToast")
        );
        return;
      }
      const handled = await params.onControlSlashCommand?.(text);
      if (handled !== false) {
        changeInput((previous) => (previous.trim() === text ? "" : previous));
      }
      return;
    }
    if (/^\/compact$/i.test(text) && sentAttachments.length === 0 && !hasNativeCompactCommand) {
      if (isStreaming) return;
      if (!activeSessionId) {
        flashSessionToast(t("ah.chat.nothingToCompact"));
        return;
      }
      changeInput("");
      await handleCompactSession();
      return;
    }
    const initialKey = activeSessionId ?? "new:" + (activeProjectId ?? "personal");
    const prevDraftProjectId = activeProjectId;
    let projectId = activeProjectId;
    if (isStreaming || sending.current.has(initialKey)) return;
    if (!hasChatPayload(inline ? quickInput : text, sentAttachments, inline ? quickSources : undefined))
      return;
    let ownedKey = initialKey;
    sending.current.add(ownedKey);
    setSendingKey(initialKey);
    let sessionId = activeSessionId;
    let markedSendingSessionId: string | null = null;
    if (sessionId && !brief) {
      markSessionSending(sessionId);
      markedSendingSessionId = sessionId;
    }
    let optimisticId: string | undefined;
    try {
      if (sentAttachments.some(invalidMindMapBranch)) {
        flashSessionToast(MIND_MAP_BRANCH_ERROR);
        return;
      }
      let ensuredProject: ProjectRecord | null = null;
      if (!projectId) {
        if (!(await saveBeforeProjectChange())) return;
        ensuredProject = await window.veloom.projects.ensureDefault();
        projectId = ensuredProject.id;
        if (displayedProjectId.current !== activeProjectId || activeSessionRef.current !== sessionId) return;
      }

      if (hasMatter) {
        if (params.access.revision === undefined || !params.access.allows(sentAttachments)) {
          flashSessionToast(t("ah.chat.matterAccessChanged"));
          return;
        }
        const instanceId = params.access.instances?.[currentProviderId];
        expected = {
          projectId,
          providerId: currentProviderId,
          modelId: params.visibleModelId,
          scopeRevision: params.access.revision,
          ...(instanceId && { instanceId }),
        };
      }
      if (!sessionId || brief) {
        const finalSession = await createSendingSession(params, projectId, brief, todoSource);
        if (
          displayedProjectId.current !== activeProjectId ||
          activeSessionRef.current !== activeSessionId ||
          finalSession.projectId !== projectId ||
          (expected && !params.access.allows(sentAttachments))
        )
          return;
        if (markedSendingSessionId) unmarkSessionSending(markedSendingSessionId);
        markSessionSending(finalSession.id);
        markedSendingSessionId = finalSession.id;
        if (ensuredProject) {
          activeProjectPathRef.current = ensuredProject.path;
          displayedProjectId.current = ensuredProject.id;
          pendingJumpSessionIdRef.current = finalSession.id;
          setProjects((prev) =>
            prev.some((p) => p.id === ensuredProject!.id) ? prev : [ensuredProject!, ...prev]
          );
          setActiveProjectId(ensuredProject.id);
        }
        if (!brief && !activeSessionId && currentProviderId.startsWith("api:"))
          params.taskMenu?.bindDraft(finalSession.id, projectId);
        if (!brief && !activeSessionId) {
          params.promoteDraftRightPane?.(prevDraftProjectId, finalSession.id);
        }
        setSessions((prev) => [finalSession, ...prev.filter((s) => s.id !== finalSession.id)]);
        setActiveSessionId(finalSession.id);
        activeSessionRef.current = finalSession.id;
        sessionId = finalSession.id;
        // Release only the draft we own. Another draft can now start during this turn.
        sending.current.delete(ownedKey);
        ownedKey = sessionId;
        sending.current.add(ownedKey);
        setSendingKey(sessionId);
      } else if (ensuredProject) {
        setProjects((prev) =>
          prev.some((p) => p.id === ensuredProject!.id) ? prev : [ensuredProject!, ...prev]
        );
        setActiveProjectId(ensuredProject.id);
      }

      const scope = chatScope(sessionId, inline);
      const selected = !brief && !text.startsWith("/") ? references(scope) : [];
      if (selected.length) {
        text = await withReferences(text, selected, scope);
        if (displayedProjectId.current !== projectId || activeSessionRef.current !== sessionId) return;
      }
      const choice = !brief && currentProviderId?.startsWith("api:") ? params.taskMenu?.value : undefined;
      if (choice && !params.taskMenu?.unchanged()) throw new Error(t("ah.send.targetChanged"));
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
      setMessages((prev) => (brief ? [optimisticUser] : [...prev, optimisticUser]));
      setMessageTarget(null);
      stickToBottomRef.current = true;
      setShowJumpBottom(false);
      changeInput((previous) => (previous === (inline ? quickInput : input) ? "" : previous));
      changeAttachments([]);
      if (inline) {
        setQuickSources([]);
        setQuickShowTranscript(true);
      }
      setErrorText(null);
      stopWatching = window.veloom.chat.onEvent((event) => {
        if (event.type === "turn_started" && event.sessionId === sessionId) {
          started = true;
          removeReferences(scope, selected);
        }
        if (event.type === "turn_released" && event.sessionId === sessionId) stopWatching?.();
      });
      const outgoing = sentAttachments.length ? sentAttachments : undefined;
      const result = choice
        ? await window.veloom.chat.send(sessionId, text, outgoing, expected, undefined, choice)
        : expected
          ? await window.veloom.chat.send(sessionId, text, sentAttachments, expected)
          : await window.veloom.chat.send(sessionId, text, outgoing);
      if (!result.ok) throw new Error(result.error || t("ah.sendFailed"));
      removeReferences(scope, selected);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (
        (displayedProjectId.current === projectId || displayedProjectId.current === activeProjectId) &&
        activeSessionRef.current === sessionId
      ) {
        setErrorText(errorMessage);
        if (inline) pushFloatingToast(errorMessage, { tone: "error" });
        if (optimisticId) setMessages((previous) => previous.filter((m) => m.id !== optimisticId));
      }
      if (optimisticId && !started) {
        // The desktop may discover a revoked grant before the UI receives its change event.
        if (expected && activeSessionRef.current === sessionId) await params.refreshMatterAccess();
        recoverChatDraft({
          projectId,
          sessionId,
          inline,
          expected,
          access: params.access,
          text: inline ? quickInput : input,
          suggestion: inline ? undefined : matterSuggestion,
          attachments: inline ? quickAttachments.map(matterAttachmentHandle) : sentAttachments,
          sources: inline ? quickSources : [],
        });
      }
    } finally {
      stopWatching?.();
      if (markedSendingSessionId) unmarkSessionSending(markedSendingSessionId);
      sending.current.delete(ownedKey);
      setSendingKey((previous) => (previous === ownedKey ? null : previous));
    }
  }

  const handleRunInlineAiRewrite = (inputPayload: { filePath: string; label: string; prompt: string }) =>
    runInlineAiRewriteAction(
      {
        taskMenu: params.taskMenu,
        activeProjectId,
        activeProject,
        activeSessionId,
        isStreaming,
        sendingRef: sending,
        setSendingKey,
        draftProviderId,
        draftModelId,
        draftThoughtLevel,
        draftModeId,
        draftLoomRef,
        currentProviderId,
        displayedProjectId,
        activeSessionRef,
        setSessions,
        setActiveSessionId,
        promoteDraftRightPane: params.promoteDraftRightPane,
        setMessages,
        setInlineAiTasksByFile,
        flashSessionToast,
      },
      inputPayload
    );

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

  const secondary = createChatSecondaryActions({
    ...params,
    sendingRef: sending,
    compactingSession,
    setCompactingSession,
    flashSessionToast,
  });

  const handleCompactSession = () => secondary.handleCompactSession();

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
    ...secondary,
  };
}
