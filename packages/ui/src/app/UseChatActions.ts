import type { MessageRecord, ProjectRecord, ProviderId } from "@veloom/shared";
import { thoughtLevelsForModel } from "@veloom/shared/CoreTypes.js";
import { t } from "@veloom/shared/I18n.js";
import {
  briefTurnIssue,
  hasBrief,
  type MatterTurnTarget,
  matterAttachmentHandle,
} from "@veloom/shared/MatterAttachment.js";
import { MIND_MAP_BRANCH_ERROR } from "@veloom/shared/Mindmap.js";
import { useCallback, useRef, useState } from "react";
import {
  hasChatPayload,
  parseControlSlashCommand,
  parsePlanPromptSlashCommand,
} from "../components/ComposerHelpers.js";
import { clearProjectEditorDrafts } from "../components/EditorDrafts.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { disposeImageAnnotateDrafts } from "../components/ImageAnnotateTypes.js";
import { invalidMindMapBranch } from "../components/mindmap/MindMapBranchSelection.js";
import {
  chatScope,
  references,
  removeReferences,
  withReferences,
} from "../components/surface/SurfaceReferences.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { addReference } from "./AppTypes.js";
import { createSendingSession } from "./ChatSendSession.js";
import {
  sessionsListSeqRef,
  upsertSessionRecordCache,
  upsertSessionRecordsCache,
} from "./ChatSharedState.js";
import { formatIpcError } from "./ErrorMessages.js";
import { useSyncDraftProvider } from "./UseAppRestoreSync.js";
import type { UseChatActionsParams } from "./UseChatActionsTypes.js";
import { runInlineAiRewriteAction } from "./UseChatInlineRewrite.js";
import { createChatSecondaryActions } from "./UseChatSecondaryActions.js";
import { useRejectedChatDraft } from "./UseMatterDrafts.js";
import { markSessionSending, unmarkSessionSending } from "./UseWorkspaceBootstrap.js";
import { clearProjectSessionDrafts, saveSessionDraft } from "./WorkspaceSessionStorage.js";

