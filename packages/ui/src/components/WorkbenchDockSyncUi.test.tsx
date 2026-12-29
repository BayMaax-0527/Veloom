import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDropTargetState,
  WorkbenchForwardToChatPayload,
  WorkbenchPersistedWindowLayout,
  WorkbenchStateUpdatePayload,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRightPaneHost } from "../app/AppRightPaneHost.js";
import type { AppState } from "../app/UseAppState.js";
import {
  loadPersistedDetachedWorkbenches,
  savePersistedDetachedWorkbenches,
} from "../app/WorkspaceScenePersistence.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { DetachedWorkbenchWindow } from "./DetachedWorkbenchWindow.js";
import { captureSelectedTextAsTodo, captureSelectedTextToLoom } from "./markdown/MarkdownEditorHelpers.js";
import { dedupeTerminalReplayOverlap } from "./RightTerminalTab.js";
import { RightWorkbenchPane } from "./RightWorkbenchPane.js";
import { getDetachableTabIds, reorderWorkbenchTabs } from "./RightWorkbenchTabActions.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import {
  clearAllMigratingTerminals,
  consumeTerminalMigrating,
  isTerminalMigrating,
  markTerminalMigrating,
  prepareTabsForMigration,
  registerBrowserTabWebContentsId,
} from "./UseWorkbenchDockSync.js";

const mockXtermInstances: Array<{
  write: ReturnType<typeof vi.fn>;
  writeln: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}> = [];

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = { active: { length: 0, getLine: () => undefined } };
    write = vi.fn();
    writeln = vi.fn();
    clear = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    getSelection = vi.fn(() => "");
    loadAddon = vi.fn();
    open = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    constructor() {
      mockXtermInstances.push(this);
    }
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));

