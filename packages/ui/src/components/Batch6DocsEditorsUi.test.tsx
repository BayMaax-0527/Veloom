import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { t } from "@veloom/shared/I18n.js";
import { parseSurfaceSpec } from "@veloom/shared/surface/SurfaceProtocol.js";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type MindMapDocument, parseMindMapJson } from "../../../shared/src/Mindmap.js";
import type { FileEntry, PdfFormFieldItem, PptSlidePreview } from "../../../shared/src/Types.js";
import { useAppKeyboardShortcuts } from "../app/UseAppKeyboardShortcuts.js";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves, registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { CodeFileEditor, isSensitiveCodeDraftTarget } from "./CodeFileEditor.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { MarkdownView } from "./MarkdownView.js";
import {
  buildSandboxedPrintHtml,
  buildStandaloneDocumentHtml,
  printStandaloneHtml,
} from "./markdown/Export.js";
import { type MarkdownDocAudioBarHandle, MarkdownDocAudioOverlay } from "./markdown/MarkdownDocAudioBar.js";
import { useMarkdownSourceOps } from "./markdown/MarkdownEditorSourceOps.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import { isSafeDocumentUrl, isSafeStandaloneExportUrl } from "./markdown/RichFormatting.js";
import { exportMindMapToFile } from "./mindmap/Export.js";
import { useMindMapGraph } from "./mindmap/UseMindMapGraph.js";
import { PdfAnnotationLayer, PdfFormFieldsPanel } from "./PdfEditOverlays.js";
import { PdfAnchorSelectionBar } from "./PdfPreviewBars.js";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { SpaceViewEditorStage } from "./SpaceViewEditorStage.js";
import * as SpaceViewHelpers from "./SpaceViewHelpers.js";
import { parseExcelInputToOp } from "./SpreadsheetEditHelpers.js";
import AppBlock from "./surface/AppBlock.js";
import { useSurfaceSession } from "./surface/SurfaceSession.js";
import { usePdfWorkbench } from "./UsePdfWorkbench.js";
import { createSpaceFileMutations } from "./UseSpaceFileMutations.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

vi.mock("@xyflow/react", async (original) => ({
  ...(await original<typeof import("@xyflow/react")>()),
  useReactFlow: () => ({ fitView: vi.fn(async () => true) }),
}));

function makeEntry(rel: string, isDirectory = false): FileEntry {
  const name = rel.split("/").pop() ?? rel;
  const dot = isDirectory ? -1 : name.lastIndexOf(".");
  return {
    name,
    path: `/proj/${rel}`,
    relativePath: rel,
    isDirectory,
    size: isDirectory ? 0 : 16,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
  };
}

function setVeloomFiles(files: Record<string, unknown>) {
  (window as unknown as { veloom: unknown }).veloom = { files };
}

function dispatchSandboxMsg(win: Window, data: unknown) {
  const ev = new MessageEvent("message", { origin: "null", data });
  Object.defineProperty(ev, "source", { value: win, configurable: true });
  act(() => {
    window.dispatchEvent(ev);
  });
}

afterEach(() => {
  cleanup();
  resetVeloomClient();
  localStorage.clear();
  vi.restoreAllMocks();
  delete (window as unknown as { veloom?: unknown }).veloom;
});

