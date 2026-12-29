import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import type { FileEntry, ProjectRecord, PromptAttachment } from "@veloom/shared/Types.js";
import type {
  WorkbenchDockRequest,
  WorkbenchDockResult,
  WorkbenchDropTargetState,
  WorkbenchForwardToChatPayload,
  WorkbenchOpenFileInDetachedWindowResult,
  WorkbenchPersistedWindowLayout,
  WorkbenchSerializedTab,
  WorkbenchStateUpdatePayload,
  WorkbenchSyncMainGroupRequest,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRightPaneHost } from "../app/AppRightPaneHost.js";
import type { AppNavTab } from "../app/AppTypes.js";
import type { AppState } from "../app/UseAppState.js";
import { useSyncedState } from "../app/UseRightPaneState.js";
import {
  loadPersistedDetachedWorkbenches,
  savePersistedDetachedWorkbenches,
} from "../app/WorkspaceScenePersistence.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import {
  openFileEntryInDetachedWindow,
  useSpaceDetachedWindowSync,
  useWorkspaceTreeDetachedActions,
} from "./SpaceDetachedBridge.js";
import {
  clearAllMigratingTerminals,
  isTerminalMigrating,
  useWorkbenchDockSync,
} from "./UseWorkbenchDockSync.js";
import {
  mapAppNavTabToWorkbenchMainNavTab,
  mergeIncomingWorkbenchTabs,
  type ResolveDefaultSendTargetContext,
  resolveDefaultSendTarget,
} from "./WorkbenchDockRoutingHelpers.js";

const projectA: ProjectRecord = {
  id: "proj-a",
  name: "Alpha",
  path: "/workspace/alpha",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};
const projectB: ProjectRecord = {
  id: "proj-b",
  name: "Beta",
  path: "/workspace/beta",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};
const RECENT_SESSIONS = [
  { id: "s1", title: "Architecture Plan" },
  { id: "s2", title: "Bug Triage" },
];
const FILES_TAB: RightTabItem = { id: "files", kind: "files", title: "Files" };

function makeFileEntry(root: string, name: string): FileEntry {
  const dot = name.lastIndexOf(".");
  return {
    name,
    path: `${root}/${name}`,
    relativePath: name,
    isDirectory: false,
    size: 128,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
  };
}

function makePreviewTab(root: string, name: string): Extract<RightTabItem, { kind: "preview" }> {
  const entry = makeFileEntry(root, name);
  return { id: `preview:${entry.path}`, kind: "preview", title: name, entry, initialMode: "preview" };
}

function makeMainPayload(
  project: ProjectRecord,
  revision: number,
  extras: Partial<WorkbenchStateUpdatePayload> = {}
): WorkbenchStateUpdatePayload {
  return {
    windowId: "main",
    group: {
      windowId: "main",
      projectId: project.id,
      projectRoot: project.path,
      projectName: project.name,
      activeSessionId: "sess-b",
      tabs: [FILES_TAB],
      activeTabId: "files",
      revision,
    },
    windows: [],
    dropTarget: null,
    maxDetachedWindows: 4,
    reason: "dock",
    ...extras,
  };
}

function resolveTarget(overrides: Partial<ResolveDefaultSendTargetContext> = {}) {
  return resolveDefaultSendTarget({
    projectId: "proj-a",
    mainNavTab: "chat",
    mainProjectId: "proj-a",
    mainActiveSessionId: "s1",
    mainActiveSessionTitle: "Architecture Plan",
    originKind: "space",
    originSessionId: null,
    recentSessions: RECENT_SESSIONS,
    newChatLabel: "New Chat",
    ...overrides,
  });
}

