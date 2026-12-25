import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SearchLocation,
} from "@veloom/shared/Types.js";
import {
  alignPathToRoot,
  ancestorDirsWithinRoot,
  basenameWorkspacePath,
  computeRelativePosixHref,
  dirnameWorkspacePath,
  fileUrlToWorkspacePath,
  isPathEqualOrWithinRoot,
  isPathWithinRoot,
  isSafeRelativeSubpath,
  joinWorkspacePath,
  pathToFileUrl,
  rebaseWorkspacePath,
  relativeWorkspacePath,
  resolvePathWithinRoot,
  sameWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { movedAttachment, movedEntry, movedPath, movedRelative } from "../app/ProjectPathChanges.js";
import { useMatterDrafts } from "../app/UseMatterDrafts.js";
import { useRightPaneHandlers } from "../app/UseRightPaneState.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { MarkdownView } from "./MarkdownView.js";
import {
  computeRelativeMarkdownHref,
  formatPickedAttachmentsAsMarkdown,
} from "./markdown/MarkdownEditorHelpers.js";
import { resolveRelativeLocalImagePath } from "./markdown/RichFormatting.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { resolveTabsAfterFileDeleted } from "./RightWorkbenchPane.js";
import { RightWorkbenchTabBody } from "./RightWorkbenchTabBody.js";
import { buildFileEntryFromPath, type RightTabItem } from "./RightWorkbenchTypes.js";
import { SpaceDialogs } from "./SpaceDialogs.js";
import { spaceSelection } from "./SpaceSelection.js";
import { SpaceViewEditorStage } from "./SpaceViewEditorStage.js";
import { buildSpaceBreadcrumbs, collectProjectDirs } from "./SpaceViewHelpers.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

const noop = () => {};
let restoreClient = noop;

const winProject: ProjectRecord = {
  id: "proj-win",
  name: "WinProj",
  path: "C:\\Users\\Alice\\WinProj",
  createdAt: "",
  lastOpenedAt: "",
};

function makeWinEntry(relPosix: string, isDirectory = false): FileEntry {
  const path = joinWorkspacePath(winProject.path, relPosix);
  const name = basenameWorkspacePath(path);
  const dot = name.lastIndexOf(".");
  return {
    name,
    path,
    relativePath: relPosix.replaceAll("/", "\\"),
    isDirectory,
    size: isDirectory ? 0 : 128,
    ext: isDirectory || dot < 0 ? "" : name.slice(dot).toLowerCase(),
  };
}

beforeEach(() => {
  setActiveLocale("en-US");
});

afterEach(() => {
  cleanup();
  restoreClient();
  restoreClient = noop;
  vi.restoreAllMocks();
  localStorage.clear();
  setActiveLocale("zh-CN");
});

describe("R5-P1-16: WorkspacePath pure browser-safe helper", () => {
  it("handles Windows drive letters, backslashes, case-insensitivity, UNC, and POSIX", () => {
    expect(sameWorkspacePath("C:\\Users\\Alice\\Proj\\", "c:/users/alice/proj")).toBe(true);
    expect(sameWorkspacePath("/Users/Alice/Proj", "/Users/alice/Proj")).toBe(false);

    expect(isPathWithinRoot("C:\\Users\\Alice\\Proj\\sub\\a.md", "c:\\users\\alice\\proj")).toBe(true);
    expect(isPathWithinRoot("C:\\Users\\Alice\\Proj", "C:\\Users\\Alice\\Proj")).toBe(false);
    expect(isPathEqualOrWithinRoot("C:\\Users\\Alice\\Proj", "c:/users/alice/proj/")).toBe(true);
    expect(isPathWithinRoot("C:\\Users\\Alice\\Proj2\\a.md", "C:\\Users\\Alice\\Proj")).toBe(false);
    expect(isPathWithinRoot("D:\\Users\\Alice\\Proj\\a.md", "C:\\Users\\Alice\\Proj")).toBe(false);

    expect(relativeWorkspacePath("C:\\Users\\Alice\\Proj\\Docs\\Plan.md", "c:/users/alice/proj/")).toBe(
      "Docs/Plan.md"
    );
    expect(relativeWorkspacePath("D:\\Other\\Plan.md", "C:\\Users\\Alice\\Proj")).toBeNull();

    expect(joinWorkspacePath("C:\\Users\\Alice\\Proj", "docs/sub", "note.md")).toBe(
      "C:\\Users\\Alice\\Proj\\docs\\sub\\note.md"
    );
    expect(joinWorkspacePath("/Users/alice/Proj/", "docs\\sub", "note.md")).toBe(
      "/Users/alice/Proj/docs/sub/note.md"
    );
    expect(dirnameWorkspacePath("C:\\Users\\Alice\\note.md")).toBe("C:\\Users\\Alice");
    expect(dirnameWorkspacePath("C:\\note.md")).toBe("C:\\");
    expect(basenameWorkspacePath("C:\\Users\\Alice\\note.md")).toBe("note.md");
    expect(basenameWorkspacePath("\\\\server\\share\\dir\\file.md")).toBe("file.md");

    expect(ancestorDirsWithinRoot("C:\\Proj\\a\\b\\file.md", "c:\\proj")).toEqual([
      "c:\\proj\\a",
      "c:\\proj\\a\\b",
    ]);
    expect(rebaseWorkspacePath("C:\\Proj\\old\\sub\\a.md", "c:\\proj\\old", "C:\\Proj\\new", true)).toBe(
      "C:\\Proj\\new\\sub\\a.md"
    );
    expect(rebaseWorkspacePath("C:\\Proj\\old2\\a.md", "C:\\Proj\\old", "C:\\Proj\\new", true)).toBe(
      "C:\\Proj\\old2\\a.md"
    );
    expect(rebaseWorkspacePath("C:\\Proj\\foo.md", "C:\\Proj\\foo.md", "C:\\Proj\\Foo.md", false)).toBe(
      "C:\\Proj\\Foo.md"
    );

    expect(resolvePathWithinRoot("../img/a.png", "C:\\Proj\\docs", "c:\\proj")).toBe("c:\\proj\\img\\a.png");
    expect(resolvePathWithinRoot("../../outside.png", "C:\\Proj\\docs", "C:\\Proj")).toBeNull();
    expect(resolvePathWithinRoot("../../../etc/passwd", "/proj/docs", "/")).toBeNull();

    expect(pathToFileUrl("C:\\Users\\Alice\\my doc #1.md")).toBe("file:///C:/Users/Alice/my%20doc%20%231.md");
    expect(pathToFileUrl("/Users/alice/my doc.md")).toBe("file:///Users/alice/my%20doc.md");
    expect(pathToFileUrl("\\\\server\\share\\file.md")).toBe("file://server/share/file.md");

    expect(fileUrlToWorkspacePath("file:///C:/Users/Alice/my%20doc.md", "C:\\Users\\Alice")).toBe(
      "C:\\Users\\Alice\\my doc.md"
    );
    expect(fileUrlToWorkspacePath("file://localhost/C:/Users/Alice/doc.md")).toBe("C:/Users/Alice/doc.md");
    expect(fileUrlToWorkspacePath("file:///Users/alice/doc.md")).toBe("/Users/alice/doc.md");
    expect(alignPathToRoot("c:/proj/sub/a.md", "C:\\Proj")).toBe("C:\\Proj\\sub\\a.md");

    expect(computeRelativePosixHref("C:\\Proj\\assets\\a b.png", "c:\\proj\\docs")).toBe(
      "../assets/a%20b.png"
    );
    expect(computeRelativePosixHref("D:\\Other\\a.png", "C:\\Proj\\docs")).toBe("file:///D:/Other/a.png");

    expect(isSafeRelativeSubpath("docs\\sub")).toBe(true);
    expect(isSafeRelativeSubpath("docs\\..\\secret")).toBe(false);
    expect(isSafeRelativeSubpath("C:\\Proj\\docs")).toBe(false);
    expect(isSafeRelativeSubpath("/etc/passwd")).toBe(false);
  });
});

describe("R5-P1-16: All frontend Windows path sites", () => {
  it("resolves Windows relative images, Markdown file links, and attachment links without bogus leading /", () => {
    expect(
      resolveRelativeLocalImagePath(
        "../assets/chart.png",
        "C:\\Users\\Alice\\WinProj\\docs\\plan.md",
        "c:\\users\\alice\\winproj"
      )
    ).toBe("c:\\users\\alice\\winproj\\assets\\chart.png");
    expect(
      resolveRelativeLocalImagePath(
        "../../escape.png",
        "C:\\Users\\Alice\\WinProj\\docs\\plan.md",
        "C:\\Users\\Alice\\WinProj"
      )
    ).toBeNull();

    expect(
      computeRelativeMarkdownHref(
        "C:\\Users\\Alice\\WinProj\\assets\\pic.png",
        "c:\\users\\alice\\winproj\\docs\\plan.md",
        winProject.path
      )
    ).toBe("../assets/pic.png");

    expect(
      formatPickedAttachmentsAsMarkdown(
        [
          {
            kind: "file",
            label: "Report 1.pdf",
            target: "D:\\External\\Report 1.pdf",
            absPath: "D:\\External\\Report 1.pdf",
            isExternal: true,
            isImage: false,
          },
        ],
        "C:\\Users\\Alice\\WinProj\\docs\\plan.md",
        winProject.path
      )
    ).toBe("[Report 1.pdf](file:///D:/External/Report%201.pdf)\n");

    const onOpenLocalFile = vi.fn();
    render(
      <MarkdownView
        content={[
          "[RelSpec](./sub/spec.md#L18)",
          "[PdfRef](file:///C:/Users/Alice/WinProj/docs/plan.pdf#p3&quote=summary)",
          "[BareWin](C:\\Users\\Alice\\WinProj\\README.md)",
          "[UnknownProto](smb://server/share/file.md)",
        ].join("\n\n")}
        documentFilePath="C:\\Users\\Alice\\WinProj\\docs\\index.md"
        projectRoot={winProject.path}
        onOpenLocalFile={onOpenLocalFile}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /RelSpec/i }));
    expect(onOpenLocalFile).toHaveBeenLastCalledWith(
      "C:\\Users\\Alice\\WinProj\\docs\\sub\\spec.md",
      18,
      undefined
    );

    fireEvent.click(screen.getByRole("button", { name: /PdfRef/i }));
    expect(onOpenLocalFile).toHaveBeenLastCalledWith("C:\\Users\\Alice\\WinProj\\docs\\plan.pdf", undefined, {
      kind: "pdf",
      page: 3,
      quote: "summary",
    });

    fireEvent.click(screen.getByRole("button", { name: /BareWin/i }));
    expect(onOpenLocalFile).toHaveBeenLastCalledWith(
      "C:\\Users\\Alice\\WinProj\\README.md",
      undefined,
      undefined
    );

    expect(screen.queryByRole("button", { name: /UnknownProto/i })).toBeNull();
  });

  it("handles RightWorkbenchTypes, RightWorkbenchPane, RightWorkbenchTabBody, and ProjectPathChanges on Windows", () => {
    const built = buildFileEntryFromPath("c:/users/alice/winproj/src/App.tsx", `${winProject.path}\\`);
    expect(built).toMatchObject({
      name: "App.tsx",
      path: "C:\\Users\\Alice\\WinProj\\src\\App.tsx",
      relativePath: "src/App.tsx",
      ext: ".tsx",
    });

    const tabs: RightTabItem[] = [
      {
        id: "preview:c:\\users\\alice\\winproj\\docs\\a.md",
        kind: "preview",
        title: "a.md",
        entry: { ...makeWinEntry("docs/a.md"), path: "c:\\users\\alice\\winproj\\docs\\a.md" },
        initialMode: "preview",
      },
      {
        id: "preview:C:\\Users\\Alice\\WinProj\\docs2\\b.md",
        kind: "preview",
        title: "b.md",
        entry: makeWinEntry("docs2/b.md"),
        initialMode: "preview",
      },
    ];
    const deletedOutcome = resolveTabsAfterFileDeleted(
      tabs,
      tabs[0]!.id,
      "s1",
      "C:\\Users\\Alice\\WinProj\\docs",
      true
    );
    expect(deletedOutcome.changed).toBe(true);
    expect(deletedOutcome.nextTabs.map((item) => item.id)).toEqual([tabs[1]!.id]);

    const change = {
      root: winProject.path,
      from: "C:\\Users\\Alice\\WinProj\\docs",
      to: "C:\\Users\\Alice\\WinProj\\archive\\docs",
      directory: true,
    };
    expect(movedPath("c:\\users\\alice\\winproj\\docs\\spec.md", change)).toBe(
      "C:\\Users\\Alice\\WinProj\\archive\\docs\\spec.md"
    );
    expect(movedRelative("docs\\spec.md", change)).toBe("archive/docs/spec.md");
    const renamedEntry = movedEntry(makeWinEntry("docs/spec.md"), change);
    expect(renamedEntry.path).toBe("C:\\Users\\Alice\\WinProj\\archive\\docs\\spec.md");
    expect(renamedEntry.relativePath).toBe("archive/docs/spec.md");
    expect(renamedEntry.name).toBe("spec.md");
    const renamedAtt = movedAttachment(
      {
        id: "att:C:\\Users\\Alice\\WinProj\\docs\\spec.md",
        kind: "file",
        name: "spec.md",
        path: "C:\\Users\\Alice\\WinProj\\docs\\spec.md",
        relativePath: "docs/spec.md",
      },
      change
    );
    expect(renamedAtt.path).toBe("C:\\Users\\Alice\\WinProj\\archive\\docs\\spec.md");
    expect(renamedAtt.relativePath).toBe("archive/docs/spec.md");

    const onOpenFile = vi.fn();
    render(
      <RightWorkbenchTabBody
        tabs={[
          {
            id: "plan_preview:rev-1",
            kind: "plan_preview",
            reviewId: "rev-1",
            sessionId: "s1",
            title: "Plan",
            planMarkdown: "Check [AppLink](file:///C:/Users/Alice/WinProj/src/App.tsx#L12)",
            status: "pending",
          },
        ]}
        activeTabId="plan_preview:rev-1"
        visible
        projectId={winProject.id}
        projectRoot={winProject.path}
        pendingDrafts={[]}
        activePreviewPath={null}
        onRefreshDrafts={async () => {}}
        onAskAiForSelection={noop}
        onOpenFiles={noop}
        onOpenBrowser={noop}
        onOpenChanges={noop}
        onOpenTerminal={noop}
        onOpenFile={onOpenFile}
        onFileRenamed={noop}
        onFileDeleted={noop}
        onSetTabDirty={noop}
        onUpdateTabTitle={noop}
        onUpdateBrowserUrl={noop}
        onApplyDraft={async () => {}}
        onRejectDraft={async () => {}}
        onRegisterActiveTabSendAction={noop}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /AppLink/i }));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "App.tsx",
        path: "C:\\Users\\Alice\\WinProj\\src\\App.tsx",
        relativePath: "src/App.tsx",
      }),
      "preview",
      false,
      12,
      undefined
    );
  });

  it("handles SpaceViewHelpers, SpaceDialogs move guard, UseRightPaneState, UseMatterDrafts, and WorkspaceFileTree on Windows", async () => {
    const dirs = collectProjectDirs(
      winProject.path,
      [makeWinEntry("docs", true)],
      [makeWinEntry("docs/nested/spec.md"), makeWinEntry("src/index.ts")]
    );
    expect(dirs).toEqual([
      "C:\\Users\\Alice\\WinProj",
      "C:\\Users\\Alice\\WinProj\\docs",
      "C:\\Users\\Alice\\WinProj\\docs\\nested",
      "C:\\Users\\Alice\\WinProj\\src",
    ]);

    const crumbs = buildSpaceBreadcrumbs(winProject, "C:\\Users\\Alice\\WinProj\\docs\\nested");
    expect(crumbs).toEqual([
      { label: "WinProj", path: "C:\\Users\\Alice\\WinProj" },
      { label: "docs", path: "C:\\Users\\Alice\\WinProj\\docs" },
      { label: "nested", path: "C:\\Users\\Alice\\WinProj\\docs\\nested" },
    ]);

    const openSpaceFile = vi.fn();
    const { result: paneHandlers } = renderHook(() =>
      useRightPaneHandlers({
        activeProject: winProject,
        setNavTab: async () => true,
        openSpaceFile,
        setShowRightPane: noop,
        setRequestedFilePath: noop,
        setRequestedFileLine: noop,
        setRequestedFileLocation: noop,
        enqueueWebUrl: noop,
        setRequestedArtifact: noop,
        setRequestedPlanReview: noop,
        setRequestedSidechat: noop,
        setRequestedSubagent: noop,
      })
    );
    paneHandlers.current.handleOpenArtifactInSpace("C:\\Users\\Alice\\WinProj\\out\\report.md");
    expect(openSpaceFile).toHaveBeenLastCalledWith("C:\\Users\\Alice\\WinProj\\out\\report.md");
    paneHandlers.current.handleOpenArtifactInSpace("out/draft.md");
    expect(openSpaceFile).toHaveBeenLastCalledWith("C:\\Users\\Alice\\WinProj\\out\\draft.md");

    const inspectProjectFile = vi.fn().mockResolvedValue("ino:42");
    restoreClient = installMockVeloomClient({
      files: {
        inspectProjectFile,
        list: vi.fn(async (dir: string) => {
          if (sameWorkspacePath(dir, winProject.path)) return [makeWinEntry("src", true)];
          if (sameWorkspacePath(dir, "C:\\Users\\Alice\\WinProj\\src")) return [makeWinEntry("src/App.tsx")];
          return [];
        }),
        listProjectFiles: vi.fn(async () => [makeWinEntry("src/App.tsx")]),
      },
    }).restore;

    const { result: draftsHook } = renderHook(() =>
      useMatterDrafts(winProject.id, "s1", null, winProject.path)
    );
    act(() => {
      draftsHook.current.setAttachments([
        {
          id: "att-1",
          kind: "file",
          name: "App.tsx",
          path: "c:\\users\\alice\\winproj\\src\\App.tsx",
          relativePath: "src/App.tsx",
        },
      ]);
    });
    await waitFor(() =>
      expect(inspectProjectFile).toHaveBeenCalledWith(
        "c:\\users\\alice\\winproj\\src\\App.tsx",
        winProject.path
      )
    );

    render(
      <SpaceDialogs
        active
        project={winProject}
        currentDir={winProject.path}
        breadcrumbs={[{ label: winProject.name, path: winProject.path }]}
        isInboxTab={false}
        projectDirs={[
          winProject.path,
          "C:\\Users\\Alice\\WinProj\\docs",
          "C:\\Users\\Alice\\WinProj\\docs\\nested",
          "C:\\Users\\Alice\\WinProj\\docs2",
        ]}
        selection={spaceSelection([], [])}
        statusMessage={null}
        moveTargets={["C:\\Users\\Alice\\WinProj\\docs"]}
        moveDestination={winProject.path}
        moving={false}
        createModal={null}
        createName=""
        renameTarget={null}
        renameValue=""
        onCloseMoveDialog={noop}
        onChangeMoveDestination={noop}
        onConfirmMove={noop}
        onCloseCreateModal={noop}
        onChangeCreateName={noop}
        onSubmitCreate={noop}
        onCloseRename={noop}
        onChangeRenameValue={noop}
        onSubmitRename={noop}
      />
    );
    expect(screen.getByRole("button", { name: /^docs$/i })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: /^docs\/nested$/i })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: /^docs2$/i })).toHaveProperty("disabled", false);
    cleanup();

    render(
      <WorkspaceFileTree
        projectRoot={winProject.path}
        activeFilePath="C:\\Users\\Alice\\WinProj\\src\\App.tsx"
        onOpenFile={noop}
      />
    );
    expect(screen.getByText("WinProj")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("App.tsx")).toBeTruthy());
  });
});

