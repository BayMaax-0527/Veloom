import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import { createDefaultMindMap } from "@veloom/shared/Mindmap.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { CanvasDraftRecord, FileEntry, ProjectRecord, SearchLocation } from "@veloom/shared/Types.js";
import type { WorkbenchStateUpdatePayload } from "@veloom/shared/WorkbenchWindowTypes.js";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";
import { MindMapModals } from "./mindmap/MindMapModals.js";
import { SpaceCsvDraftBanner } from "./SpaceCsvDraftBanner.js";
import { findAndFocusDetachedFile, useSpaceDetachedWindowSync } from "./SpaceDetachedBridge.js";
import { SpaceExtraFormatStage } from "./SpaceExtraFormatStage.js";
import { spaceSelection } from "./SpaceSelection.js";
import { SpaceView } from "./SpaceView.js";
import { publishProjectFileDeleted, subscribeProjectFileDeleted } from "./SpaceViewHelpers.js";
import { useMarkdownRevisions } from "./UseMarkdownRevisions.js";
import { createSpaceFileMutations } from "./UseSpaceFileMutations.js";
import { useSpaceFileSync } from "./UseSpaceFileSync.js";

const project: ProjectRecord = {
  id: "proj-w5",
  name: "Wave5",
  path: "/workspace/wave5",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};

function makeEntry(relativePath: string, isDirectory = false): FileEntry {
  const name = relativePath.split("/").pop() ?? relativePath;
  const dot = !isDirectory ? name.lastIndexOf(".") : -1;
  return {
    name,
    path: `${project.path}/${relativePath}`,
    relativePath,
    isDirectory,
    size: isDirectory ? 0 : 128,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
  };
}

