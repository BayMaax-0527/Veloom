import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import type { FileEntry, OfficePreviewData, ProjectRecord } from "@veloom/shared/Types.js";
import type {
  WorkbenchFindDetachedFileResult,
  WorkbenchOpenFileInDetachedWindowResult,
  WorkbenchStateUpdatePayload,
  WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRightPaneHost } from "../app/AppRightPaneHost.js";
import type { AppState } from "../app/UseAppState.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { SpaceView } from "./SpaceView.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

const project: ProjectRecord = {
  id: "proj-space-1",
  name: "Demo Workspace",
  path: "/workspace/demo",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};

const noop = () => {};

function makeEntry(name: string, isDirectory = false, size = 256): FileEntry {
  const dot = !isDirectory ? name.lastIndexOf(".") : -1;
  return {
    name,
    path: `${project.path}/${name}`,
    relativePath: name,
    isDirectory,
    size: isDirectory ? 0 : size,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
    mtimeMs: 1_700_000_000_000,
  };
}

function makeWordPreview(text = "Original Word paragraph"): OfficePreviewData {
  return {
    kind: "word",
    wordBlocks: [{ id: "p-0", index: 1, type: "paragraph", text }],
  };
}

describe("Space & WorkspaceFileTree detached workbench window integration", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("zh-CN");
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    restoreClient?.();
    restoreClient = null;
    localStorage.clear();
  });

  it("exposes '在独立窗口打开' for all file types (never directories) in Space list & grid right-click and ··· menus, with reuse & 4-window cap toasts", async () => {
    const folder = makeEntry("sub-dir", true);
    const md = makeEntry("notes.md");
    const docx = makeEntry("proposal.docx");
    const xlsx = makeEntry("budget.xlsx");
    const pptx = makeEntry("deck.pptx");
    const pdf = makeEntry("contract.pdf");
    const vmap = makeEntry("mind.vmap");
    const vchart = makeEntry("kpi.vchart");
    const code = makeEntry("app.ts");
    const html = makeEntry("index.html");
    const png = makeEntry("hero.png");
    const mp3 = makeEntry("voice.mp3");
    const mp4 = makeEntry("demo.mp4");
    const entries = [folder, md, docx, xlsx, pptx, pdf, vmap, vchart, code, html, png, mp3, mp4];

    const openFileInDetachedWindow = vi
      .fn<(req: unknown) => Promise<WorkbenchOpenFileInDetachedWindowResult>>()
      .mockResolvedValueOnce({
        ok: true,
        windowId: "det-1",
        tabId: `preview:${md.path}`,
        reusedExisting: false,
        mergedIntoActiveWindow: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        windowId: "det-1",
        tabId: `preview:${docx.path}`,
        reusedExisting: true,
        mergedIntoActiveWindow: false,
      })
      .mockResolvedValueOnce({
        ok: true,
        windowId: "det-4",
        tabId: `preview:${mp4.path}`,
        reusedExisting: false,
        mergedIntoActiveWindow: true,
      });

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => entries,
        listProjectFiles: async () => entries.filter((e) => !e.isDirectory),
      },
      workbench: {
        openFileInDetachedWindow,
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="all"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <FloatingToastViewport scope="app" />
      </>
    );

    await screen.findByText("notes.md");

    // Directory ··· menu must NEVER show "在独立窗口打开"
    fireEvent.click(
      screen.getByRole("button", { name: t("sf.common.itemMoreActions", { name: "sub-dir" }) })
    );
    expect(screen.getByRole("menuitem", { name: t("sf.catalog.openFolder") })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: t("sf.catalog.openInDetachedWindow") })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // List view ··· menu on Markdown opens in detached window
    fireEvent.click(
      screen.getByRole("button", { name: t("sf.common.itemMoreActions", { name: "notes.md" }) })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.catalog.openInDetachedWindow") }));
    await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(1));
    expect(openFileInDetachedWindow.mock.calls[0]?.[0]).toMatchObject({
      projectId: project.id,
      projectRoot: project.path,
      projectName: project.name,
      entry: expect.objectContaining({ path: md.path, name: "notes.md" }),
    });

    // Right-click menu on Word doc + reusedExisting toast
    const docxRow = screen.getByText("proposal.docx").closest(".space-row") as HTMLElement;
    fireEvent.contextMenu(docxRow, { clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.catalog.openInDetachedWindow") }));
    await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(2));
    await screen.findByText(t("sf.space.focusedDetachedWindow", { name: "proposal.docx" }));

    // Switch to Grid view and right-click video (.mp4) + 4-window cap fallback toast
    fireEvent.click(screen.getByTitle(t("sf.catalog.gridView")));
    const mp4Card = (await screen.findByText("demo.mp4")).closest(".space-grid-card") as HTMLElement;
    fireEvent.contextMenu(mp4Card, { clientX: 200, clientY: 220 });
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.catalog.openInDetachedWindow") }));
    await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(3));
    await screen.findByText(t("sf.space.mergedIntoDetachedWindow", { name: "demo.mp4" }));

    // Spot-check diverse file types (.xlsx, .vmap, .vchart, .html, .pdf) also show menu item
    for (const sampleName of ["budget.xlsx", "mind.vmap", "kpi.vchart", "index.html", "contract.pdf"]) {
      fireEvent.click(
        screen.getByRole("button", { name: t("sf.common.itemMoreActions", { name: sampleName }) })
      );
      expect(screen.getByRole("menuitem", { name: t("sf.catalog.openInDetachedWindow") })).toBeTruthy();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
  });

  it("flushes auto-save before moving a Space editor file to a detached window and exits back to catalog only on success", async () => {
    const md = makeEntry("plan.md");
    const callOrder: string[] = [];
    const flushSpy = vi.fn(async () => {
      callOrder.push("flush");
      return true;
    });
    const unregFlush = registerAutoSaveFlush(flushSpy, "space");

    const openFileInDetachedWindow = vi
      .fn<(req: unknown) => Promise<WorkbenchOpenFileInDetachedWindowResult>>()
      .mockImplementationOnce(async () => {
        callOrder.push("ipc-fail");
        return { ok: false, errorCode: "cross_project_cap", error: "4-window cap on other projects" };
      })
      .mockImplementationOnce(async () => {
        callOrder.push("ipc-ok");
        return { ok: true, windowId: "det-2", tabId: `preview:${md.path}` };
      });

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [md],
        listProjectFiles: async () => [md],
        inspectProjectFile: async () => "inode-plan",
        readText: async () => ({ content: "# Plan\n\nBody", size: 13, revision: "rev-1" }),
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
      workbench: {
        openFileInDetachedWindow,
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    try {
      render(
        <>
          <SpaceView
            project={project}
            projects={[project]}
            category="all"
            onSelectProject={noop}
            onPickProject={noop}
            onAskAiInChat={noop}
          />
          <FloatingToastViewport scope="app" />
          <ConfirmDialogHost />
        </>
      );

      fireEvent.click(await screen.findByText("plan.md"));
      // Wait for Markdown editor top `···` menu to mount
      const moreBtn = await screen.findByRole("button", { name: /更多|More/i });

      // 1st attempt fails -> stays in Space editor and surfaces error toast
      fireEvent.click(moreBtn);
      fireEvent.click(screen.getByRole("menuitem", { name: t("sf.stage.moveToDetachedWindow") }));
      await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(1));
      expect(callOrder).toEqual(["flush", "ipc-fail"]);
      await screen.findByText(
        t("sf.space.openInDetachedWindowFailed", { message: "4-window cap on other projects" })
      );
      // Still in Space editor (catalog toolbar absent)
      expect(screen.queryByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeNull();

      // 2nd attempt succeeds -> flushes first, opens detached window, exits Space editor back to catalog
      fireEvent.click(screen.getByRole("button", { name: /更多|More/i }));
      fireEvent.click(screen.getByRole("menuitem", { name: t("sf.stage.moveToDetachedWindow") }));
      await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(2));
      expect(callOrder).toEqual(["flush", "ipc-fail", "flush", "ipc-ok"]);
      await screen.findByRole("toolbar", { name: t("sf.catalog.toolbarAria") });
    } finally {
      unregFlush();
    }
  });

  it("prompts via confirmAction when moving a dirty manual-save Word editor out of Space to a detached window", async () => {
    const docx = makeEntry("report.docx");
    const openFileInDetachedWindow = vi.fn(
      async (): Promise<WorkbenchOpenFileInDetachedWindowResult> => ({
        ok: true,
        windowId: "det-word",
        tabId: `preview:${docx.path}`,
      })
    );

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [docx],
        listProjectFiles: async () => [docx],
        inspectProjectFile: async () => "inode-docx",
        readOfficePreview: async () => makeWordPreview("Initial clause"),
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
      workbench: {
        openFileInDetachedWindow,
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="all"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <FloatingToastViewport scope="app" />
        <ConfirmDialogHost />
      </>
    );

    fireEvent.click(await screen.findByText("report.docx"));
    // Enter Word edit mode and make an unsaved manual edit
    fireEvent.click(await screen.findByRole("button", { name: /^编辑$/ }));
    fireEvent.change(screen.getByDisplayValue("Initial clause"), {
      target: { value: "Unsaved clause edit" },
    });

    // Trigger "移到独立窗口打开" -> must prompt confirmAction
    fireEvent.click(screen.getByRole("button", { name: t("sf.office.moreDocActions") }));
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.stage.moveToDetachedWindow") }));

    // Cancel keeps user in Word editor and does NOT open detached window
    const cancelBtn = await screen.findByRole("button", { name: t("sf.common.cancel") });
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: t("sf.common.cancel") })).toBeNull());
    expect(openFileInDetachedWindow).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Unsaved clause edit")).toBeTruthy();

    // Confirm moves to detached window and cleanly returns Space to catalog
    fireEvent.click(screen.getByRole("button", { name: t("sf.office.moreDocActions") }));
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.stage.moveToDetachedWindow") }));
    const confirmBtn = await screen.findByRole("button", { name: t("sf.space.manualDirtyDetachConfirm") });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(1));
    await screen.findByRole("toolbar", { name: t("sf.catalog.toolbarAria") });
  });

  it("prevents dual-open when clicking a Space file already open in a detached window and auto-closes clean Space editor on cross-window open", async () => {
    const openElsewhere = makeEntry("active.md");
    const cleanInSpace = makeEntry("clean.md");
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;

    const findDetachedFile = vi.fn(
      async (req: { filePath: string; focusIfFound?: boolean }): Promise<WorkbenchFindDetachedFileResult> => {
        if (req.filePath === openElsewhere.path) {
          return {
            found: true,
            windowId: "det-9",
            tabId: `preview:${openElsewhere.path}`,
            projectId: project.id,
            projectRoot: project.path,
          };
        }
        return { found: false };
      }
    );
    const readText = vi.fn(async () => ({ content: "# Clean doc", size: 11, revision: "r1" }));

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [openElsewhere, cleanInSpace],
        listProjectFiles: async () => [openElsewhere, cleanInSpace],
        inspectProjectFile: async () => "inode-ok",
        readText,
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
      workbench: {
        findDetachedFile,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="all"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <FloatingToastViewport scope="app" />
      </>
    );

    // 1. Clicking a file already open in a detached window focuses it instead of mounting Space editor
    fireEvent.click(await screen.findByText("active.md"));
    await waitFor(() =>
      expect(findDetachedFile).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: project.id,
          projectRoot: project.path,
          filePath: openElsewhere.path,
          focusIfFound: true,
        })
      )
    );
    expect(readText).not.toHaveBeenCalled();
    await screen.findByText(t("sf.space.focusedDetachedWindow", { name: "active.md" }));
    expect(screen.getByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeTruthy();

    // 2. Open clean.md in Space, then simulate another detached window opening clean.md -> Space exits cleanly
    fireEvent.click(screen.getByText("clean.md"));
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeNull()
    );

    act(() => {
      stateListener?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: project.id,
          projectRoot: project.path,
          projectName: project.name,
          activeSessionId: null,
          tabs: [],
          activeTabId: "",
        },
        windows: [
          {
            windowId: "det-5",
            projectId: project.id,
            projectRoot: project.path,
            projectName: project.name,
            title: "Detached",
            tabCount: 1,
            activeTabId: `preview:${cleanInSpace.path}`,
            openFilePaths: [cleanInSpace.path],
          },
        ],
        dropTarget: null,
        maxDetachedWindows: 4,
        reason: "open_file",
      });
    });

    await screen.findByRole("toolbar", { name: t("sf.catalog.toolbarAria") });
    await screen.findByText(t("sf.space.movedToDetachedWindow", { name: "clean.md" }));
  });

  it("integrates WorkspaceFileTree menus (files only), flushes/exits open Space editor on move, and redirects clicks for already-detached files", async () => {
    const dir = makeEntry("docs", true);
    const sharedMd = makeEntry("shared.md");
    const detachedPdf = makeEntry("spec.pdf");
    const detachedSummary: WorkbenchWindowSummary = {
      windowId: "det-pdf",
      projectId: project.id,
      projectRoot: project.path,
      projectName: project.name,
      title: "Detached PDF",
      tabCount: 1,
      activeTabId: `preview:${detachedPdf.path}`,
      openFilePaths: [detachedPdf.path],
    };

    const flushSpaceSpy = vi.fn(async () => true);
    const unregFlush = registerAutoSaveFlush(flushSpaceSpy, "space");
    const openFileInDetachedWindow = vi.fn(
      async (_req: unknown): Promise<WorkbenchOpenFileInDetachedWindowResult> => ({
        ok: true,
        windowId: "det-shared",
        tabId: `preview:${sharedMd.path}`,
      })
    );
    const findDetachedFile = vi.fn(
      async (req: { filePath: string }): Promise<WorkbenchFindDetachedFileResult> =>
        req.filePath === detachedPdf.path
          ? { found: true, windowId: "det-pdf", tabId: `preview:${detachedPdf.path}` }
          : { found: false }
    );
    const onOpenFile = vi.fn();

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [dir, sharedMd, detachedPdf],
        listProjectFiles: async () => [sharedMd, detachedPdf],
        inspectProjectFile: async () => "inode-shared",
        readText: async () => ({ content: "# Shared", size: 8, revision: "rev-s1" }),
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
      workbench: {
        listWindows: async () => [detachedSummary],
        openFileInDetachedWindow,
        findDetachedFile,
      },
    }));

    try {
      render(
        <>
          <SpaceView
            project={project}
            projects={[project]}
            category="all"
            onSelectProject={noop}
            onPickProject={noop}
            onAskAiInChat={noop}
          />
          <WorkspaceFileTree projectRoot={project.path} projectName={project.name} onOpenFile={onOpenFile} />
          <FloatingToastViewport scope="right" />
        </>
      );

      // Open shared.md inside SpaceView first
      const spaceSharedBtn = (await screen.findAllByText("shared.md"))[0]!;
      fireEvent.click(spaceSharedBtn);
      await waitFor(() =>
        expect(screen.queryByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeNull()
      );

      // WorkspaceFileTree directory ··· menu must NOT show "在独立窗口打开"
      const treeRoot = document.querySelector(".rft-root") as HTMLElement;
      const treeMoreDocs = within(treeRoot).getByRole("button", {
        name: t("sf.common.itemMoreActions", { name: "docs" }),
      });
      fireEvent.click(treeMoreDocs);
      expect(screen.queryByRole("menuitem", { name: t("sf.tree.openInDetachedWindow") })).toBeNull();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

      // WorkspaceFileTree right-click on shared.md -> "在独立窗口打开" flushes Space & exits Space editor cleanly
      const treeSharedRow = within(treeRoot).getByTitle("shared.md").closest(".rft-row-wrap") as HTMLElement;
      fireEvent.contextMenu(treeSharedRow, { clientX: 80, clientY: 90 });
      fireEvent.click(screen.getByRole("menuitem", { name: t("sf.tree.openInDetachedWindow") }));

      await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(1));
      expect(flushSpaceSpy).toHaveBeenCalled();
      expect(openFileInDetachedWindow.mock.calls[0]?.[0]).toMatchObject({
        projectRoot: project.path,
        projectName: project.name,
        entry: expect.objectContaining({ path: sharedMd.path }),
      });
      // Space editor exited back to catalog (zero simultaneous dual-open!)
      await screen.findByRole("toolbar", { name: t("sf.catalog.toolbarAria") });

      // Left-clicking spec.pdf in WorkspaceFileTree while already open in det-pdf focuses det-pdf instead of calling onOpenFile
      fireEvent.click(within(treeRoot).getByTitle("spec.pdf"));
      await waitFor(() =>
        expect(findDetachedFile).toHaveBeenCalledWith(
          expect.objectContaining({
            projectRoot: project.path,
            filePath: detachedPdf.path,
            focusIfFound: true,
          })
        )
      );
      expect(onOpenFile).not.toHaveBeenCalled();
    } finally {
      unregFlush();
    }
  });

  it("prompts confirmAction when WorkspaceFileTree moves a dirty manual-save Space Word file to a detached window", async () => {
    const docx = makeEntry("contract.docx");
    const openFileInDetachedWindow = vi.fn(
      async (): Promise<WorkbenchOpenFileInDetachedWindowResult> => ({
        ok: true,
        windowId: "det-docx-tree",
        tabId: `preview:${docx.path}`,
      })
    );

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [docx],
        listProjectFiles: async () => [docx],
        inspectProjectFile: async () => "inode-contract",
        readOfficePreview: async () => makeWordPreview("Clause 1"),
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
      workbench: {
        listWindows: async () => [],
        openFileInDetachedWindow,
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    render(
      <>
        <SpaceView
          project={project}
          projects={[project]}
          category="all"
          onSelectProject={noop}
          onPickProject={noop}
          onAskAiInChat={noop}
        />
        <WorkspaceFileTree projectRoot={project.path} projectName={project.name} onOpenFile={noop} />
        <ConfirmDialogHost />
      </>
    );

    // Open contract.docx in Space and make a dirty manual edit
    const spaceItem = (await screen.findAllByText("contract.docx"))[0]!;
    fireEvent.click(spaceItem);
    fireEvent.click(await screen.findByRole("button", { name: /^编辑$/ }));
    fireEvent.change(screen.getByDisplayValue("Clause 1"), { target: { value: "Dirty Clause 1" } });

    // Open contract.docx in independent window from WorkspaceFileTree ··· menu
    const treeRoot = document.querySelector(".rft-root") as HTMLElement;
    fireEvent.click(
      within(treeRoot).getByRole("button", {
        name: t("sf.common.itemMoreActions", { name: "contract.docx" }),
      })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.tree.openInDetachedWindow") }));

    // Cancel preserves Space editor and skips IPC
    fireEvent.click(await screen.findByRole("button", { name: t("sf.common.cancel") }));
    await waitFor(() => expect(screen.queryByRole("button", { name: t("sf.common.cancel") })).toBeNull());
    expect(openFileInDetachedWindow).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Dirty Clause 1")).toBeTruthy();

    // Confirm opens detached window and exits Space editor back to catalog
    fireEvent.click(
      within(treeRoot).getByRole("button", {
        name: t("sf.common.itemMoreActions", { name: "contract.docx" }),
      })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: t("sf.tree.openInDetachedWindow") }));
    fireEvent.click(await screen.findByRole("button", { name: t("sf.space.manualDirtyDetachConfirm") }));

    await waitFor(() => expect(openFileInDetachedWindow).toHaveBeenCalledTimes(1));
    await screen.findByRole("toolbar", { name: t("sf.catalog.toolbarAria") });
  });

  it("P1 #6: AppRightPaneHost expands chat right pane and switches to chat when docking from detached window while Main is on Space", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    const setNavTabSpy = vi.fn(async () => true);
    const setChatRightPaneOpenSpy = vi.fn();
    const setShowRightPaneSpy = vi.fn();

    const mockApp = {
      activeProjectId: project.id,
      activeProject: project,
      projects: [project],
      activeSessionId: "sess-1",
      activeSessionRef: { current: "sess-1" },
      pendingJumpSessionIdRef: { current: null },
      navTab: "space",
      rightTabsByProject: { current: new Map() },
      saveRightTabs: vi.fn(),
      applyRemoteMainGroup: vi.fn(),
      setChatRightPaneOpen: setChatRightPaneOpenSpy,
      nav: {
        rightbarVisible: false,
        rightbarFullscreen: false,
        rightFullscreen: false,
        displayedProjectId: { current: project.id },
        setRightFullscreen: vi.fn(),
        setNavTab: setNavTabSpy,
        selectProject: vi.fn(async () => true),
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
      setShowRightPane: setShowRightPaneSpy,
      thisProjectDrafts: [],
      refreshDrafts: vi.fn(async () => {}),
      inlineAiStatusByFile: {},
      setAttachments: vi.fn(),
      setInput: vi.fn(),
      insertChatPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleStartSidechat: vi.fn(),
      openPaletteWith: vi.fn(),
    } as unknown as AppState;

    render(<AppRightPaneHost app={mockApp} />);

    act(() => {
      stateListener?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: project.id,
          projectRoot: project.path,
          projectName: project.name,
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

    await waitFor(() => expect(setChatRightPaneOpenSpy).toHaveBeenCalledWith(true));
    expect(setNavTabSpy).toHaveBeenCalledWith("chat");
  });
});
