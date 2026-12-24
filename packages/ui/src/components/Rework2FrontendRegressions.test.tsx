import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  BackgroundJobOutputReadResult,
  BackgroundJobSummary,
  SessionRecord,
  SessionReferenceCandidate,
  SessionTrajectorySummary,
  SidechatThread,
} from "@veloom/shared/Types.js";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type React from "react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import type { AppState } from "../app/UseAppState.js";
import { useChatActions, type UseChatActionsParams } from "../app/UseChatActions.js";
import { createChatSecondaryActions } from "../app/UseChatSecondaryActions.js";
import {
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import {
  buildSessionReferenceCandidates,
  type MentionOption,
  parsePlanPromptSlashCommand,
} from "./ComposerHelpers.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { RightWorkbenchPane } from "./RightWorkbenchPane.js";
import {
  appendOrReplaceSoleGuideTab,
  createGuideTab,
  type RightTabItem,
  upsertPlanPreviewTab,
  upsertSidechatTab,
  upsertSubagentTab,
} from "./RightWorkbenchTypes.js";
import { SessionActivityPanel } from "./SessionActivityPanel.js";
import { TrajectoryView } from "./TrajectoryView.js";
import { useComposerAutocomplete } from "./UseComposerAutocomplete.js";

let restoreClient: (() => void) | null = null;

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
  vi.useRealTimers();
  restoreClient?.();
  restoreClient = null;
});