describe("R1-P2-14: PptLightweightEditor skips decorative/chart blocks and preserves emptied text blocks", () => {
  it("excludes chart/decorative shapes from textareas and preserves emptied text block across structural ops", async () => {
    const editOffice = vi.fn(async (_input: { ops: Array<Record<string, unknown>> }) => ({
      ok: true,
      appliedOps: 2,
      warnings: [],
    }));
    setVeloomFiles({ editOffice });
    const slides: PptSlidePreview[] = [
      {
        slideNumber: 1,
        title: "Q4 Deck",
        notes: "",
        blocks: [
          { id: "b1", kind: "title", text: "Q4 Deck" },
          { id: "b2", kind: "text", text: "Original body" },
          { id: "b3", kind: "shape", text: "Chart: Revenue", decorative: true },
          { id: "b4", kind: "shape", text: "Unmarked shape" },
        ],
      },
      {
        slideNumber: 2,
        title: "Second",
        notes: "",
        blocks: [{ id: "b5", kind: "title", text: "Second" }],
      },
    ];
    render(
      <PptLightweightEditor
        relativePath="deck.pptx"
        displayName="deck.pptx"
        filePath="/proj/deck.pptx"
        projectRoot="/proj"
        slides={slides}
        initialSlideIndex={0}
        backLabel="Back"
        onExitEditMode={vi.fn()}
        onSaved={vi.fn()}
      />
    );

    const textareas = screen.getAllByRole("textbox") as HTMLTextAreaElement[];
    expect(textareas).toHaveLength(3);
    expect(textareas.some((el) => el.value.includes("Chart: Revenue"))).toBe(false);
    expect(textareas.some((el) => el.value.includes("Unmarked shape"))).toBe(false);

    fireEvent.change(textareas[1]!, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: `${t("sf.officeEdit.pptx.moveNext")} #1` }));

    const afterMove = screen.getAllByRole("textbox") as HTMLTextAreaElement[];
    expect(afterMove).toHaveLength(3);
    expect(afterMove[1]!.value).toBe("");

    fireEvent.change(afterMove[1]!, { target: { value: "Restored body" } });
    fireEvent.click(screen.getByRole("button", { name: t("sf.officeEdit.save") }));

    await waitFor(() => expect(editOffice).toHaveBeenCalledOnce());
    const call = editOffice.mock.calls[0]![0] as { ops: Array<Record<string, unknown>> };
    expect(call.ops).toEqual([
      {
        op: "update_shape_text",
        slideNumber: 1,
        matchText: "Original body",
        occurrence: 0,
        newText: "Restored body",
      },
      { op: "move_slide", fromSlide: 1, toSlide: 2 },
    ]);
  });
});

describe("R1-P2-15: parseExcelInputToOp preserves >15-digit integers as strings", () => {
  it("does not coerce long numeric IDs via Number() while keeping safe numbers numeric", () => {
    expect(parseExcelInputToOp("Sheet1", "A1", "123456789012345678").value).toBe("123456789012345678");
    expect(parseExcelInputToOp("Sheet1", "A2", "1000000000000000").value).toBe("1000000000000000");
    expect(parseExcelInputToOp("Sheet1", "A3", "-9007199254740993").value).toBe("-9007199254740993");
    expect(parseExcelInputToOp("Sheet1", "A4", "12345678901234.567").value).toBe("12345678901234.567");
    expect(parseExcelInputToOp("Sheet1", "B1", "999999999999999").value).toBe(999999999999999);
    expect(parseExcelInputToOp("Sheet1", "B2", "-42.5").value).toBe(-42.5);
  });
});

describe("R1-P2-20: PdfAnchorSelectionBar repositions on zoom and resets note draft across selections", () => {
  it("re-measures position when zoom changes and resets noteOpen/noteText when anchor changes", () => {
    let rectTop = 200;
    const getAnchor = vi.fn(() => ({ top: rectTop, bottom: rectTop + 30, left: 100, right: 260 }));
    const onAddNote = vi.fn(async () => true);
    const props = {
      relativePath: "doc.pdf",
      getAnchor,
      editMode: true,
      onAddNote,
      onAskAi: vi.fn(),
      onClear: vi.fn(),
    };
    const { rerender } = render(
      <PdfAnchorSelectionBar
        {...props}
        anchor={{ pageNumber: 1, regionRect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 } }}
        zoom={1}
      />
    );
    const callsBeforeZoom = getAnchor.mock.calls.length;
    rectTop = 340;
    rerender(
      <PdfAnchorSelectionBar
        {...props}
        anchor={{ pageNumber: 1, regionRect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 } }}
        zoom={1.5}
      />
    );
    expect(getAnchor.mock.calls.length).toBeGreaterThan(callsBeforeZoom);

    fireEvent.click(screen.getByTitle(t("sf.pdf.addNoteTitle")));
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Unsaved note for A" } });
    expect(input.value).toBe("Unsaved note for A");

    rerender(
      <PdfAnchorSelectionBar
        {...props}
        anchor={{ pageNumber: 1, regionRect: { x: 0.4, y: 0.5, w: 0.2, h: 0.1 } }}
        zoom={1.5}
      />
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByTitle(t("sf.pdf.addNoteTitle")));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
  });
});

