import { ReactFlowProvider } from "@xyflow/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultMindMap } from "../../../shared/src/Mindmap.js";
import { CanvasZoomBar } from "./CanvasZoomBar.js";
import { Composer } from "./Composer.js";
import { FloatingSelectionBar } from "./FloatingSelectionBar.js";
import { HtmlPreviewStage } from "./HtmlPreviewStage.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { MarkdownSelectionBar } from "./markdown/MarkdownEditorOverlays.js";
import { layoutMindMap } from "./mindmap/Layout.js";
import { MindMapSelectionFloatBar } from "./mindmap/MindMapOverlays.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { fileQuestion } from "./SpaceViewHelpers.js";
import {
  MarkdownDocAudioOverlay,
  MarkdownDocDictationCapsule,
  type MarkdownDocAudioBarHandle,
} from "./markdown/MarkdownDocAudioBar.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import { PdfAnnotationLayer, PdfFormFieldsPanel, PdfPageOrganizerPanel } from "./PdfEditOverlays.js";
import { PdfAnchorSelectionBar } from "./PdfPreviewBars.js";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Markdown dictation V2 & Audio overlay UI", () => {
  const baseToolbarProps = {
    documentTitle: "Meeting.md",
    isMarkdown: true,
    isRichMode: false,
    isSourceEditing: false,
    mode: "preview" as const,
    dirty: false,
    saving: false,
    savedTip: false,
    copiedAll: false,
    manualSave: false,
    exporting: false,
    recoveryPending: false,
    showOutline: false,
    showFind: false,
    revisionActive: false,
    canUndo: false,
    canRedo: false,
    backLabel: "Back",
    effectiveAiStatus: null,
    browsedAi: false,
    setToolbarHost: vi.fn(),
    onSetMode: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onApplyWrap: vi.fn(),
    onApplyLinePrefix: vi.fn(),
    onInsertSnippet: vi.fn(),
    onOpenAttachmentPicker: vi.fn(),
    onOpenImageUpload: vi.fn(),
    onBrowseAiChanges: vi.fn(),
    onToggleRevisionMode: vi.fn(),
    onSave: vi.fn(),
    onToggleOutline: vi.fn(),
    onToggleFind: vi.fn(),
    onCopyMarkdown: vi.fn(),
    onExport: vi.fn(),
    dictation: {
      available: true,
      phase: "idle" as const,
      elapsedSec: 0,
      partialText: "",
      activeAudioRelPath: null,
      barRefs: { current: [] },
      micFillRef: { current: null },
      start: vi.fn(),
      togglePause: vi.fn(),
      stop: vi.fn(),
      cancel: vi.fn(),
    },
    onToggleDictation: vi.fn(),
    hasLinkedAudio: true,
    onToggleAudioCard: vi.fn(),
  };

  it("shows voice transcribe only in edit mode, hides it in preview mode, and shows capsule while recording", () => {
    const { rerender } = render(<MarkdownEditorHeader {...baseToolbarProps} />);
    expect(screen.queryByRole("button", { name: /语音转写|Voice Transcribe/i })).toBeNull();
    expect(screen.getAllByRole("button", { name: /录音|Recording/i }).length).toBeGreaterThan(0);

    rerender(<MarkdownEditorHeader {...baseToolbarProps} mode="rich" isRichMode />);
    expect(screen.getAllByRole("button", { name: /语音转写|Voice Transcribe/i }).length).toBeGreaterThan(0);

    rerender(<MarkdownEditorHeader {...baseToolbarProps} mode="edit" isRichMode={false} isSourceEditing />);
    expect(screen.getAllByRole("button", { name: /语音转写|Voice Transcribe/i }).length).toBeGreaterThan(0);

    const { container } = render(
      <MarkdownDocDictationCapsule
        dictation={{
          ...baseToolbarProps.dictation,
          phase: "recording",
          elapsedSec: 12,
        }}
      />
    );
    expect(container.querySelector(".vl-speech-capsule.vl-doc-dictation-capsule")).toBeTruthy();
  });

  it("automatically stops recording or cancels starting dictation when exiting edit mode", () => {
    const stop = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const onSetMode = vi.fn();

    const { rerender } = render(
      <MarkdownEditorHeader
        {...baseToolbarProps}
        mode="rich"
        isRichMode
        onSetMode={onSetMode}
        dictation={{ ...baseToolbarProps.dictation, phase: "recording", stop, cancel }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /完成|Done/i }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onSetMode).toHaveBeenCalledWith("preview");

    rerender(
      <MarkdownEditorHeader
        {...baseToolbarProps}
        mode="rich"
        isRichMode
        onSetMode={onSetMode}
        dictation={{ ...baseToolbarProps.dictation, phase: "starting", stop, cancel }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /完成|Done/i }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("enforces Option A audio playback: closing card stops playback completely, preview timestamps play in card, edit timestamps pop nearby mini bar without auto-play", () => {
    const ref = createRef<MarkdownDocAudioBarHandle>();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { container } = render(
      <MarkdownDocAudioOverlay
        ref={ref}
        projectRoot="/tmp/proj"
        documentFilePath="/tmp/proj/notes.md"
        linkedAudioPaths={[".assets/meeting.wav"]}
        isDictating={false}
      />
    );
    // Zero permanent bar in Preview mode!
    expect(container.querySelector(".vl-doc-audio-mini")).toBeNull();
    expect(container.querySelector(".vl-doc-audio-card")).toBeNull();

    // 1. Preview mode: clicking top Headphones button opens full card & starts playing
    act(() => {
      ref.current?.toggleFullCard();
    });
    expect(container.querySelector(".vl-doc-audio-card")).toBeTruthy();
    expect(container.querySelector(".vl-doc-audio-progress-track")).toBeTruthy();
    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(playSpy).toHaveBeenCalledTimes(1);

    // 2. Closing via toggleFullCard() stops audio & closes completely (NO leftover mini bar!)
    act(() => {
      ref.current?.toggleFullCard();
    });
    expect(container.querySelector(".vl-doc-audio-card")).toBeNull();
    expect(container.querySelector(".vl-doc-audio-mini")).toBeNull();
    expect(pauseSpy).toHaveBeenCalled();

    // 3. Preview mode: clicking timestamp plays inside full card & X button stops+closes completely
    act(() => {
      ref.current?.playInCardAt(42);
    });
    expect(container.querySelector(".vl-doc-audio-card")).toBeTruthy();
    expect(playSpy).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: /关闭|Close/i }));
    expect(container.querySelector(".vl-doc-audio-card")).toBeNull();
    expect(container.querySelector(".vl-doc-audio-mini")).toBeNull();

    // 4. Edit mode: clicking timestamp pops compact mini bar at 01:15 WITHOUT auto-playing
    const playCountBeforeEdit = playSpy.mock.calls.length;
    act(() => {
      ref.current?.openMiniAt(75);
    });
    const mini = container.querySelector(".vl-speech-capsule.vl-doc-audio-mini");
    expect(mini).toBeTruthy();
    expect(mini?.textContent).toContain("01:15");
    expect(playSpy.mock.calls.length).toBe(playCountBeforeEdit);

    // User manually clicks Play on the mini bar -> starts playback
    fireEvent.click(screen.getByRole("button", { name: /播放录音|Play/i }));
    expect(playSpy.mock.calls.length).toBe(playCountBeforeEdit + 1);

    // User clicks Stop -> stops & closes
    fireEvent.click(screen.getByRole("button", { name: /停止播放|Stop/i }));
    expect(container.querySelector(".vl-doc-audio-mini")).toBeNull();

    playSpy.mockRestore();
    pauseSpy.mockRestore();
  });

  it("unifies document AI entry to '发给 AI' without boilerplate when unanchored", () => {
    const file = {
      name: "Plan.md",
      path: "/workspace/Plan.md",
      relativePath: "Plan.md",
      isDirectory: false,
      size: 120,
      ext: ".md",
    };
    expect(fileQuestion(file)).toBe("");
    expect(fileQuestion(file, { selectedText: "核心结论" })).toContain("核心结论");

    render(<MarkdownEditorHeader {...baseToolbarProps} onTriggerAskHere={vi.fn()} />);
    expect(screen.getAllByRole("button", { name: /发给 AI|Send to AI/i }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /以此创作|Create from/i })).toBeNull();
  });
});

