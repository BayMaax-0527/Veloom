import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { DEFAULT_NEW_SESSION_TITLE } from "@veloom/shared/CoreTypes.js";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import type {
  AgentTeamBoardState,
  BackgroundJobSummary,
  InterruptedSessionRecord,
  MessageRecord,
  ProjectRecord,
  SessionGoalState,
  SessionRecord,
  SessionStatusInfo,
  SessionWorkflowSnapshot,
  SidechatStreamEvent,
  SidechatThread,
  StreamEvent,
  SubagentSummary,
  TurnInboxSnapshot,
} from "@veloom/shared/Types.js";
import type React from "react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import { type AppNavTab, DEFAULT_ORG, DEFAULT_PREFERENCES } from "../app/AppTypes.js";
import { useAgentCollab } from "../app/UseAgentCollab.js";
import { useAgentPowerTools } from "../app/UseAgentPowerTools.js";
import { useAgentSessionStatuses, useAgentWorkflow } from "../app/UseAgentWorkflow.js";
import type { AppState } from "../app/UseAppState.js";
import { type UseChatActionsParams, useChatActions } from "../app/UseChatActions.js";
import { useChatStreamEvents } from "../app/UseChatStreamEvents.js";
import { useRightPaneState, useSyncedState } from "../app/UseRightPaneState.js";
import { type UseWorkspaceBootstrapParams, useWorkspaceBootstrap } from "../app/UseWorkspaceBootstrap.js";
import { loadSessionDraft, saveSessionDraft } from "../app/WorkspaceSessionStorage.js";
import {
  createMockVeloomClient,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { RightWorkbenchPane, resolveTabsAfterFileDeleted, type WorkbenchTabs } from "./RightWorkbenchPane.js";
import { buildFileEntryFromPath, type RightTabItem } from "./RightWorkbenchTypes.js";
import { SidechatTab } from "./SidechatTab.js";
import { SubagentTab } from "./SubagentTab.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const noop = () => {};
const noopAsync = async () => {};
const noopTrueAsync = async () => true;
const ISO_TS = "2026-12-25T00:00:00.000Z";
const listen = <T,>(set: Set<(v: T) => void>) =>
  vi.fn((cb: (v: T) => void) => {
    set.add(cb);
    return () => set.delete(cb);
  });

const makeProject = (id = "proj-default", path = "/tmp/default-proj"): ProjectRecord => ({
  id,
  name: "Default",
  path,
  createdAt: ISO_TS,
  lastOpenedAt: ISO_TS,
});

const makeSession = (o: Partial<SessionRecord> & { id: string; projectId: string }): SessionRecord =>
  ({
    title: DEFAULT_NEW_SESSION_TITLE,
    providerId: "api:default",
    messageCount: 0,
    createdAt: ISO_TS,
    updatedAt: ISO_TS,
    ...o,
  }) as SessionRecord;

const makeStatus = (
  sessionId: string,
  kind: SessionStatusInfo["kind"],
  updatedAt: number
): SessionStatusInfo => ({ sessionId, kind, tone: kind === "running" ? "ongoing" : "idle", updatedAt });

const makeMessage = (o: Partial<MessageRecord> & { id: string; sessionId: string }): MessageRecord => ({
  role: "user",
  content: "hello",
  thought: "",
  toolCalls: [],
  providerId: "api:default",
  createdAt: ISO_TS,
  ...o,
});

async function assertDraftPreservedThenCleared(
  textarea: HTMLTextAreaElement,
  onSend: ReturnType<typeof vi.fn>,
  deferredFail: ReturnType<typeof createDeferred<{ ok: boolean; error?: string }>>,
  expectedId: string,
  text: string,
  failError: string,
  rejectError: string
) {
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
  expect(onSend).toHaveBeenCalledWith(expectedId, text);
  expect(textarea.value).toBe(text);

  await act(async () => {
    deferredFail.resolve({ ok: false, error: failError });
    await deferredFail.promise;
  });
  expect(textarea.value).toBe(text);
  expect(screen.getByRole("alert").textContent).toContain(failError);

  onSend.mockImplementationOnce(() => Promise.reject(new Error(rejectError)));
  fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(rejectError));
  expect(textarea.value).toBe(text);

  onSend.mockImplementationOnce(async () => ({ ok: true }));
  fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
  await waitFor(() => expect(textarea.value).toBe(""));
}

const noopRecord = (keys: string) => Object.fromEntries(keys.split(" ").map((k) => [k, noop]));