describe("R4-P1-11: Corrupt-PDF back bar & DocumentPreviewTab universal reload", () => {
  it("renders Back, identity, and Reload controls in OfficeDocPreview and SpaceViewEditorStage for corrupt PDFs", async () => {
    const onBack = vi.fn();
    const onReload = vi.fn().mockResolvedValue(true);
    const corruptPdf: OfficePreviewData = {
      kind: "pdf",
      warnings: ["PDF is encrypted or corrupted."],
    };

    render(
      <SpaceViewEditorStage
        project={winProject}
        openFile={makeWinEntry("broken.pdf")}
        active
        fileContent=""
        revision=""
        initialEditorMode="preview"
        spreadsheetData={null}
        officeData={corruptPdf}
        mediaZoom={1}
        externalConflict={false}
        statusMessage={null}
        fileDrafts={[]}
        inlineAiStatus={null}
        getSelectedAnchor={() => undefined}
        onReturnToDirectory={onBack}
        onReloadFromDisk={onReload}
        onDismissConflict={noop}
        onChangeMediaZoom={noop}
        onUpdateSavedContent={noop}
        onStatusMessage={noop}
        onDirtyChange={noop}
        onRecordAnchor={noop}
        onHandleOfficeAnchor={noop}
        onOpenLocalEntry={noop}
        onRefreshFiles={async () => {}}
        onAskAiInChat={noop}
      />
    );

    expect(await screen.findByText(/encrypted or corrupted/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t("sf.common.backToFiles") }));
    expect(onBack).toHaveBeenCalledTimes(1);

    const reloadButtons = screen.getAllByRole("button", { name: t("cm.doc.reloadFile") });
    expect(reloadButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(reloadButtons[0]!);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("shows Reload retry button in DocumentPreviewTab for non-mindmap read errors and recovers on retry", async () => {
    let attempt = 0;
    restoreClient = installMockVeloomClient({
      files: {
        readText: vi.fn(async () => {
          attempt += 1;
          if (attempt === 1) throw new Error("Transient I/O failure");
          return { content: "# Recovered Document", revision: "rev-2", size: 20 };
        }),
        watchFile: vi.fn(async () => ({ ok: true })),
        unwatchFile: vi.fn(async () => ({ ok: true })),
        setActiveCanvas: vi.fn(async () => ({ ok: true })),
      },
    }).restore;

    render(
      <DocumentPreviewTab
        projectRoot="/work/proj"
        entry={{
          name: "notes.md",
          path: "/work/proj/notes.md",
          relativePath: "notes.md",
          isDirectory: false,
          size: 32,
          ext: ".md",
        }}
        active
        onAskAiForSelection={noop}
      />
    );

    await waitFor(() => expect(screen.getByText(/Transient I\/O failure/i)).toBeTruthy());
    const reloadBtn = screen.getByRole("button", { name: t("cm.doc.reloadFile") });
    fireEvent.click(reloadBtn);

    await waitFor(() => expect(screen.getByText("Recovered Document")).toBeTruthy());
    expect(attempt).toBe(2);
  });
});

describe("R4-P2-15: Space vs Right Workbench parity", () => {
  it("renders slide navigation capsule in PptLightweightEditor compact mode", () => {
    render(
      <PptLightweightEditor
        relativePath="deck.pptx"
        displayName="deck.pptx"
        filePath="/work/deck.pptx"
        projectRoot="/work"
        slides={[
          { slideNumber: 1, title: "Intro", notes: "", blocks: [{ id: "b1", kind: "title", text: "Intro" }] },
          {
            slideNumber: 2,
            title: "Metrics",
            notes: "",
            blocks: [{ id: "b2", kind: "title", text: "Metrics" }],
          },
        ]}
        initialSlideIndex={0}
        compact
        backLabel={t("sf.common.backToFiles")}
        onExitEditMode={noop}
        onSaved={noop}
      />
    );

    expect(screen.getByRole("group", { name: t("sf.office.slideNavAria") })).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t("sf.office.nextSlide") }));
    expect(screen.getByText("2 / 2")).toBeTruthy();
  });

  it("propagates repeated lineSeq jumps and recovers from stale-revision AI draft conflicts in SpaceViewEditorStage", async () => {
    const readText = vi.fn(async () => ({
      content: "line 1\nupdated on disk\n",
      revision: "rev-2",
      size: 24,
    }));
    const resolveDraft = vi.fn(async () => ({ ok: false, error: "Revision conflict" }));
    restoreClient = installMockVeloomClient({
      files: {
        readText,
        resolveDraft,
      },
    }).restore;

    const draft: CanvasDraftRecord = {
      draftId: "draft-1",
      filePath: "/work/a/note.md",
      targetId: "note.md",
      originalText: "line 2",
      replacement: "line 2 revised",
      rationale: "Refine wording",
      status: "pending",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const onUpdateSavedContent = vi.fn();
    const onExternalConflict = vi.fn();
    const mdEntry: FileEntry = {
      name: "note.md",
      path: "/work/a/note.md",
      relativePath: "note.md",
      isDirectory: false,
      size: 20,
      ext: ".md",
    };

    const firstLoc: SearchLocation = { kind: "line", line: 2, column: 1 };
    const { rerender } = render(
      <SpaceViewEditorStage
        project={{ id: "p1", name: "A", path: "/work/a", createdAt: "", lastOpenedAt: "" }}
        openFile={mdEntry}
        active
        fileContent={"line 1\nline 2\nline 3\n"}
        revision="rev-1"
        initialEditorMode="edit"
        location={firstLoc}
        spreadsheetData={null}
        officeData={null}
        mediaZoom={1}
        externalConflict={false}
        onExternalConflict={onExternalConflict}
        statusMessage={null}
        fileDrafts={[draft]}
        inlineAiStatus={null}
        getSelectedAnchor={() => undefined}
        onReturnToDirectory={noop}
        onReloadFromDisk={async () => true}
        onDismissConflict={noop}
        onChangeMediaZoom={noop}
        onUpdateSavedContent={onUpdateSavedContent}
        onStatusMessage={noop}
        onDirtyChange={noop}
        onRecordAnchor={noop}
        onHandleOfficeAnchor={noop}
        onOpenLocalEntry={noop}
        onRefreshFiles={async () => {}}
        onAskAiInChat={noop}
      />
    );

    const textarea = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.selectionStart).toBe(7));

    // Simulate user moving caret back to 0, then re-clicking the exact same line target
    textarea.setSelectionRange(0, 0);
    rerender(
      <SpaceViewEditorStage
        project={{ id: "p1", name: "A", path: "/work/a", createdAt: "", lastOpenedAt: "" }}
        openFile={mdEntry}
        active
        fileContent={"line 1\nline 2\nline 3\n"}
        revision="rev-1"
        initialEditorMode="edit"
        location={{ kind: "line", line: 2, column: 1 }}
        spreadsheetData={null}
        officeData={null}
        mediaZoom={1}
        externalConflict={false}
        onExternalConflict={onExternalConflict}
        statusMessage={null}
        fileDrafts={[draft]}
        inlineAiStatus={null}
        getSelectedAnchor={() => undefined}
        onReturnToDirectory={noop}
        onReloadFromDisk={async () => true}
        onDismissConflict={noop}
        onChangeMediaZoom={noop}
        onUpdateSavedContent={onUpdateSavedContent}
        onStatusMessage={noop}
        onDirtyChange={noop}
        onRecordAnchor={noop}
        onHandleOfficeAnchor={noop}
        onOpenLocalEntry={noop}
        onRefreshFiles={async () => {}}
        onAskAiInChat={noop}
      />
    );
    await waitFor(() => expect(textarea.selectionStart).toBe(7));

    // Make local edit so editor is dirty, then click Accept on the AI draft -> triggers external conflict recovery
    fireEvent.change(textarea, { target: { value: "line 1\nline 2 local\nline 3\n" } });
    fireEvent.click(screen.getByRole("button", { name: /Review 1 change/i }));
    const acceptBtn = await screen.findByRole("button", { name: t("mr.common.accept") });
    fireEvent.click(acceptBtn);

    await waitFor(() => expect(resolveDraft).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(readText).toHaveBeenCalledWith("/work/a/note.md", "/work/a"));
    await waitFor(() => expect(onExternalConflict).toHaveBeenCalledTimes(1));
  });

  it("refreshes clean SpaceViewEditorStage content from disk when AI draft accept hits stale revision", async () => {
    const readText = vi.fn(async () => ({
      content: "line 1\nfresh disk body\n",
      revision: "rev-9",
      size: 24,
    }));
    const resolveDraft = vi.fn(async () => ({ ok: false, error: "Stale revision" }));
    restoreClient = installMockVeloomClient({
      files: {
        readText,
        resolveDraft,
      },
    }).restore;

    const draft: CanvasDraftRecord = {
      draftId: "draft-clean",
      filePath: "/work/a/clean.md",
      targetId: "clean.md",
      originalText: "old line",
      replacement: "new line",
      rationale: "Polish line",
      status: "pending",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const onUpdateSavedContent = vi.fn();
    const onExternalConflict = vi.fn();
    const mdEntry: FileEntry = {
      name: "clean.md",
      path: "/work/a/clean.md",
      relativePath: "clean.md",
      isDirectory: false,
      size: 20,
      ext: ".md",
    };

    render(
      <SpaceViewEditorStage
        project={{ id: "p1", name: "A", path: "/work/a", createdAt: "", lastOpenedAt: "" }}
        openFile={mdEntry}
        active
        fileContent={"line 1\nold line\n"}
        revision="rev-1"
        initialEditorMode="edit"
        spreadsheetData={null}
        officeData={null}
        mediaZoom={1}
        externalConflict={false}
        onExternalConflict={onExternalConflict}
        statusMessage={null}
        fileDrafts={[draft]}
        inlineAiStatus={null}
        getSelectedAnchor={() => undefined}
        onReturnToDirectory={noop}
        onReloadFromDisk={async () => true}
        onDismissConflict={noop}
        onChangeMediaZoom={noop}
        onUpdateSavedContent={onUpdateSavedContent}
        onStatusMessage={noop}
        onDirtyChange={noop}
        onRecordAnchor={noop}
        onHandleOfficeAnchor={noop}
        onOpenLocalEntry={noop}
        onRefreshFiles={async () => {}}
        onAskAiInChat={noop}
      />
    );

    await screen.findByRole("textbox");
    fireEvent.click(screen.getByRole("button", { name: /Review 1 change/i }));
    fireEvent.click(await screen.findByRole("button", { name: t("mr.common.accept") }));

    await waitFor(() =>
      expect(onUpdateSavedContent).toHaveBeenCalledWith("line 1\nfresh disk body\n", "rev-9")
    );
    expect(onExternalConflict).not.toHaveBeenCalled();
  });
});

