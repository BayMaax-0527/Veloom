import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDragEndResult,
  WorkbenchStateUpdatePayload,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { DetachedWorkbenchWindow } from "./DetachedWorkbenchWindow.js";
import { FloatingToastViewport, ToastScopeProvider } from "./FloatingToast.js";
import { RightWorkbenchPane } from "./RightWorkbenchPane.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import {
  clearAllMigratingTerminals,
  isTerminalMigrating,
  markTerminalMigrating,
  registerBrowserTabWebContentsId,
} from "./UseWorkbenchDockSync.js";

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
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
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("Workbench single-row detached header & auditor #249 fixes", () => {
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
    vi.restoreAllMocks();
  });

  it("Fix #1a & #1b: detached window edge-dock drop flushes/guards dirty Office tab and surfaces dragEnd error toast", async () => {
    const dragStartSpy = vi.fn(async () => ({
      ok: true,
      dragId: "d-dock",
      dropTarget: { targetWindowId: "main" as const, mode: "edge" as const, active: true },
    }));
    const dragMoveSpy = vi.fn(async () => ({
      ok: true,
      dropTarget: { targetWindowId: "main" as const, mode: "edge" as const, active: true },
    }));
    const dragEndSpy = vi.fn(
      async (): Promise<WorkbenchDragEndResult> => ({
        ok: false,
        action: "noop",
        errorCode: "max_windows_reached",
        error: "limit reached",
      })
    );
    const unregisterFlush = registerAutoSaveFlush(async () => false, "workbench:/proj/alpha/report.docx");

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async () => ({
          windowId: "det-dirty",
          group: {
            windowId: "det-dirty",
            projectId: "proj-1",
            projectRoot: "/proj/alpha",
            projectName: "Alpha",
            activeSessionId: "sess-1",
            tabs: [
              {
                id: "preview:/proj/alpha/report.docx",
                kind: "preview",
                title: "report.docx",
                entry: {
                  name: "report.docx",
                  path: "/proj/alpha/report.docx",
                  relativePath: "report.docx",
                  isDirectory: false,
                  size: 120,
                  ext: ".docx",
                },
                initialMode: "preview",
                dirty: true,
              },
            ],
            activeTabId: "preview:/proj/alpha/report.docx",
            revision: 1,
          },
          windows: [],
          dropTarget: null,
          maxDetachedWindows: 4,
          reason: "init",
        }),
        dragStart: dragStartSpy,
        dragMove: dragMoveSpy,
        dragEnd: dragEndSpy,
      },
    }));

    try {
      render(<DetachedWorkbenchWindow windowId="det-dirty" />);
      await waitFor(() =>
        expect(screen.getByTestId("detached-project-badge").textContent).toContain("Alpha")
      );
      const handle = screen.getByTestId("detached-window-drag-handle");

      // 1) Drag to edge & release -> user cancels dirty confirmation -> dragEnd({ cancelled: true })
      fireEvent.pointerDown(handle, {
        pointerId: 1,
        button: 0,
        isPrimary: true,
        clientX: 20,
        clientY: 16,
        screenX: 200,
        screenY: 100,
      });
      fireEvent.pointerMove(window, {
        pointerId: 1,
        clientX: 80,
        clientY: 40,
        screenX: 260,
        screenY: 124,
      });
      await waitFor(() => expect(dragStartSpy).toHaveBeenCalledTimes(1));
      fireEvent.pointerUp(window, {
        pointerId: 1,
        clientX: 80,
        clientY: 40,
        screenX: 260,
        screenY: 124,
      });

      const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
      fireEvent.click(cancelBtn);
      await waitFor(() =>
        expect(dragEndSpy).toHaveBeenCalledWith(
          expect.objectContaining({ sourceWindowId: "det-dirty", cancelled: true })
        )
      );

      // 2) Drag to edge & confirm -> passes frozen drop cursorScreenPoint & surfaces toast when dragEnd returns !ok
      dragEndSpy.mockClear();
      fireEvent.pointerDown(handle, {
        pointerId: 2,
        button: 0,
        isPrimary: true,
        clientX: 20,
        clientY: 16,
        screenX: 200,
        screenY: 100,
      });
      fireEvent.pointerMove(window, {
        pointerId: 2,
        clientX: 90,
        clientY: 45,
        screenX: 310,
        screenY: 155,
      });
      await waitFor(() => expect(dragStartSpy).toHaveBeenCalledTimes(2));
      fireEvent.pointerUp(window, {
        pointerId: 2,
        clientX: 90,
        clientY: 45,
        screenX: 310,
        screenY: 155,
      });

      const discardBtn = await screen.findByRole("button", { name: "Discard & Move" });
      fireEvent.click(discardBtn);
      await waitFor(() =>
        expect(dragEndSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceWindowId: "det-dirty",
            cancelled: false,
            cursorScreenPoint: { x: 310, y: 155 },
          })
        )
      );
      await waitFor(() => {
        expect(screen.getByText(/at most 4 detached workbench windows/i)).toBeTruthy();
      });
    } finally {
      unregisterFlush();
    }
  });

  it("Fix #2: BrowserBridge tear-off confirms on drop after pointerup and preserves cursorScreenPoint without aborting", async () => {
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
    const dragStartSpy = vi.fn(async () => ({ ok: true, dragId: "d-br", dropTarget: null }));
    const dragEndSpy = vi.fn(async (): Promise<WorkbenchDragEndResult> => ({ ok: true, action: "detached" }));

    ({ restore: restoreClient } = installMockVeloomClient({
      browserBridge: {
        getState: async () => ({
          phase: "controlling",
          sessionId: "sess-1",
          tabWebContentsId: 42,
          url: "https://example.com",
          title: "Example",
          activeAction: "click",
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 1,
        }),
        cancel: cancelSpy,
      },
      workbench: {
        dragStart: dragStartSpy,
        dragEnd: dragEndSpy,
      },
    }));

    const unregWc = registerBrowserTabWebContentsId("browser:b1", 42);
    try {
      const { container } = render(
        <ToastScopeProvider scope="right">
          <RightWorkbenchPane
            initialState={{
              tabs: [
                {
                  id: "browser:b1",
                  kind: "browser",
                  title: "Example",
                  initialUrl: "https://example.com",
                  currentUrl: "https://example.com",
                },
                { id: "terminal:t-noop", kind: "terminal", title: "zsh" },
              ],
              activeTabId: "browser:b1",
            }}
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
          <FloatingToastViewport scope="right" />
          <ConfirmDialogHost />
        </ToastScopeProvider>
      );

      const browserSlot = container.querySelector<HTMLElement>('.rp-tab-slot[data-tab-id="browser:b1"]')!;
      fireEvent.pointerDown(browserSlot, {
        pointerId: 5,
        button: 0,
        isPrimary: true,
        clientX: 40,
        clientY: 16,
        screenX: 440,
        screenY: 116,
      });
      await act(async () => {
        fireEvent.pointerMove(browserSlot, {
          pointerId: 5,
          clientX: 45,
          clientY: 70,
          screenX: 445,
          screenY: 170,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Drag starts smoothly without modal blocking mid-drag
      expect(dragStartSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sourceWindowId: "main", mode: "tab", tabIds: ["browser:b1"] })
      );
      expect(screen.queryByRole("button", { name: "Stop AI & Move" })).toBeNull();

      // Release pointer at drop location -> modal appears while pointer is free
      fireEvent.pointerUp(browserSlot, {
        pointerId: 5,
        clientX: 120,
        clientY: 220,
        screenX: 720,
        screenY: 320,
      });
      const stopBtn = await screen.findByRole("button", { name: "Stop AI & Move" });
      fireEvent.click(stopBtn);

      await waitFor(() => {
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(dragEndSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceWindowId: "main",
            cancelled: false,
            cursorScreenPoint: { x: 720, y: 320 },
          })
        );
      });

      // Deterministic rollback of migrating terminal flag when dragEnd returns noop
      dragEndSpy.mockResolvedValueOnce({ ok: true, action: "noop" });
      const termSlot = container.querySelector<HTMLElement>('.rp-tab-slot[data-tab-id="terminal:t-noop"]')!;
      fireEvent.pointerDown(termSlot, {
        pointerId: 6,
        button: 0,
        isPrimary: true,
        clientX: 120,
        clientY: 16,
      });
      await act(async () => {
        fireEvent.pointerMove(termSlot, { pointerId: 6, clientX: 120, clientY: 72 });
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.pointerUp(termSlot, { pointerId: 6, clientX: 120, clientY: 72 });
      await waitFor(() => expect(dragEndSpy).toHaveBeenCalledTimes(2));
      expect(isTerminalMigrating("terminal:t-noop")).toBe(false);
    } finally {
      unregWc();
    }
  });

  it("Fix #3: Main RightWorkbenchPane keeps docked tabs received while on Loom/Todo without overwriting Hub on return", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const syncSpy = vi.fn(async () => ({
      windowId: "main" as const,
      group: {
        windowId: "main" as const,
        projectId: "proj-1",
        projectRoot: "/proj/alpha",
        projectName: "Alpha",
        activeSessionId: "sess-1",
        tabs: [],
        activeTabId: "",
        revision: 1,
      },
      windows: [],
      dropTarget: null,
      maxDetachedWindows: 4,
      reason: "sync" as const,
    }));
    const onExpandFromHub = vi.fn();

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        syncMainGroup: syncSpy,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    const fakeLoomiAgent = { agent: {} as AgentController, refreshSignal: 0, loomiName: "Loomi" };
    const { rerender } = render(
      <RightWorkbenchPane
        windowId="main"
        loomiAgent={fakeLoomiAgent}
        initialState={{ tabs: [{ id: "guide:1", kind: "guide", title: "New" }], activeTabId: "guide:1" }}
        onTabsChange={vi.fn()}
        onExpandFromHub={onExpandFromHub}
        visible={false}
        projectId="proj-1"
        activeSessionId="sess-1"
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

    expect(stateListener).not.toBeNull();
    // Detached window docks while Main is on Loom/Todo
    act(() => {
      stateListener?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: "proj-1",
          projectRoot: "/proj/alpha",
          projectName: "Alpha",
          activeSessionId: "sess-1",
          tabs: [{ id: "files", kind: "files", title: "Files" }],
          activeTabId: "files",
          revision: 5,
        },
        windows: [],
        dropTarget: null,
        maxDetachedWindows: 4,
        reason: "dock",
        expandMainPane: true,
      });
    });

    expect(onExpandFromHub).toHaveBeenCalledTimes(1);
    syncSpy.mockClear();

    // Returning to Chat must keep the docked "Files" tab and NOT overwrite Hub with stale pre-dock tabs
    rerender(
      <RightWorkbenchPane
        windowId="main"
        initialState={{ tabs: [{ id: "guide:1", kind: "guide", title: "New" }], activeTabId: "guide:1" }}
        onTabsChange={vi.fn()}
        onExpandFromHub={onExpandFromHub}
        visible
        projectId="proj-1"
        activeSessionId="sess-1"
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

    expect(screen.getByRole("tab", { name: "Local Files" })).toBeTruthy();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it("Fix #4: RightWorkbenchTabStrip re-reports drop zones on horizontal scroll and clears them on unmount", async () => {
    const reportDropZones = vi.fn(async () => ({ ok: true }));
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: { reportDropZones },
    }));

    const { container, unmount } = render(
      <RightWorkbenchTabStrip
        windowId="main"
        tabs={[
          { id: "files", kind: "files", title: "Files" },
          { id: "changes", kind: "changes", title: "Changes" },
        ]}
        activeTabId="files"
        visible
        fullscreen={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
      />
    );

    const strip = container.querySelector<HTMLElement>('[data-testid="workbench-tab-strip"]')!;
    const slots = Array.from(container.querySelectorAll<HTMLElement>(".rp-tab-slot"));
    let shiftX = 0;
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 500, 40));
    slots.forEach((slot, idx) => {
      vi.spyOn(slot, "getBoundingClientRect").mockImplementation(() =>
        makeRect(idx * 120 - shiftX, 4, 120, 32)
      );
    });

    // Trigger initial measurement via scroll
    const scroller = container.querySelector<HTMLElement>(".rp-tabs-scroll")!;
    shiftX = 40;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect(reportDropZones).toHaveBeenCalledWith(
        expect.objectContaining({
          windowId: "main",
          tabRects: expect.arrayContaining([expect.objectContaining({ tabId: "changes", x: 80 })]),
        })
      )
    );

    reportDropZones.mockClear();
    unmount();
    expect(reportDropZones).toHaveBeenCalledWith({
      windowId: "main",
      tabStripRect: null,
      tabRects: [],
    });
  });

  it("Fix #5: RightTerminalTab kills non-migrating PTY if unmounted while attach() is in-flight", async () => {
    let resolveAttach!: (res: { ok: boolean; id: string; bufferedOutput: string; alive: boolean }) => void;
    const attachSpy = vi.fn(
      () =>
        new Promise<{ ok: boolean; id: string; bufferedOutput: string; alive: boolean }>((resolve) => {
          resolveAttach = resolve;
        })
    );
    const killSpy = vi.fn(async () => ({ ok: true }));

    ({ restore: restoreClient } = installMockVeloomClient({
      terminal: {
        create: vi.fn(),
        attach: attachSpy,
        kill: killSpy,
        resize: vi.fn(async () => ({ ok: true })),
        write: vi.fn(async () => ({ ok: true })),
        onEvent: () => () => {},
      },
    }));

    const { RightTerminalTab } = await import("./RightTerminalTab.js");
    const { unmount } = render(
      <RightTerminalTab tabId="terminal:in-flight" ptySessionId="pty-orphan" projectRoot="/proj" active />
    );

    await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("pty-orphan"));
    unmount();
    expect(killSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveAttach({ ok: true, id: "pty-orphan", bufferedOutput: "", alive: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(killSpy).toHaveBeenCalledWith("pty-orphan");

    // When marked migrating, in-flight attach unmount must preserve the PTY
    killSpy.mockClear();
    attachSpy.mockClear();
    const { unmount: unmountMigrating } = render(
      <RightTerminalTab tabId="terminal:mig" ptySessionId="pty-keep" projectRoot="/proj" active />
    );
    await waitFor(() => expect(attachSpy).toHaveBeenCalledWith("pty-keep"));
    markTerminalMigrating("terminal:mig");
    unmountMigrating();
    await act(async () => {
      resolveAttach({ ok: true, id: "pty-keep", bufferedOutput: "", alive: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("Fix #256-1 & #256-2: self-strip drop (active=false) skips destructive prompt; fast <16ms flick flushes final dragMove before dock guard", async () => {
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
    const dragStartSelfSpy = vi.fn(async () => ({
      ok: true,
      dragId: "d-self",
      dropTarget: { targetWindowId: "main" as const, mode: "tabstrip" as const, active: false },
    }));
    const dragEndSelfSpy = vi.fn(async (): Promise<WorkbenchDragEndResult> => ({ ok: true, action: "noop" }));

    ({ restore: restoreClient } = installMockVeloomClient({
      browserBridge: {
        getState: async () => ({
          phase: "controlling",
          sessionId: "sess-1",
          tabWebContentsId: 77,
          url: "https://example.com",
          title: "Example",
          activeAction: "click",
          reason: null,
          lastDownloadRelativePath: null,
          updatedAt: 1,
        }),
        cancel: cancelSpy,
      },
      workbench: {
        dragStart: dragStartSelfSpy,
        dragEnd: dragEndSelfSpy,
      },
    }));

    const unregWc = registerBrowserTabWebContentsId("browser:b-self", 77);
    try {
      const { container, unmount } = render(
        <ToastScopeProvider scope="right">
          <RightWorkbenchPane
            initialState={{
              tabs: [
                {
                  id: "browser:b-self",
                  kind: "browser",
                  title: "Example",
                  initialUrl: "https://example.com",
                  currentUrl: "https://example.com",
                },
              ],
              activeTabId: "browser:b-self",
            }}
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
          <ConfirmDialogHost />
        </ToastScopeProvider>
      );

      const slot = container.querySelector<HTMLElement>('.rp-tab-slot[data-tab-id="browser:b-self"]')!;
      fireEvent.pointerDown(slot, { pointerId: 11, button: 0, isPrimary: true, clientX: 40, clientY: 16 });
      await act(async () => {
        fireEvent.pointerMove(slot, { pointerId: 11, clientX: 40, clientY: 64 });
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.pointerUp(slot, { pointerId: 11, clientX: 40, clientY: 16 });
      await waitFor(() => expect(dragEndSelfSpy).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("button", { name: "Stop AI & Move" })).toBeNull();
      expect(cancelSpy).not.toHaveBeenCalled();
      unmount();
    } finally {
      unregWc();
    }

    // #256-2: Fast <16ms flick of detached window onto Main's edge before rAF fires still flushes final dragMove & moveWindow and triggers dirty guard
    restoreClient?.();
    const rafStub = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 999);
    const cancelRafStub = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const unregisterFlush = registerAutoSaveFlush(async () => false, "workbench:/proj/alpha/fast.docx");
    const dragStartFastSpy = vi.fn(async () => ({
      ok: true,
      dragId: "d-fast",
      dropTarget: { targetWindowId: null, mode: "desktop" as const, active: false },
    }));
    const dragMoveFastSpy = vi.fn(async () => ({
      ok: true,
      dropTarget: { targetWindowId: "main" as const, mode: "edge" as const, active: true },
    }));
    const moveWindowFastSpy = vi.fn(async () => ({ ok: true }));
    const dragEndFastSpy = vi.fn(
      async (): Promise<WorkbenchDragEndResult> => ({ ok: true, action: "cancelled" })
    );

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async () => ({
          windowId: "det-fast",
          group: {
            windowId: "det-fast",
            projectId: "proj-1",
            projectRoot: "/proj/alpha",
            projectName: "Alpha",
            activeSessionId: "sess-1",
            tabs: [
              {
                id: "preview:/proj/alpha/fast.docx",
                kind: "preview",
                title: "fast.docx",
                entry: {
                  name: "fast.docx",
                  path: "/proj/alpha/fast.docx",
                  relativePath: "fast.docx",
                  isDirectory: false,
                  size: 100,
                  ext: ".docx",
                },
                initialMode: "preview",
                dirty: true,
              },
            ],
            activeTabId: "preview:/proj/alpha/fast.docx",
            revision: 1,
          },
          windows: [],
          dropTarget: null,
          maxDetachedWindows: 4,
          reason: "init",
        }),
        dragStart: dragStartFastSpy,
        dragMove: dragMoveFastSpy,
        moveWindow: moveWindowFastSpy,
        dragEnd: dragEndFastSpy,
      },
    }));

    try {
      render(<DetachedWorkbenchWindow windowId="det-fast" />);
      await waitFor(() =>
        expect(screen.getByTestId("detached-project-badge").textContent).toContain("Alpha")
      );
      const handle = screen.getByTestId("detached-window-drag-handle");

      fireEvent.pointerDown(handle, {
        pointerId: 12,
        button: 0,
        isPrimary: true,
        clientX: 20,
        clientY: 16,
        screenX: 200,
        screenY: 100,
      });
      await act(async () => {
        fireEvent.pointerMove(window, {
          pointerId: 12,
          clientX: 40,
          clientY: 24,
          screenX: 220,
          screenY: 108,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      // Queue another move in the same frame (rAF never executes because it's stubbed!) and immediately release
      fireEvent.pointerMove(window, {
        pointerId: 12,
        clientX: 120,
        clientY: 60,
        screenX: 300,
        screenY: 144,
      });
      fireEvent.pointerUp(window, {
        pointerId: 12,
        clientX: 120,
        clientY: 60,
        screenX: 300,
        screenY: 144,
      });

      const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
      expect(dragMoveFastSpy).toHaveBeenCalledWith({
        sourceWindowId: "det-fast",
        cursorScreenPoint: { x: 300, y: 144 },
      });
      fireEvent.click(cancelBtn);
      await waitFor(() =>
        expect(dragEndFastSpy).toHaveBeenCalledWith(
          expect.objectContaining({ sourceWindowId: "det-fast", cancelled: true })
        )
      );
    } finally {
      unregisterFlush();
      rafStub.mockRestore();
      cancelRafStub.mockRestore();
    }
  });

  it("Chrome shortcuts & collapseMainPane: Cmd/Ctrl+W closes active tab, Cmd/Ctrl+T opens new tab, Cmd/Ctrl+Shift+W requests window close, and drag-out collapseMainPane collapses Main", async () => {
    const requestCloseWindow = vi.fn(async () => ({ ok: true }));
    const closeEmptyWindow = vi.fn(async () => ({ ok: true, closed: true }));
    let mainStateCb: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const onCollapse = vi.fn();

    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        getState: async () => ({
          windowId: "det-keys",
          group: {
            windowId: "det-keys",
            projectId: "proj-1",
            projectRoot: "/proj/alpha",
            projectName: "Alpha",
            activeSessionId: "sess-1",
            tabs: [
              { id: "files", kind: "files", title: "Files" },
              { id: "changes", kind: "changes", title: "Changes" },
            ],
            activeTabId: "files",
            revision: 1,
          },
          windows: [],
          dropTarget: null,
          maxDetachedWindows: 4,
          reason: "init",
        }),
        requestCloseWindow,
        closeEmptyWindow,
        onStateUpdated: (cb) => {
          mainStateCb = cb;
          return () => {
            mainStateCb = null;
          };
        },
      },
    }));

    const { unmount } = render(<DetachedWorkbenchWindow windowId="det-keys" />);
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));

    // Ctrl+Tab switches to 2nd tab; Cmd/Ctrl+T opens a new guide tab
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(screen.getAllByRole("tab")[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(window, { key: "t", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(3));

    // Cmd/Ctrl+W closes active tab ONLY (does NOT call requestCloseWindow!)
    fireEvent.keyDown(window, { key: "w", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));
    expect(requestCloseWindow).not.toHaveBeenCalled();

    // Cmd/Ctrl+Shift+W requests whole-window close
    fireEvent.keyDown(window, { key: "W", ctrlKey: true, shiftKey: true });
    expect(requestCloseWindow).toHaveBeenCalledWith({ windowId: "det-keys" });
    unmount();

    // Main window auto-collapses when Hub broadcasts collapseMainPane: true after last tab dragged out
    render(
      <RightWorkbenchPane
        windowId="main"
        initialState={{ tabs: [{ id: "files", kind: "files", title: "Files" }], activeTabId: "files" }}
        onTabsChange={vi.fn()}
        visible
        projectId="proj-1"
        projectRoot="/proj/alpha"
        projectName="Alpha"
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onCollapse={onCollapse}
        drafts={[]}
        onRefreshDrafts={vi.fn(async () => {})}
        onAskAiForSelection={vi.fn()}
      />
    );
    act(() => {
      mainStateCb?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: "proj-1",
          projectRoot: "/proj/alpha",
          projectName: "Alpha",
          activeSessionId: null,
          tabs: [],
          activeTabId: "",
          revision: 9,
        },
        windows: [],
        dropTarget: null,
        maxDetachedWindows: 4,
        reason: "detach",
        collapseMainPane: true,
      });
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });
});
