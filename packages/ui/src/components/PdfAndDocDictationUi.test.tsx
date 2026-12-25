import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("renders nothing in preview by default, pops compact wave pill on timestamp seek, and opens custom card from top button", () => {
    const ref = createRef<MarkdownDocAudioBarHandle>();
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

    // Timestamp click opens compact wave capsule (no native range input)
    act(() => {
      ref.current?.seekTo(75);
    });
    expect(container.querySelector(".vl-speech-capsule.vl-doc-audio-mini")).toBeTruthy();
    expect(container.querySelector('input[type="range"]')).toBeNull();

    // Full card opens with sleek custom progress track
    act(() => {
      ref.current?.toggleFullCard();
    });
    expect(container.querySelector(".vl-doc-audio-card")).toBeTruthy();
    expect(container.querySelector(".vl-doc-audio-progress-track")).toBeTruthy();
    expect(container.querySelector('input[type="range"]')).toBeNull();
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
});