describe("R1-P2-21: UsePdfWorkbench sequence guard & PdfFormFieldsPanel multi-select optionList", () => {
  it("ignores stale inspectPdf response after switching to another PDF", async () => {
    let resolveA!: (v: unknown) => void;
    let resolveB!: (v: unknown) => void;
    const inspectPdf = vi.fn((filePath: string) =>
      filePath.endsWith("a.pdf")
        ? new Promise((r) => {
            resolveA = r;
          })
        : new Promise((r) => {
            resolveB = r;
          })
    );
    setVeloomClient(createMockVeloomClient({ files: { inspectPdf: inspectPdf as never } }));
    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string }) =>
        usePdfWorkbench({ filePath, projectRoot: "/proj", canEdit: true, pdfBase64: "AAA" }),
      { initialProps: { filePath: "/proj/a.pdf" } }
    );

    rerender({ filePath: "/proj/b.pdf" });
    const makeAnnot = (id: string) => ({
      id,
      page: 1,
      indexOnPage: 0,
      kind: "note" as const,
      contents: id,
      author: "",
      rect: { x: 0, y: 0, w: 0.1, h: 0.1 },
    });
    await act(async () => {
      resolveB({ ok: true, pageCount: 1, metadata: {}, annotations: [makeAnnot("b-annot")], formFields: [] });
    });
    await waitFor(() => expect(result.current.annotations[0]?.id).toBe("b-annot"));

    await act(async () => {
      resolveA({ ok: true, pageCount: 1, metadata: {}, annotations: [makeAnnot("a-stale")], formFields: [] });
    });
    expect(result.current.annotations).toHaveLength(1);
    expect(result.current.annotations[0]?.id).toBe("b-annot");
  });

  it("preserves all multi-select optionList items in PdfFormFieldsPanel", () => {
    const fields: PdfFormFieldItem[] = [
      {
        name: "departments",
        type: "optionList",
        value: ["Engineering", "Finance"],
        options: ["Engineering", "Design", "Finance"],
      },
    ];
    const onSave = vi.fn(async () => true);
    render(<PdfFormFieldsPanel fields={fields} saving={false} onSave={onSave} onClose={vi.fn()} />);
    const select = screen.getByLabelText("departments") as HTMLSelectElement;
    expect(select.multiple).toBe(true);
    expect(Array.from(select.selectedOptions, (o) => o.value)).toEqual(["Engineering", "Finance"]);

    fireEvent.click(screen.getByRole("button", { name: t("sf.pdf.formSaveBtn") }));
    expect(onSave).toHaveBeenCalledWith({ departments: ["Engineering", "Finance"] }, false, false);
  });
});

describe("R1-P2-22: ImageZoomStage ignores 0x0 hidden stages and syncs cached fitScale", () => {
  it("does not emit bogus zoom when stage is 0x0 and syncs fitScale when visible", () => {
    function Harness() {
      const [zoom, setZoom] = useState(1);
      return (
        <div>
          <span data-testid="z">{Math.round(zoom * 100)}%</span>
          <ImageZoomStage src="data:image/png;base64,AAA" alt="Chart" zoom={zoom} onZoomChange={setZoom} />
        </div>
      );
    }
    render(<Harness />);
    const img = screen.getByAltText("Chart") as HTMLImageElement;
    const stage = img.parentElement as HTMLDivElement;

    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 0 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 0 });
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1600 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1600 });
    fireEvent.load(img);
    expect(screen.getByTestId("z").textContent).toBe("100%");

    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 432 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 432 });
    fireEvent.click(screen.getByRole("button", { name: t("sf.common.zoomFit") }));
    expect(screen.getByTestId("z").textContent).toBe("25%");
  });
});