function buildMockApp(overrides: Partial<AppState> = {}): AppState {
  const noop = vi.fn();
  const noopAsync = vi.fn(async () => {});
  const trueAsync = vi.fn(async () => true);
  const nullFields = Object.fromEntries(
    "requestedFilePath requestedFileLine requestedFileLocation requestedWebUrl requestedArtifact requestedPlanReview requestedSidechat requestedSubagent"
      .split(" ")
      .map((k) => [k, null])
  );
  const noopFields = Object.fromEntries(
    "saveRightTabs applyRemoteMainGroup setChatRightPaneOpen setRightPaneOpenForScope setRequestedFilePath setRequestedFileLine setRequestedFileLocation consumeRequestedWebUrl setRequestedArtifact setRequestedPlanReview setRequestedSidechat setRequestedSubagent setShowRightPane setAttachments setInput setErrorText setMessageTarget insertChatPrompt setActiveSessionId handleStartSidechat openPaletteWith"
      .split(" ")
      .map((k) => [k, noop])
  );
  return {
    ...nullFields,
    ...noopFields,
    activeProjectId: projectA.id,
    activeProject: projectA,
    projects: [projectA, projectB],
    sessions: [
      { id: "sess-1", projectId: projectA.id, title: "API Review" },
      { id: "sess-2", projectId: projectA.id, title: "Release Notes" },
    ],
    activeSession: { id: "sess-1", projectId: projectA.id, title: "API Review" },
    activeSessionId: "sess-1",
    activeSessionRef: { current: "sess-1" },
    pendingJumpSessionIdRef: { current: null },
    navTab: "chat",
    rightTabsByProject: { current: new Map() },
    nav: {
      rightbarVisible: false,
      rightbarFullscreen: false,
      rightFullscreen: false,
      displayedProjectId: { current: projectA.id },
      setRightFullscreen: noop,
      setNavTab: trueAsync,
      selectProject: trueAsync,
      moveToChat: trueAsync,
      openSpaceFile: noopAsync,
      openSpaceFileInProject: noopAsync,
    },
    prefs: { preferences: { loomiAppearance: undefined } },
    loom: { loom2RefreshSignal: 0, loomEnabled: true },
    stream: { fileChangedSignal: null },
    actions: { handleRunInlineAiRewrite: noop, handleOpenInlineAiReply: noop },
    agent: { selection: null, focus: noop, setError: noop },
    agentWorkflow: { workflow: null, lastResolvedPlanReview: null, resolvePlanReview: noop },
    agentPowerTools: { sidechats: [], sendSidechatMessage: noop, stopSidechat: noop, closeSidechat: noop },
    agentCollab: { subagents: [], interruptSubagent: noop, sendSubagentMessage: noop },
    thisProjectDrafts: [],
    refreshDrafts: noopAsync,
    inlineAiStatusByFile: {},
    ...overrides,
  } as unknown as AppState;
}

function ScopedComposerHost({
  scopedInputs,
  scopedAttachments,
  onNavTab,
}: {
  scopedInputs: Map<string, string>;
  scopedAttachments: Map<string, PromptAttachment[]>;
  onNavTab: (tab: AppNavTab) => void;
}) {
  const [activeProjectId, setActiveProjectId] = useState<string | null>(projectA.id);
  const [activeSessionId, setActiveSessionId, activeSessionRef] = useSyncedState<string | null>("sess-1");
  const [navTab, setNavTabState] = useState<AppNavTab>("space");
  const [, setTick] = useState(0);
  const scopeKey = JSON.stringify([activeProjectId, activeSessionId]);
  const scopeRef = useRef(scopeKey);
  useLayoutEffect(() => {
    scopeRef.current = scopeKey;
  }, [scopeKey]);

  const setInput = useCallback(
    (change: string | ((prev: string) => string)) => {
      if (activeSessionRef.current !== activeSessionId) return;
      const prev = scopedInputs.get(scopeKey) ?? "";
      scopedInputs.set(scopeKey, typeof change === "function" ? change(prev) : change);
      setTick((n) => n + 1);
    },
    [activeSessionId, activeSessionRef, scopeKey, scopedInputs]
  );
  const setAttachments = useCallback(
    (change: PromptAttachment[] | ((prev: PromptAttachment[]) => PromptAttachment[])) => {
      if (scopeRef.current !== scopeKey) return;
      const prev = scopedAttachments.get(scopeKey) ?? [];
      scopedAttachments.set(scopeKey, typeof change === "function" ? change(prev) : change);
      setTick((n) => n + 1);
    },
    [scopeKey, scopedAttachments]
  );

  const app = buildMockApp({
    activeProjectId,
    activeProject: activeProjectId === projectB.id ? projectB : projectA,
    activeSessionId,
    activeSessionRef,
    setActiveSessionId,
    navTab,
    setInput: setInput as AppState["setInput"],
    setAttachments: setAttachments as AppState["setAttachments"],
    nav: {
      ...buildMockApp().nav,
      selectProject: async (id: string) => {
        setActiveProjectId(id);
        setActiveSessionId(null);
        return true;
      },
      setNavTab: async (tab: AppNavTab) => {
        onNavTab(tab);
        setNavTabState(tab);
        return true;
      },
    },
  });
  return (
    <div>
      <div data-testid="active-scope-out">{`${activeProjectId}:${activeSessionId ?? "draft"}`}</div>
      <AppRightPaneHost app={app} />
      <ConfirmDialogHost />
    </div>
  );
}