describe("R4-P1-08 & R4-P2-16: IME guards (SpaceDialogs/WorkspaceFileTree) and OfficeDocPreview aria-label", () => {
  it("blocks Enter submission during IME composition (isComposing and keyCode 229) in SpaceDialogs", () => {
    const onSubmitCreate = vi.fn();
    const { rerender } = render(
      <SpaceDialogs
        active
        project={winProject}
        currentDir={winProject.path}
        breadcrumbs={[{ label: winProject.name, path: winProject.path }]}
        isInboxTab={false}
        projectDirs={[winProject.path]}
        selection={spaceSelection([], [])}
        statusMessage={null}
        moveTargets={null}
        moveDestination={winProject.path}
        moving={false}
        createModal="markdown"
        createName="Draft"
        renameTarget={null}
        renameValue=""
        onCloseMoveDialog={noop}
        onChangeMoveDestination={noop}
        onConfirmMove={noop}
        onCloseCreateModal={noop}
        onChangeCreateName={noop}
        onSubmitCreate={onSubmitCreate}
        onCloseRename={noop}
        onChangeRenameValue={noop}
        onSubmitRename={noop}
      />
    );
    const createInput = screen.getByRole("textbox");
    fireEvent.keyDown(createInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(createInput, { key: "Enter", keyCode: 229 });
    expect(onSubmitCreate).not.toHaveBeenCalled();
    fireEvent.keyDown(createInput, { key: "Enter" });
    expect(onSubmitCreate).toHaveBeenCalledTimes(1);

    const onSubmitRename = vi.fn();
    rerender(
      <SpaceDialogs
        active
        project={winProject}
        currentDir={winProject.path}
        breadcrumbs={[{ label: winProject.name, path: winProject.path }]}
        isInboxTab={false}
        projectDirs={[winProject.path]}
        selection={spaceSelection([], [])}
        statusMessage={null}
        moveTargets={null}
        moveDestination={winProject.path}
        moving={false}
        createModal={null}
        createName=""
        renameTarget={makeWinEntry("old.md")}
        renameValue="new.md"
        onCloseMoveDialog={noop}
        onChangeMoveDestination={noop}
        onConfirmMove={noop}
        onCloseCreateModal={noop}
        onChangeCreateName={noop}
        onSubmitCreate={onSubmitCreate}
        onCloseRename={noop}
        onChangeRenameValue={noop}
        onSubmitRename={onSubmitRename}
      />
    );
    const renameInput = screen.getByRole("textbox");
    fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(renameInput, { key: "Enter", keyCode: 229 });
    expect(onSubmitRename).not.toHaveBeenCalled();
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(onSubmitRename).toHaveBeenCalledTimes(1);
  });

  it("blocks Enter/Escape during IME composition in WorkspaceFileTree search input", async () => {
    const targetEntry = makeWinEntry("readme.md");
    const onOpenFile = vi.fn();
    restoreClient = installMockVeloomClient({
      files: {
        list: vi.fn(async () => [targetEntry]),
        listProjectFiles: vi.fn(async () => [targetEntry]),
      },
    }).restore;

    render(<WorkspaceFileTree projectRoot={winProject.path} onOpenFile={onOpenFile} />);
    const searchInput = screen.getByRole("textbox", { name: t("sf.tree.searchAria") }) as HTMLInputElement;
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: "read" } });
    await waitFor(() => expect(screen.getByText(/Found 1 matching/i)).toBeTruthy());

    fireEvent.keyDown(searchInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(searchInput, { key: "Enter", keyCode: 229 });
    expect(onOpenFile).not.toHaveBeenCalled();

    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(searchInput, { key: "Escape", keyCode: 229 });
    expect(searchInput.value).toBe("read");

    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onOpenFile).toHaveBeenCalledWith(targetEntry);

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
  });

  it("exposes aria-label on OfficeDocPreview FloatingSelectionBar and clear-anchor button", () => {
    const pptData: OfficePreviewData = {
      kind: "ppt",
      pptSlides: [
        {
          slideNumber: 1,
          title: "Overview",
          notes: "",
          blocks: [{ id: "b1", kind: "title", text: "Overview Title" }],
        },
      ],
    };

    render(
      <OfficeDocPreview
        relativePath="slides\\deck.pptx"
        data={pptData}
        onAnchorChange={noop}
        onAskAi={noop}
      />
    );

    expect(screen.getByText("deck.pptx")).toBeTruthy();
    fireEvent.click(screen.getByText("Overview Title"));

    const floatingBar = document.body.querySelector(".vl-doc-selection-float");
    expect(floatingBar).toBeTruthy();
    expect(floatingBar?.getAttribute("aria-label")).toBe(t("sf.office.slideToolbarAria"));

    const clearBtn = screen.getByRole("button", { name: t("sf.common.clearAnchor") });
    expect(clearBtn.getAttribute("aria-label")).toBe(t("sf.common.clearAnchor"));
  });
});