const makeChatParams = (overrides: Partial<UseChatActionsParams>): UseChatActionsParams =>
  ({
    access: { allows: () => true },
    refreshMatterAccess: noopAsync,
    navTab: "chat",
    preferences: DEFAULT_PREFERENCES,
    providers: [],
    activeProject: null,
    activeProjectId: null,
    activeProjectPathRef: { current: undefined },
    displayedProjectId: { current: null },
    sessions: [],
    activeSession: null,
    activeSessionId: null,
    activeSessionRef: { current: null },
    searchQuery: "",
    pendingJumpSessionIdRef: { current: null },
    currentProviderId: "api:default",
    draftProviderId: "api:default",
    draftLoomRef: false,
    hasNativeCompactCommand: false,
    isStreaming: false,
    input: "",
    attachments: [],
    quickInput: "",
    quickAttachments: [],
    quickSources: [],
    quickPrompt: () => "",
    stickToBottomRef: { current: true },
    setNavTab: noopTrueAsync,
    saveBeforeProjectChange: noopTrueAsync,
    rightTabsByProject: { current: new Map() },
    spacesByProject: { current: new Map() },
    ...noopRecord(
      "restoreText restoreQuickText retainUnsent setProjects setActiveProjectId setSessions setActiveSessionId setMessages setInput setAttachments setErrorText setSessionToast setMessageTarget setShowJumpBottom setShowRightPane"
    ),
    ...overrides,
  }) as unknown as UseChatActionsParams;

const makeBootstrapParams = (overrides: Partial<UseWorkspaceBootstrapParams>): UseWorkspaceBootstrapParams =>
  ({
    activeProjectId: null,
    searchQuery: "",
    activeSessionId: null,
    activeSessionRef: { current: null },
    pendingJumpSessionIdRef: { current: null },
    stickToBottomRef: { current: true },
    providers: [],
    currentProviderId: "api:default",
    refreshDrafts: noopAsync,
    ...noopRecord(
      "setOnboardingOpen setPreferences setProviders setDraftProviderId setDraftModelId setDraftThoughtLevel setProjects setActiveProjectId setScheduleTasks setSelectedScheduleTaskId setDrafts setErrorText setProviderConfigs setLoadingConfig setSessions setOrganization setActiveSessionId setMessages setShowJumpBottom"
    ),
    ...overrides,
  }) as UseWorkspaceBootstrapParams;

function useFirstSendWithBootstrap(initialInput: string) {
  const [navTab] = useSyncedState<AppNavTab>("chat");
  const navTabRef = useRef<AppNavTab>(navTab);
  navTabRef.current = navTab;
  const [activeProjectId, setActiveProjectId, activeProjectIdRef] = useSyncedState<string | null>(null);
  const [activeSessionId, setActiveSessionId, activeSessionRef] = useSyncedState<string | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [input, setInput] = useState(initialInput);
  const activeProjectPathRef = useRef<string | undefined>(undefined);
  const displayedProjectId = useRef<string | null>(null);
  const pendingJumpSessionIdRef = useRef<string | null>(null);
  const emptyStreaming = useRef<ReadonlySet<string>>(new Set()).current;

  const rightPane = useRightPaneState({
    navTab,
    activeProjectId,
    activeSessionId,
    navTabRef,
    activeProjectIdRef,
    activeSessionRef,
  });

  useWorkspaceBootstrap(
    makeBootstrapParams({
      activeProjectId,
      activeProjectPath: projects.find((p) => p.id === activeProjectId)?.path,
      activeSessionId,
      activeSessionRef,
      pendingJumpSessionIdRef,
      setProjects,
      setActiveProjectId,
      setSessions,
      setActiveSessionId,
      setMessages,
      streamingSessionIds: emptyStreaming,
    })
  );

  const actions = useChatActions(
    makeChatParams({
      activeSession: sessions.find((s) => s.id === activeSessionId) ?? null,
      activeProject: projects.find((p) => p.id === activeProjectId) ?? null,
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
      pendingJumpSessionIdRef,
      messages,
      setMessages,
      input,
      setInput,
      setShowRightPane: rightPane.setShowRightPane,
      setRightPaneOpenForScope: rightPane.setRightPaneOpenForScope,
      setChatRightPaneOpen: rightPane.setChatRightPaneOpen,
      promoteDraftRightPane: rightPane.promoteDraftRightPane,
      setRequestedFilePath: rightPane.setRequestedFilePath,
      rightTabsByProject: rightPane.rightTabsByProject,
    })
  );

  return {
    rightPane,
    actions,
    activeProjectId,
    activeSessionId,
    sessions,
    setActiveProjectId,
    setActiveSessionId,
  };
}