function makeDraft(overrides: Partial<CanvasDraftRecord> = {}): CanvasDraftRecord {
  return {
    draftId: "d-1",
    targetId: "data.csv",
    projectRoot: project.path,
    filePath: `${project.path}/data.csv`,
    kind: "text",
    status: "pending",
    baseRevision: "r1",
    originalText: "a,b",
    replacement: "a,c",
    rationale: "Update value",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Wave 5 Space, Editors & RevisionReviewLayer audit fixes", () => {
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
    vi.restoreAllMocks();
  });

  it("P2-R1-D-P0-2: prompts dirty manual Space editor when peer detached window opens same file", async () => {
    let listener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onStateUpdated: (cb) => {
          listener = cb;
          return () => {
            listener = null;
          };
        },
      },
    }));
    const openFile = makeEntry("report.docx");
    const exitSpy = vi.fn();
    const toastSpy = vi.fn();

    render(
      <>
        <ConfirmDialogHost />
        <FloatingToastViewport scope="app" />
      </>
    );

    renderHook(() => {
      const dirtyRef = useRef(true);
      const manualRef = useRef(true);
      return useSpaceDetachedWindowSync({
        project,
        openFile,
        dirtyRef,
        manualDirtyEditorRef: manualRef,
        exitOpenFileImmediately: exitSpy,
        onInfoToast: toastSpy,
      });
    });

    await act(async () => {
      listener?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: project.id,
          projectRoot: project.path,
          projectName: project.name,
          activeSessionId: "",
          tabs: [],
          activeTabId: "",
        },
        windows: [
          {
            windowId: "det-1",
            projectId: project.id,
            projectRoot: project.path,
            projectName: project.name,
            title: "Detached",
            tabCount: 1,
            activeTabId: `preview:${openFile.path}`,
            openFilePaths: [openFile.path],
          },
        ],
        dropTarget: null,
        maxDetachedWindows: 4,
        reason: "open_file",
      });
    });

    await screen.findByText(t("sf.space.manualDirtyDetachTitle"));
    expect(exitSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: t("sf.space.manualDirtyDetachConfirm") }));
    await waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
  });

  it("P2-R1-D-P0-3: publishes deletion events locally without duplicate delivery", () => {
    const received: string[] = [];
    const unsub = subscribeProjectFileDeleted((detail) => received.push(detail.path));
    try {
      publishProjectFileDeleted({ root: project.path, path: `${project.path}/a.md`, directory: false });
      expect(received).toEqual([`${project.path}/a.md`]);
    } finally {
      unsub();
    }
  });

  it("P2-R1-D-P1-2: rebaseRevisionBase keeps accepted AI edits out of manual revisions", () => {
    const commitChange = vi.fn();
    const { result, rerender } = renderHook(
      ({ draft }) =>
        useMarkdownRevisions({
          draft,
          body: draft,
          mode: "edit",
          isMarkdown: true,
          effectiveDocumentTitle: "doc.md",
          setMode: vi.fn(),
          commitChange,
          flashToast: vi.fn(),
        }),
      { initialProps: { draft: "hello world" } }
    );

    act(() => result.current.toggleRevisionMode());
    expect(result.current.revisionActive).toBe(true);

    // Simulate accepting an AI edit ("world" -> "veloom") and rebasing revisionBase
    act(() => {
      result.current.rebaseRevisionBase((base) => base.replace("world", "veloom"));
    });
    rerender({ draft: "hello veloom" });
    expect(result.current.manualRevisions).toHaveLength(0);

    // Clicking Revert All reverts to "hello veloom", never back to "hello world"
    act(() => result.current.rejectAllRevisions());
    expect(commitChange).toHaveBeenCalledWith("hello veloom", true);
  });

  it("P2-R1-D-P1-3 & P2-R1-D-P2-1: shows AI banner for mixed unanchored drafts and cycles to drawer", async () => {
    const host = document.createElement("div");
    const scroller = document.createElement("div");
    scroller.className = "cm-scroller";
    const content = document.createElement("div");
    content.className = "cm-content";
    content.textContent = "line one visible";
    scroller.appendChild(content);
    host.appendChild(scroller);
    document.body.appendChild(host);

    const drafts = [
      makeDraft({ draftId: "anchored", originalText: "line one", replacement: "LINE ONE" }),
      makeDraft({ draftId: "missing", originalText: "offscreen-snippet", replacement: "UPDATED" }),
    ];

    const { rerender } = render(
      <RevisionReviewLayer
        hostRef={{ current: host }}
        body="line one visible"
        viewMode="source"
        revisionActive={false}
        revisions={[]}
        onResolve={vi.fn()}
        onAcceptAll={vi.fn()}
        onRejectAll={vi.fn()}
        onExitRevision={vi.fn()}
        aiDrafts={drafts}
        browseAiSignal={0}
        hideAiBanner
      />
    );

    await screen.findByText(t("mr.rev.expandList", { count: 2 }));

    // Clicking browseAiSignal cycles into drawer when unanchored drafts exist
    rerender(
      <RevisionReviewLayer
        hostRef={{ current: host }}
        body="line one visible"
        viewMode="source"
        revisionActive={false}
        revisions={[]}
        onResolve={vi.fn()}
        onAcceptAll={vi.fn()}
        onRejectAll={vi.fn()}
        onExitRevision={vi.fn()}
        aiDrafts={drafts}
        browseAiSignal={1}
        hideAiBanner
      />
    );
    await screen.findByRole("dialog", { name: t("mr.rev.aiSuggestion") });

    host.remove();
  });

  it("P2-R1-D-P1-4 & P2-R3-D-P2-8: confirms single-item file vs folder delete and formats Windows duplicate basename", async () => {
    const deleteItem = vi.fn(async () => ({ ok: true }));
    const duplicateItem = vi.fn(async () => ({ ok: true, newPath: "C:\\proj\\sub\\copy.md" }));
    ({ restore: restoreClient } = installMockVeloomClient({
      files: { deleteItem, duplicateItem },
    }));
    const setStatusMessage = vi.fn();

    render(<ConfirmDialogHost />);

    const mutations = createSpaceFileMutations({
      projectRoot: project.path,
      currentDir: project.path,
      openFile: null,
      createModal: null,
      createName: "",
      renameTarget: null,
      renameValue: "",
      moveTargets: null,
      moveDestination: "",
      moving: false,
      selectedPaths: [],
      hiddenPaths: new Set(),
      setCreateModal: vi.fn(),
      setCreateName: vi.fn(),
      setRenameTarget: vi.fn(),
      setRenameValue: vi.fn(),
      setMoveTargets: vi.fn(),
      setMoveDestination: vi.fn(),
      setMoving: vi.fn(),
      setOpenFile: vi.fn(),
      clearSelected: vi.fn(),
      setSelectionMode: vi.fn(),
      setStatusMessage,
      refreshFiles: vi.fn(async () => {}),
      openEntry: vi.fn(async () => true),
    });

    const folder = makeEntry("important-folder", true);
    const deletePromise = mutations.handleDelete(folder);
    await screen.findByText(
      t("sf.tree.trashConfirmDesc", {
        target: t("sf.tree.trashFolderTarget", { name: folder.name }),
      })
    );
    fireEvent.click(screen.getByRole("button", { name: t("common.cancel") }));
    await deletePromise;
    expect(deleteItem).not.toHaveBeenCalled();

    const file = makeEntry("note.md");
    const deleteFilePromise = mutations.handleDelete(file);
    await screen.findByText(
      t("sf.tree.trashConfirmDesc", {
        target: t("sf.tree.trashFileTarget", { name: file.name }),
      })
    );
    fireEvent.click(screen.getByRole("button", { name: t("sf.common.moveToTrash") }));
    await deleteFilePromise;
    expect(deleteItem).toHaveBeenCalledWith(file.path, project.path);

    await mutations.handleDuplicate(file);
    expect(setStatusMessage).toHaveBeenCalledWith(t("cm.spaceMut.duplicatedItem", { name: "copy.md" }));
  });

  it("P2-R1-D-P1-6: re-checks disk freshness on active false->true and does not drop rapid watch events by 1.6s timer", async () => {
    const inspectProjectFile = vi.fn(async () => "id-v2");
    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        inspectProjectFile,
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
        list: async () => [],
        listProjectFiles: async () => [],
      },
    }));
    const openFile = makeEntry("notes.md");
    const openEntry = vi.fn(async () => true);
    const refreshFiles = vi.fn(async () => {});
    const onSynced = vi.fn();

    const { rerender } = renderHook(
      ({ active, signal }: { active: boolean; signal: { filePath: string; seq: number } | null }) => {
        const activeRef = useRef(active);
        activeRef.current = active;
        const visitedFiles = useRef(new Map([[openFile.path, "id-v1"]]));
        const selectedAnchor = useRef(null);
        const lastSelfSaveAtRef = useRef(Date.now());
        const lastHandledWatchSeqRef = useRef(0);
        return useSpaceFileSync({
          active,
          activeRef,
          projectRoot: project.path,
          openFile,
          revision: "rev-1",
          officeData: null,
          initialEditorMode: "preview",
          fileChangedSignal: signal,
          visitedFiles,
          selectedAnchor,
          lastSelfSaveAtRef,
          lastHandledWatchSeqRef,
          bumpOrganizerTree: vi.fn(),
          refreshFiles,
          openEntry,
          onSyncedExternalToast: onSynced,
        });
      },
      { initialProps: { active: false, signal: null as { filePath: string; seq: number } | null } }
    );

    rerender({ active: true, signal: null });
    await waitFor(() => expect(inspectProjectFile).toHaveBeenCalledWith(openFile.path, project.path));
    await waitFor(() => expect(openEntry).toHaveBeenCalledWith(openFile, "preview", "watch", false));

    openEntry.mockClear();
    rerender({ active: true, signal: { filePath: openFile.path, seq: 1 } });
    await waitFor(() => expect(openEntry).toHaveBeenCalledWith(openFile, "preview", "watch", false));
  });

  it("P2-R1-D-P1-7: forwards targetLine and location in findAndFocusDetachedFile", async () => {
    const findDetachedFile = vi.fn(async () => ({ found: true, windowId: "det-1" as const }));
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: { findDetachedFile },
    }));
    const loc: SearchLocation = { kind: "line", line: 42, column: 3 };
    await findAndFocusDetachedFile({
      projectId: project.id,
      projectRoot: project.path,
      filePath: `${project.path}/doc.md`,
      focusIfFound: true,
      targetLine: 42,
      location: loc,
    });
    expect(findDetachedFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: `${project.path}/doc.md`,
        focusIfFound: true,
        targetLine: 42,
        location: loc,
      })
    );
  });

  it("P2-R1-D-P1-8: renders SpaceCsvDraftBanner for non-office CSV drafts", async () => {
    const onSwitch = vi.fn();
    const onAccept = vi.fn(async () => {});
    const onReject = vi.fn(async () => {});
    const draft = makeDraft();

    render(
      <SpaceCsvDraftBanner
        projectRoot={project.path}
        drafts={[draft]}
        onSwitchToSource={onSwitch}
        onAcceptDraft={onAccept}
        onRejectDraft={onReject}
      />
    );

    expect(screen.getByTestId("csv-draft-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("csv-draft-switch-source"));
    expect(onSwitch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("csv-draft-accept"));
    expect(onAccept).toHaveBeenCalledWith(draft);
    await waitFor(() =>
      expect((screen.getByTestId("csv-draft-reject") as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(screen.getByTestId("csv-draft-reject"));
    expect(onReject).toHaveBeenCalledWith(draft.draftId);
  });

  it("P2-R1-D-P2-4: auto-enables batch bar on Cmd/Ctrl-click in SpaceView", async () => {
    const file = makeEntry("alpha.md");
    ({ restore: restoreClient } = installMockVeloomClient({
      files: {
        list: async () => [file],
        listProjectFiles: async () => [file],
      },
    }));

    render(
      <SpaceView
        project={project}
        projects={[project]}
        category="all"
        onSelectProject={vi.fn()}
        onPickProject={vi.fn()}
        onAskAiInChat={vi.fn()}
      />
    );

    const row = await screen.findByText("alpha.md");
    fireEvent.click(row, { metaKey: true });
    await screen.findByRole("group", { name: t("sf.catalog.batchBarAria") });
  });

  it("P2-R1-D-P2-5: exposes Annotate/Redact button for workspace images in SpaceExtraFormatStage", () => {
    const img = makeEntry("shot.png");
    render(
      <SpaceExtraFormatStage
        projectRoot={project.path}
        openFile={img}
        isSvg={false}
        isMedia
        mediaZoom={1}
        onChangeMediaZoom={vi.fn()}
        onRefreshFiles={vi.fn(async () => {})}
        onAskAiInChat={vi.fn()}
      />
    );

    const btn = screen.getByTestId("space-image-annotate-btn");
    expect(btn).toBeTruthy();
    fireEvent.click(btn);
    expect(screen.getByRole("toolbar", { name: t("cm.annotate.toolbarAria") })).toBeTruthy();
  });

  it("P2-R1-D-P3-2: protects only root inbox dir, not nested dirs with same basename", () => {
    const rootInbox = makeEntry(SPACE_INBOX_DIR_NAME, true);
    const nestedSameName = makeEntry(`docs/${SPACE_INBOX_DIR_NAME}`, true);
    const sel = spaceSelection([rootInbox, nestedSameName], [rootInbox, nestedSameName]);
    expect(sel.entries).toEqual([nestedSameName]);
  });

  it("P2-R3-D-P2-8: MindMapModals identifies Windows drive paths as internal vs external properly", () => {
    const doc = createDefaultMindMap("Root");
    doc.nodes[doc.rootId]!.refs = [
      { kind: "file", label: "inside.md", target: "C:\\proj\\docs\\inside.md" },
      { kind: "file", label: "outside.md", target: "D:\\other\\outside.md" },
    ];
    render(
      <MindMapModals
        dialog={{ kind: "filePath", nodeId: doc.rootId }}
        dialogValue=""
        dialogError=""
        analysisScope="map"
        selectedCount={1}
        editing
        doc={doc}
        filePath="C:\\proj\\map.vmap"
        projectRoot="c:\\proj"
        hasOpenLocalFile
        onSetDialogValue={vi.fn()}
        onSetAnalysisScope={vi.fn()}
        onClose={vi.fn()}
        onToggleNodeFileRef={vi.fn()}
        onPickItems={vi.fn()}
        onSubmitUrl={vi.fn()}
        onOpenSingleRef={vi.fn()}
        onManageFileRefs={vi.fn()}
        onSubmitAiPrompt={vi.fn()}
      />
    );

    const externalBadges = screen.getAllByText(t("sf.picker.externalBadge"));
    expect(externalBadges).toHaveLength(1);
  });
});