export type { UseChatActionsParams } from "./UseChatActionsTypes.js";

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
    providerConfigs,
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
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const recoverChatDraft = useRejectedChatDraft(params);
  const creatingSession = useRef(false);
  const controlCommandInFlightRef = useRef<Set<string>>(new Set());
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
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
    const reqProjectId = activeProjectId;
    const reqQuery = searchQueryRef.current;
    const listSeq = ++sessionsListSeqRef.current;
    const list = await getVeloomClient().sessions.list(reqProjectId, reqQuery);
    if (
      displayedProjectId.current === reqProjectId &&
      listSeq === sessionsListSeqRef.current &&
      searchQueryRef.current === reqQuery
    ) {
      upsertSessionRecordsCache(list);
      setSessions(list);
    }
  }, [activeProjectId, displayedProjectId, setSessions]);

  const refreshDrafts = useCallback(async () => {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await getVeloomClient().files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, [activeProjectPathRef, setDrafts]);

  const { defaultChoice, previousChoice } = useSyncDraftProvider(params);
  const refreshProviders = useCallback(async () => {
    const provs = await getVeloomClient().providers.list();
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
      const cfg = await getVeloomClient().providers.getConfig(targetId, activeSessionId, activeProjectId);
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
    const targetSessionId = activeSessionId;
    const current =
      params.activeSession?.id === targetSessionId
        ? params.activeSession
        : sessions.find((s) => s.id === targetSessionId);
    const prevEnabled = Boolean(current?.loomReferenceEnabled);
    const next = !prevEnabled;
    if (current) {
      upsertSessionRecordCache({ ...current, loomReferenceEnabled: next });
    }
    setSessions((prev) =>
      prev.map((s) => (s.id === targetSessionId ? { ...s, loomReferenceEnabled: next } : s))
    );
    try {
      const res = await getVeloomClient().sessions.updateConfig(targetSessionId, {
        loomReferenceEnabled: next,
      });
      upsertSessionRecordCache(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (activeSessionRef.current === targetSessionId) {
        if (!next) forgetHint();
        setSessionToast(next ? t("ah.chat.loomRefEnabledToast") : t("ah.chat.loomRefDisabledToast"));
      }
      return true;
    } catch (reason) {
      if (current) {
        upsertSessionRecordCache({ ...current, loomReferenceEnabled: prevEnabled });
      }
      setSessions((prev) =>
        prev.map((s) => (s.id === targetSessionId ? { ...s, loomReferenceEnabled: prevEnabled } : s))
      );
      if (activeSessionRef.current === targetSessionId) {
        setErrorText(reason instanceof Error ? reason.message : String(reason));
      }
      return false;
    }
  }, [
    activeSessionId,
    activeSessionRef,
    draftLoomRef,
    isStreaming,
    params.activeSession,
    sessions,
    setAttachments,
    setDraftLoomRef,
    setErrorText,
    setSessions,
    setSessionToast,
  ]);

  const projectPickerInFlightRef = useRef(false);

  async function openProjectViaPicker(
    openFn: () => Promise<ProjectRecord | null> | undefined,
    createdToastKey?: "ah.project.showcaseCreated"
  ) {
    if (projectPickerInFlightRef.current) return;
    projectPickerInFlightRef.current = true;
    try {
      if (!(await saveBeforeProjectChange())) return;
      let proj: ProjectRecord | null = null;
      try {
        proj = (await openFn()) ?? null;
      } catch (err) {
        flashSessionToast(formatIpcError(err, t("error.actionFailed")));
        return;
      }
      if (!proj) return;
      const list = await getVeloomClient().projects.list();
      if (!(await setNavTab("chat", proj.id))) return;
      setProjects(list);
      setActiveProjectId(proj.id);
      setSearchQuery("");
      if (createdToastKey) flashSessionToast(t(createdToastKey, { name: proj.name }));
    } finally {
      projectPickerInFlightRef.current = false;
    }
  }

  const handlePickProject = () => openProjectViaPicker(() => getVeloomClient().projects.pickAndOpen());
  const handleCreateShowcase = () =>
    openProjectViaPicker(() => getVeloomClient().projects.createShowcase?.(), "ah.project.showcaseCreated");

  async function handleRebindProject(
    projectId: string,
    options?: { folderPath?: string; migrateLegacyFiles?: boolean }
  ) {
    if (!(await saveBeforeProjectChange(projectId))) return null;
    try {
      const projectsApi = getVeloomClient().projects;
      const res = await projectsApi.rebindPath?.(projectId, options);
      if (!res || res.canceled) return null;
      if (!res.ok || !res.project) {
        flashSessionToast(res.error || t("error.actionFailed"));
        return null;
      }
      const list = await projectsApi.list();
      setProjects(list);
      flashSessionToast(
        options?.migrateLegacyFiles
          ? t("ah.project.migrated", { count: res.copiedFiles ?? 0 })
          : t("ah.project.rebound", { name: res.project.name })
      );
      return res.project;
    } catch (err) {
      flashSessionToast(formatIpcError(err, t("error.actionFailed")));
      return null;
    }
  }

  async function handleRemoveProject(projectId: string) {
    if (!(await saveBeforeProjectChange(projectId))) return;
    const client = getVeloomClient();
    let removedProjectPath = activeProject?.id === projectId ? activeProject.path : undefined;
    if (!removedProjectPath) {
      const existingProjects = await client.projects.list().catch(() => []);
      removedProjectPath = existingProjects.find((p) => p.id === projectId)?.path;
    }
    const knownSessionIds = new Set<string>(
      sessions.filter((s) => s.projectId === projectId).map((s) => s.id)
    );
    const listedSessions = await client.sessions.list(projectId).catch(() => []);
    for (const s of listedSessions) knownSessionIds.add(s.id);
    const removedSessionIds = [...knownSessionIds];

    await client.projects.remove(projectId);
    rightTabsByProject.current.delete(projectId);
    spacesByProject.current.delete(projectId);
    params.clearDraftRightPane?.(projectId);
    params.setRightPaneOpenForScope?.(`chat:draft:${projectId}`, false);
    for (const sid of removedSessionIds) {
      params.clearSessionRightPane?.(sid);
      params.setRightPaneOpenForScope?.(`chat:session:${sid}`, false);
    }
    params.forgetProjectDrafts(projectId);
    clearProjectSessionDrafts(projectId, removedSessionIds);
    if (removedProjectPath) clearProjectEditorDrafts(removedProjectPath);
    const list = await client.projects.list();
    setProjects(list);
    if (displayedProjectId.current === projectId) {
      setActiveProjectId(list[0]?.id ?? null);
    }
  }

  function resetDraftSession() {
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
    setErrorText?.(null);
    setMessageTarget(null);
    if (activeSessionRef) activeSessionRef.current = null;
    setActiveSessionId(null);
  }

  async function handleNewSession() {
    const projectId = activeProjectId;
    if (!projectId || creatingSession.current) return;
    creatingSession.current = true;
    try {
      if (!(await setNavTab("chat"))) return;
      if (displayedProjectId.current !== projectId) return;
      if (navTab === "chat" && activeSessionId) recordVisit();
      resetDraftSession();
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
    const targetSessionId = activeSessionId;
    setLoadingConfig(true);
    try {
      const res = await getVeloomClient().sessions.updateConfig(targetSessionId, { providerId });
      upsertSessionRecordCache(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config && activeSessionRef.current === targetSessionId) {
        setProviderConfigs((prev) => ({ ...prev, [providerId]: res.config! }));
      }
      return true;
    } catch (reason) {
      if (activeSessionRef.current === targetSessionId) {
        setErrorText(reason instanceof Error ? reason.message : String(reason));
      }
      return false;
    } finally {
      setLoadingConfig(false);
    }
  }

  async function updateSessionChoice(
    targetSessionId: string,
    patch: { modelId: string; thoughtLevel?: string | null } | { thoughtLevel: string } | { modeId: string }
  ) {
    try {
      const res = await getVeloomClient().sessions.updateConfig(targetSessionId, patch);
      upsertSessionRecordCache(res.session);
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (res.config && activeSessionRef.current === targetSessionId) {
        setProviderConfigs((prev) => ({ ...prev, [res.session.providerId]: res.config! }));
      }
    } catch (error) {
      if (activeSessionRef.current === targetSessionId) {
        flashSessionToast(error instanceof Error ? error.message : String(error));
      }
    }
  }

  async function handleSelectModel(modelId: string) {
    if (isStreaming) return;
    const levels = thoughtLevelsForModel(providerConfigs?.[currentProviderId] ?? null, modelId);
    if (!activeSessionId) {
      setDraftModelId(modelId);
      if (draftThoughtLevel && !levels.some((lvl) => lvl.value === draftThoughtLevel)) {
        setDraftThoughtLevel(null);
      }
      return;
    }
    const clearThought =
      Boolean(currentThoughtLevel) && !levels.some((lvl) => lvl.value === currentThoughtLevel);
    await updateSessionChoice(activeSessionId, clearThought ? { modelId, thoughtLevel: null } : { modelId });
  }

  async function handleSelectThoughtLevel(thoughtLevel: string) {
    if (isStreaming) return;
    if (!activeSessionId) return setDraftThoughtLevel(thoughtLevel);
    await updateSessionChoice(activeSessionId, { thoughtLevel });
  }

  async function handleSelectMode(modeId: string) {
    if (isStreaming) return;
    if (!activeSessionId) return setDraftModeId(modeId);
    await updateSessionChoice(activeSessionId, { modeId });
  }

  async function handleSend(inline = false, turnFlags?: import("@veloom/shared/CoreTypes.js").ChatTurnFlags) {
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
      if (!params.onOpenSidechat) return;
      const lockKey = `side:${activeSessionId}`;
      if (controlCommandInFlightRef.current.has(lockKey)) return;
      controlCommandInFlightRef.current.add(lockKey);
      const initialPrompt = sideMatch[1]?.trim() || undefined;
      try {
        const res = await params.onOpenSidechat({ initialPrompt });
        if (res && !res.ok) {
          return;
        }
        changeInput((previous) => (previous.trim() === text ? "" : previous));
      } catch (err) {
        flashSessionToast(err instanceof Error ? err.message : t("apt.sidechat.createFailedToast"));
      } finally {
        controlCommandInFlightRef.current.delete(lockKey);
      }
      return;
    }
    const planPromptCmd = inline && sentAttachments.length === 0 ? parsePlanPromptSlashCommand(text) : null;
    if (planPromptCmd) {
      flashSessionToast(t("aw.plan.quickChatUnsupported"));
      return;
    }
    const controlCmd = sentAttachments.length === 0 ? parseControlSlashCommand(text) : null;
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
        return;
      }
      const lockKey = `ctrl:${activeSessionId}`;
      if (controlCommandInFlightRef.current.has(lockKey)) return;
      controlCommandInFlightRef.current.add(lockKey);
      try {
        const handled = await params.onControlSlashCommand?.(text);
        if (handled !== false) {
          changeInput((previous) => (previous.trim() === text ? "" : previous));
        }
      } finally {
        controlCommandInFlightRef.current.delete(lockKey);
      }
      return;
    }
    if (/^\/compact$/i.test(text) && sentAttachments.length === 0 && !hasNativeCompactCommand) {
      if (isStreaming) {
        flashSessionToast(t("ah.chat.compactBusyToast"));
        return;
      }
      if (!activeSessionId) {
        flashSessionToast(t("ah.chat.nothingToCompact"));
        return;
      }
      const lockKey = `compact:${activeSessionId}`;
      if (controlCommandInFlightRef.current.has(lockKey)) return;
      controlCommandInFlightRef.current.add(lockKey);
      try {
        changeInput("");
        await handleCompactSession();
      } finally {
        controlCommandInFlightRef.current.delete(lockKey);
      }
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
        const projectsApi = getVeloomClient().projects;
        ensuredProject = await projectsApi.ensureDefault();
        if (!ensuredProject) {
          try {
            ensuredProject = await projectsApi.pickAndOpen();
          } catch (err) {
            flashSessionToast(formatIpcError(err, t("error.actionFailed")));
            return;
          }
        }
        if (!ensuredProject) {
          flashSessionToast(t("ah.chat.pickProjectRequired"));
          return;
        }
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
        ) {
          void getVeloomClient()
            .sessions.delete(finalSession.id)
            .catch(() => {});
          return;
        }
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
      if (!inline && !activeSessionId && prevDraftProjectId) {
        saveSessionDraft(prevDraftProjectId, null, "");
      }
      changeAttachments([]);
      if (inline) {
        setQuickSources([]);
        setQuickShowTranscript(true);
      }
      setErrorText(null);
      const chatApi = getVeloomClient().chat;
      stopWatching = chatApi.onEvent((event) => {
        if (event.type === "turn_started" && event.sessionId === sessionId) {
          started = true;
          removeReferences(scope, selected);
        }
        if (event.type === "turn_released" && event.sessionId === sessionId) stopWatching?.();
      });
      const outgoing = sentAttachments.length ? sentAttachments : undefined;
      const result = turnFlags
        ? await chatApi.send(sessionId, text, outgoing, expected, undefined, choice, turnFlags)
        : choice
          ? await chatApi.send(sessionId, text, outgoing, expected, undefined, choice)
          : expected
            ? await chatApi.send(sessionId, text, sentAttachments, expected)
            : await chatApi.send(sessionId, text, outgoing);
      if (!result.ok) throw new Error(result.error || t("ah.sendFailed"));
      disposeImageAnnotateDrafts(sentAttachments.flatMap((att) => (att.kind === "image" ? [att.id] : [])));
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
          replay: turnFlags?.replay,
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
    isStreamingRef,
    sendingRef: sending,
    setSendingKey,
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
    handleCreateShowcase,
    handleRebindProject,
    handleRemoveProject,
    resetDraftSession,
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