type BusyHarnessProps = {
  initialInput: string;
  client: ReturnType<typeof createMockVeloomClient>;
  steer: (sid: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  handleStartSidechat: () => Promise<void>;
};

function BusyComposerHarness({ initialInput, client, steer, handleStartSidechat }: BusyHarnessProps) {
  const [input, setInput] = useState(initialInput);
  return (
    <VeloomClientProvider client={client}>
      <FloatingToastViewport scope="app" />
      {renderAppComposer(makeBusyApp(input, setInput, steer, handleStartSidechat), false)}
    </VeloomClientProvider>
  );
}

function makeBusyApp(
  input: string,
  setInput: React.Dispatch<React.SetStateAction<string>>,
  steer: (sid: string, text: string) => Promise<{ ok: boolean; error?: string }>,
  handleStartSidechat: () => Promise<void>
): AppState {
  const busySession = makeSession({ id: "sess-busy", projectId: "proj-a" });
  return {
    prefs: { preferences: MOCK_DEFAULT_PREFERENCES },
    ext: { skills: [] },
    loom: { loomEnabled: false, loom2Snapshot: null },
    stream: { commandsBySession: {} },
    nav: { rightbarVisible: false, quickVisible: false },
    actions: { sendingKey: null, handleSend: noop },
    chatMemory: { activeQueuedItems: [], enqueueFollowUp: noop },
    agentWorkflow: {
      workflow: {
        planMode: false,
        todos: [],
        pendingQuestion: null,
        pendingPlanReview: null,
        actionCards: [],
      },
      queue: { nextStep: [], nextTurn: [] },
      activeInterrupted: null,
      setPlanMode: vi.fn(async () => ({ ok: false, error: "Plan mode rejected" })),
      steer,
      queueFollowup: vi.fn(async () => ({ ok: true })),
    },
    agentCollab: { goal: null, teamBoard: { sessionId: "sess-busy", enabled: false, tasks: [] } },
    providers: [],
    activeProject: null,
    activeProjectId: "proj-a",
    sessions: [busySession],
    activeSession: busySession,
    activeSessionId: "sess-busy",
    currentProviderId: "api:default",
    currentProviderConfig: null,
    draftLoomRef: false,
    loadingConfig: false,
    isStreaming: true,
    input,
    setInput,
    attachments: [],
    setAttachments: noop,
    quickInput: "",
    quickAttachments: [],
    quickSources: [],
    settingsOpen: false,
    navTab: "chat",
    pendingPermission: null,
    pendingElicitation: null,
    activeRightTabId: "",
    handleStartSidechat,
    handleControlSlashCommand: vi.fn(async () => false),
  } as unknown as AppState;
}

let restoreClient: (() => void) | null = null;

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
  window.localStorage.clear();
  vi.clearAllMocks();
  restoreClient?.();
  restoreClient = null;
});