describe("R2-P2-14 & R3-P3-05: SurfaceSession preserves concurrent edits & AppBlock resets acceptingRef and strips Bidi", () => {
  it("retries concurrent edits made during a failed SurfaceSession save", async () => {
    let rejectFirstSave!: (err: Error) => void;
    let callIdx = 0;
    const state = vi.fn((req: SurfaceRequest) => {
      callIdx += 1;
      if (callIdx === 1) return Promise.resolve({ revision: 1, changes: {}, canShare: true });
      if (callIdx === 2) {
        return new Promise<never>((_, rej) => {
          rejectFirstSave = rej;
        });
      }
      if (callIdx === 3) return Promise.resolve({ revision: 2, changes: {}, canShare: true });
      return Promise.resolve({ revision: 3, changes: req.save?.changes ?? {}, canShare: true });
    });
    setVeloomClient(createMockVeloomClient({ surface: { state: state as never } }));
    const plan = parseSurfaceSpec(
      JSON.stringify({
        version: 1,
        root: "root",
        state: { count: 0 },
        elements: {
          root: { type: "Card", props: { title: "Calc" }, children: ["slider"] },
          slider: { type: "Slider", props: { label: "Count", min: 0, max: 10, step: 1, bind: "/count" } },
        },
      })
    );
    const location = {
      owner: { kind: "chat" as const, sessionId: "s1", messageId: "m1", blockId: "b1" },
      slot: 0,
    };

    const { result } = renderHook(() => useSurfaceSession(plan, location));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    vi.useFakeTimers();
    try {
      act(() => {
        result.current.session.update({ count: 1 });
      });
      await act(async () => {
        vi.advanceTimersByTime(310);
      });
      expect(state).toHaveBeenCalledTimes(2);

      act(() => {
        result.current.session.update({ count: 2 });
      });
      await act(async () => {
        rejectFirstSave(new Error("conflict"));
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => expect(state).toHaveBeenCalledTimes(4));
    expect(state.mock.calls[3]![0].save).toEqual({ changes: { count: 2 }, revision: 2 });
    expect(result.current.status).toBe("ready");
  });

  it("resets acceptingRef on AppBlock restart and strips Bidi overrides from sandbox intent.text", async () => {
    const sandboxUrl = "veloom-app://sandbox/11111111-2222-3333-4444-555555555555";
    setVeloomClient(createMockVeloomClient({ surface: { app: vi.fn(async () => sandboxUrl) } }));
    let resolvePrefill!: (v: boolean) => void;
    const prefill = vi.fn(
      () =>
        new Promise<boolean>((r) => {
          resolvePrefill = r;
        })
    );

    render(<AppBlock code="<h1>Demo</h1>" active prefill={prefill} />);
    fireEvent.click(screen.getByRole("button", { name: t("ms.app.run") }));
    const frame1 = (await screen.findByTitle(t("ms.app.previewTitle"))) as HTMLIFrameElement;
    const win1 = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(frame1, "contentWindow", { value: win1, configurable: true });
    dispatchSandboxMsg(win1, { type: "ask", text: "Safe \u202eHidden\u2066 text" });

    const body = await screen.findByText("Safe Hidden text");
    expect(body.textContent).not.toContain("\u202e");
    expect(body.textContent).not.toContain("\u2066");
    expect(body.closest("[data-sandbox-origin='veloom-app']")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: t("ms.app.fillDraft") }));
    fireEvent.click(screen.getByRole("button", { name: t("ms.common.stop") }));
    fireEvent.click(screen.getByRole("button", { name: t("ms.app.run") }));

    const frame2 = (await screen.findByTitle(t("ms.app.previewTitle"))) as HTMLIFrameElement;
    const win2 = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(frame2, "contentWindow", { value: win2, configurable: true });
    dispatchSandboxMsg(win2, { type: "ask", text: "After restart" });
    await screen.findByText("After restart");
    resolvePrefill(true);
  });
});