function makeSession(overrides: Partial<SessionRecord> & { id: string; projectId: string }): SessionRecord {
  return {
    title: overrides.title ?? overrides.id,
    providerId: overrides.providerId ?? "api:default",
    modelId: null,
    thoughtLevel: null,
    modeId: null,
    acpSessionId: null,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

describe("Second-pass frontend audit regressions (FE2-P1-1..4 & FE2-P2-5..8)", () => {
  it("FE2-P1-1: resolves cross-project @session pills via project switch and toasts when missing", async () => {
    const candidates: SessionReferenceCandidate[] = [
      {
        sessionId: "sess-proj-b",
        projectId: "proj-b",
        projectName: "Project B",
        title: "Cross-project Q4 plan",
        providerId: "api:default",
        updatedAt: "2026-12-24T10:00:00.000Z",
        messageCount: 3,
      },
    ];
    const mock = installMockVeloomClient({
      agent: {
        listSessionCandidates: vi.fn(async (q?: string) => (q === "sess-proj-b" ? candidates : [])),
      },
      sessions: {
        list: vi.fn(async () => []),
      },
      projects: {
        list: vi.fn(async () => []),
      },
    });
    restoreClient = mock.restore;

    const setActiveProjectId = vi.fn();
    const setActiveSessionId = vi.fn();
    const setMessageTarget = vi.fn();
    const setNavTab = vi.fn(async () => true);
    const setSearchQuery = vi.fn();
    const recordVisit = vi.fn();
    const flashSessionToast = vi.fn();
    const pendingJumpSessionIdRef = { current: null as string | null };
    const activeSessionRef = { current: "sess-a1" as string | null };
    const displayedProjectId = { current: "proj-a" as string | null };

    const actions = createChatSecondaryActions({
      navTab: "chat",
      activeProject: { id: "proj-a", name: "Project A", path: "/tmp/a", createdAt: "", lastOpenedAt: "" },
      activeProjectId: "proj-a",
      activeProjectPathRef: { current: "/tmp/a" },
      displayedProjectId,
      activeSessionId: "sess-a1",
      activeSessionRef,
      searchQuery: "",
      setSearchQuery,
      pendingJumpSessionIdRef,
      setActiveProjectId,
      setActiveSessionId,
      sessions: [
        makeSession({ id: "sess-a1", projectId: "proj-a" }),
        makeSession({ id: "sess-a2", projectId: "proj-a" }),
      ],
      setSessions: vi.fn(),
      setMessages: vi.fn(),
      setAttachments: vi.fn(),
      isStreaming: false,
      sendingRef: { current: new Set() },
      compactingSession: false,
      setCompactingSession: vi.fn(),
      pendingPermission: null,
      setPendingPermissionsBySession: vi.fn(),
      setErrorText: vi.fn(),
      setMessageTarget,
      stickToBottomRef: { current: true },
      setShowRightPane: vi.fn(),
      setRequestedFilePath: vi.fn(),
      setNavTab,
      recordVisit,
      openSpaceFile: vi.fn(),
      handleSelectLoomFile: vi.fn(async () => {}),
      setLoomSelectedDocId: vi.fn(),
      setLoomHighlightedAnchorId: vi.fn(),
      openInboxDate: vi.fn(),
      setLoomSubView: vi.fn(),
      focusTodoAction: vi.fn(),
      setTodoFilter: vi.fn(),
      flashSessionToast,
    });

    // 1. Cross-project session switches project cleanly with pendingJumpSessionIdRef
    await actions.handleJumpToSessionMessage("sess-proj-b", null);
    expect(setNavTab).toHaveBeenCalledWith("chat", "proj-b");
    expect(pendingJumpSessionIdRef.current).toBe("sess-proj-b");
    expect(setActiveProjectId).toHaveBeenCalledWith("proj-b");
    expect(setActiveSessionId).not.toHaveBeenCalled();

    // 2. Deleted / missing session shows localized toast without touching activeSessionId
    await actions.handleJumpToSessionMessage("sess-deleted-999", null);
    expect(flashSessionToast).toHaveBeenCalledWith("未找到所引用的对话，可能已被删除或移除");
    expect(setActiveSessionId).not.toHaveBeenCalled();

    // 3. Same-project session switches immediately
    await actions.handleJumpToSessionMessage("sess-a2", "msg-9");
    expect(setActiveSessionId).toHaveBeenCalledWith("sess-a2");
    expect(setMessageTarget).toHaveBeenCalledWith({ sessionId: "sess-a2", id: "msg-9", query: "" });
  });

  it("FE2-P1-2: preserves user input on unsaved chat /side & /plan guards, lets /goal <objective> create session, and enables Plan Mode on busy /plan <prompt>", async () => {
    expect(parsePlanPromptSlashCommand("/plan")).toBeNull();
    expect(parsePlanPromptSlashCommand("/plan on")).toBeNull();
    expect(parsePlanPromptSlashCommand("/plan off")).toBeNull();
    expect(parsePlanPromptSlashCommand("/plan refactor auth module")).toEqual({
      prompt: "refactor auth module",
    });

    const createdSession = makeSession({ id: "sess-new-1", projectId: "proj-a" });
    const createSession = vi.fn(async () => createdSession);
    const sendChat = vi.fn(async () => ({ ok: true }));
    const mock = installMockVeloomClient({
      sessions: {
        create: createSession,
      },
      chat: {
        send: sendChat,
      },
    });
    restoreClient = mock.restore;

    const setInput = vi.fn();
    const setSessionToast = vi.fn();
    const onControlSlashCommand = vi.fn(async () => true);

    const buildChatActions = (inputText: string) =>
      renderHook(() => {
        const activeSessionRef = useRef<string | null>(null);
        const displayedProjectId = useRef<string | null>("proj-a");
        const activeProjectPathRef = useRef<string | undefined>("/tmp/a");
        const pendingJumpSessionIdRef = useRef<string | null>(null);
        const stickToBottomRef = useRef(true);
        const rightTabsByProject = useRef(new Map());
        const spacesByProject = useRef(new Map());
        return useChatActions({
          activeSession: null,
          visibleModelId: null,
          access: { allows: () => true } as unknown as UseChatActionsParams["access"],
          refreshMatterAccess: vi.fn(async () => {}),
          restoreText: vi.fn(),
          restoreQuickText: vi.fn(),
          retainUnsent: vi.fn(),
          navTab: "chat",
          preferences: MOCK_DEFAULT_PREFERENCES,
          providers: [],
          setProviders: vi.fn(),
          activeProject: { id: "proj-a", name: "A", path: "/tmp/a", createdAt: "", lastOpenedAt: "" },
          activeProjectId: "proj-a",
          activeProjectPathRef,
          displayedProjectId,
          setProjects: vi.fn(),
          setActiveProjectId: vi.fn(),
          sessions: [],
          setSessions: vi.fn(),
          activeSessionId: null,
          setActiveSessionId: vi.fn(),
          activeSessionRef,
          searchQuery: "",
          setSearchQuery: vi.fn(),
          pendingJumpSessionIdRef,
          setMessages: vi.fn(),
          currentProviderId: "api:default",
          currentModelId: null,
          currentThoughtLevel: null,
          currentModeId: null,
          draftProviderId: "api:default",
          setDraftProviderId: vi.fn(),
          draftModelId: null,
          setDraftModelId: vi.fn(),
          draftThoughtLevel: null,
          setDraftThoughtLevel: vi.fn(),
          draftModeId: null,
          setDraftModeId: vi.fn(),
          draftLoomRef: false,
          setDraftLoomRef: vi.fn(),
          setProviderConfigs: vi.fn(),
          setLoadingConfig: vi.fn(),
          hasNativeCompactCommand: false,
          isStreaming: false,
          input: inputText,
          setInput,
          attachments: [],
          setAttachments: vi.fn(),
          quickInput: "",
          setQuickInput: vi.fn(),
          quickAttachments: [],
          setQuickAttachments: vi.fn(),
          quickSources: [],
          setQuickSources: vi.fn(),
          quickPrompt: () => "",
          setQuickOpen: vi.fn(),
          setQuickShowTranscript: vi.fn(),
          setQuickPinned: vi.fn(),
          inlineAiTasksByFile: {},
          setInlineAiTasksByFile: vi.fn(),
          pendingPermission: null,
          setPendingPermissionsBySession: vi.fn(),
          setDrafts: vi.fn(),
          setErrorText: vi.fn(),
          setSessionToast,
          setMessageTarget: vi.fn(),
          setShowJumpBottom: vi.fn(),
          stickToBottomRef,
          setShowRightPane: vi.fn(),
          setRequestedFilePath: vi.fn(),
          setNavTab: vi.fn(async () => true),
          saveBeforeProjectChange: vi.fn(async () => true),
          recordVisit: vi.fn(),
          openSpaceFile: vi.fn(),
          handleSelectLoomFile: vi.fn(async () => {}),
          setLoomSelectedDocId: vi.fn(),
          setLoomHighlightedAnchorId: vi.fn(),
          openInboxDate: vi.fn(),
          setLoomSubView: vi.fn(),
          setSelectedTodoActionId: vi.fn(),
          focusTodoAction: vi.fn(),
          setTodoFilter: vi.fn(),
          rightTabsByProject,
          spacesByProject,
          forgetProjectDrafts: vi.fn(),
          onControlSlashCommand,
        });
      });

    // 1. /side on brand-new chat preserves input
    const sideHook = buildChatActions("/side ask quick question");
    await act(async () => {
      await sideHook.result.current.handleSend(false);
    });
    expect(setInput).not.toHaveBeenCalled();
    expect(setSessionToast).toHaveBeenCalledWith("请先发送或打开一个对话，再发起旁白追问");
    sideHook.unmount();

    // 2. bare /plan on brand-new chat preserves input
    setSessionToast.mockClear();
    const planHook = buildChatActions("/plan");
    await act(async () => {
      await planHook.result.current.handleSend(false);
    });
    expect(setInput).not.toHaveBeenCalled();
    expect(onControlSlashCommand).not.toHaveBeenCalled();
    expect(setSessionToast).toHaveBeenCalled();
    planHook.unmount();

    // 3. /goal <objective> on brand-new chat creates session & sends through chat.send
    const goalHook = buildChatActions("/goal Ship v2 release");
    await act(async () => {
      await goalHook.result.current.handleSend(false);
    });
    expect(createSession).toHaveBeenCalled();
    expect(sendChat).toHaveBeenCalledWith("sess-new-1", "/goal Ship v2 release", undefined);
    expect(onControlSlashCommand).not.toHaveBeenCalled();
    goalHook.unmount();

    // 4. Busy /plan <prompt> enables Plan Mode before steering stripped <prompt> & surfaces onExitPlanMode error toast
    const callOrder: string[] = [];
    const setPlanMode = vi.fn(async (_sid: string, enabled: boolean) => {
      callOrder.push(`setPlanMode:${enabled}`);
      return enabled ? { ok: true, planMode: true } : { ok: false, error: "Cannot exit plan right now" };
    });
    const steer = vi.fn(async (_sid: string, text: string) => {
      callOrder.push(`steer:${text}`);
      return { ok: true };
    });
    const fakeApp = {
      prefs: { preferences: MOCK_DEFAULT_PREFERENCES },
      ext: { skills: [] },
      loom: { loomEnabled: false, loomOverview: null, loom2Snapshot: null },
      stream: { commandsBySession: {} },
      nav: { rightbarVisible: false, quickVisible: false },
      actions: {
        sendingKey: null,
        handlePickProject: vi.fn(),
        handleToggleLoomReference: vi.fn(),
        handleSelectProvider: vi.fn(),
        handleSelectModel: vi.fn(),
        handleSelectThoughtLevel: vi.fn(),
        handleSelectMode: vi.fn(),
        handleSend: vi.fn(),
      },
      chatMemory: {
        activeQueuedItems: [],
        editQueuedFollowUp: vi.fn(),
        removeQueuedFollowUp: vi.fn(),
        enqueueFollowUp: vi.fn(),
      },
      agentWorkflow: {
        workflow: {
          planMode: true,
          todos: [],
          pendingQuestion: null,
          pendingPlanReview: null,
          actionCards: [],
        },
        queue: { nextStep: [], nextTurn: [] },
        activeInterrupted: null,
        setPlanMode,
        steer,
        queueFollowup: vi.fn(async () => ({ ok: true })),
        removeQueued: vi.fn(),
        clearQueue: vi.fn(),
        answerQuestion: vi.fn(),
        resolvePlanReview: vi.fn(),
        resumeInterrupted: vi.fn(),
        dismissInterrupted: vi.fn(),
      },
      agentCollab: {
        goal: null,
        teamBoard: { sessionId: "sess-busy", enabled: false, tasks: [] },
        setTeamMode: vi.fn(),
        updateGoal: vi.fn(),
        pauseGoal: vi.fn(),
        resumeGoal: vi.fn(),
        clearGoal: vi.fn(),
      },
      providers: [],
      activeProject: null,
      activeProjectId: "proj-a",
      sessions: [makeSession({ id: "sess-busy", projectId: "proj-a" })],
      activeSession: makeSession({ id: "sess-busy", projectId: "proj-a" }),
      activeSessionId: "sess-busy",
      currentProviderId: "api:default",
      currentModelId: null,
      currentThoughtLevel: null,
      currentModeId: null,
      currentProviderConfig: null,
      draftLoomRef: false,
      loadingConfig: false,
      isStreaming: true,
      input: "/plan refine database indexes",
      setInput: vi.fn(),
      attachments: [],
      setAttachments: vi.fn(),
      quickInput: "",
      setQuickInput: vi.fn(),
      quickAttachments: [],
      setQuickAttachments: vi.fn(),
      quickSources: [],
      settingsOpen: false,
      navTab: "chat",
      pendingPermission: null,
      pendingElicitation: null,
      activeRightTabId: "",
      handlePreviewPlanReview: vi.fn(),
      handleStartSidechat: vi.fn(),
      handleControlSlashCommand: vi.fn(async () => true),
      openSettings: vi.fn(),
      taskMenu: undefined,
    } as unknown as AppState;

    render(
      <VeloomClientProvider client={mock.client}>
        <FloatingToastViewport scope="app" />
        {renderAppComposer(fakeApp, false)}
      </VeloomClientProvider>
    );

    const textarea = screen.getByRole("textbox");
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    await waitFor(() => expect(callOrder).toEqual(["setPlanMode:true", "steer:refine database indexes"]));

    // FE2-P2-5: onExitPlanMode surfaces error toast when setPlanMode returns { ok: false, error }
    fireEvent.click(screen.getByRole("button", { name: "退出规划模式" }));
    await waitFor(() => expect(screen.getByText("Cannot exit plan right now")).toBeTruthy());
  });

  it("FE2-P1-3: RightWorkbenchPane restores Session A active scoped tab on A->B->A and replaces sole visible Guide tab", async () => {
    // 1. Helper unit verification: sole visible Guide tab replaced even when hidden tabs exist for another session
    const hiddenPlanA: RightTabItem = {
      id: "plan_preview:plan-a",
      kind: "plan_preview",
      reviewId: "plan-a",
      sessionId: "sess-a",
      title: "Plan A",
      planMarkdown: "# Plan A",
      status: "pending",
    };
    const guideB = createGuideTab();
    const withSidechatB = upsertSidechatTab([hiddenPlanA, guideB], {
      sidechatId: "side-b",
      sessionId: "sess-b",
      title: "Side B",
      seq: 1,
    });
    expect(withSidechatB.tabs.map((tab) => tab.id)).toEqual(["plan_preview:plan-a", "sidechat:side-b"]);

    const withSubagentB = upsertSubagentTab([hiddenPlanA, guideB], {
      subagentId: "sub-b",
      sessionId: "sess-b",
      title: "Sub B",
      seq: 1,
    });
    expect(withSubagentB.tabs.map((tab) => tab.id)).toEqual(["plan_preview:plan-a", "subagent:sub-b"]);

    const withPlanB = upsertPlanPreviewTab([hiddenPlanA, guideB], {
      reviewId: "plan-b",
      sessionId: "sess-b",
      planMarkdown: "# Plan B",
      status: "pending",
      seq: 1,
    });
    expect(withPlanB.tabs.map((tab) => tab.id)).toEqual(["plan_preview:plan-a", "plan_preview:plan-b"]);

    const withArtifactB = appendOrReplaceSoleGuideTab(
      [hiddenPlanA, guideB],
      { id: "artifact:1", kind: "artifact", lang: "html", code: "<p>hi</p>", title: "HTML" },
      "sess-b"
    );
    expect(withArtifactB.map((tab) => tab.id)).toEqual(["plan_preview:plan-a", "artifact:1"]);

    // 2. Real RightWorkbenchPane A -> B -> A switch restores Session A's plan_preview tab
    const latestState = { tabs: [] as RightTabItem[], activeTabId: "" };
    const onTabsChange = vi.fn((st: { tabs: RightTabItem[]; activeTabId: string }) => {
      latestState.tabs = st.tabs;
      latestState.activeTabId = st.activeTabId;
    });

    const { rerender } = render(
      <RightWorkbenchPane
        initialState={{ tabs: [hiddenPlanA], activeTabId: "plan_preview:plan-a" }}
        onTabsChange={onTabsChange}
        visible
        activeSessionId="sess-a"
        projectRoot={null}
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
        drafts={[]}
        onRefreshDrafts={vi.fn(async () => {})}
        onAskAiForSelection={vi.fn()}
      />
    );

    await waitFor(() => expect(latestState.activeTabId).toBe("plan_preview:plan-a"));

    // Switch to Session B -> auto-creates a Guide tab because Plan A is scoped to Session A
    rerender(
      <RightWorkbenchPane
        initialState={{ tabs: [hiddenPlanA], activeTabId: "plan_preview:plan-a" }}
        onTabsChange={onTabsChange}
        visible
        activeSessionId="sess-b"
        projectRoot={null}
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
        drafts={[]}
        onRefreshDrafts={vi.fn(async () => {})}
        onAskAiForSelection={vi.fn()}
      />
    );

    await waitFor(() => expect(latestState.activeTabId.startsWith("guide:")).toBe(true));

    // Switch back to Session A -> restores plan_preview:plan-a instead of staying stuck on guide!
    rerender(
      <RightWorkbenchPane
        initialState={{ tabs: [hiddenPlanA], activeTabId: "plan_preview:plan-a" }}
        onTabsChange={onTabsChange}
        visible
        activeSessionId="sess-a"
        projectRoot={null}
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
        drafts={[]}
        onRefreshDrafts={vi.fn(async () => {})}
        onAskAiForSelection={vi.fn()}
      />
    );

    await waitFor(() => expect(latestState.activeTabId).toBe("plan_preview:plan-a"));
  });

  it("FE2-P2-6: SessionActivityPanel guards overlapping slow polling and prunes stale job state on session change", async () => {
    vi.useFakeTimers();

    const runningJobA: BackgroundJobSummary = {
      id: "job-slow-1",
      sessionId: "sess-1",
      kind: "shell",
      label: "Slow build",
      command: "npm run build",
      cwd: "/workspace",
      status: "running",
      startedAt: Date.now(),
      durationMs: 1000,
      totalBytes: 10,
      retainedBytes: 10,
      earliestOffset: 0,
      spilled: false,
    };

    const resolvers: Array<(res: BackgroundJobOutputReadResult) => void> = [];
    const onGetJobOutput = vi.fn(
      (_jobId: string, _offset?: number) =>
        new Promise<BackgroundJobOutputReadResult>((resolve) => {
          resolvers.push(resolve);
        })
    );

    const { rerender } = render(
      <SessionActivityPanel
        open
        jobs={[runningJobA]}
        sidechats={[]}
        onGetJobOutput={onGetJobOutput}
        onKillJob={vi.fn(async () => ({ ok: true }))}
        onOpenSidechat={vi.fn()}
        onCloseSidechat={vi.fn(async () => ({ ok: true }))}
        onClose={vi.fn()}
      />
    );

    // Expand output -> fires initial request (offset 0)
    fireEvent.click(screen.getByRole("button", { name: "查看输出" }));
    expect(onGetJobOutput).toHaveBeenCalledTimes(1);

    // Advance 3 polling ticks (3600ms) while first request is still in flight -> must NOT fire duplicate calls
    await act(async () => {
      vi.advanceTimersByTime(3600);
    });
    expect(onGetJobOutput).toHaveBeenCalledTimes(1);

    // Resolve first chunk -> renders once cleanly
    await act(async () => {
      resolvers.shift()?.({
        jobId: "job-slow-1",
        status: "running",
        chunks: [{ at: Date.now(), text: "chunk-1\n", channel: "stdout" }],
        text: "chunk-1\n",
        offset: 0,
        nextOffset: 8,
        totalBytes: 8,
        earliestOffset: 0,
        lossy: false,
        spilled: false,
        done: false,
      });
      await Promise.resolve();
    });
    expect(screen.getByText("chunk-1")).toBeTruthy();

    // Next poll tick fires with updated offset 8, then switch session (jobs becomes [])
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(onGetJobOutput).toHaveBeenCalledTimes(2);
    expect(onGetJobOutput).toHaveBeenLastCalledWith("job-slow-1", 8);

    // Session changes -> jobs list no longer contains job-slow-1 -> prunes expandedJobIds & outputsByJob
    rerender(
      <SessionActivityPanel
        open
        jobs={[]}
        sidechats={[]}
        onGetJobOutput={onGetJobOutput}
        onKillJob={vi.fn(async () => ({ ok: true }))}
        onOpenSidechat={vi.fn()}
        onCloseSidechat={vi.fn(async () => ({ ok: true }))}
        onClose={vi.fn()}
      />
    );

    // Late resolution for evicted job must be ignored
    await act(async () => {
      resolvers.shift()?.({
        jobId: "job-slow-1",
        status: "running",
        chunks: [{ at: Date.now(), text: "stale-chunk\n", channel: "stdout" }],
        text: "stale-chunk\n",
        offset: 8,
        nextOffset: 20,
        totalBytes: 20,
        earliestOffset: 0,
        lossy: false,
        spilled: false,
        done: false,
      });
      await Promise.resolve();
    });

    // If job-slow-1 appears again, it is collapsed (pruned) instead of auto-expanded with stale output
    rerender(
      <SessionActivityPanel
        open
        jobs={[runningJobA]}
        sidechats={[]}
        onGetJobOutput={onGetJobOutput}
        onKillJob={vi.fn(async () => ({ ok: true }))}
        onOpenSidechat={vi.fn()}
        onCloseSidechat={vi.fn(async () => ({ ok: true }))}
        onClose={vi.fn()}
      />
    );
    const expandBtn = screen.getByRole("button", { name: "查看输出" });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
  });

  it("FE2-P2-7: clamps @ autocomplete highlightIdx when async candidates shrink so Enter selects cleanly", () => {
    const onChange = vi.fn();
    const initialOptions: MentionOption[] = [
      {
        id: "session_ref:s1",
        kind: "session_ref",
        name: "Alpha One",
        subtitle: "1 message",
        sessionId: "s1",
      },
      {
        id: "session_ref:s2",
        kind: "session_ref",
        name: "Alpha Two",
        subtitle: "2 messages",
        sessionId: "s2",
      },
      {
        id: "session_ref:s3",
        kind: "session_ref",
        name: "Alpha Three",
        subtitle: "3 messages",
        sessionId: "s3",
      },
    ];
    const shrunkOptions: MentionOption[] = [initialOptions[0]!];

    const { result, rerender } = renderHook(
      ({ sessionRefs }: { sessionRefs: MentionOption[] }) => {
        const textareaRef = useRef<HTMLTextAreaElement | null>(null);
        return useComposerAutocomplete({
          value: "@Alpha",
          onChange,
          textareaRef,
          attachments: [],
          onChangeAttachments: vi.fn(),
          projectName: "Core",
          mentionCandidates: {
            loom: [],
            rules: [],
            plugins: [],
            sessionRefs,
            conversations: [],
            files: [],
          },
          providerPluginSkillNames: [],
          availableCommands: [],
          skills: [],
          promptTemplates: [],
          enterKeyMode: "enter",
          isStreaming: false,
          canSend: true,
          canQueue: false,
          isSpeechRecording: false,
          onCancelSpeech: vi.fn(),
          onSend: vi.fn(),
        });
      },
      { initialProps: { sessionRefs: initialOptions } }
    );

    act(() => {
      result.current.setCaretPos(6);
    });
    expect(result.current.mentionOptions).toHaveLength(3);

    // Move highlight to index 2 (last item)
    const makeKeyEvent = (key: string) =>
      ({
        key,
        nativeEvent: { isComposing: false },
        keyCode: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault: vi.fn(),
      }) as unknown as React.KeyboardEvent<HTMLTextAreaElement>;

    act(() => {
      result.current.handleKeyDown(makeKeyEvent("ArrowDown"));
      result.current.handleKeyDown(makeKeyEvent("ArrowDown"));
    });
    expect(result.current.highlightIdx).toBe(2);

    // Async candidate fetch resolves with fewer options (length shrinks 3 -> 1)
    rerender({ sessionRefs: shrunkOptions });
    expect(result.current.mentionOptions).toHaveLength(1);
    expect(result.current.highlightIdx).toBe(0);

    // Pressing Enter selects the clamped index 0 instead of becoming a no-op
    act(() => {
      result.current.handleKeyDown(makeKeyEvent("Enter"));
    });
    expect(onChange).toHaveBeenCalledWith("@[Alpha One](veloom-session:s1) ");
  });

  it("FE2-P2-8: formats singular vs plural English grammar across TrajectoryView, SessionActivityPanel, and session reference candidates", () => {
    setActiveLocale("en-US");

    const singleSummary: SessionTrajectorySummary = {
      sessionId: "sess-en",
      generatedAt: Date.now(),
      stats: {
        sessionId: "sess-en",
        totalTurns: 2,
        totalToolCalls: 4,
        totalErrors: 1,
        totalDurationMs: 2000,
        avgTurnMs: 1000,
        totalInputTokens: 100,
        totalOutputTokens: 50,
        totalThoughtTokens: 0,
        totalCachedTokens: 0,
        totalTokens: 150,
        costsByCurrency: {},
      },
      turns: [
        {
          turnIndex: 1,
          userMessageId: "u1",
          assistantMessageId: "a1",
          promptPreview: "Single tool and error",
          replyPreview: "Done",
          toolCount: 1,
          errorCount: 1,
          startedAt: "2026-12-24T10:00:00.000Z",
          finishedAt: "2026-12-24T10:00:01.000Z",
          durationMs: 1000,
          tokens: { input: 50, output: 25, thought: 0, cached: 0, total: 75 },
        },
        {
          turnIndex: 2,
          userMessageId: "u2",
          assistantMessageId: "a2",
          promptPreview: "Multiple tools and errors",
          replyPreview: "Done",
          toolCount: 3,
          errorCount: 2,
          startedAt: "2026-12-24T10:01:00.000Z",
          finishedAt: "2026-12-24T10:01:01.000Z",
          durationMs: 1000,
          tokens: { input: 50, output: 25, thought: 0, cached: 0, total: 75 },
        },
      ],
    };

    render(
      <TrajectoryView
        summary={singleSummary}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        onSelectTurn={vi.fn()}
      />
    );

    expect(screen.getAllByText("1 error")).toHaveLength(2);
    expect(screen.getByText("1 tool")).toBeTruthy();
    expect(screen.getByText("3 tools")).toBeTruthy();
    expect(screen.getByText("2 errors")).toBeTruthy();
    expect(screen.queryByText("1 errors")).toBeNull();
    expect(screen.queryByText("1 tools")).toBeNull();
    cleanup();

    const sidechats: SidechatThread[] = [
      {
        id: "sc-1",
        parentSessionId: "sess-en",
        title: "Single msg sidechat",
        running: false,
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: "m1", role: "user", content: "Hi", createdAt: 1, status: "completed" }],
      },
      {
        id: "sc-2",
        parentSessionId: "sess-en",
        title: "Two msg sidechat",
        running: false,
        createdAt: 1,
        updatedAt: 1,
        messages: [
          { id: "m1", role: "user", content: "Hi", createdAt: 1, status: "completed" },
          { id: "m2", role: "assistant", content: "Hello", createdAt: 2, status: "completed" },
        ],
      },
    ];

    render(
      <SessionActivityPanel
        open
        jobs={[]}
        sidechats={sidechats}
        onGetJobOutput={vi.fn(async () => null)}
        onKillJob={vi.fn(async () => ({ ok: true }))}
        onOpenSidechat={vi.fn()}
        onCloseSidechat={vi.fn(async () => ({ ok: true }))}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByText("1 message")).toBeTruthy();
    expect(screen.getByText("2 messages")).toBeTruthy();
    expect(screen.queryByText("1 messages")).toBeNull();

    const refOptions = buildSessionReferenceCandidates([
      {
        sessionId: "s1",
        projectId: "p1",
        projectName: "Core",
        title: "One",
        providerId: "api:default",
        updatedAt: "2026-12-24T00:00:00.000Z",
        messageCount: 1,
      },
      {
        sessionId: "s2",
        projectId: "p1",
        projectName: "Core",
        title: "Five",
        providerId: "api:default",
        updatedAt: "2026-12-24T00:00:00.000Z",
        messageCount: 5,
      },
    ]);
    expect(refOptions[0]?.subtitle).toBe("Core · 1 message");
    expect(refOptions[1]?.subtitle).toBe("Core · 5 messages");
  });
});