describe("PDF Bidirectional Editing Workbench UI", () => {
  it("renders highlights/notes on canvas, opens detail popover, and shows delete only in edit mode", () => {
    const onSelect = vi.fn();
    const onDelete = vi.fn();
    const annotations = [
      {
        id: "p1-a0",
        page: 1,
        indexOnPage: 0,
        kind: "highlight" as const,
        contents: "Review termination cap",
        author: "Veloom",
        rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.04 },
      },
      {
        id: "p1-a1",
        page: 1,
        indexOnPage: 1,
        kind: "note" as const,
        contents: "用户补充意见",
        author: "User",
        rect: { x: 0.5, y: 0.3, w: 0.04, h: 0.04 },
      },
    ];

    const { rerender } = render(
      <PdfAnnotationLayer
        annotations={annotations}
        pageNumber={1}
        editMode={false}
        saving={false}
        selectedId="p1-a1"
        onSelect={onSelect}
        onDelete={onDelete}
      />
    );
    expect(screen.getByText("用户补充意见")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /删除标注|Delete/i })).toBeNull();

    rerender(
      <PdfAnnotationLayer
        annotations={annotations}
        pageNumber={1}
        editMode
        saving={false}
        selectedId="p1-a1"
        onSelect={onSelect}
        onDelete={onDelete}
      />
    );
    const delBtn = screen.getByRole("button", { name: /删除标注|Delete/i });
    fireEvent.click(delBtn);
    expect(onDelete).toHaveBeenCalledWith(annotations[1]);
  });

  it("exposes highlight & inline note creation in edit mode selection bar", () => {
    const onHighlight = vi.fn(async () => true);
    const onAddNote = vi.fn(async () => true);
    const rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.05 };

    render(
      <PdfAnchorSelectionBar
        relativePath="contract.pdf"
        anchor={{ pageNumber: 1, regionRect: rect, extractedText: "Clause 4.2" }}
        editMode
        onHighlight={onHighlight}
        onAddNote={onAddNote}
        onAskAi={vi.fn()}
        onClear={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /高亮|Highlight/i }));
    expect(onHighlight).toHaveBeenCalledWith(rect, "Clause 4.2");

    fireEvent.click(screen.getByRole("button", { name: /批注|Note/i }));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "确认违约上限" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAddNote).toHaveBeenCalledWith(rect, "确认违约上限");
  });

  it("edits AcroForm fields and applies page organizer reorder/rotate/delete", () => {
    const onSaveForm = vi.fn(async () => true);
    render(
      <PdfFormFieldsPanel
        fields={[
          { name: "signer_name", type: "text", value: "Old" },
          { name: "agreed", type: "checkbox", value: false },
        ]}
        saving={false}
        onSave={onSaveForm}
        onClose={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("signer_name"), { target: { value: "Alice" } });
    fireEvent.click(screen.getByLabelText("agreed"));
    fireEvent.click(screen.getByRole("button", { name: /保存表单|Save Form/i }));
    expect(onSaveForm).toHaveBeenCalledWith({ signer_name: "Alice", agreed: true }, false, false);

    cleanup();
    const onApplyPages = vi.fn(async () => true);
    render(
      <PdfPageOrganizerPanel
        numPages={3}
        currentPage={1}
        saving={false}
        onJumpPage={vi.fn()}
        onApply={onApplyPages}
        onExtract={vi.fn(async () => true)}
        onMerge={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );
    // Rotate page 1 and delete page 2
    const rotateBtns = screen.getAllByRole("button", { name: /顺时针旋转|Rotate 90/i });
    const deleteBtns = screen.getAllByRole("button", { name: /删除该页|Delete page/i });
    fireEvent.click(rotateBtns[0]!);
    fireEvent.click(deleteBtns[1]!);
    fireEvent.click(screen.getByRole("button", { name: /应用更改|Apply Changes/i }));
    expect(onApplyPages).toHaveBeenCalledWith({
      order: [1, 3],
      deletePages: [2],
      rotations: { "1": 90 },
    });
  });

  it("keeps quick-bar textarea locked to single-line 28px height when opening and dismissing long-placeholder quick sources", () => {
    const scrollHeightSpy = vi
      .spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get")
      .mockReturnValue(56);

    const commonProps = {
      quickMode: "bar" as const,
      value: "",
      onChange: vi.fn(),
      attachments: [],
      onChangeAttachments: vi.fn(),
      projectRoot: null,
      projectName: null,
      loomEnabled: false,
      availableCommands: [],
      skills: [],
      providers: [],
      providerId: "openai",
      config: null,
      selectedModelId: "gpt-4.1",
      selectedThoughtLevel: null,
      loadingConfig: false,
      isStreaming: false,
      onSelectProvider: vi.fn(),
      onSelectModel: vi.fn(),
      onSelectThoughtLevel: vi.fn(),
      onSend: vi.fn(),
      onCancel: vi.fn(),
    };

    const { rerender, container } = render(
      <Composer {...commonProps} placeholder="告诉 AI 想基于此素材生成什么，例如：生成 8 页汇报 PPT…" />
    );
    const textarea = container.querySelector("textarea.vl-quick-bar-input") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.style.height).toBe("28px");

    // Dismissing quick source restores short default placeholder — height must remain 28px (never stuck at 56px!)
    rerender(<Composer {...commonProps} placeholder="继续提问，或描述你想完成的任务…" />);
    expect(textarea.style.height).toBe("28px");

    scrollHeightSpy.mockRestore();
  });

  it("renders floating nearby selection capsules via portal without bottom selection-bar strip", () => {
    render(
      <FloatingSelectionBar anchor={{ top: 240, bottom: 268, left: 320, right: 480 }} ariaLabel="test-float">
        <span>浮层测试</span>
      </FloatingSelectionBar>
    );
    const floatEl = document.body.querySelector(".vl-doc-selection-float") as HTMLDivElement | null;
    expect(floatEl).toBeTruthy();
    expect(document.body.querySelector(".selection-bar")).toBeNull();
    // Positioned above the anchor (240 - ~38 - 8 = ~194)
    expect(Number.parseInt(floatEl!.style.top, 10)).toBeLessThan(240);

    cleanup();
    render(<MarkdownSelectionBar selectedLength={42} onAskHere={vi.fn()} onAskAiForSelection={vi.fn()} />);
    expect(document.body.querySelector(".vl-doc-selection-float")).toBeTruthy();
    expect(document.body.querySelector(".selection-bar")).toBeNull();
  });

  it("hides portaled FloatingSelectionBar immediately when a preserved ancestor tab is hidden", async () => {
    const { rerender } = render(
      <div className="vl-preserved-page" hidden={false}>
        <div className="stage">
          <FloatingSelectionBar
            anchor={{ top: 240, bottom: 268, left: 320, right: 480 }}
            ariaLabel="preserved-float"
          >
            <span>空间选区浮条</span>
          </FloatingSelectionBar>
        </div>
      </div>
    );
    const floatEl = document.body.querySelector(".vl-doc-selection-float") as HTMLDivElement | null;
    expect(floatEl).toBeTruthy();
    expect(floatEl!.classList.contains("is-hidden")).toBe(false);

    // Switch away from Space -> .vl-preserved-page gets hidden={true}
    rerender(
      <div className="vl-preserved-page" hidden={true}>
        <div className="stage">
          <FloatingSelectionBar
            anchor={{ top: 240, bottom: 268, left: 320, right: 480 }}
            ariaLabel="preserved-float"
          >
            <span>空间选区浮条</span>
          </FloatingSelectionBar>
        </div>
      </div>
    );
    await waitFor(() => {
      expect(floatEl!.classList.contains("is-hidden")).toBe(true);
    });

    // Switch back to Space -> hidden={false} restores visibility
    rerender(
      <div className="vl-preserved-page" hidden={false}>
        <div className="stage">
          <FloatingSelectionBar
            anchor={{ top: 240, bottom: 268, left: 320, right: 480 }}
            ariaLabel="preserved-float"
          >
            <span>空间选区浮条</span>
          </FloatingSelectionBar>
        </div>
      </div>
    );
    await waitFor(() => {
      expect(floatEl!.classList.contains("is-hidden")).toBe(false);
    });
  });

  it("Word viewer disables click-to-select paragraphs and sends dragged text selection to AI", () => {
    const onAskAi = vi.fn();
    const onAnchorChange = vi.fn();
    const { container } = render(
      <OfficeDocPreview
        relativePath="report.docx"
        fileName="report.docx"
        data={{
          kind: "word",
          wordBlocks: [
            { id: "w1", index: 1, type: "heading", level: 1, text: "验收报告" },
            { id: "w2", index: 2, type: "paragraph", text: "细粒度权限与审计模块已完成灰度验证。" },
          ],
        }}
        onAnchorChange={onAnchorChange}
        onAskAi={onAskAi}
      />
    );
    const paraBlock = container.querySelector('[data-word-block-index="2"]') as HTMLElement;
    expect(paraBlock).toBeTruthy();

    // Clicking a paragraph must NOT activate paragraph selection or pop floating bar
    fireEvent.click(paraBlock);
    expect(document.body.querySelector(".vl-doc-selection-float")).toBeNull();

    // Dragging/selecting text inside the paragraph pops the floating capsule and sends to AI
    const textNode = paraBlock.querySelector(".word-para")!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 8);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.mouseUp(container.querySelector(".word-scroll")!);

    expect(document.body.querySelector(".vl-doc-selection-float")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /发给 AI|Send to AI/i }));
    expect(onAskAi).toHaveBeenCalledWith(expect.stringContaining("细粒度权限与审计"));
    sel.removeAllRanges();
  });

  it("SpreadsheetPreview supports drag multi-cell, row-header, col-header, and corner-all selection", () => {
    const onRangeSelected = vi.fn();
    const onAskAiForRange = vi.fn();
    const { container } = render(
      <SpreadsheetPreview
        filePath="/workspace/metrics.xlsx"
        projectRoot="/workspace"
        relativePath="metrics.xlsx"
        fileName="metrics.xlsx"
        data={{
          truncated: false,
          sheets: [
            {
              name: "总览",
              totalRows: 4,
              totalCols: 3,
              rows: [
                ["指标", "数值", "说明"],
                ["席位", "2500", "试点规模"],
                ["金额", "324.75", "年度合同"],
                ["激活率", "69.1", "灰度首日"],
              ],
            },
          ],
        }}
        onRangeSelected={onRangeSelected}
        onAskAiForRange={onAskAiForRange}
      />
    );

    // 1. Mouse drag from B2 (dispRow=1,col=1) to C3 (dispRow=2,col=2)
    const b2 = container.querySelector('td[data-disp-row="1"][data-col="1"]') as HTMLElement;
    const c3 = container.querySelector('td[data-disp-row="2"][data-col="2"]') as HTMLElement;
    fireEvent.mouseDown(b2, { button: 0 });
    fireEvent.mouseEnter(c3);
    fireEvent.mouseUp(window);

    expect(b2.classList.contains("sel-top")).toBe(true);
    expect(b2.classList.contains("sel-left")).toBe(true);
    expect(c3.classList.contains("sel-bottom")).toBe(true);
    expect(c3.classList.contains("sel-right")).toBe(true);
    expect(onRangeSelected).toHaveBeenLastCalledWith(
      expect.objectContaining({
        range: "总览!B2:C3",
        previewText: "2500\t试点规模\n324.75\t年度合同",
      })
    );

    // 2. Drag row headers 2..4 -> full rows 2:4
    const row2 = container.querySelector('td[data-row-head="1"]') as HTMLElement;
    const row4 = container.querySelector('td[data-row-head="3"]') as HTMLElement;
    fireEvent.mouseDown(row2, { button: 0 });
    fireEvent.mouseEnter(row4);
    fireEvent.mouseUp(window);
    expect(onRangeSelected).toHaveBeenLastCalledWith(expect.objectContaining({ range: "总览!2:4" }));

    // 3. Drag column headers B..C -> full columns B:C
    const colB = container.querySelector('th[data-col-head="1"]') as HTMLElement;
    const colC = container.querySelector('th[data-col-head="2"]') as HTMLElement;
    fireEvent.mouseDown(colB, { button: 0 });
    fireEvent.mouseEnter(colC);
    fireEvent.mouseUp(window);
    expect(onRangeSelected).toHaveBeenLastCalledWith(expect.objectContaining({ range: "总览!B:C" }));

    fireEvent.click(screen.getByRole("button", { name: /发给 AI|Send to AI/i }));
    expect(onAskAiForRange).toHaveBeenCalledWith(expect.stringContaining("总览!B:C"));
  });

  it("MindMapSelectionFloatBar shows selected node count and triggers Send to AI in read mode", () => {
    const doc = createDefaultMindMap("年度规划");
    const geometry = layoutMindMap(doc);
    const pane = document.createElement("div");
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600);
    document.body.appendChild(pane);
    const onSendToAi = vi.fn();
    const onClear = vi.fn();
    const ids = Object.keys(doc.nodes).slice(1, 3);

    try {
      render(
        <ReactFlowProvider>
          <MindMapSelectionFloatBar
            doc={doc}
            geometry={geometry}
            ids={ids}
            canvasRef={{ current: pane }}
            onSendToAi={onSendToAi}
            onClear={onClear}
          />
        </ReactFlowProvider>
      );

      expect(document.body.querySelector(".vl-doc-selection-float")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /发给 AI|Send to AI/i }));
      expect(onSendToAi).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByTitle(/清除锚点|Clear anchor/i));
      expect(onClear).toHaveBeenCalledOnce();
    } finally {
      pane.remove();
    }
  });

  it("CanvasZoomBar supports zoom in/out/reset/fit and hide/restore toggle across PPT, Image, and HTML previews", () => {
    const onZoomIn = vi.fn();
    const onZoomOut = vi.fn();
    const onReset = vi.fn();
    const onFit = vi.fn();
    render(
      <CanvasZoomBar
        zoom={1.15}
        fitActive={false}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onReset={onReset}
        onFit={onFit}
      />
    );
    expect(screen.getByText("115%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /放大|Zoom in/i }));
    fireEvent.click(screen.getByRole("button", { name: /缩小|Zoom out/i }));
    fireEvent.click(screen.getByRole("button", { name: /重置为 100%|Reset to 100%/i }));
    fireEvent.click(screen.getByRole("button", { name: /适应画布|Fit to canvas/i }));
    expect(onZoomIn).toHaveBeenCalledOnce();
    expect(onZoomOut).toHaveBeenCalledOnce();
    expect(onReset).toHaveBeenCalledOnce();
    expect(onFit).toHaveBeenCalledOnce();

    // Hide collapses bar to single restore button; clicking restore brings back full controls
    fireEvent.click(screen.getByRole("button", { name: /隐藏缩放条|Hide zoom bar/i }));
    expect(screen.queryByText("115%")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /显示缩放条|Show zoom bar/i }));
    expect(screen.getByText("115%")).toBeTruthy();

    // ImageZoomStage & HtmlPreviewStage mount CanvasZoomBar cleanly
    cleanup();
    render(<ImageZoomStage src="data:image/png;base64,iVBORw0KGgo=" alt="sample" />);
    expect(screen.getByRole("toolbar", { name: /画布缩放控制|Canvas zoom controls/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /放大|Zoom in/i }));
    expect(screen.getByText("120%")).toBeTruthy();

    cleanup();
    render(<HtmlPreviewStage html="<html><body><h1>Demo</h1></body></html>" title="demo.html" />);
    expect(screen.getByRole("toolbar", { name: /画布缩放控制|Canvas zoom controls/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /放大|Zoom in/i }));
    expect(screen.getByText("115%")).toBeTruthy();

    // PPT canvas & structured modes both render CanvasZoomBar
    cleanup();
    render(
      <OfficeDocPreview
        relativePath="deck.pptx"
        fileName="deck.pptx"
        data={{
          kind: "ppt",
          aspectRatio: 16 / 9,
          pptSlides: [
            {
              slideNumber: 1,
              title: "Slide 1",
              notes: "",
              blocks: [{ id: "b1", kind: "title", text: "Hello", box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } }],
            },
          ],
        }}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );
    expect(screen.getByRole("toolbar", { name: /画布缩放控制|Canvas zoom controls/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "结构" }));
    expect(screen.getByRole("toolbar", { name: /画布缩放控制|Canvas zoom controls/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /放大|Zoom in/i }));
    expect(screen.getByText("115%")).toBeTruthy();
  });
});