describe("Workbench main-window & hub-sync routing upgrade", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("en-US");
    clearAllMigratingTerminals();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    restoreClient?.();
    restoreClient = null;
    clearAllMigratingTerminals();
    localStorage.clear();
  });

  it("resolves default Send-to-AI targets across Chat, Space, origin session, and cross-project rules", () => {
    // Rule 1: Same project + Main on Chat
    expect(resolveTarget()).toEqual({ mode: "current", sessionId: "s1", label: "Architecture Plan" });
    expect(
      resolveTarget({
        projectId: null,
        mainProjectId: null,
        mainActiveSessionId: "s2",
        mainActiveSessionTitle: null,
      })
    ).toEqual({ mode: "current", sessionId: "s2", label: "Bug Triage" });
    expect(
      resolveTarget({
        mainActiveSessionId: null,
        mainActiveSessionTitle: null,
        originKind: "chat",
        originSessionId: "s1",
      })
    ).toEqual({ mode: "new_chat", sessionId: null, label: "New Chat" });

    // Rule 2: Main on Space + chat origin in recentSessions
    expect(resolveTarget({ mainNavTab: "space", originKind: "chat", originSessionId: "s2" })).toEqual({
      mode: "session",
      sessionId: "s2",
      label: "Bug Triage",
    });

    // Rule 3: Space origin / deleted origin / cross-project never target stale unrelated session
    expect(resolveTarget({ mainNavTab: "space", originKind: "space", originSessionId: null })).toEqual({
      mode: "new_chat",
      sessionId: null,
      label: "New Chat",
    });
    expect(resolveTarget({ mainNavTab: "space", originKind: "chat", originSessionId: "s-deleted" })).toEqual({
      mode: "new_chat",
      sessionId: null,
      label: "New Chat",
    });
    expect(
      resolveTarget({
        mainProjectId: "proj-b",
        mainActiveSessionId: "s-beta",
        mainActiveSessionTitle: "Beta",
      })
    ).toEqual({
      mode: "new_chat",
      sessionId: null,
      label: "New Chat",
    });

    expect(mapAppNavTabToWorkbenchMainNavTab("chat")).toBe("chat");
    expect(mapAppNavTabToWorkbenchMainNavTab("space")).toBe("space");
    expect(mapAppNavTabToWorkbenchMainNavTab("loom")).toBe("loom");
    expect(mapAppNavTabToWorkbenchMainNavTab("todo")).toBe("loom");
    expect(mapAppNavTabToWorkbenchMainNavTab("plugins")).toBe("other");
  });

  it("tags originKind on Space detached open/move and WorkspaceFileTree detached open", async () => {
    const openSpy = vi.fn(
      async (_req: unknown): Promise<WorkbenchOpenFileInDetachedWindowResult> => ({
        ok: true,
        windowId: "det-1",
        tabId: "preview:/workspace/alpha/spec.md",
      })
    );
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: { openFileInDetachedWindow: openSpy, listWindows: async () => [] },
    }));

    const spec = makeFileEntry(projectA.path, "spec.md");
    const { result: spaceHook } = renderHook(() =>
      useSpaceDetachedWindowSync({
        project: projectA,
        openFile: spec,
        dirtyRef: { current: false },
        manualDirtyEditorRef: { current: false },
        exitOpenFileImmediately: vi.fn(),
        onInfoToast: vi.fn(),
      })
    );

    act(() => spaceHook.current.handleOpenEntryInDetachedWindow(spec));
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    expect(openSpy.mock.calls[0]?.[0]).toMatchObject({
      projectId: projectA.id,
      sessionId: null,
      originKind: "space",
    });

    act(() =>
      spaceHook.current.handleMoveEditorToDetachedWindow({
        initialMode: "edit",
        isManualDirtyEditor: false,
        isDirty: false,
      })
    );
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
    expect(openSpy.mock.calls[1]?.[0]).toMatchObject({
      projectId: projectA.id,
      sessionId: null,
      originKind: "space",
      initialMode: "edit",
    });

    const { result: treeHook } = renderHook(() =>
      useWorkspaceTreeDetachedActions({
        rootRef: { current: null },
        projectRoot: projectA.path,
        projectName: projectA.name,
        onOpenFile: vi.fn(),
      })
    );
    act(() => treeHook.current.handleOpenEntryInDetachedWindow(spec));
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(3));
    expect(openSpy.mock.calls[2]?.[0]).toMatchObject({ projectRoot: projectA.path, originKind: "chat" });

    await openFileEntryInDetachedWindow({
      projectId: projectA.id,
      projectRoot: projectA.path,
      entry: makeFileEntry(projectA.path, "plain.md"),
    });
    const plainCall = (openSpy.mock.calls[3]?.[0] ?? {}) as Record<string, unknown>;
    expect("originKind" in plainCall).toBe(false);
  });

  it("syncs mainNavTab/activeSessionTitle, tracks recentSessions/dockContext, handles Space dock-back, and confirms cross-project dock retry", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const syncSpy = vi.fn(async (req: WorkbenchSyncMainGroupRequest) => ({
      windowId: "main" as const,
      group: { windowId: "main" as const, ...req, revision: 1 },
      windows: [],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "sync" as const,
    }));
    const crossProjErr: WorkbenchDockResult = {
      ok: false,
      errorCode: "cross_project",
      sourceProjectId: projectA.id,
      sourceProjectName: projectA.name,
      targetProjectName: projectB.name,
      error: "Cross project",
    };
    const dockWindowSpy = vi
      .fn<(req: WorkbenchDockRequest) => Promise<WorkbenchDockResult>>()
      .mockResolvedValueOnce(crossProjErr)
      .mockResolvedValueOnce(crossProjErr)
      .mockResolvedValueOnce({ ok: true, dockedMode: "chat_pane", mergedTabIds: ["terminal:t1"] });

    const previewTab = makePreviewTab(projectA.path, "brief.md");
    const detachedInitial: WorkbenchStateUpdatePayload = {
      windowId: "det-1",
      group: {
        windowId: "det-1",
        projectId: projectA.id,
        projectRoot: projectA.path,
        projectName: projectA.name,
        activeSessionId: null,
        originKind: "space",
        originSessionId: null,
        tabs: [previewTab],
        activeTabId: previewTab.id,
        revision: 2,
      },
      windows: [
        {
          windowId: "main",
          projectId: projectA.id,
          projectName: projectA.name,
          title: "Main",
          tabCount: 1,
          activeTabId: "files",
          mainNavTab: "space",
          activeSessionId: "sess-1",
          activeSessionTitle: "API Review",
        },
      ],
      recentSessions: [
        { id: "sess-1", title: "API Review" },
        { id: "sess-2", title: "Release Notes" },
      ],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "init",
    };

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async (id = "main") =>
          id === "det-1" ? detachedInitial : makeMainPayload(projectA, 1, { reason: "init" }),
        syncMainGroup: syncSpy,
        dockWindow: dockWindowSpy,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    const onApplyRemote = vi.fn();
    const onExpandMainPane = vi.fn();
    const onDockSpaceFile = vi.fn();
    const mainHook = renderHook(
      ({
        mainNavTab,
        activeSessionTitle,
        syncOutbound,
      }: {
        mainNavTab: "chat" | "space" | "loom";
        activeSessionTitle: string | null;
        syncOutbound: boolean;
      }) =>
        useWorkbenchDockSync({
          windowId: "main",
          detached: false,
          projectId: projectA.id,
          projectRoot: projectA.path,
          projectName: projectA.name,
          activeSessionId: "sess-1",
          activeSessionTitle,
          mainNavTab,
          tabs: [FILES_TAB],
          activeTabId: "files",
          syncOutbound,
          onApplyRemoteGroup: onApplyRemote,
          onReorderTab: vi.fn(),
          onExpandMainPane,
          onDockSpaceFile,
          onDockTargetSession: vi.fn(),
        }),
      { initialProps: { mainNavTab: "chat", activeSessionTitle: "API Review", syncOutbound: true } }
    );

    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    expect(syncSpy.mock.calls[0]?.[0]).toMatchObject({
      mainNavTab: "chat",
      activeSessionTitle: "API Review",
    });

    mainHook.rerender({ mainNavTab: "space", activeSessionTitle: "API Review", syncOutbound: true });
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(2));
    expect(syncSpy.mock.calls[1]?.[0].mainNavTab).toBe("space");

    // Switching to Loomi (syncOutbound=false) still updates mainNavTab without dropping tabs
    mainHook.rerender({ mainNavTab: "loom", activeSessionTitle: "Renamed Chat", syncOutbound: false });
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(3));
    expect(syncSpy.mock.calls[2]?.[0]).toMatchObject({
      mainNavTab: "loom",
      activeSessionTitle: "Renamed Chat",
      tabs: [FILES_TAB],
    });

    // Receiving dockSpaceFile calls onDockSpaceFile and skips onExpandMainPane & onApplyRemote
    act(() => {
      stateListener?.(
        makeMainPayload(projectA, 4, {
          expandMainPane: false,
          dockSpaceFile: {
            filePath: previewTab.entry.path,
            projectId: projectA.id,
            projectRoot: projectA.path,
          },
        })
      );
    });
    expect(onDockSpaceFile).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: previewTab.entry.path }),
      null
    );
    expect(onExpandMainPane).not.toHaveBeenCalled();
    expect(onApplyRemote).not.toHaveBeenCalled();
    mainHook.unmount();

    // Detached hook tracks dockContext & recentSessions + cross-project confirm cancel/retry
    render(
      <>
        <ConfirmDialogHost />
        <FloatingToastViewport scope="right" />
      </>
    );

    const terminalTab: RightTabItem = { id: "terminal:t1", kind: "terminal", title: "zsh" };
    const detachedHook = renderHook(
      ({ tabs, activeTabId }: { tabs: RightTabItem[]; activeTabId: string }) =>
        useWorkbenchDockSync({
          windowId: "det-1",
          detached: true,
          projectId: projectA.id,
          projectRoot: projectA.path,
          projectName: projectA.name,
          activeSessionId: null,
          tabs,
          activeTabId,
          onApplyRemoteGroup: vi.fn(),
          onReorderTab: vi.fn(),
        }),
      { initialProps: { tabs: [previewTab] as RightTabItem[], activeTabId: previewTab.id } }
    );

    await waitFor(() => expect(detachedHook.result.current.recentSessions).toHaveLength(2));
    expect(detachedHook.result.current.dockContext).toEqual({
      mainNavTab: "space",
      mainProjectId: projectA.id,
      mainActiveSessionId: "sess-1",
      mainActiveSessionTitle: "API Review",
      originKind: "space",
      originSessionId: null,
      recentSessions: [
        { id: "sess-1", title: "API Review" },
        { id: "sess-2", title: "Release Notes" },
      ],
      activePreviewFilePath: previewTab.entry.path,
      isSinglePreviewTab: true,
    });

    detachedHook.rerender({ tabs: [terminalTab], activeTabId: terminalTab.id });

    // Cancel cross-project dock -> rolls back migrating terminal and returns false
    let dockPromise!: Promise<boolean>;
    act(() => {
      dockPromise = detachedHook.result.current.dockToMain({ dockMode: "chat_pane", targetSessionId: null });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await dockPromise).toBe(false);
    expect(isTerminalMigrating("terminal:t1")).toBe(false);
    expect(dockWindowSpy.mock.calls[0]?.[0]).toMatchObject({
      windowId: "det-1",
      dockMode: "chat_pane",
      targetSessionId: null,
    });

    // Confirm cross-project dock via tabStripProps.onDockToMain(options) -> retries with allowProjectSwitch
    act(() => {
      detachedHook.result.current.tabStripProps.onDockToMain?.({
        dockMode: "chat_pane",
        targetSessionId: "sess-2",
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: t("dr.wb.crossProjectDockConfirm") }));
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(3));
    expect(dockWindowSpy.mock.calls[2]?.[0]).toMatchObject({
      windowId: "det-1",
      dockMode: "chat_pane",
      targetSessionId: "sess-2",
      allowProjectSwitch: true,
    });
  });

  it("handles AppRightPaneHost targetSessionMode new_chat/session/current without losing scoped composer input or attachments", async () => {
    const forwardListeners = new Set<(payload: WorkbenchForwardToChatPayload) => void>();
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onForwardedToMainChat: (cb) => {
          forwardListeners.add(cb);
          return () => {
            forwardListeners.delete(cb);
          };
        },
      },
    }));

    const scopedInputs = new Map<string, string>();
    const scopedAttachments = new Map<string, PromptAttachment[]>();
    const setNavTabSpy = vi.fn((_tab: AppNavTab) => {});

    const emitForward = (payload: WorkbenchForwardToChatPayload) => {
      act(() => {
        for (const listener of forwardListeners) listener(payload);
      });
    };

    render(
      <ScopedComposerHost
        scopedInputs={scopedInputs}
        scopedAttachments={scopedAttachments}
        onNavTab={setNavTabSpy}
      />
    );
    expect(screen.getByTestId("active-scope-out").textContent).toBe("proj-a:sess-1");

    // 1. new_chat switches to null first and writes into [proj-a, null] without leaking to sess-1
    emitForward({
      sourceWindowId: "det-1",
      projectId: projectA.id,
      projectName: projectA.name,
      targetSessionMode: "new_chat",
      action: {
        type: "send_selection",
        text: "Fresh excerpt",
        filePath: `${projectA.path}/notes.md`,
        sourceLabel: "notes.md",
      },
    });
    await waitFor(() => expect(scopedInputs.get(JSON.stringify([projectA.id, null]))).toBe("Fresh excerpt"));
    expect(screen.getByTestId("active-scope-out").textContent).toBe("proj-a:draft");
    expect(scopedAttachments.get(JSON.stringify([projectA.id, null]))).toEqual([
      expect.objectContaining({ path: `${projectA.path}/notes.md`, name: "notes.md" }),
    ]);
    expect(scopedInputs.get(JSON.stringify([projectA.id, "sess-1"]))).toBeUndefined();

    // 2. session switches to sess-2 first and attaches into [proj-a, sess-2]
    emitForward({
      sourceWindowId: "det-1",
      projectId: projectA.id,
      projectName: projectA.name,
      targetSessionMode: "session",
      sessionId: "sess-2",
      action: {
        type: "attach_file",
        filePath: `${projectA.path}/spec.md`,
        name: "spec.md",
        prefillText: "Check section 2",
      },
    });
    await waitFor(() =>
      expect(scopedInputs.get(JSON.stringify([projectA.id, "sess-2"]))).toBe("Check section 2")
    );
    expect(screen.getByTestId("active-scope-out").textContent).toBe("proj-a:sess-2");
    expect(scopedAttachments.get(JSON.stringify([projectA.id, "sess-2"]))).toEqual([
      expect.objectContaining({ path: `${projectA.path}/spec.md`, name: "spec.md" }),
    ]);

    // 3. current appends immediately into sess-2
    emitForward({
      sourceWindowId: "det-1",
      projectId: projectA.id,
      projectName: projectA.name,
      targetSessionMode: "current",
      action: { type: "send_selection", text: "More context" },
    });
    await waitFor(() =>
      expect(scopedInputs.get(JSON.stringify([projectA.id, "sess-2"]))).toBe(
        "Check section 2\n\nMore context"
      )
    );

    // 4. Cross-project forward confirms with target session title, switches project & session, then writes
    emitForward({
      sourceWindowId: "det-2",
      projectId: projectB.id,
      projectName: projectB.name,
      targetSessionMode: "session",
      sessionId: "sess-b2",
      targetSessionTitle: "Beta Design",
      action: { type: "send_selection", text: "From Beta window" },
    });
    expect(await screen.findByText(/Beta Design/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t("dr.wb.crossProjectSwitchAndSend") }));
    await waitFor(() =>
      expect(scopedInputs.get(JSON.stringify([projectB.id, "sess-b2"]))).toBe("From Beta window")
    );
    expect(screen.getByTestId("active-scope-out").textContent).toBe("proj-b:sess-b2");
    expect(setNavTabSpy).toHaveBeenCalledWith("chat");
  });

  it("keeps Main on Space for dockSpaceFile, routes same/cross-project chat dock cleanly, and renders dynamic edge-dock labels", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const dropListeners = new Set<(state: WorkbenchDropTargetState) => void>();
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
        onDropTargetUpdated: (cb) => {
          dropListeners.add(cb);
          return () => {
            dropListeners.delete(cb);
          };
        },
      },
    }));

    const openSpaceFileSpy = vi.fn(async () => {});
    const openSpaceFileInProjectSpy = vi.fn(async () => {});
    const setNavTabSpy = vi.fn(async () => true);
    const selectProjectSpy = vi.fn(async () => true);
    const setShowRightPaneSpy = vi.fn();
    const setChatRightPaneOpenSpy = vi.fn();
    const setRightPaneOpenForScopeSpy = vi.fn();
    const setActiveSessionIdSpy = vi.fn();
    const rightTabsMap = new Map<string, { tabs: RightTabItem[]; activeTabId: string }>([
      [projectB.id, { tabs: [FILES_TAB], activeTabId: "files" }],
      [projectA.id, { tabs: [{ id: "changes", kind: "changes", title: "Changes" }], activeTabId: "changes" }],
    ]);

    const baseApp = buildMockApp({
      activeProjectId: projectB.id,
      activeProject: projectB,
      activeSession: {
        id: "sess-b",
        projectId: projectB.id,
        title: "Beta Sprint",
      } as AppState["activeSession"],
      activeSessionId: "sess-b",
      navTab: "space",
      rightTabsByProject: { current: rightTabsMap },
      setShowRightPane: setShowRightPaneSpy,
      setChatRightPaneOpen: setChatRightPaneOpenSpy,
      setRightPaneOpenForScope: setRightPaneOpenForScopeSpy,
      setActiveSessionId: setActiveSessionIdSpy,
      nav: {
        ...buildMockApp().nav,
        openSpaceFile: openSpaceFileSpy,
        openSpaceFileInProject: openSpaceFileInProjectSpy,
        setNavTab: setNavTabSpy,
        selectProject: selectProjectSpy,
      },
    });

    const emitDrop = (tabIds: string[]) =>
      act(() => {
        for (const listener of dropListeners) {
          listener({ targetWindowId: "main", mode: "edge", active: true, tabIds });
        }
      });

    const { rerender } = render(<AppRightPaneHost app={baseApp} />);

    // 1. Dynamic edge-dock labels on Space & Chat
    emitDrop([`preview:${projectB.path}/doc.md`]);
    expect(screen.getByTestId("workbench-edge-dock-preview").textContent).toContain(
      t("dr.wb.dragGhostDockSpace")
    );
    emitDrop(["terminal:t1"]);
    expect(screen.getByTestId("workbench-edge-dock-preview").textContent).toContain(
      t("dr.wb.dragGhostDockChat")
    );

    rerender(<AppRightPaneHost app={{ ...baseApp, navTab: "chat" }} />);
    expect(screen.getByTestId("workbench-edge-dock-preview").textContent).toContain(
      t("dr.wb.dragGhostDockTargetChat", { target: "Beta Sprint" })
    );
    rerender(
      <AppRightPaneHost app={{ ...baseApp, navTab: "chat", activeSession: null, activeSessionId: null }} />
    );
    expect(screen.getByTestId("workbench-edge-dock-preview").textContent).toContain(
      t("dr.wb.dragGhostDockTargetChat", { target: t("dr.wb.newChatLabel") })
    );

    // 2. dockSpaceFile same project stays in Space without switching to Chat
    const emitDock = (rev: number, extras: Partial<WorkbenchStateUpdatePayload>) =>
      act(() => stateListener?.(makeMainPayload(projectB, rev, extras)));
    rerender(<AppRightPaneHost app={baseApp} />);
    const lineLoc = { kind: "line" as const, line: 12, column: 1 };
    emitDock(10, {
      expandMainPane: false,
      dockSpaceFile: {
        filePath: `${projectB.path}/doc.md`,
        projectId: projectB.id,
        projectRoot: projectB.path,
        location: lineLoc,
      },
    });
    expect(openSpaceFileSpy).toHaveBeenCalledWith(`${projectB.path}/doc.md`, lineLoc);
    expect(setNavTabSpy).not.toHaveBeenCalled();
    expect(setShowRightPaneSpy).not.toHaveBeenCalled();

    // 3. Cross-project dockSpaceFile routes through openSpaceFileInProject
    emitDock(11, {
      expandMainPane: false,
      dockToProjectId: projectA.id,
      dockSpaceFile: {
        filePath: `${projectA.path}/spec.md`,
        projectId: projectA.id,
        projectRoot: projectA.path,
      },
    });
    expect(openSpaceFileInProjectSpy).toHaveBeenCalledWith(
      `${projectA.path}/spec.md`,
      projectA.id,
      undefined
    );
    expect(setNavTabSpy).not.toHaveBeenCalled();

    // 4. Same-project dockTargetSessionId: null switches to New Chat draft + opens draft right pane
    emitDock(12, { expandMainPane: true, dockTargetSessionId: null });
    expect(setActiveSessionIdSpy).toHaveBeenCalledWith(null);
    expect(setChatRightPaneOpenSpy).toHaveBeenCalledWith(true, null);
    expect(setNavTabSpy).toHaveBeenCalledWith("chat");

    // 5. Cross-project chat dock merges incomingTabs into proj-a WITHOUT touching proj-b's tabs
    const incomingAlphaTab: WorkbenchSerializedTab = makePreviewTab(projectA.path, "plan.md");
    emitDock(13, {
      expandMainPane: true,
      dockToProjectId: projectA.id,
      dockTargetSessionId: "sess-2",
      dockIncomingTabs: [incomingAlphaTab],
      dockActiveTabId: incomingAlphaTab.id,
    });
    await waitFor(() => expect(selectProjectSpy).toHaveBeenCalledWith(projectA.id));
    expect(rightTabsMap.get(projectB.id)?.tabs.map((tab) => tab.id)).toEqual(["files"]);
    expect(rightTabsMap.get(projectA.id)?.tabs.map((tab) => tab.id)).toEqual([
      "changes",
      incomingAlphaTab.id,
    ]);
    expect(rightTabsMap.get(projectA.id)?.activeTabId).toBe(incomingAlphaTab.id);
    expect(setRightPaneOpenForScopeSpy).toHaveBeenCalledWith("chat:session:sess-2", true);
    expect(baseApp.pendingJumpSessionIdRef.current).toBe("sess-2");
  });

  it("persists and reloads originKind & originSessionId in detached layout storage and merges tabs cleanly", () => {
    const layout: WorkbenchPersistedWindowLayout = {
      version: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      windows: [
        {
          windowId: "det-origin",
          projectId: projectA.id,
          projectRoot: projectA.path,
          projectName: projectA.name,
          activeSessionId: null,
          originKind: "space",
          originSessionId: null,
          bounds: { x: 80, y: 90, width: 760, height: 640 },
          tabs: [makePreviewTab(projectA.path, "memo.md")],
          activeTabId: `preview:${projectA.path}/memo.md`,
        },
        {
          windowId: "det-chat",
          projectId: projectA.id,
          projectRoot: projectA.path,
          projectName: projectA.name,
          activeSessionId: "sess-1",
          originKind: "chat",
          originSessionId: "sess-1",
          bounds: { x: 140, y: 120, width: 760, height: 640 },
          tabs: [FILES_TAB],
          activeTabId: "files",
        },
      ],
    };
    savePersistedDetachedWorkbenches(layout, 0);
    const loaded = loadPersistedDetachedWorkbenches();
    expect(loaded?.windows[0]).toMatchObject({ originKind: "space", originSessionId: null });
    expect(loaded?.windows[1]).toMatchObject({ originKind: "chat", originSessionId: "sess-1" });

    const merged = mergeIncomingWorkbenchTabs(
      { tabs: [FILES_TAB, { id: "changes", kind: "changes", title: "Changes" }], activeTabId: "files" },
      [
        {
          id: "browser:b1",
          kind: "browser",
          title: "Docs",
          initialUrl: "https://old.example",
          currentUrl: "https://new.example",
        },
        FILES_TAB,
      ],
      "browser:b1",
      1
    );
    expect(merged.tabs.map((tab) => tab.id)).toEqual(["browser:b1", "files", "changes"]);
    expect(merged.activeTabId).toBe("browser:b1");
    expect(merged.tabs[0]?.kind === "browser" && merged.tabs[0].initialUrl).toBe("https://new.example");
  });
});
