import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import type { FileEntry, ProjectRecord } from "@veloom/shared/Types.js";
import type {
  WorkbenchFindDetachedFileResult,
  WorkbenchStateUpdatePayload,
  WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { SpaceView } from "./SpaceView.js";

const project: ProjectRecord = {
  id: "proj-space-badge",
  name: "Alpha Space",
  path: "/workspace/alpha",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};

const noop = () => {};

function makeEntry(
  name: string,
  options?: { root?: string; isDirectory?: boolean; size?: number }
): FileEntry {
  const root = options?.root ?? project.path;
  const isDirectory = options?.isDirectory ?? false;
  const sep = root.includes("\\") ? "\\" : "/";
  const dot = !isDirectory ? name.lastIndexOf(".") : -1;
  return {
    name,
    path: `${root}${sep}${name}`,
    relativePath: name,
    isDirectory,
    size: isDirectory ? 0 : (options?.size ?? 320),
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
    mtimeMs: 1_700_000_000_000,
  };
}

function makeStatePayload(
  windows: WorkbenchWindowSummary[],
  reason: WorkbenchStateUpdatePayload["reason"] = "sync"
): WorkbenchStateUpdatePayload {
  return {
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
    windows,
    dropTarget: null,
    maxDetachedWindows: 4,
    reason,
  };
}

describe("Space file list & grid detached window indicator badge", () => {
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

  it("shows badge from listWindows() and updates live on open, dock, and close in list and grid views", async () => {
    const folder = makeEntry("archive", { isDirectory: true });
    const detachedMd = makeEntry("roadmap.md");
    const mainOnlyMd = makeEntry("scratch.md");
    const otherDocx = makeEntry("brief.docx");
    const entries = [folder, detachedMd, mainOnlyMd, otherDocx];

    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;

    const initialWindows: WorkbenchWindowSummary[] = [
      {
        windowId: "main",
        projectId: project.id,
        projectRoot: project.path,
        projectName: project.name,
        title: "Main",
        tabCount: 1,
        activeTabId: `preview:${mainOnlyMd.path}`,
        openFilePaths: [mainOnlyMd.path],
      },
      {
        windowId: "det-1",
        projectId: project.id,
        projectRoot: project.path,
        projectName: project.name,
        title: "Detached 1",
        tabCount: 1,
        activeTabId: `preview:${detachedMd.path}`,
        openFilePaths: [detachedMd.path],
      },
    ];

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => entries,
        listProjectFiles: async () => entries.filter((e) => !e.isDirectory),
      },
      workbench: {
        listWindows: async () => initialWindows,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    await screen.findByText("roadmap.md");

    // List view: only roadmap.md shows the badge; main-only file & directory do not
    const roadmapRow = screen.getByText("roadmap.md").closest(".space-row") as HTMLElement;
    const scratchRow = screen.getByText("scratch.md").closest(".space-row") as HTMLElement;
    const briefRow = screen.getByText("brief.docx").closest(".space-row") as HTMLElement;
    const folderRow = screen.getByText("archive").closest(".space-row") as HTMLElement;

    const badge = await within(roadmapRow).findByTestId("space-file-detached-badge");
    expect(badge.textContent).toContain(t("sf.catalog.inDetachedWindowBadge"));
    expect(badge.getAttribute("title")).toBe(t("sf.catalog.inDetachedWindowTooltip"));
    expect(badge.getAttribute("aria-label")).toBe(
      t("sf.catalog.focusDetachedWindowAria", { name: "roadmap.md" })
    );
    expect(within(scratchRow).queryByTestId("space-file-detached-badge")).toBeNull();
    expect(within(briefRow).queryByTestId("space-file-detached-badge")).toBeNull();
    expect(within(folderRow).queryByTestId("space-file-detached-badge")).toBeNull();

    // Live update: brief.docx opens in a detached window -> badge appears immediately
    act(() => {
      stateListener?.(
        makeStatePayload(
          [
            ...initialWindows,
            {
              windowId: "det-2",
              projectId: project.id,
              projectRoot: project.path,
              projectName: project.name,
              title: "Detached 2",
              tabCount: 1,
              activeTabId: `preview:${otherDocx.path}`,
              openFilePaths: [otherDocx.path],
            },
          ],
          "open_file"
        )
      );
    });
    await within(briefRow).findByTestId("space-file-detached-badge");

    // Switch to Grid view: both detached files show badges on their cards, scratch.md does not
    fireEvent.click(screen.getByTitle(t("sf.catalog.gridView")));
    const roadmapCard = (await screen.findByText("roadmap.md")).closest(".space-grid-card") as HTMLElement;
    const briefCard = screen.getByText("brief.docx").closest(".space-grid-card") as HTMLElement;
    const scratchCard = screen.getByText("scratch.md").closest(".space-grid-card") as HTMLElement;

    expect(within(roadmapCard).getByTestId("space-file-detached-badge")).toBeTruthy();
    expect(within(briefCard).getByTestId("space-file-detached-badge")).toBeTruthy();
    expect(within(scratchCard).queryByTestId("space-file-detached-badge")).toBeNull();

    // Live update: roadmap.md docks back into main -> its badge disappears while brief.docx stays
    act(() => {
      stateListener?.(
        makeStatePayload(
          [
            {
              windowId: "main",
              projectId: project.id,
              projectRoot: project.path,
              projectName: project.name,
              title: "Main",
              tabCount: 2,
              activeTabId: `preview:${detachedMd.path}`,
              openFilePaths: [mainOnlyMd.path, detachedMd.path],
            },
            {
              windowId: "det-2",
              projectId: project.id,
              projectRoot: project.path,
              projectName: project.name,
              title: "Detached 2",
              tabCount: 1,
              activeTabId: `preview:${otherDocx.path}`,
              openFilePaths: [otherDocx.path],
            },
          ],
          "dock"
        )
      );
    });

    await waitFor(() => expect(within(roadmapCard).queryByTestId("space-file-detached-badge")).toBeNull());
    expect(within(briefCard).getByTestId("space-file-detached-badge")).toBeTruthy();

    // Live update: det-2 closes -> all badges disappear
    act(() => {
      stateListener?.(makeStatePayload([], "close"));
    });
    await waitFor(() => expect(screen.queryByTestId("space-file-detached-badge")).toBeNull());
  });

  it("does not falsely show badge for cross-project files with the same basename", async () => {
    const notesMd = makeEntry("notes.md");
    const otherProjectRoot = "/workspace/beta";
    const otherProjectNotesPath = `${otherProjectRoot}/notes.md`;

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [notesMd],
        listProjectFiles: async () => [notesMd],
      },
      workbench: {
        listWindows: async () => [
          {
            windowId: "det-other-1",
            projectId: "proj-beta",
            projectRoot: otherProjectRoot,
            projectName: "Beta Space",
            title: "Beta Detached",
            tabCount: 1,
            activeTabId: `preview:${otherProjectNotesPath}`,
            openFilePaths: [otherProjectNotesPath],
          },
          {
            windowId: "det-other-2",
            projectId: "proj-beta",
            projectName: "Beta Space",
            title: "Beta Detached Without Root",
            tabCount: 1,
            activeTabId: `preview:${otherProjectNotesPath}`,
            openFilePaths: [otherProjectNotesPath],
          },
        ],
        findDetachedFile: async () => ({ found: false }),
      },
    }));

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    await screen.findByText("notes.md");
    // Wait a tick for listWindows() promise resolution
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId("space-file-detached-badge")).toBeNull();
  });

  it("focuses the detached window on badge click and file click in both list and grid views without opening a duplicate editor", async () => {
    const specMd = makeEntry("spec.md");
    const readText = vi.fn(async () => ({ content: "# Spec", size: 6, revision: "rev-1" }));
    const findDetachedFile = vi.fn(
      async (req: { filePath: string; focusIfFound?: boolean }): Promise<WorkbenchFindDetachedFileResult> =>
        req.filePath === specMd.path
          ? {
              found: true,
              windowId: "det-spec",
              tabId: `preview:${specMd.path}`,
              projectId: project.id,
              projectRoot: project.path,
            }
          : { found: false }
    );

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [specMd],
        listProjectFiles: async () => [specMd],
        inspectProjectFile: async () => "inode-spec",
        readText,
      },
      workbench: {
        listWindows: async () => [
          {
            windowId: "det-spec",
            projectId: project.id,
            projectRoot: project.path,
            projectName: project.name,
            title: "Detached Spec",
            tabCount: 1,
            activeTabId: `preview:${specMd.path}`,
            openFilePaths: [specMd.path],
          },
        ],
        findDetachedFile,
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

    // 1. Click badge in list view -> focuses detached window, does NOT open Space editor
    const listBadge = await screen.findByTestId("space-file-detached-badge");
    fireEvent.click(listBadge);

    await waitFor(() => expect(findDetachedFile).toHaveBeenCalledTimes(1));
    expect(findDetachedFile).toHaveBeenLastCalledWith({
      projectId: project.id,
      projectRoot: project.path,
      filePath: specMd.path,
      focusIfFound: true,
    });
    expect(readText).not.toHaveBeenCalled();
    expect(screen.getByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeTruthy();
    await screen.findByText(t("sf.space.focusedDetachedWindow", { name: "spec.md" }));

    // 2. Click file row itself in list view -> also focuses detached window without opening Space editor
    fireEvent.click(screen.getByText("spec.md"));
    await waitFor(() => expect(findDetachedFile).toHaveBeenCalledTimes(2));
    expect(readText).not.toHaveBeenCalled();
    expect(screen.getByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeTruthy();

    // 3. Switch to grid view and click the grid card badge -> focuses detached window without opening editor
    fireEvent.click(screen.getByTitle(t("sf.catalog.gridView")));
    const gridBadge = await screen.findByTestId("space-file-detached-badge");
    fireEvent.click(gridBadge);

    await waitFor(() => expect(findDetachedFile).toHaveBeenCalledTimes(3));
    expect(findDetachedFile).toHaveBeenLastCalledWith({
      projectId: project.id,
      projectRoot: project.path,
      filePath: specMd.path,
      focusIfFound: true,
    });
    expect(readText).not.toHaveBeenCalled();

    // 4. Click grid card thumbnail itself -> focuses detached window without opening Space editor
    const specCard = screen.getByText("spec.md").closest(".space-grid-card") as HTMLElement;
    const thumbBtn = specCard.querySelector(".space-grid-thumb") as HTMLElement;
    fireEvent.click(thumbBtn);
    await waitFor(() => expect(findDetachedFile).toHaveBeenCalledTimes(4));
    expect(readText).not.toHaveBeenCalled();
    expect(screen.getByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeTruthy();
  });

  it("self-heals stale badge on click without opening a duplicate editor and matches Windows paths case-insensitively in en-US", async () => {
    setActiveLocale("en-US");
    const winProject: ProjectRecord = {
      ...project,
      id: "proj-win",
      name: "Win Workspace",
      path: "C:\\Work\\Demo",
    };
    const winMd = makeEntry("Plan.md", { root: winProject.path });

    let currentWindows: WorkbenchWindowSummary[] = [
      {
        windowId: "det-win",
        projectId: winProject.id,
        projectRoot: "c:/work/demo",
        projectName: winProject.name,
        title: "Detached Win",
        tabCount: 1,
        activeTabId: "preview:c:/work/demo/plan.md",
        openFilePaths: ["c:/work/demo/plan.md"],
      },
    ];

    const listWindows = vi.fn(async () => currentWindows);
    const readText = vi.fn(async () => ({ content: "# Plan", size: 6, revision: "r1" }));
    const findDetachedFile = vi.fn(async (): Promise<WorkbenchFindDetachedFileResult> => {
      // Simulate window having just closed before the click arrived
      currentWindows = [];
      return { found: false };
    });

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [winMd],
        listProjectFiles: async () => [winMd],
        readText,
      },
      workbench: {
        listWindows,
        findDetachedFile,
      },
    }));

    render(
      <SpaceView
        project={winProject}
        projects={[winProject]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    const badge = await screen.findByTestId("space-file-detached-badge");
    expect(badge.textContent).toContain("In window");
    expect(badge.getAttribute("title")).toBe("Open in detached window — click to focus");

    fireEvent.click(badge);

    await waitFor(() => expect(findDetachedFile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("space-file-detached-badge")).toBeNull());
    expect(listWindows).toHaveBeenCalledTimes(2);
    expect(readText).not.toHaveBeenCalled();
    expect(screen.getByRole("toolbar", { name: t("sf.catalog.toolbarAria") })).toBeTruthy();
  });

  it("ignores stale listWindows() resolution if onStateUpdated already delivered a fresher snapshot", async () => {
    const docMd = makeEntry("live.md");
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    let resolveInitialList: ((wins: WorkbenchWindowSummary[]) => void) | null = null;

    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [docMd],
        listProjectFiles: async () => [docMd],
      },
      workbench: {
        listWindows: () =>
          new Promise<WorkbenchWindowSummary[]>((resolve) => {
            resolveInitialList = resolve;
          }),
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={noop}
        onPickProject={noop}
        onAskAiInChat={noop}
      />
    );

    await screen.findByText("live.md");

    // Live push arrives BEFORE listWindows() settles
    act(() => {
      stateListener?.(
        makeStatePayload(
          [
            {
              windowId: "det-live",
              projectId: project.id,
              projectRoot: project.path,
              projectName: project.name,
              title: "Detached Live",
              tabCount: 1,
              activeTabId: `preview:${docMd.path}`,
              openFilePaths: [docMd.path],
            },
          ],
          "open_file"
        )
      );
    });
    await screen.findByTestId("space-file-detached-badge");

    // Stale empty listWindows() resolves later -> must NOT erase the live badge
    await act(async () => {
      resolveInitialList?.([]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("space-file-detached-badge")).toBeTruthy();
  });
});