describe("R2-P2-15 & R2-P2-16: Deletion broadcast prevents writeText resurrection & directory rename remaps nested entries", () => {
  it("prevents DocumentPreviewTab from writing back deleted file on unmount and flushes space+workbench in mutations", async () => {
    const writeText = vi.fn(async () => ({ revision: "r2" }));
    const readText = vi.fn(async () => ({ content: "hello", revision: "r1" }));
    setVeloomFiles({
      readText,
      writeText,
      deleteItem: vi.fn(async () => ({ ok: true })),
      moveItems: vi.fn(async () => ({ moved: [{ from: "/proj/a.md", to: "/proj/sub/a.md" }] })),
      watchFile: vi.fn(async () => {}),
      unwatchFile: vi.fn(async () => {}),
      setActiveCanvas: vi.fn(async () => {}),
    });
    const entry = makeEntry("note.txt");
    localStorage.setItem("veloom:md-draft:/proj/note.txt", JSON.stringify({ content: "dirty", savedAt: 1 }));

    const { unmount } = render(
      <DocumentPreviewTab projectRoot="/proj" entry={entry} active onAskAiForSelection={vi.fn()} />
    );
    await waitFor(() => expect(readText).toHaveBeenCalled());

    const mutations = createSpaceFileMutations({
      projectRoot: "/proj",
      currentDir: "/proj",
      openFile: entry,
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
      setStatusMessage: vi.fn(),
      refreshFiles: vi.fn(async () => {}),
      openEntry: vi.fn(async () => true),
    });

    await act(async () => {
      await mutations.handleDelete(entry);
    });
    expect(localStorage.getItem("veloom:md-draft:/proj/note.txt")).toBeNull();
    unmount();
    expect(writeText).not.toHaveBeenCalled();

    const spaceFlush = vi.fn(async () => true);
    const wbFlush = vi.fn(async () => true);
    const unregSpace = registerAutoSaveFlush(spaceFlush, "space");
    const unregWb = registerAutoSaveFlush(wbFlush, "workbench");
    try {
      await mutations.handleDirectMove(["/proj/a.md"], "/proj/sub");
      expect(wbFlush).toHaveBeenCalled();
      expect(spaceFlush).toHaveBeenCalled();
      expect(await flushAllAutoSaves("workbench")).toBe(true);
    } finally {
      unregSpace();
      unregWb();
    }
  });

  it("remaps nested FileEntry paths when renaming an expanded directory and catches search failures", async () => {
    const listMap: Record<string, FileEntry[]> = {
      "/proj": [makeEntry("a", true)],
      "/proj/a": [makeEntry("a/sub", true)],
      "/proj/a/sub": [makeEntry("a/sub/x.ts")],
    };
    const list = vi.fn(async (dir: string) => listMap[dir] ?? []);
    const listProjectFiles = vi.fn(async () => {
      throw new Error("search failed");
    });
    const renameItem = vi.fn(async () => {
      listMap["/proj"] = [makeEntry("a2", true)];
      listMap["/proj/a2"] = [makeEntry("a2/sub", true)];
      listMap["/proj/a2/sub"] = [makeEntry("a2/sub/x.ts")];
      return { ok: true, newPath: "/proj/a2" };
    });
    setVeloomFiles({ list, listProjectFiles, renameItem, revealInFinder: vi.fn() });

    const onOpenFile = vi.fn();
    render(<WorkspaceFileTree projectRoot="/proj" onOpenFile={onOpenFile} />);
    fireEvent.click(await screen.findByText("a"));
    fireEvent.click(await screen.findByText("sub"));
    await screen.findByText("x.ts");

    const searchInput = screen.getByRole("textbox");
    fireEvent.focus(searchInput);
    await waitFor(() => expect(listProjectFiles).toHaveBeenCalled());
    fireEvent.blur(searchInput);

    fireEvent.click(screen.getByRole("button", { name: t("sf.common.itemMoreActions", { name: "a" }) }));
    fireEvent.click(await screen.findByText(t("sf.common.rename")));
    const renameInput = screen.getByDisplayValue("a");
    fireEvent.change(renameInput, { target: { value: "a2" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => expect(renameItem).toHaveBeenCalled());
    await screen.findByText("a2");
    fireEvent.click(await screen.findByText("x.ts"));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/proj/a2/sub/x.ts", relativePath: "a2/sub/x.ts" })
    );
  });
});

describe("R2-P2-18 & R1-P3-05: Hidden media pauses, non-modal overlays use role=region, and seekbar drag cleans up", () => {
  it("pauses audio/video when inactive, keeps global shortcuts working with non-modal overlays, and cleans pointercancel", () => {
    const audioRef = { current: null as MarkdownDocAudioBarHandle | null };
    const { container, rerender, unmount } = render(
      <MarkdownDocAudioOverlay
        ref={audioRef}
        linkedAudioPaths={[".assets/rec.wav"]}
        documentFilePath="/proj/doc.md"
        projectRoot="/proj"
        active
        isDictating={false}
      />
    );
    const audio = container.querySelector("audio") as HTMLAudioElement;
    const pauseSpy = vi.spyOn(audio, "pause").mockImplementation(() => {});
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
    vi.spyOn(audio, "play").mockResolvedValue(undefined);

    act(() => {
      audioRef.current?.toggleFullCard();
    });
    expect(container.querySelector(".vl-doc-audio-card")?.getAttribute("role")).toBe("region");

    const handleNewSession = vi.fn();
    render(
      <PdfAnnotationLayer
        annotations={[
          {
            id: "a1",
            page: 1,
            indexOnPage: 0,
            kind: "note",
            contents: "Hi",
            author: "",
            rect: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
          },
        ]}
        pageNumber={1}
        editMode={false}
        saving={false}
        selectedId="a1"
        onSelect={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(document.querySelector(".vl-pdf-annot-popover")?.getAttribute("role")).toBe("region");

    renderHook(() =>
      useAppKeyboardShortcuts({
        navTab: "chat",
        activeProject: null,
        activeProjectId: null,
        setNavTab: vi.fn(),
        setShowRightPane: vi.fn(),
        handleNewSession,
        openPaletteWith: vi.fn(),
      })
    );
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(handleNewSession).toHaveBeenCalledTimes(1);

    const removeSpy = vi.spyOn(window, "removeEventListener");
    fireEvent.pointerDown(container.querySelector("[role='slider']")!, { clientX: 10 });
    fireEvent.pointerCancel(window);
    expect(removeSpy).toHaveBeenCalledWith("pointercancel", expect.any(Function));

    rerender(
      <MarkdownDocAudioOverlay
        ref={audioRef}
        linkedAudioPaths={[".assets/rec.wav"]}
        documentFilePath="/proj/doc.md"
        projectRoot="/proj"
        active={false}
        isDictating={false}
      />
    );
    expect(pauseSpy).toHaveBeenCalled();
    unmount();
  });

  it("pauses video when DocumentPreviewTab becomes inactive", () => {
    setVeloomFiles({
      watchFile: vi.fn(async () => {}),
      unwatchFile: vi.fn(async () => {}),
      setActiveCanvas: vi.fn(async () => {}),
    });
    const videoEntry = makeEntry("clip.mp4");
    const { container, rerender } = render(
      <DocumentPreviewTab projectRoot="/proj" entry={videoEntry} active onAskAiForSelection={vi.fn()} />
    );
    const video = container.querySelector("video") as HTMLVideoElement;
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {});
    Object.defineProperty(video, "paused", { configurable: true, value: false });

    rerender(
      <DocumentPreviewTab
        projectRoot="/proj"
        entry={videoEntry}
        active={false}
        onAskAiForSelection={vi.fn()}
      />
    );
    expect(pauseSpy).toHaveBeenCalled();
  });
});

describe("R3-P2-07: MindMap enforces HTTP(S) URLs and normalized projectRoot file refs", () => {
  it("strips dangerous schemes on parse and export, and blocks traversal in useMindMapGraph", async () => {
    const raw = JSON.stringify({
      version: 1,
      title: "Map",
      rootId: "root",
      nodes: {
        root: {
          id: "root",
          label: "Root",
          parentId: null,
          children: ["n1"],
          url: "javascript:alert(1)",
          refs: [
            { kind: "url", label: "Bad", target: "file:///etc/passwd" },
            { kind: "url", label: "Creds", target: "https://user:pass@evil.com" },
            { kind: "url", label: "Good", target: "https://example.com/docs" },
          ],
        },
        n1: { id: "n1", label: "Child", parentId: "root", children: [], url: "https://example.com/ok" },
      },
    });
    const parsed = parseMindMapJson(raw);
    expect(parsed.nodes.root?.url).toBe("https://example.com/docs");
    expect(parsed.nodes.root?.refs).toEqual([
      { kind: "url", label: "Good", target: "https://example.com/docs" },
    ]);

    const saveExportFile = vi.fn(async (_input: { textContent: string }) => ({ ok: true }));
    setVeloomFiles({ saveExportFile });
    const poisoned: MindMapDocument = {
      ...parsed,
      nodes: {
        ...parsed.nodes,
        n1: {
          ...parsed.nodes.n1!,
          url: "file://attacker/share/doc.txt",
          refs: [{ kind: "url", label: "Proto", target: "smb://evil/share" }],
        },
      },
    };
    await exportMindMapToFile(poisoned, "html");
    const exportedHtml = (saveExportFile.mock.calls[0]![0] as { textContent: string }).textContent;
    expect(exportedHtml).not.toContain('href="file://');
    expect(exportedHtml).not.toContain('href="smb://');
    expect(exportedHtml).toContain("<code>file://attacker/share/doc.txt</code>");
    expect(exportedHtml).toContain("base-uri 'none'");

    const onOpenWebUrl = vi.fn();
    const onOpenLocalFile = vi.fn();
    const { result } = renderHook(() =>
      useMindMapGraph({
        doc: parsed,
        filePath: "/proj/maps/m.vmap",
        projectRoot: "/proj",
        editing: false,
        readFolds: {},
        selected: ["root"],
        primaryNode: parsed.nodes.root!,
        typing: null,
        noteId: null,
        relation: null,
        mode: null,
        dialog: null,
        dialogValue: "",
        selectionRangeRef: { current: null },
        noteChangedRef: { current: false },
        setSelected: vi.fn(),
        setTyping: vi.fn(),
        setNoteId: vi.fn(),
        setRelation: vi.fn(),
        setMode: vi.fn(),
        setOpenMenu: vi.fn(),
        setDialog: vi.fn(),
        setDialogValue: vi.fn(),
        setDialogError: vi.fn(),
        setNotice: vi.fn(),
        commitDoc: vi.fn(),
        updateNode: (b) => b,
        flushTypingToDoc: () => parsed,
        setTypingText: vi.fn(),
        finishTyping: vi.fn(),
        cancelTyping: vi.fn(),
        startRename: vi.fn(),
        toggleFold: vi.fn(),
        changeCaption: vi.fn(),
        finishCaption: vi.fn(),
        saveNow: vi.fn(async () => true),
        onOpenLocalFile,
        onOpenWebUrl,
      })
    );

    result.current.canvasApi.openUrl("secret local string");
    result.current.openSingleRef({ kind: "url", label: "x", target: "javascript:alert(1)" });
    expect(onOpenWebUrl).not.toHaveBeenCalled();

    result.current.canvasApi.openFileRef({ ...parsed.nodes.n1!, filePath: "../../etc/passwd" });
    expect(onOpenLocalFile).not.toHaveBeenCalled();

    result.current.canvasApi.openFileRef({ ...parsed.nodes.n1!, filePath: "./../docs/spec.md" });
    expect(onOpenLocalFile).toHaveBeenCalledWith("/proj/docs/spec.md");
  });
});

describe("R3-P2-09 & R3-P3-04: Safe URL export, unknown scheme blocking, Space onOpenWebUrl, and sandboxed print iframe", () => {
  it("blocks file:// in standalone export HTML, blocks unknown schemes & userinfo in MarkdownView, and sandboxes printStandaloneHtml", async () => {
    expect(isSafeStandaloneExportUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeStandaloneExportUrl("file://host/share")).toBe(false);
    expect(isSafeStandaloneExportUrl("https://user:pass@evil.com")).toBe(false);
    expect(isSafeStandaloneExportUrl("https://example.com/ok")).toBe(true);
    expect(isSafeDocumentUrl("https://user:pass@evil.com")).toBe(false);

    const html = buildStandaloneDocumentHtml(
      "Report",
      "[Local](file:///etc/passwd) [UNC](file://host/share) [Good](https://example.com)"
    );
    expect(html).not.toContain('href="file://');
    expect(html).toContain("<code>Local</code>");
    expect(html).toContain('href="https://example.com"');

    render(
      <MarkdownView
        content="[SMB](smb://host/share) [Tel](tel:12345) [Creds](https://user:pass@evil.com)"
        projectRoot="/proj"
        documentFilePath="/proj/doc.md"
        onOpenLocalFile={vi.fn()}
        onOpenWebUrl={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: /SMB/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Tel/i })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();

    const printable = buildSandboxedPrintHtml(html);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(printable);
    expect(scriptMatch).toBeTruthy();
    const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scriptMatch![1]!));
    const digest = btoa(String.fromCharCode(...new Uint8Array(hashBuf)));
    expect(printable).toContain(`script-src 'sha256-${digest}'`);

    const printPromise = printStandaloneHtml(html);
    const iframe = document.body.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toContain("allow-modals");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.srcdoc).toContain(`script-src 'sha256-${digest}'`);

    const fakeWin = {} as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
    dispatchSandboxMsg(fakeWin, "veloom:print-ok");
    await expect(printPromise).resolves.toEqual({ ok: true });
  });

  it("SpaceViewEditorStage wires onOpenWebUrl for Markdown links via veloom:open-web-url event", async () => {
    const received: string[] = [];
    const listener = (e: Event) => {
      const url = (e as CustomEvent<{ url?: string }>).detail?.url;
      if (url) received.push(url);
    };
    window.addEventListener("veloom:open-web-url", listener);
    try {
      render(
        <SpaceViewEditorStage
          project={{
            id: "p1",
            name: "Proj",
            path: "/proj",
            createdAt: "2026-01-01T00:00:00Z",
            lastOpenedAt: "2026-01-01T00:00:00Z",
          }}
          openFile={makeEntry("doc.md")}
          active
          fileContent="[Site](https://example.com/guide)"
          revision="r1"
          initialEditorMode="preview"
          spreadsheetData={null}
          officeData={null}
          mediaZoom={1}
          externalConflict={false}
          statusMessage={null}
          fileDrafts={[]}
          inlineAiStatus={null}
          getSelectedAnchor={() => undefined}
          onReturnToDirectory={vi.fn()}
          onReloadFromDisk={vi.fn(async () => true)}
          onDismissConflict={vi.fn()}
          onChangeMediaZoom={vi.fn()}
          onUpdateSavedContent={vi.fn()}
          onStatusMessage={vi.fn()}
          onDirtyChange={vi.fn()}
          onRecordAnchor={vi.fn()}
          onHandleOfficeAnchor={vi.fn()}
          onOpenLocalEntry={vi.fn()}
          onRefreshFiles={vi.fn(async () => {})}
          onAskAiInChat={vi.fn()}
        />
      );
      fireEvent.click(await screen.findByRole("link", { name: "Site" }));
      expect(received).toEqual(["https://example.com/guide"]);
    } finally {
      window.removeEventListener("veloom:open-web-url", listener);
    }
  });
});

