import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { t } from "@veloom/shared/I18n.js";
import { parseSurfaceSpec } from "@veloom/shared/surface/SurfaceProtocol.js";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, PdfFormFieldItem } from "../../../shared/src/Types.js";
import { useAppKeyboardShortcuts } from "../app/UseAppKeyboardShortcuts.js";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { type MarkdownDocAudioBarHandle, MarkdownDocAudioOverlay } from "./markdown/MarkdownDocAudioBar.js";
import { PdfAnnotationLayer, PdfFormFieldsPanel } from "./PdfEditOverlays.js";
import { PdfAnchorSelectionBar } from "./PdfPreviewBars.js";
import AppBlock from "./surface/AppBlock.js";
import { useSurfaceSession } from "./surface/SurfaceSession.js";
import { usePdfWorkbench } from "./UsePdfWorkbench.js";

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

function ImageZoomStageHarness() {
  const [zoom, setZoom] = useState(1);
  return (
    <div>
      <span data-testid="z">{Math.round(zoom * 100)}%</span>
      <ImageZoomStage src="data:image/png;base64,AAA" alt="Chart" zoom={zoom} onZoomChange={setZoom} />
    </div>
  );
}

afterEach(() => {
  cleanup();
  resetVeloomClient();
  localStorage.clear();
  vi.restoreAllMocks();
  delete (window as unknown as { veloom?: unknown }).veloom;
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
    render(<ImageZoomStageHarness />);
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