describe("WorkbenchDockSync, DetachedWorkbenchWindow, and RightTerminalTab migration", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("en-US");
    mockXtermInstances.length = 0;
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

  it("reorders visible tabs while keeping hidden session-scoped tabs stable", () => {
    const tabs: RightTabItem[] = [
      { id: "files", kind: "files", title: "Files" },
      {
        id: "sidechat:s-other",
        kind: "sidechat",
        sidechatId: "s-other",
        sessionId: "sess-b",
        title: "Other",
      },
      { id: "changes", kind: "changes", title: "Changes" },
      { id: "terminal:t1", kind: "terminal", title: "zsh" },
    ];
    const reordered = reorderWorkbenchTabs(tabs, 2, 0, "sess-a");
    expect(reordered.map((t) => t.id)).toEqual(["terminal:t1", "sidechat:s-other", "files", "changes"]);
    expect(getDetachableTabIds([{ id: "guide:1", kind: "guide", title: "New" }, ...tabs])).toEqual([
      "files",
      "sidechat:s-other",
      "changes",
      "terminal:t1",
    ]);
  });

  it("preserves migrating terminal PTY without kill and replays buffered output on attach", async () => {
    const createSpy = vi.fn(async () => ({ id: "pty-fresh", shell: "zsh", cwd: "/proj" }));
    const attachSpy = vi.fn(async (id: string) => ({
      ok: true,
      id,
      bufferedOutput: "replayed-history\r\n",
      alive: true,
      shell: "zsh",
    }));
    const killSpy = vi.fn(async () => ({ ok: true }));

    ({ restore: restoreClient } = installMockVeloomClient({
      terminal: {
        create: createSpy,
        attach: attachSpy,
        kill: killSpy,
        resize: vi.fn(async () => ({ ok: true })),
        write: vi.fn(async () => ({ ok: true })),
        onEvent: () => () => {},
      },
    }));

    const { RightTerminalTab } = await import("./RightTerminalTab.js");
    const onPtyChange = vi.fn();
    const { unmount } = render(
      <RightTerminalTab
        tabId="terminal:t1"
        ptySessionId="pty-existing"
        onPtySessionIdChange={onPtyChange}
        projectRoot="/proj"
        projectName="Proj"
        active
      />
    );

    await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("pty-existing"));
    expect(createSpy).not.toHaveBeenCalled();
    expect(onPtyChange).toHaveBeenCalledWith("pty-existing");
    expect(mockXtermInstances[0]?.write).toHaveBeenCalledWith("replayed-history\r\n");

    markTerminalMigrating("terminal:t1");
    expect(isTerminalMigrating("terminal:t1")).toBe(true);
    unmount();
    expect(killSpy).not.toHaveBeenCalled();
    expect(consumeTerminalMigrating("terminal:t1")).toBe(false);
  });

  it("kills non-migrating terminal PTY on normal tab close", async () => {
    const createSpy = vi.fn(async () => ({ id: "pty-owned", shell: "bash", cwd: "/proj" }));
    const killSpy = vi.fn(async () => ({ ok: true }));
    ({ restore: restoreClient } = installMockVeloomClient({
      terminal: {
        create: createSpy,
        kill: killSpy,
        resize: vi.fn(async () => ({ ok: true })),
        write: vi.fn(async () => ({ ok: true })),
        onEvent: () => () => {},
      },
    }));

    const { RightTerminalTab } = await import("./RightTerminalTab.js");
    const { unmount } = render(<RightTerminalTab tabId="terminal:t2" projectRoot="/proj" active />);

    await waitFor(() => expect(createSpy).toHaveBeenCalled());
    unmount();
    expect(killSpy).toHaveBeenCalledWith("pty-owned");
  });

  it("prompts confirmation before migrating a dirty manual-save Office/PDF preview tab", async () => {
    ({ restore: restoreClient } = installMockVeloomClient());
    const unregister = registerAutoSaveFlush(async () => false, "workbench:/proj/report.docx");
    const tab: RightTabItem = {
      id: "preview:/proj/report.docx",
      kind: "preview",
      title: "report.docx",
      entry: {
        name: "report.docx",
        path: "/proj/report.docx",
        relativePath: "report.docx",
        isDirectory: false,
        size: 100,
        ext: ".docx",
      },
      initialMode: "preview",
      dirty: true,
    };

    try {
      render(<ConfirmDialogHost />);
      const pending = prepareTabsForMigration([tab], [tab.id]);
      const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
      fireEvent.click(cancelBtn);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.cancelled).toBe(true);

      const pendingConfirm = prepareTabsForMigration([tab], [tab.id]);
      const discardBtn = await screen.findByRole("button", { name: "Discard & Move" });
      fireEvent.click(discardBtn);
      const confirmed = await pendingConfirm;
      expect(confirmed.ok).toBe(true);
      expect(confirmed.transferSnapshots[tab.id]).toEqual({
        kind: "office",
        filePath: "/proj/report.docx",
      });
    } finally {
      unregister();
    }
  });

  it("guards active BrowserBridge CDP control before migrating a browser tab", async () => {
    const cancelSpy = vi.fn(async () => ({
      phase: "idle" as const,
      sessionId: null,
      tabWebContentsId: null,
      url: "",
      title: "",
      activeAction: null,
      reason: null,
      lastDownloadRelativePath: null,
      updatedAt: 0,
    }));
    ({ restore: restoreClient } = installMockVeloomClient({
      browserBridge: {
        getState: async () => ({
          phase: "controlling",
          sessionId: "sess-1",
          tabWebContentsId: null,
          url: "https://example.com",
          title: "Example",
          activeAction: "click",
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 1,
        }),
        cancel: cancelSpy,
      },
    }));

    const browserTab: RightTabItem = {
      id: "browser:b1",
      kind: "browser",
      title: "Example",
      initialUrl: "https://example.com",
      currentUrl: "https://example.com",
    };

    render(<ConfirmDialogHost />);
    const abortRun = prepareTabsForMigration([browserTab], [browserTab.id]);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect((await abortRun).ok).toBe(false);
    expect(cancelSpy).not.toHaveBeenCalled();

    const confirmRun = prepareTabsForMigration([browserTab], [browserTab.id]);
    fireEvent.click(await screen.findByRole("button", { name: "Stop AI & Move" }));
    expect((await confirmRun).ok).toBe(true);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("hydrates DetachedWorkbenchWindow preferences, project badge, and dock-to-main action", async () => {
    const dockWindowSpy = vi.fn(async () => ({ ok: true, mergedTabIds: ["files"] }));
    const statePayload: WorkbenchStateUpdatePayload = {
      windowId: "det-alpha",
      group: {
        windowId: "det-alpha",
        projectId: "proj-1",
        projectRoot: "/proj/alpha",
        projectName: "Alpha",
        activeSessionId: "sess-1",
        tabs: [{ id: "files", kind: "files", title: "Files" }],
        activeTabId: "files",
        revision: 1,
      },
      windows: [
        {
          windowId: "main",
          projectId: "proj-1",
          projectName: "Alpha",
          title: "Main",
          tabCount: 0,
          activeTabId: "",
        },
      ],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "init",
    };

    ({ restore: restoreClient } = installMockVeloomClient({
      settings: {
        getPreferences: async () => ({
          theme: "dark",
          contentFontSize: 15,
          codeFontSize: 13,
          enterKeyMode: "enter",
          defaultProviderId: null,
          defaultModelId: null,
          defaultThoughtLevel: null,
          cliOverrides: {},
          hiddenCliProviders: [],
          cliInstallDir: null,
          closeBehavior: "tray",
          openAtLogin: false,
          notifications: {
            chatCompletedInBackground: true,
            scheduleCompleted: true,
            permissionNeededInBackground: true,
          },
          locale: "en-US",
        }),
      },
      workbench: {
        getState: async () => statePayload,
        dockWindow: dockWindowSpy,
      },
    }));

    const { container } = render(<DetachedWorkbenchWindow windowId="det-alpha" />);

    await waitFor(() => {
      expect(screen.getByTestId("detached-project-badge").textContent).toContain("Alpha");
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    // Unified single-row detached header: zero extra <header> row; tabs, drag handle, badge & dock button all share one strip
    expect(container.querySelector("header")).toBeNull();
    const strip = screen.getByTestId("workbench-tab-strip");
    expect(strip.getAttribute("data-detached")).toBe("true");
    expect(["darwin", "other"]).toContain(strip.getAttribute("data-platform"));
    const dragHandle = screen.getByTestId("detached-window-drag-handle");
    const dockBtn = screen.getByTestId("detached-dock-to-main-btn");
    expect(strip.contains(screen.getByRole("tablist"))).toBe(true);
    expect(strip.contains(dragHandle)).toBe(true);
    expect(strip.contains(screen.getByTestId("detached-project-badge"))).toBe(true);
    expect(strip.contains(dockBtn)).toBe(true);
    expect(screen.queryByTestId("workbench-dock-main-btn")).toBeNull();

    fireEvent.pointerDown(dockBtn, { button: 0, isPrimary: true, pointerId: 9, clientX: 500, clientY: 16 });
    fireEvent.click(dockBtn);
    await waitFor(() => {
      expect(dockWindowSpy).toHaveBeenCalledWith(expect.objectContaining({ windowId: "det-alpha" }));
    });
    expect(dragHandle.getAttribute("data-dragging")).toBeNull();
  });

  it("wires RightWorkbenchPane to RightWorkbenchTabStrip popout button and detached drag handle", async () => {
    const detachTabsSpy = vi.fn(async () => ({ ok: true, windowId: "det-2" as const }));
    const dragStartSpy = vi.fn(async () => ({ ok: true, dragId: "d-1", dropTarget: null }));
    const dragEndSpy = vi.fn(async () => ({ ok: true, action: "moved" as const }));
    const statePayload: WorkbenchStateUpdatePayload = {
      windowId: "det-drag",
      group: {
        windowId: "det-drag",
        projectId: "proj-1",
        projectRoot: "/proj/alpha",
        projectName: "Alpha",
        activeSessionId: "sess-1",
        tabs: [{ id: "files", kind: "files", title: "Files" }],
        activeTabId: "files",
        revision: 1,
      },
      windows: [],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "init",
    };

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async (id = "main") =>
          id === "det-drag" ? statePayload : { ...statePayload, windowId: "main" },
        detachTabs: detachTabsSpy,
        dragStart: dragStartSpy,
        dragEnd: dragEndSpy,
      },
    }));

    const { unmount } = render(
      <RightWorkbenchPane
        initialState={{ tabs: [{ id: "files", kind: "files", title: "Files" }], activeTabId: "files" }}
        onTabsChange={vi.fn()}
        visible
        projectId="proj-1"
        projectRoot="/proj/alpha"
        projectName="Alpha"
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
        drafts={[]}
        onRefreshDrafts={vi.fn(async () => {})}
        onAskAiForSelection={vi.fn()}
      />
    );

    const popoutBtn = screen.getByTestId("workbench-popout-pane-btn");
    fireEvent.click(popoutBtn);
    await waitFor(() => {
      expect(detachTabsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceWindowId: "main", tabIds: ["files"] })
      );
    });
    unmount();

    render(<DetachedWorkbenchWindow windowId="det-drag" />);
    await waitFor(() => expect(screen.getByTestId("detached-project-badge").textContent).toContain("Alpha"));
    const handle = screen.getByTestId("detached-window-drag-handle");
    fireEvent.pointerDown(handle, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientX: 20,
      clientY: 10,
      screenX: 200,
      screenY: 100,
    });
    fireEvent.pointerMove(window, {
      pointerId: 1,
      clientX: 60,
      clientY: 30,
      screenX: 240,
      screenY: 120,
    });
    await waitFor(() => {
      expect(dragStartSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceWindowId: "det-drag", mode: "window", tabIds: ["files"] })
      );
    });
    fireEvent.pointerUp(window, {
      pointerId: 1,
      clientX: 60,
      clientY: 30,
      screenX: 240,
      screenY: 120,
    });
    await waitFor(() => {
      expect(dragEndSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceWindowId: "det-drag", cancelled: false })
      );
    });
  });

  it("renders 56px edge dock preview when collapsed and requires cross-project confirmation on forward", async () => {
    const dropListeners = new Set<(state: WorkbenchDropTargetState) => void>();
    const forwardListeners = new Set<(payload: WorkbenchForwardToChatPayload) => void>();

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onDropTargetUpdated: (cb) => {
          dropListeners.add(cb);
          return () => {
            dropListeners.delete(cb);
          };
        },
        onForwardedToMainChat: (cb) => {
          forwardListeners.add(cb);
          return () => {
            forwardListeners.delete(cb);
          };
        },
      },
    }));

    const selectProjectSpy = vi.fn(async () => true);
    const setInputSpy = vi.fn();
    const setAttachmentsSpy = vi.fn();
    const setNavTabSpy = vi.fn(async () => true);

    const mockApp = {
      activeProjectId: "proj-b",
      activeProject: { id: "proj-b", name: "Beta", path: "/proj/beta" },
      projects: [
        { id: "proj-a", name: "Alpha", path: "/proj/alpha" },
        { id: "proj-b", name: "Beta", path: "/proj/beta" },
      ],
      activeSessionId: "sess-b",
      activeSessionRef: { current: "sess-b" },
      pendingJumpSessionIdRef: { current: null },
      navTab: "chat",
      rightTabsByProject: { current: new Map() },
      saveRightTabs: vi.fn(),
      applyRemoteMainGroup: vi.fn(),
      nav: {
        rightbarVisible: false,
        rightbarFullscreen: false,
        rightFullscreen: false,
        displayedProjectId: { current: "proj-b" },
        setRightFullscreen: vi.fn(),
        setNavTab: setNavTabSpy,
        selectProject: selectProjectSpy,
        moveToChat: vi.fn(async () => true),
        openSpaceFile: vi.fn(),
      },
      prefs: { preferences: { loomiAppearance: undefined } },
      loom: { loom2RefreshSignal: 0, loomEnabled: true },
      stream: { fileChangedSignal: null },
      actions: { handleRunInlineAiRewrite: vi.fn(), handleOpenInlineAiReply: vi.fn() },
      agent: { selection: null, focus: vi.fn(), setError: vi.fn() },
      agentWorkflow: { workflow: null, lastResolvedPlanReview: null, resolvePlanReview: vi.fn() },
      agentPowerTools: {
        sidechats: [],
        sendSidechatMessage: vi.fn(),
        stopSidechat: vi.fn(),
        closeSidechat: vi.fn(),
      },
      agentCollab: { subagents: [], interruptSubagent: vi.fn(), sendSubagentMessage: vi.fn() },
      requestedFilePath: null,
      setRequestedFilePath: vi.fn(),
      requestedFileLine: null,
      setRequestedFileLine: vi.fn(),
      requestedFileLocation: null,
      setRequestedFileLocation: vi.fn(),
      requestedWebUrl: null,
      consumeRequestedWebUrl: vi.fn(),
      requestedArtifact: null,
      setRequestedArtifact: vi.fn(),
      requestedPlanReview: null,
      setRequestedPlanReview: vi.fn(),
      requestedSidechat: null,
      setRequestedSidechat: vi.fn(),
      requestedSubagent: null,
      setRequestedSubagent: vi.fn(),
      setShowRightPane: vi.fn(),
      thisProjectDrafts: [],
      refreshDrafts: vi.fn(async () => {}),
      inlineAiStatusByFile: {},
      setAttachments: setAttachmentsSpy,
      setInput: setInputSpy,
      insertChatPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleStartSidechat: vi.fn(),
      openPaletteWith: vi.fn(),
    } as unknown as AppState;

    render(
      <>
        <AppRightPaneHost app={mockApp} />
        <ConfirmDialogHost />
      </>
    );

    expect(screen.queryByTestId("workbench-edge-dock-preview")).toBeNull();
    act(() => {
      for (const listener of dropListeners) {
        listener({ targetWindowId: "main", mode: "edge", active: true });
      }
    });
    expect(screen.getByTestId("workbench-edge-dock-preview")).toBeTruthy();

    // Cross-project forward MUST prompt and NEVER silently leak into Project B
    act(() => {
      for (const listener of forwardListeners) {
        listener({
          sourceWindowId: "det-1",
          projectId: "proj-a",
          projectName: "Alpha",
          action: { type: "send_selection", text: "secret from Alpha" },
        });
      }
    });

    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    expect(selectProjectSpy).not.toHaveBeenCalled();
    expect(setInputSpy).not.toHaveBeenCalled();

    // Confirming switches to Project A first
    act(() => {
      for (const listener of forwardListeners) {
        listener({
          sourceWindowId: "det-1",
          projectId: "proj-a",
          projectName: "Alpha",
          action: { type: "send_selection", text: "from Alpha" },
        });
      }
    });
    const switchBtn = await screen.findByRole("button", { name: "Switch Project & Insert" });
    fireEvent.click(switchBtn);
    await waitFor(() => expect(selectProjectSpy).toHaveBeenCalledWith("proj-a"));
    // Must not insert into Project B before activeProjectId switches
    expect(setInputSpy).not.toHaveBeenCalled();
  });

  it("persists and restores detached workbench layouts while stripping ephemeral PTY ids", () => {
    const layout: WorkbenchPersistedWindowLayout = {
      version: 1,
      updatedAt: "2026-12-29T00:00:00.000Z",
      windows: [
        {
          windowId: "det-1",
          projectId: "proj-1",
          projectRoot: "/proj/one",
          projectName: "One",
          activeSessionId: "sess-1",
          bounds: { x: 100, y: 120, width: 760, height: 640 },
          tabs: [{ id: "terminal:t1", kind: "terminal", title: "zsh", ptySessionId: "pty-old" }],
          activeTabId: "terminal:t1",
        },
      ],
    };
    savePersistedDetachedWorkbenches(layout, 0);
    const loaded = loadPersistedDetachedWorkbenches();
    expect(loaded).not.toBeNull();
    expect(loaded?.windows).toHaveLength(1);
    expect(loaded?.windows[0]?.tabs[0]).toEqual({ id: "terminal:t1", kind: "terminal", title: "zsh" });

    savePersistedDetachedWorkbenches(null, 0);
    expect(loadPersistedDetachedWorkbenches()).toBeNull();
  });

  it("safely guards loom2 and quickInbox capture helpers when omitted in detached preload", async () => {
    const prev = (window as { veloom?: unknown }).veloom;
    Object.defineProperty(window, "veloom", {
      configurable: true,
      writable: true,
      value: {},
    });
    try {
      await expect(captureSelectedTextAsTodo("Follow up", "Notes.md")).resolves.toBeUndefined();
      await expect(captureSelectedTextToLoom("Key insight", "Notes.md")).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(window, "veloom", {
        configurable: true,
        writable: true,
        value: prev,
      });
    }
  });

  it("P0 #2 & P1 #6: detached window syncs local tab changes without echo and ignores main sync broadcasts", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const syncSpy = vi.fn(async (snapshot) => ({
      windowId: "det-sync" as const,
      group: { windowId: "det-sync" as const, ...snapshot, revision: 2 },
      windows: [],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "sync" as const,
    }));

    const initialPayload: WorkbenchStateUpdatePayload = {
      windowId: "det-sync",
      group: {
        windowId: "det-sync",
        projectId: "proj-1",
        projectRoot: "/proj/alpha",
        projectName: "Alpha",
        activeSessionId: "sess-1",
        tabs: [{ id: "files", kind: "files", title: "Files" }],
        activeTabId: "files",
        revision: 1,
      },
      windows: [],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "init",
    };

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async () => initialPayload,
        syncMainGroup: syncSpy,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    render(<DetachedWorkbenchWindow windowId="det-sync" />);
    await waitFor(() => expect(screen.getByTestId("detached-project-badge").textContent).toContain("Alpha"));
    // Zero redundant echo sync right after applying initial remote group
    expect(syncSpy).not.toHaveBeenCalled();

    // Open a new guide tab locally inside the detached window -> must sync back to Hub
    fireEvent.click(screen.getByRole("button", { name: /New Tab/i }));
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    expect(syncSpy.mock.calls[0]?.[0].tabs).toHaveLength(2);

    // A stale "sync" broadcast from Hub (e.g. triggered by main window) must NOT wipe local detached tabs
    act(() => {
      stateListener?.({
        ...initialPayload,
        group: { ...initialPayload.group, revision: 3 },
        reason: "sync",
      });
    });
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("P1 #5, #7 & P2 #9, #10: window drag skips destructive prompts, BrowserBridge scopes by webContentsId, terminal dedupes replay, self-strip hides drop bar", async () => {
    const cancelSpy = vi.fn(async () => ({
      phase: "idle" as const,
      sessionId: null,
      tabWebContentsId: null,
      url: "",
      title: "",
      activeAction: null,
      reason: null,
      lastDownloadRelativePath: null,
      updatedAt: 0,
    }));
    const dragStartSpy = vi.fn(async (_req: { label?: string }) => ({
      ok: true,
      dragId: "w-1",
      dropTarget: null,
    }));
    const dragEndSpy = vi.fn(async (_req: unknown) => ({ ok: true, action: "moved" as const }));
    const longProjectName = "P".repeat(310);

    ({ restore: restoreClient } = installMockVeloomClient({
      browserBridge: {
        getState: async () => ({
          phase: "controlling",
          sessionId: "sess-1",
          tabWebContentsId: 42,
          url: "https://example.com",
          title: "Controlled",
          activeAction: "click",
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 1,
        }),
        cancel: cancelSpy,
      },
      workbench: {
        getState: async () => ({
          windowId: "det-move",
          group: {
            windowId: "det-move",
            projectId: "proj-1",
            projectRoot: "/proj/alpha",
            projectName: longProjectName,
            activeSessionId: "sess-1",
            tabs: [
              {
                id: "browser:b-other",
                kind: "browser",
                title: "Other",
                initialUrl: "https://other.test",
                currentUrl: "https://other.test",
              },
            ],
            activeTabId: "browser:b-other",
            revision: 1,
          },
          windows: [],
          dropTarget: null,
          maxDetachedWindows: 4,
          reason: "init",
        }),
        dragStart: dragStartSpy,
        dragEnd: dragEndSpy,
      },
    }));

    // 1. BrowserBridge active guard ignores unrelated browser tab with different webContentsId (99 !== 42)
    const unregOther = registerBrowserTabWebContentsId("browser:b-other", 99);
    const otherTab: RightTabItem = {
      id: "browser:b-other",
      kind: "browser",
      title: "Other",
      initialUrl: "https://other.test",
      currentUrl: "https://other.test",
    };
    try {
      const prep = await prepareTabsForMigration([otherTab], [otherTab.id]);
      expect(prep.ok).toBe(true);
      expect(cancelSpy).not.toHaveBeenCalled();
    } finally {
      unregOther();
    }

    // 2. Plain detached window drag does NOT open BrowserBridge modal, slices label <= 256, and passes transferSnapshots to dragEnd
    render(<DetachedWorkbenchWindow windowId="det-move" />);
    await waitFor(() => expect(screen.getByTestId("detached-window-drag-handle")).toBeTruthy());
    const handle = screen.getByTestId("detached-window-drag-handle");
    fireEvent.pointerDown(handle, {
      pointerId: 7,
      button: 0,
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      screenX: 100,
      screenY: 100,
    });
    fireEvent.pointerMove(window, {
      pointerId: 7,
      clientX: 40,
      clientY: 20,
      screenX: 130,
      screenY: 110,
    });
    await waitFor(() => expect(dragStartSpy).toHaveBeenCalled());
    const startedCall = dragStartSpy.mock.calls[0]?.[0] as { label?: string } | undefined;
    expect(startedCall?.label).toBeTruthy();
    expect((startedCall?.label ?? "").length).toBeLessThanOrEqual(256);
    expect(cancelSpy).not.toHaveBeenCalled();

    fireEvent.pointerUp(window, { pointerId: 7, clientX: 40, clientY: 20, screenX: 130, screenY: 110 });
    await waitFor(() => expect(dragEndSpy).toHaveBeenCalled());
    expect(dragEndSpy.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        sourceWindowId: "det-move",
        cancelled: false,
        transferSnapshots: expect.objectContaining({
          "browser:b-other": expect.objectContaining({ kind: "browser", currentUrl: "https://other.test/" }),
        }),
      })
    );

    // 3. Terminal replay dedupe trims overlapping tail without losing new output
    expect(dedupeTerminalReplayOverlap("line1\r\nhello world", "hello world\r\nline2")).toBe("\r\nline2");
    expect(dedupeTerminalReplayOverlap("abc", "def")).toBe("def");

    // 4. Self-strip remote drop target must not render a misleading drop indicator
    cleanup();
    render(
      <RightWorkbenchTabStrip
        windowId="main"
        tabs={[{ id: "files", kind: "files", title: "Files" }]}
        activeTabId="files"
        visible
        fullscreen={false}
        dropTarget={{
          targetWindowId: "main",
          sourceWindowId: "main",
          mode: "tabstrip",
          insertIndex: 0,
          active: true,
        }}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
      />
    );
    expect(screen.queryByTestId("workbench-drop-indicator")).toBeNull();
  });
});