describe("R3-P2-10, R2-P3-03, R3-P3-05(md), R4-P3-05: Sensitive draft guard, timer cleanup, alt sanitization, and dead code removal", () => {
  it("never persists sensitive .env/.conf/.ini/.key drafts in localStorage and purges legacy drafts on mount", () => {
    expect(isSensitiveCodeDraftTarget(".env", ".env", ".env")).toBe(true);
    expect(isSensitiveCodeDraftTarget(".env.local", ".env.local", ".local")).toBe(true);
    expect(isSensitiveCodeDraftTarget("nginx.conf", "etc/nginx.conf", ".conf")).toBe(true);
    expect(isSensitiveCodeDraftTarget("php.ini", "php.ini", ".ini")).toBe(true);
    expect(isSensitiveCodeDraftTarget("id_rsa", ".ssh/id_rsa", "")).toBe(true);
    expect(isSensitiveCodeDraftTarget("credentials.json", "credentials.json", ".json")).toBe(true);
    expect(isSensitiveCodeDraftTarget("index.ts", "src/index.ts", ".ts")).toBe(false);

    localStorage.setItem(
      "veloom:md-draft:/proj/.env",
      JSON.stringify({ content: "SECRET=old", savedAt: Date.now() })
    );
    const { unmount } = render(
      <CodeFileEditor
        value="SECRET=disk"
        fileName=".env"
        relativePath=".env"
        filePath="/proj/.env"
        projectRoot="/proj"
        ext=".env"
        onSave={vi.fn(async () => {})}
      />
    );
    expect(localStorage.getItem("veloom:md-draft:/proj/.env")).toBeNull();
    unmount();
  });

  it("clears pending copy/search timers cleanly when CodeFileEditor unmounts", async () => {
    const clearSpy = vi.spyOn(window, "clearTimeout");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
    const { unmount } = render(
      <CodeFileEditor
        value='{"a":1}'
        fileName="data.json"
        relativePath="data.json"
        filePath="/proj/data.json"
        projectRoot="/proj"
        ext=".json"
        onSave={vi.fn(async () => {})}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: t("sf.code.moreActions") }));
    fireEvent.click(await screen.findByText(t("sf.code.copySource")));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });

  it("sanitizes brackets, parens, backslashes, and newlines in MarkdownEditorSourceOps image alt", async () => {
    const commitChange = vi.fn();
    const ta = document.createElement("textarea");
    ta.value = "";
    const { result } = renderHook(() =>
      useMarkdownSourceOps({
        draft: "",
        mode: "edit",
        isMarkdown: true,
        textareaRef: { current: ta },
        previewRef: { current: null },
        richRef: { current: null },
        setMode: vi.fn(),
        setShowFind: vi.fn(),
        commitChange,
        handleSave: vi.fn(async () => true),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        updateSelection: vi.fn(),
        flashToast: vi.fn(),
      })
    );
    const file = new File(["img"], "shot [Q1](final)\\\n.png", { type: "image/png" });
    const fakeEvent = {
      target: { files: [file], value: "x" },
    } as unknown as React.ChangeEvent<HTMLInputElement>;
    act(() => {
      result.current.handleSourceImageUpload(fakeEvent);
    });
    await waitFor(() => expect(commitChange).toHaveBeenCalled());
    expect(commitChange.mock.calls[0]![0] as string).toMatch(/^!\[shot Q1 final\]\(data:image\/png;base64,/);
  });

  it("removes dead SPACE_FILTER_ITEMS export and allows MarkdownEditorHeader without savedTip", () => {
    expect("SPACE_FILTER_ITEMS" in SpaceViewHelpers).toBe(false);
    render(
      <MarkdownEditorHeader
        mode="preview"
        isMarkdown
        isRichMode={false}
        isSourceEditing={false}
        documentTitle="Spec.md"
        dirty={false}
        saving={false}
        copiedAll={false}
        exporting={false}
        recoveryPending={false}
        showOutline={false}
        showFind={false}
        revisionActive={false}
        canUndo={false}
        canRedo={false}
        backLabel="Back"
        effectiveAiStatus={null}
        browsedAi={false}
        setToolbarHost={vi.fn()}
        onSetMode={vi.fn()}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onApplyWrap={vi.fn()}
        onApplyLinePrefix={vi.fn()}
        onInsertSnippet={vi.fn()}
        onBrowseAiChanges={vi.fn()}
        onToggleOutline={vi.fn()}
        onToggleFind={vi.fn()}
        onToggleRevisionMode={vi.fn()}
        onCopyMarkdown={vi.fn()}
        onExport={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText("Spec.md")).toBeTruthy();
  });
});