describe("Batch 3 chat, right pane, sidechat, subagent, message-sync & agent state regressions", () => {
  it("R1-P1-16 & R2-P1-19: first send with activeProjectId === null preserves right pane, migrates tabs, and is never auto-pruned", async () => {
    const ensuredProject = makeProject();
    const newlyCreated = makeSession({ id: "sess-first", projectId: ensuredProject.id, messageCount: 0 });
    const abandonedEmpty = makeSession({
      id: "sess-old-empty",
      projectId: ensuredProject.id,
      messageCount: 0,
    });
    const sendDeferred = createDeferred<{ ok: boolean }>();
    const deleteSession = vi.fn(async () => ({ ok: true }));

    restoreClient = installMockVeloomClient({
      providers: { list: vi.fn(async () => []) },
      projects: { list: vi.fn(async () => []), ensureDefault: vi.fn(async () => ensuredProject) },
      settings: { getPreferences: vi.fn(async () => DEFAULT_PREFERENCES) },
      sessions: {
        create: vi.fn(async () => newlyCreated),
        list: vi.fn(async () => [newlyCreated, abandonedEmpty]),
        getOrganization: vi.fn(async () => DEFAULT_ORG),
        getMessages: vi.fn(async () => []),
        delete: deleteSession,
      },
      chat: { send: vi.fn(() => sendDeferred.promise), onEvent: vi.fn(() => noop) },
      schedules: { list: vi.fn(async () => []) },
    }).restore;

    const { result } = renderHook(() => useFirstSendWithBootstrap("Hello first message"));
    act(() => {
      result.current.rightPane.setShowRightPane(true);
      result.current.rightPane.saveRightTabs({
        tabs: [
          {
            id: "browser:1",
            kind: "browser",
            title: "Example",
            initialUrl: "https://example.com",
            currentUrl: "https://example.com",
          },
        ],
        activeTabId: "browser:1",
      });
    });
    expect(result.current.rightPane.showRightPane).toBe(true);

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.actions.handleSend(false);
    });

    // R2-P1-19: bootstrap prunes abandoned empty session while protecting newly created sending session
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("sess-old-empty"));
    expect(deleteSession).not.toHaveBeenCalledWith("sess-first");
    expect(result.current.activeProjectId).toBe("proj-default");
    expect(result.current.activeSessionId).toBe("sess-first");
    expect(result.current.sessions.map((s) => s.id)).toEqual(["sess-first"]);

    // R1-P1-16: right-pane open state & tabs promoted from chat:draft:__none__ -> chat:session:sess-first
    expect(result.current.rightPane.showRightPane).toBe(true);
    expect(result.current.rightPane.rightTabsByProject.current.get("proj-default")?.activeTabId).toBe(
      "browser:1"
    );

    await act(async () => {
      sendDeferred.resolve({ ok: true });
      await sendPromise;
    });

    // Returning to activeProjectId === null draft must be closed (no orphaned chat:draft:__none__)
    act(() => {
      result.current.setActiveProjectId(null);
      result.current.setActiveSessionId(null);
    });
    expect(result.current.rightPane.showRightPane).toBe(false);
  });

  it("R1-P1-17: RightWorkbenchPane falls back within active session scope when preview file tab is deleted", async () => {
    const sidechatA: RightTabItem = {
      id: "sidechat:sc-a",
      kind: "sidechat",
      sidechatId: "sc-a",
      sessionId: "sess-a",
      title: "Session A Sidechat",
    };
    const fileEntryB = buildFileEntryFromPath("/tmp/proj/notes.md", "/tmp/proj");
    const previewB: RightTabItem = {
      id: `preview:${fileEntryB.path}`,
      kind: "preview",
      title: fileEntryB.name,
      entry: fileEntryB,
      initialMode: "preview",
      dirty: false,
    };
    const filesTab: RightTabItem = { id: "files", kind: "files", title: "Files" };

    const solo = resolveTabsAfterFileDeleted(
      [sidechatA, previewB],
      previewB.id,
      "sess-b",
      fileEntryB.path,
      false
    );
    expect(solo.changed).toBe(true);
    expect(solo.createdGuide).not.toBeNull();
    expect(solo.nextActiveId).toBe(solo.createdGuide?.id);
    expect(solo.nextActiveId).not.toBe(sidechatA.id);
    expect(solo.nextTabs.some((tab) => tab.id === sidechatA.id)).toBe(true);

    const sibling = resolveTabsAfterFileDeleted(
      [sidechatA, filesTab, previewB],
      previewB.id,
      "sess-b",
      fileEntryB.path,
      false
    );
    expect(sibling.changed).toBe(true);
    expect(sibling.createdGuide).toBeNull();
    expect(sibling.nextActiveId).toBe("files");

    const deleteItem = vi.fn(async () => ({ ok: true }));
    restoreClient = installMockVeloomClient({
      files: {
        list: vi.fn(async () => [fileEntryB]),
        readText: vi.fn(async () => ({ content: "# Notes", size: 7, mtimeMs: 1, revision: "rev-1" })),
        deleteItem,
      },
    }).restore;

    let latestTabs: WorkbenchTabs = { tabs: [], activeTabId: "" };
    const renderPane = (sessionId: string, initialState: WorkbenchTabs) => (
      <>
        <ConfirmDialogHost />
        <RightWorkbenchPane
          visible
          projectId="proj-1"
          activeSessionId={sessionId}
          projectRoot="/tmp/proj"
          projectName="Proj"
          initialState={initialState}
          onTabsChange={(state) => {
            latestTabs = state;
          }}
          fullscreen={false}
          onToggleFullscreen={noop}
          onCollapse={noop}
          drafts={[]}
          onRefreshDrafts={noopAsync}
          onAskAiForSelection={noop}
        />
      </>
    );

    const { rerender } = render(
      renderPane("sess-b", { tabs: [sidechatA, filesTab, previewB], activeTabId: previewB.id })
    );
    const treeRowWrap = await waitFor(() => {
      const el = document.querySelector(".rft-row-wrap");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.contextMenu(treeRowWrap);
    const trashLabel = t("sf.common.moveToTrash");
    fireEvent.click(await screen.findByText(trashLabel));
    fireEvent.click(await screen.findByRole("button", { name: trashLabel }));

    await waitFor(() => expect(deleteItem).toHaveBeenCalledWith(fileEntryB.path, "/tmp/proj"));
    await waitFor(() => expect(latestTabs.activeTabId).toBe("files"));
    expect(latestTabs.tabs.some((tab) => tab.id === sidechatA.id)).toBe(true);

    rerender(renderPane("sess-a", latestTabs));
    expect(screen.getByText("Session A Sidechat")).toBeTruthy();
  });

  it("R1-P1-20: SidechatTab preserves user draft while in-flight and on failed/rejected sends, clearing only on success", async () => {
    const thread: SidechatThread = {
      id: "sc-preserve",
      parentSessionId: "sess-1",
      title: "Draft Preservation",
      running: false,
      createdAt: 1,
      updatedAt: 1,
      messages: [],
    };
    restoreClient = installMockVeloomClient().restore;
    const deferredFail = createDeferred<{ ok: boolean; error?: string }>();
    const onSendMessage = vi.fn(() => deferredFail.promise);

    render(
      <SidechatTab
        thread={thread}
        active
        onSendMessage={onSendMessage}
        onStop={vi.fn(async () => ({ ok: true, stopped: true }))}
        onInsertToComposer={noop}
      />
    );

    const textarea = screen.getByRole("textbox", {
      name: t("apt.sidechat.inputAria"),
    }) as HTMLTextAreaElement;
    await assertDraftPreservedThenCleared(
      textarea,
      onSendMessage,
      deferredFail,
      "sc-preserve",
      "Important multi-line sidechat question",
      "Network offline",
      "Auth expired"
    );
  });

  it("R2-P1-20: shares monotonic getMessages sequence guard across UseWorkspaceBootstrap and UseChatStreamEvents", async () => {
    const streamListeners = new Set<(ev: StreamEvent) => void>();
    const pendingFetches: Array<ReturnType<typeof createDeferred<MessageRecord[]>>> = [];
    const sess1 = makeSession({ id: "sess-1", projectId: "proj-1", messageCount: 1 });
    const sess2 = makeSession({ id: "sess-2", projectId: "proj-1", messageCount: 1 });

    restoreClient = installMockVeloomClient({
      providers: { list: vi.fn(async () => []) },
      projects: { list: vi.fn(async () => [makeProject("proj-1", "/tmp/proj")]) },
      settings: { getPreferences: vi.fn(async () => DEFAULT_PREFERENCES) },
      sessions: {
        list: vi.fn(async () => [sess1, sess2]),
        getOrganization: vi.fn(async () => DEFAULT_ORG),
        getMessages: vi.fn(() => {
          const d = createDeferred<MessageRecord[]>();
          pendingFetches.push(d);
          return d.promise;
        }),
      },
      chat: { onEvent: listen(streamListeners) },
      schedules: { list: vi.fn(async () => []) },
    }).restore;

    const emitStream = (ev: StreamEvent) => {
      for (const listener of [...streamListeners]) listener(ev);
    };

    const { result } = renderHook(() => {
      const [activeSessionId, setActiveSessionId, activeSessionRef] = useSyncedState<string | null>("sess-1");
      const [messages, setMessages] = useState<MessageRecord[]>([]);
      const stream = useChatStreamEvents({
        activeProjectId: "proj-1",
        activeSessionId,
        currentProviderId: "api:default",
        currentProviderConfig: null,
        activeProjectPathRef: useRef<string | undefined>("/tmp/proj"),
        activeSessionRef,
        searchQueryRef: useRef(""),
        navigateRef: useRef<(tab: AppNavTab) => void>(noop),
        refreshDrafts: noopAsync,
        refreshLoomOverview: noopAsync,
        reloadExtensions: noopAsync,
        setMessages,
        ...noopRecord(
          "setDrafts setShowRightPane setSystemTheme setProviderConfigs setSessions enqueueWebUrl setPluginAuthProbes setInlineAiTasksByFile setErrorText"
        ),
      } as unknown as Parameters<typeof useChatStreamEvents>[0]);

      useWorkspaceBootstrap(
        makeBootstrapParams({
          activeProjectId: "proj-1",
          activeProjectPath: "/tmp/proj",
          activeSessionId,
          activeSessionRef,
          pendingJumpSessionIdRef: useRef<string | null>(null),
          setActiveSessionId,
          setMessages,
          hydrateEphemeralGrounding: stream.hydrateEphemeralGrounding,
          streamingSessionIds: stream.streamingSessionIds,
        })
      );

      return { messages, setMessages, setActiveSessionId };
    });

    await waitFor(() => expect(pendingFetches.length).toBe(1));
    const userMsg1 = makeMessage({ id: "u-1", sessionId: "sess-1", content: "Hi" });
    const assistantMsg1 = makeMessage({ id: "a-1", sessionId: "sess-1", role: "assistant", content: "Done" });
    act(() =>
      emitStream({
        type: "turn_completed",
        sessionId: "sess-1",
        stopReason: "end_turn",
        message: assistantMsg1,
      })
    );
    await waitFor(() => expect(pendingFetches.length).toBe(2));

    await act(async () => {
      pendingFetches[1]!.resolve([userMsg1, assistantMsg1]);
      await pendingFetches[1]!.promise;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);

    await act(async () => {
      pendingFetches[0]!.resolve([userMsg1]);
      await pendingFetches[0]!.promise;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);

    act(() => {
      result.current.setMessages([makeMessage({ id: "local-1", sessionId: "sess-2", content: "First" })]);
      result.current.setActiveSessionId("sess-2");
    });
    await waitFor(() => expect(pendingFetches.length).toBe(3));
    const realUserMsg2 = makeMessage({ id: "u-real-2", sessionId: "sess-2", content: "First" });
    act(() =>
      emitStream({ type: "turn_started", sessionId: "sess-2", providerId: "api:default", startedAt: 1 })
    );
    await waitFor(() => expect(pendingFetches.length).toBe(4));

    await act(async () => {
      pendingFetches[3]!.resolve([realUserMsg2]);
      await pendingFetches[3]!.promise;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual(["u-real-2"]);

    await act(async () => {
      pendingFetches[2]!.resolve([]);
      await pendingFetches[2]!.promise;
    });
    expect(result.current.messages.map((m) => m.id)).toEqual(["u-real-2"]);
  });

  it("R2-P1-25: guards pushed agent events against stale snapshot overwrites across PowerTools, Collab, and Workflow hooks", async () => {
    const jobsL = new Set<(p: { sessionId?: string; jobs: BackgroundJobSummary[] }) => void>();
    const sideL = new Set<(e: SidechatStreamEvent) => void>();
    const subL = new Set<(p: { parentSessionId: string; subagents: SubagentSummary[] }) => void>();
    const boardL = new Set<(b: AgentTeamBoardState) => void>();
    const goalL = new Set<(p: { sessionId: string; goal: SessionGoalState | null }) => void>();
    const wfL = new Set<(s: SessionWorkflowSnapshot) => void>();
    const inboxL = new Set<(p: { sessionId: string; snapshot: TurnInboxSnapshot }) => void>();
    const statusL = new Set<(s: Record<string, SessionStatusInfo>) => void>();
    const recL = new Set<(p: { items: InterruptedSessionRecord[] }) => void>();

    const [jobsD, sideD, subD, boardD, goalD, wfD, queueD, statusD, intD] = [
      createDeferred<BackgroundJobSummary[]>(),
      createDeferred<SidechatThread[]>(),
      createDeferred<SubagentSummary[]>(),
      createDeferred<AgentTeamBoardState>(),
      createDeferred<SessionGoalState | null>(),
      createDeferred<SessionWorkflowSnapshot>(),
      createDeferred<TurnInboxSnapshot>(),
      createDeferred<Record<string, SessionStatusInfo>>(),
      createDeferred<InterruptedSessionRecord[]>(),
    ];

    const client = createMockVeloomClient({
      agent: {
        listJobs: vi.fn(() => jobsD.promise),
        listSidechats: vi.fn(() => sideD.promise),
        onJobsUpdated: listen(jobsL),
        onSidechatEvent: listen(sideL),
        listSubagents: vi.fn(() => subD.promise),
        getTeamBoard: vi.fn(() => boardD.promise),
        getGoal: vi.fn(() => goalD.promise),
        onSubagentsUpdated: listen(subL),
        onTeamBoardUpdated: listen(boardL),
        onGoalUpdated: listen(goalL),
        getWorkflowState: vi.fn(() => wfD.promise),
        getQueue: vi.fn(() => queueD.promise),
        listSessionStatuses: vi.fn(() => statusD.promise),
        listInterrupted: vi.fn(() => intD.promise),
        onWorkflowUpdated: listen(wfL),
        onInboxUpdated: listen(inboxL),
        onSessionStatusesUpdated: listen(statusL),
        onRecoveryUpdated: listen(recL),
      },
    });

    const { result } = renderHook(
      () => ({
        power: useAgentPowerTools("sess-1"),
        collab: useAgentCollab("sess-1"),
        workflow: useAgentWorkflow("sess-1"),
      }),
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <VeloomClientProvider client={client}>{children}</VeloomClientProvider>
        ),
      }
    );

    const fire = <T,>(set: Set<(v: T) => void>, value: T) => {
      for (const cb of set) cb(value);
    };
    const makeWf = (
      planMode: boolean,
      kind: "running" | "idle",
      updatedAt: number
    ): SessionWorkflowSnapshot => ({
      sessionId: "sess-1",
      planMode,
      todos: planMode ? [{ id: "t1", content: "Live todo", status: "in_progress" }] : [],
      pendingQuestion: null,
      pendingPlanReview: null,
      actionCards: [],
      presentedFiles: [],
      status: makeStatus("sess-1", kind, updatedAt),
    });

    const liveSide: SidechatThread = {
      id: "sc-live",
      parentSessionId: "sess-1",
      title: "Live",
      running: true,
      createdAt: 1,
      updatedAt: 1,
      messages: [],
    };
    const liveSub = {
      id: "sub-live",
      name: "auditor",
      parentSessionId: "sess-1",
      status: "running",
      transcript: [],
    } as unknown as SubagentSummary;

    act(() => {
      fire(jobsL, {
        sessionId: "sess-1",
        jobs: [{ id: "job-live", sessionId: "sess-1", status: "running" } as BackgroundJobSummary],
      });
      fire(sideL, { type: "thread_created", thread: liveSide });
      fire(sideL, {
        type: "text_delta",
        sidechatId: "sc-live",
        parentSessionId: "sess-1",
        messageId: "sm-live",
        text: "Streamed chunk",
      });
      fire(subL, { parentSessionId: "sess-1", subagents: [liveSub] });
      fire(boardL, { sessionId: "sess-1", enabled: true, tasks: [] });
      fire(goalL, {
        sessionId: "sess-1",
        goal: {
          id: "goal-live",
          sessionId: "sess-1",
          objective: "Ship",
          status: "active",
        } as SessionGoalState,
      });
      fire(wfL, makeWf(true, "running", 300));
      fire(inboxL, {
        sessionId: "sess-1",
        snapshot: {
          nextStep: [{ id: "q1", kind: "steer", text: "Live steer", createdAt: 300 }],
          nextTurn: [],
        },
      });
      fire(recL, { items: [{ sessionId: "sess-2", projectId: "proj-1" } as InterruptedSessionRecord] });
    });

    await act(async () => {
      jobsD.resolve([]);
      sideD.resolve([]);
      subD.resolve([]);
      boardD.resolve({ sessionId: "sess-1", enabled: false, tasks: [] });
      goalD.resolve(null);
      wfD.resolve(makeWf(false, "idle", 100));
      queueD.resolve({ nextStep: [], nextTurn: [] });
      statusD.resolve({
        "sess-1": makeStatus("sess-1", "idle", 100),
        "sess-other": makeStatus("sess-other", "unread_done", 120),
      });
      intD.resolve([]);
      await Promise.resolve();
    });

    expect(result.current.power.jobs.map((j) => j.id)).toEqual(["job-live"]);
    expect(result.current.power.sidechats[0]?.messages[0]?.content).toBe("Streamed chunk");
    expect(result.current.collab.subagents.map((s) => s.id)).toEqual(["sub-live"]);
    expect(result.current.collab.teamBoard.enabled).toBe(true);
    expect(result.current.collab.goal?.id).toBe("goal-live");
    expect(result.current.workflow.workflow?.planMode).toBe(true);
    expect(result.current.workflow.queue.nextStep.map((i) => i.id)).toEqual(["q1"]);
    expect(result.current.workflow.interruptedSessions.map((i) => i.sessionId)).toEqual(["sess-2"]);
    expect(result.current.workflow.sessionStatuses["sess-1"]?.kind).toBe("running");
    expect(result.current.workflow.sessionStatuses["sess-other"]?.kind).toBe("unread_done");

    cleanup();
    const standaloneD = createDeferred<Record<string, SessionStatusInfo>>();
    const standaloneL = new Set<(s: Record<string, SessionStatusInfo>) => void>();
    const standaloneClient = createMockVeloomClient({
      agent: {
        listSessionStatuses: vi.fn(() => standaloneD.promise),
        onSessionStatusesUpdated: listen(standaloneL),
      },
    });
    const standaloneHook = renderHook(() => useAgentSessionStatuses(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <VeloomClientProvider client={standaloneClient}>{children}</VeloomClientProvider>
      ),
    });
    act(() => {
      for (const cb of standaloneL) cb({ "sess-x": makeStatus("sess-x", "running", 500) });
    });
    await act(async () => {
      standaloneD.resolve({ "sess-x": makeStatus("sess-x", "idle", 100) });
      await standaloneD.promise;
    });
    expect(standaloneHook.result.current["sess-x"]?.kind).toBe("running");
  });

  it("R5-P1-19: AppComposerAndChat.handleBusySubmit and SubagentTab.handleSubmit preserve input on failure/rejection and catch errors", async () => {
    const mock = installMockVeloomClient();
    restoreClient = mock.restore;

    saveSessionDraft("proj-a", "sess-busy", "Steer this carefully");
    const steerDeferred = createDeferred<{ ok: boolean; error?: string }>();
    const steer = vi.fn(() => steerDeferred.promise);
    const handleStartSidechat = vi.fn(async () => {
      throw new Error("Sidechat bridge down");
    });

    const harnessBase = { client: mock.client, steer, handleStartSidechat };
    const { unmount } = render(<BusyComposerHarness {...harnessBase} initialInput="Steer this carefully" />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    expect(steer).toHaveBeenCalledWith("sess-busy", "Steer this carefully");
    expect(textarea.value).toBe("Steer this carefully");
    expect(loadSessionDraft("proj-a", "sess-busy")).toBe("Steer this carefully");

    await act(async () => {
      steerDeferred.resolve({ ok: false, error: "Turn already ended" });
      await steerDeferred.promise;
    });
    expect(textarea.value).toBe("Steer this carefully");
    expect(loadSessionDraft("proj-a", "sess-busy")).toBe("Steer this carefully");
    await waitFor(() => expect(screen.getByText("Turn already ended")).toBeTruthy());

    steer.mockImplementationOnce(() => Promise.reject(new Error("IPC transport crashed")));
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    await waitFor(() => expect(screen.getByText("IPC transport crashed")).toBeTruthy());
    expect(textarea.value).toBe("Steer this carefully");
    expect(loadSessionDraft("proj-a", "sess-busy")).toBe("Steer this carefully");

    steer.mockImplementationOnce(async () => ({ ok: true }));
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    await waitFor(() => expect(textarea.value).toBe(""));
    expect(loadSessionDraft("proj-a", "sess-busy")).toBe("");
    unmount();

    saveSessionDraft("proj-a", "sess-busy", "/side check edge case");
    const sideRender = render(<BusyComposerHarness {...harnessBase} initialInput="/side check edge case" />);
    const sideTextarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.keyDown(sideTextarea, { key: "Enter", isComposing: false });
    await waitFor(() => expect(screen.getByText("Sidechat bridge down")).toBeTruthy());
    expect(sideTextarea.value).toBe("/side check edge case");
    expect(loadSessionDraft("proj-a", "sess-busy")).toBe("/side check edge case");
    sideRender.unmount();

    const subDeferredFail = createDeferred<{ ok: boolean; error?: string }>();
    const onSendSubagent = vi.fn(() => subDeferredFail.promise);
    render(
      <SubagentTab
        subagent={{
          id: "sub-preserve",
          name: "worker-1",
          role: "Worker",
          parentSessionId: "sess-1",
          providerKind: "spawn",
          status: "completed",
          depth: 1,
          createdAt: 1,
          updatedAt: 1,
          transcript: [],
        }}
        parentSessionTitle="Parent Chat"
        active
        onInterrupt={vi.fn(async () => ({ ok: true }))}
        onSendMessage={onSendSubagent}
      />
    );

    const subTextarea = screen.getByRole("textbox", {
      name: t("ac.subagentTab.inputAria"),
    }) as HTMLTextAreaElement;
    await assertDraftPreservedThenCleared(
      subTextarea,
      onSendSubagent,
      subDeferredFail,
      "sub-preserve",
      "Verify SQLite WAL lock retry",
      "Subagent offline",
      "Transport lost"
    );
  });
});
