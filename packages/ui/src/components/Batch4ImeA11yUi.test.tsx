import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { MindMapDocument } from "@veloom/shared/Mindmap.js";
import type {
  FileEntry,
  PptSlidePreview,
  ProjectRecord,
  PromptAttachment,
  SpreadsheetPreviewData,
} from "@veloom/shared/Types.js";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppQuickChat } from "../app/AppQuickChat.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { AttachmentImageLightbox, ComposerAttachmentRail } from "./ChatAttachments.js";
import { ChatInPageSearchBar } from "./ChatInPageSearchBar.js";
import { DocumentPreviewHeader } from "./DocumentPreviewHeader.js";
import { FloatingSelectionBar } from "./FloatingSelectionBar.js";
import { ImageZoomStage } from "./ImageZoomStage.js";
import { InlineAiRewritePopover } from "./InlineAiRewritePopover.js";
import { MarkdownFindReplaceBar, MarkdownRevisionExitModal } from "./markdown/MarkdownEditorOverlays.js";
import { useMarkdownSourceOps } from "./markdown/MarkdownEditorSourceOps.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import { MindMapModals } from "./mindmap/MindMapModals.js";
import { buildPdfToolbarItems, PdfAnchorSelectionBar, PdfSearchBar } from "./PdfPreviewBars.js";
import { isDarkSlideSurface, PptSlideCanvas } from "./PptSlideCanvas.js";
import { RightBrowserTab } from "./RightBrowserTab.js";
import { RightWorkbenchTabStrip } from "./RightWorkbenchTabStrip.js";
import { SpaceOrganizerPanel } from "./SpaceOrganizerPanel.js";
import { SpreadsheetEditorBar } from "./SpreadsheetEditorBar.js";
import { SpreadsheetFloatingSelection } from "./SpreadsheetFooter.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { WordDocPreview } from "./WordDocPreview.js";
import { WorkspaceAttachmentPicker } from "./WorkspaceAttachmentPicker.js";

let restoreClient: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = undefined;
  setActiveLocale("zh-CN");
  vi.restoreAllMocks();
});

function createImeKeyEvent(
  key: string,
  opts: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean; metaKey?: boolean } = {}
) {
  return {
    key,
    keyCode: opts.keyCode ?? 0,
    shiftKey: opts.shiftKey ?? false,
    metaKey: opts.metaKey ?? false,
    isComposing: opts.isComposing ?? false,
  };
}

describe("R4-P1-08 & R1-P1-23: Shared isImeComposing guard across workspace and editor inputs", () => {
  it("detects composition via isComposing, keyCode 229, which 229, and Process key", () => {
    expect(isImeComposing(null)).toBe(false);
    expect(isImeComposing({ key: "Enter" })).toBe(false);
    expect(isImeComposing({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeComposing({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposing({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: "Escape", nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposing({ key: "Enter", which: 229 })).toBe(true);
    expect(isImeComposing({ key: "Process" })).toBe(true);
  });

  it("R1-P1-23: MarkdownEditorSourceOps.handleEditorKeyDown ignores Tab and shortcuts during IME composition", () => {
    const textarea = document.createElement("textarea");
    textarea.value = "hello";
    textarea.setSelectionRange(5, 5);
    const commitChange = vi.fn();
    const handleSave = vi.fn(async () => true);

    const { result } = renderHook(() =>
      useMarkdownSourceOps({
        draft: "hello",
        mode: "edit",
        isMarkdown: true,
        textareaRef: { current: textarea },
        previewRef: { current: null },
        richRef: { current: null },
        setMode: vi.fn(),
        setShowFind: vi.fn(),
        commitChange,
        handleSave,
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        updateSelection: vi.fn(),
        flashToast: vi.fn(),
      })
    );

    const preventDefault = vi.fn();
    act(() => {
      result.current.handleEditorKeyDown({
        key: "Tab",
        keyCode: 229,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        currentTarget: textarea,
        preventDefault,
        nativeEvent: { isComposing: false, keyCode: 229 },
      } as unknown as React.KeyboardEvent<HTMLTextAreaElement>);
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(commitChange).not.toHaveBeenCalled();

    act(() => {
      result.current.handleEditorKeyDown({
        key: "Tab",
        keyCode: 9,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        currentTarget: textarea,
        preventDefault,
        nativeEvent: { isComposing: false, keyCode: 9 },
      } as unknown as React.KeyboardEvent<HTMLTextAreaElement>);
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(commitChange).toHaveBeenCalledTimes(1);
  });

  it("guards ChatInPageSearchBar, MarkdownFindReplaceBar, InlineAiRewritePopover, AppQuickChat, SpaceOrganizerPanel, SpreadsheetEditorBar, PdfSearchBar, and RightBrowserTab against IME keyCode 229", () => {
    const onCloseSearch = vi.fn();
    const onJumpChat = vi.fn();
    render(
      <ChatInPageSearchBar
        open
        query="abc"
        activeIndex={0}
        messages={[]}
        onChangeQuery={vi.fn()}
        onChangeActiveIndex={vi.fn()}
        onClose={onCloseSearch}
        onJumpToMessage={onJumpChat}
      />
    );
    const chatSearchInput = screen.getByRole("textbox");
    fireEvent.keyDown(chatSearchInput, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(onCloseSearch).not.toHaveBeenCalled();
    fireEvent.keyDown(chatSearchInput, createImeKeyEvent("Escape"));
    expect(onCloseSearch).toHaveBeenCalledTimes(1);
    cleanup();

    const onCloseFind = vi.fn();
    const onJumpMatch = vi.fn();
    render(
      <MarkdownFindReplaceBar
        findQuery="foo"
        replaceQuery=""
        matchCount={2}
        activeMatchIdx={0}
        onFindQueryChange={vi.fn()}
        onReplaceQueryChange={vi.fn()}
        onJumpMatch={onJumpMatch}
        onReplaceCurrent={vi.fn()}
        onReplaceAll={vi.fn()}
        onClose={onCloseFind}
      />
    );
    const findInputs = screen.getAllByRole("textbox");
    fireEvent.keyDown(findInputs[0]!, createImeKeyEvent("Enter", { keyCode: 229 }));
    fireEvent.keyDown(findInputs[0]!, createImeKeyEvent("Escape", { isComposing: true }));
    expect(onJumpMatch).not.toHaveBeenCalled();
    expect(onCloseFind).not.toHaveBeenCalled();
    fireEvent.keyDown(findInputs[0]!, createImeKeyEvent("Enter"));
    expect(onJumpMatch).toHaveBeenCalledWith(1);
    cleanup();

    const onDismissRewrite = vi.fn();
    const onSubmitRewrite = vi.fn();
    render(
      <InlineAiRewritePopover
        source="doc.md"
        scope="L1"
        excerpt="hello"
        initialValue="draft"
        onSubmit={onSubmitRewrite}
        onDismiss={onDismissRewrite}
      />
    );
    const rewriteInput = screen.getByRole("textbox");
    fireEvent.keyDown(rewriteInput, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(onDismissRewrite).not.toHaveBeenCalled();
    fireEvent.keyDown(rewriteInput, createImeKeyEvent("Escape"));
    expect(onDismissRewrite).toHaveBeenCalledTimes(1);
    cleanup();

    const onCollapseQuick = vi.fn();
    render(
      <AppQuickChat
        quickRootRef={{ current: null }}
        quickLauncherRef={{ current: null }}
        quickVisible
        quickTranscriptActive={false}
        quickDocked={false}
        canDock={false}
        isStreaming={false}
        hasAnyInlineAiRunning={false}
        hasTranscript={false}
        quickSources={[]}
        sessions={[]}
        activeSession={null}
        activeSessionId={null}
        providers={[]}
        currentProviderId={"codex"}
        currentProviderConfig={null}
        currentModelId={null}
        currentThoughtLevel={null}
        loomReferenceEnabled={false}
        onRememberQuickFocus={vi.fn()}
        onOpenQuick={vi.fn()}
        onCollapseQuick={onCollapseQuick}
        onShowTranscript={vi.fn()}
        onTogglePinned={vi.fn()}
        onExpandFullChat={vi.fn()}
        onCreateNewSession={vi.fn()}
        onSelectSession={vi.fn()}
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        onSelectThoughtLevel={vi.fn()}
        onToggleLoomReference={vi.fn()}
        onRemoveQuickSource={vi.fn()}
        renderTimeline={() => null}
        renderComposer={() => <input aria-label="quick-input" />}
      />
    );
    const quickInput = screen.getByLabelText("quick-input");
    fireEvent.keyDown(quickInput, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(onCollapseQuick).not.toHaveBeenCalled();
    fireEvent.keyDown(quickInput, createImeKeyEvent("Escape"));
    expect(onCollapseQuick).toHaveBeenCalledTimes(1);
    cleanup();

    const onCommitFormula = vi.fn();
    const onRevertFormula = vi.fn();
    render(
      <SpreadsheetEditorBar
        cellRefLabel="A1"
        formulaValue="123"
        canCommitCell
        canDeleteRow
        canUndo={false}
        canRedo={false}
        unsavedCount={0}
        savedNotice={false}
        saveError=""
        sheetNames={["Sheet1"]}
        currentSheetName="Sheet1"
        saving={false}
        onChangeFormula={vi.fn()}
        onCommitFormula={onCommitFormula}
        onRevertFormula={onRevertFormula}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onInsertRow={vi.fn()}
        onDeleteRow={vi.fn()}
        onAddSheet={vi.fn()}
        onRenameSheet={vi.fn()}
        onClearError={vi.fn()}
      />
    );
    const formulaInput = screen.getByRole("textbox");
    fireEvent.keyDown(formulaInput, createImeKeyEvent("Enter", { keyCode: 229 }));
    fireEvent.keyDown(formulaInput, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(onCommitFormula).not.toHaveBeenCalled();
    expect(onRevertFormula).not.toHaveBeenCalled();
    fireEvent.keyDown(formulaInput, createImeKeyEvent("Enter"));
    expect(onCommitFormula).toHaveBeenCalledWith("down");
    cleanup();

    const onJumpPdf = vi.fn();
    const onClosePdf = vi.fn();
    render(
      <PdfSearchBar
        relativePath="doc.pdf"
        searchInputRef={{ current: null }}
        searchQuery="test"
        searching={false}
        searchHitsCount={2}
        activeHitIdx={0}
        activeHit={null}
        onChangeQuery={vi.fn()}
        onJumpHit={onJumpPdf}
        onClose={onClosePdf}
        onAskAi={vi.fn()}
      />
    );
    const pdfSearchInput = screen.getByRole("textbox");
    fireEvent.keyDown(pdfSearchInput, createImeKeyEvent("Enter", { keyCode: 229 }));
    fireEvent.keyDown(pdfSearchInput, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(onJumpPdf).not.toHaveBeenCalled();
    expect(onClosePdf).not.toHaveBeenCalled();
    cleanup();

    // SpaceOrganizerPanel folder creation input IME guard
    const project: ProjectRecord = {
      id: "p1",
      name: "Demo",
      path: "/tmp/demo",
      createdAt: "2026-01-01T00:00:00Z",
      lastOpenedAt: "2026-01-01T00:00:00Z",
    };
    const createFolderSpy = vi.fn(async () => ({
      path: "/tmp/demo/sub",
      relativePath: "sub",
      name: "sub",
      isDirectory: true,
      size: 0,
      ext: "",
    }));
    restoreClient = installMockVeloomClient().restore;
    Object.assign(window.veloom.files, {
      listDir: vi.fn(async () => []),
      createFolder: createFolderSpy,
    });
    render(
      <SpaceOrganizerPanel
        project={project}
        showHidden={false}
        refreshVersion={0}
        selectedCount={0}
        draggingPaths={[]}
        onMovePaths={vi.fn(async () => true)}
        onFolderCreated={vi.fn()}
        onEndDrag={vi.fn()}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: t("sf.organizer.newRootFolder") }));
    const folderInput = screen.getByLabelText(t("sf.organizer.folderPlaceholder"));
    fireEvent.change(folderInput, { target: { value: "ceshi" } });
    fireEvent.keyDown(folderInput, createImeKeyEvent("Enter", { keyCode: 229 }));
    expect(createFolderSpy).not.toHaveBeenCalled();
    cleanup();

    // RightBrowserTab history popover Escape IME guard
    window.localStorage.setItem(
      "veloom:browser-history",
      JSON.stringify([{ url: "https://example.com", title: "Example", visitedAt: "2026-01-01T00:00:00Z" }])
    );
    render(<RightBrowserTab active />);
    fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    expect(screen.getByText("Example")).toBeTruthy();
    fireEvent.keyDown(document, createImeKeyEvent("Escape", { keyCode: 229 }));
    expect(screen.getByText("Example")).toBeTruthy();
    fireEvent.keyDown(document, createImeKeyEvent("Escape"));
    expect(screen.queryByText("Example")).toBeNull();
  });
});

describe("R4-P1-10: RightWorkbenchTabStrip WAI-ARIA keyboard roving tabIndex and separated close buttons", () => {
  it("supports ArrowRight/ArrowLeft/Home/End focus & selection and keeps close buttons outside role=tab", () => {
    function Harness() {
      const [activeTabId, setActiveTabId] = useState("files");
      const tabs = [
        { kind: "files" as const, id: "files" as const, title: "Files" },
        { kind: "changes" as const, id: "changes" as const, title: "Changes" },
        { kind: "terminal" as const, id: "terminal" as const, title: "Terminal" },
      ];
      return (
        <RightWorkbenchTabStrip
          tabs={tabs}
          activeTabId={activeTabId}
          visible
          fullscreen={false}
          onSelectTab={setActiveTabId}
          onCloseTab={vi.fn()}
          onToggleFullscreen={vi.fn()}
          onCollapse={vi.fn()}
        />
      );
    }

    render(<Harness />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute("tabindex")).toBe("0");
    expect(tabs[1]?.getAttribute("tabindex")).toBe("-1");
    expect(tabs[2]?.getAttribute("tabindex")).toBe("-1");

    // No nested interactive close button inside role="tab"
    for (const tabEl of tabs) {
      expect(tabEl.querySelector("button")).toBeNull();
    }

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2]!, { key: "ArrowRight" });
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[0]);

    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);

    fireEvent.keyDown(tabs[2]!, { key: "Home" });
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[0]);
  });
});

describe("R4-P2-11: SpreadsheetPreview Cmd+Z does not hijack native input undo", () => {
  it("keeps native Cmd+Z inside formula input instead of undoing sheet edits", () => {
    restoreClient = installMockVeloomClient().restore;
    const data: SpreadsheetPreviewData = {
      truncated: false,
      sheets: [
        {
          name: "Sheet1",
          rows: [
            ["Name", "Value"],
            ["Alpha", "10"],
          ],
          totalRows: 2,
          totalCols: 2,
        },
      ],
    };

    render(
      <SpreadsheetPreview
        relativePath="book.xlsx"
        filePath="/tmp/book.xlsx"
        projectRoot="/tmp"
        data={data}
        onRangeSelected={vi.fn()}
        onAskAiForRange={vi.fn()}
      />
    );

    // Enter edit mode
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    // Select cell B2 ("10")
    const cellB2 = screen.getByText("10");
    fireEvent.mouseDown(cellB2, { button: 0 });
    fireEvent.mouseUp(window);

    // Edit via formula bar and commit to create an undo stack entry
    const formulaInput = screen.getByPlaceholderText(/公式|输入单元格/i) as HTMLInputElement;
    fireEvent.change(formulaInput, { target: { value: "20" } });
    fireEvent.keyDown(formulaInput, { key: "Enter" });
    expect(screen.getByText("20")).toBeTruthy();

    // Now type in formula bar and press Cmd+Z while focused on the <input>
    formulaInput.focus();
    fireEvent.change(formulaInput, { target: { value: "2099" } });
    const undoEvt = new KeyboardEvent("keydown", {
      key: "z",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    formulaInput.dispatchEvent(undoEvt);

    // Native input undo must NOT be prevented and sheet edit must remain "20"
    expect(undoEvt.defaultPrevented).toBe(false);
    expect(screen.getByText("20")).toBeTruthy();
  });
});

describe("R4-P2-12: Single CanvasZoomBar source of truth & ImageZoomStage fitScale sync", () => {
  it("omits redundant top-bar zoom controls in DocumentPreviewHeader and buildPdfToolbarItems", () => {
    const entry: FileEntry = {
      name: "pic.png",
      path: "/tmp/pic.png",
      relativePath: "pic.png",
      isDirectory: false,
      size: 1234,
      ext: ".png",
    };
    render(
      <DocumentPreviewHeader
        entry={entry}
        isSheet={false}
        isVideo={false}
        isImage
        hasImageData
        loading={false}
        errorText={null}
        mediaMeta="1600×900"
        imageZoom={1}
        setImageZoom={vi.fn()}
        fileActions={null}
      />
    );
    expect(screen.queryByRole("button", { name: /放大|缩小|Zoom/i })).toBeNull();

    const pdfItems = buildPdfToolbarItems({
      t: ((k: string) => k) as never,
      pageNumber: 1,
      numPages: 5,
      pageInput: "1",
      searchOpen: false,
      canEdit: false,
      editMode: false,
      activePanel: "none",
      formFieldCount: 0,
      onChangePageInput: vi.fn(),
      onCommitPageInput: vi.fn(),
      onResetPageInput: vi.fn(),
      onGoPage: vi.fn(),
      onToggleSearch: vi.fn(),
      onTogglePanel: vi.fn(),
      onAnchorFullPage: vi.fn(),
    });
    expect(pdfItems.some((item) => item.id === "pdf-zoom")).toBe(false);
  });

  it("syncs fitScale to parent onZoomChange on image load and handleFit, and zooms out from fitScale", () => {
    function ImageHarness() {
      const [zoom, setZoom] = useState(1);
      return (
        <div>
          <span data-testid="parent-zoom">{Math.round(zoom * 100)}%</span>
          <ImageZoomStage src="data:image/png;base64,AAA" alt="Big" zoom={zoom} onZoomChange={setZoom} />
        </div>
      );
    }

    const { container } = render(<ImageHarness />);
    const img = screen.getByAltText("Big") as HTMLImageElement;
    const stage = img.parentElement as HTMLDivElement;

    Object.defineProperty(stage, "clientWidth", { configurable: true, value: 432 });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: 432 });
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1000 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1000 });

    fireEvent.load(img);
    // (432 - 32) / 1000 = 0.4 => 40%
    expect(screen.getByTestId("parent-zoom").textContent).toBe("40%");

    // Zooming out from 40% goes down to 25%, never jumping up to 75%
    const zoomOutBtn = screen.getByRole("button", { name: t("sf.common.zoomOut") });
    fireEvent.click(zoomOutBtn);
    expect(screen.getByTestId("parent-zoom").textContent).toBe("25%");

    // Clicking Fit restores actual fitScale (40%), not hardcoded 100%
    const fitBtn = screen.getByRole("button", { name: t("sf.common.zoomFit") });
    fireEvent.click(fitBtn);
    expect(screen.getByTestId("parent-zoom").textContent).toBe("40%");
    expect(container.querySelector("img")).toBeTruthy();
  });
});

describe("R4-P2-13: FloatingSelectionBar clamps maxWidth and enters compact narrow layout inside narrow panes", () => {
  it("clamps maxWidth to boundary width - 16 and applies is-narrow when boundary < 476px", () => {
    function NarrowHost() {
      const ref = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={ref} data-testid="narrow-pane">
          <FloatingSelectionBar
            className="is-input-open"
            ariaLabel="Selection actions"
            boundaryRef={ref}
            anchor={{ top: 180, bottom: 200, left: 950, right: 1120 }}
          >
            <span>L1</span>
          </FloatingSelectionBar>
        </div>
      );
    }

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const originalGetRect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.getAttribute("data-testid") === "narrow-pane") {
        return new DOMRect(900, 40, 340, 600);
      }
      if (this === document.documentElement) {
        return new DOMRect(0, 0, 1280, 800);
      }
      if (this.classList.contains("vl-doc-selection-float")) {
        return new DOMRect(0, 0, 460, 40);
      }
      return originalGetRect.call(this);
    });

    render(<NarrowHost />);
    const toolbar = screen.getByRole("toolbar", { name: "Selection actions" });
    expect(toolbar.style.maxWidth).toBe("324px");
    expect(toolbar.classList.contains("is-narrow")).toBe(true);
    const leftVal = Number.parseInt(toolbar.style.left, 10);
    expect(leftVal).toBeGreaterThanOrEqual(908);
    expect(leftVal + 324).toBeLessThanOrEqual(1240 - 8);
  });
});

describe("R4-P2-14: PptSlideCanvas dark-mode paper contrast and bullet color inheritance", () => {
  it("marks white slides as light surface, dark slides as dark surface, and applies run color to bullets", () => {
    expect(isDarkSlideSurface("#FFFFFF")).toBe(false);
    expect(isDarkSlideSurface("#0F172A")).toBe(true);

    const lightSlide: PptSlidePreview = {
      slideNumber: 1,
      title: "Light Slide",
      background: "#FFFFFF",
      notes: "",
      blocks: [
        {
          id: "b1",
          kind: "text",
          text: "Item 1",
          box: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          paragraphs: [
            {
              bullet: "•",
              runs: [{ text: "Item 1", color: "#1E293B" }],
            },
          ],
        },
        {
          id: "b2",
          kind: "table",
          text: "A | B",
          rows: [["A", "B"]],
          box: { x: 0.1, y: 0.5, w: 0.8, h: 0.3 },
        },
      ],
    };

    const { container, rerender } = render(<PptSlideCanvas slide={lightSlide} onSelectBlock={vi.fn()} />);
    const stage = container.querySelector<HTMLElement>("[data-slide-surface]");
    expect(stage?.dataset.slideSurface).toBe("light");
    const bullet = screen.getByText("•");
    expect(bullet.style.color).toMatch(/#1e293b|rgb\(30,\s*41,\s*59\)/i);

    const darkSlide: PptSlidePreview = {
      ...lightSlide,
      slideNumber: 2,
      background: "#111827",
      blocks: [],
    };
    rerender(<PptSlideCanvas slide={darkSlide} onSelectBlock={vi.fn()} />);
    const darkStage = container.querySelector<HTMLElement>("[data-slide-surface]");
    expect(darkStage?.dataset.slideSurface).toBe("dark");
  });
});

describe("R4-P2-16: Accessible aria-labels on icon-only buttons and FloatingSelectionBar toolbars", () => {
  it("provides aria-label on all 22 Markdown source toolbar buttons, find bar buttons, PDF buttons, Word and Spreadsheet selection bars", () => {
    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return 1400;
      },
    });
    try {
      const { container } = render(
        <MarkdownEditorHeader
          mode="edit"
          isMarkdown
          isRichMode={false}
          isSourceEditing
          documentTitle="notes.md"
          canUndo
          canRedo
          dirty={false}
          saving={false}
          savedTip={false}
          copiedAll={false}
          exporting={false}
          recoveryPending={false}
          showFind={false}
          showOutline={false}
          revisionActive={false}
          backLabel="Back"
          effectiveAiStatus={null}
          browsedAi={false}
          setToolbarHost={vi.fn()}
          onSetMode={vi.fn()}
          onSave={vi.fn()}
          onUndo={vi.fn()}
          onRedo={vi.fn()}
          onApplyLinePrefix={vi.fn()}
          onApplyWrap={vi.fn()}
          onInsertSnippet={vi.fn()}
          onOpenAttachmentPicker={vi.fn()}
          onOpenImageUpload={vi.fn()}
          onBrowseAiChanges={vi.fn()}
          onToggleFind={vi.fn()}
          onToggleOutline={vi.fn()}
          onToggleRevisionMode={vi.fn()}
          onCopyMarkdown={vi.fn()}
          onExport={vi.fn()}
        />
      );
      const fmtBtns = Array.from(container.querySelectorAll<HTMLButtonElement>(".mde-fmt-btn"));
      expect(fmtBtns).toHaveLength(22);
      for (const btn of fmtBtns) {
        expect(btn.getAttribute("aria-label")?.trim()).toBeTruthy();
        expect(btn.getAttribute("aria-label")).toBe(btn.getAttribute("title"));
      }
    } finally {
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
    cleanup();

    const { container: findC } = render(
      <MarkdownFindReplaceBar
        findQuery="q"
        replaceQuery=""
        matchCount={2}
        activeMatchIdx={0}
        onFindQueryChange={vi.fn()}
        onReplaceQueryChange={vi.fn()}
        onJumpMatch={vi.fn()}
        onReplaceCurrent={vi.fn()}
        onReplaceAll={vi.fn()}
        onClose={vi.fn()}
      />
    );
    for (const btn of Array.from(findC.querySelectorAll<HTMLButtonElement>("button.icon-btn-sm"))) {
      expect(btn.getAttribute("aria-label")?.trim()).toBeTruthy();
    }
    cleanup();

    const { container: pdfC } = render(
      <>
        <PdfSearchBar
          relativePath="a.pdf"
          searchInputRef={{ current: null }}
          searchQuery="q"
          searching={false}
          searchHitsCount={1}
          activeHitIdx={0}
          activeHit={null}
          onChangeQuery={vi.fn()}
          onJumpHit={vi.fn()}
          onClose={vi.fn()}
          onAskAi={vi.fn()}
        />
        <PdfAnchorSelectionBar
          relativePath="a.pdf"
          anchor={{ pageNumber: 1, regionRect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } }}
          editMode
          onAddNote={vi.fn(async () => true)}
          onAskAi={vi.fn()}
          onClear={vi.fn()}
        />
      </>
    );
    for (const btn of Array.from(pdfC.querySelectorAll<HTMLButtonElement>("button.icon-btn-sm"))) {
      expect(btn.getAttribute("aria-label")?.trim()).toBeTruthy();
    }
    cleanup();

    render(
      <SpreadsheetFloatingSelection
        sheetScrollRef={{ current: null }}
        gridRef={{ current: null }}
        sheetIdx={0}
        relativePath="book.xlsx"
        resolvedAskLabel="Ask AI"
        selection={{ r1: 0, r2: 0, c1: 0, c2: 0, range: "A1", previewText: "10" }}
        onAskAiForRange={vi.fn()}
        onClearSelection={vi.fn()}
      />
    );
    const sheetToolbar = screen.getByRole("toolbar");
    expect(sheetToolbar.getAttribute("aria-label")?.trim()).toBeTruthy();
    cleanup();

    render(
      <WordDocPreview
        relativePath="doc.docx"
        displayName="doc.docx"
        hasPdfLayer={false}
        locatedBlockId={null}
        backLabel="Back"
        onSwitchToPdf={vi.fn()}
        blocks={[{ id: "w1", index: 1, type: "paragraph", text: "Hello Word" }]}
        onAnchorChange={vi.fn()}
        onAskAi={vi.fn()}
      />
    );
    expect(screen.getByText("Hello Word")).toBeTruthy();
  });
});

describe("R5-P2-10: Fullscreen modals use Radix Dialog semantics, Escape close, and semantic pasted preview button", () => {
  it("renders pasted text card as a semantic button and opens Radix Dialogs for pasted preview & lightbox", () => {
    const pasted: PromptAttachment = {
      id: "paste-1",
      kind: "pasted_text",
      name: "Pasted snippet",
      previewText: "Line 1\nLine 2",
      size: 13,
    };

    render(<ComposerAttachmentRail attachments={[pasted]} onRemove={vi.fn()} />);
    const previewBtn = screen.getByRole("button", {
      name: t("cm.att.pastedTooltip", { name: "Pasted snippet" }),
    });
    fireEvent.click(previewBtn);

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(within(dialog).getByText("Pasted snippet")).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();

    const onCloseLightbox = vi.fn();
    render(<AttachmentImageLightbox src="data:image/png;base64,AAA" alt="Chart" onClose={onCloseLightbox} />);
    const lightbox = screen.getByRole("dialog");
    expect(lightbox.getAttribute("aria-modal")).toBe("true");
    fireEvent.keyDown(lightbox, { key: "Escape" });
    expect(onCloseLightbox).toHaveBeenCalledTimes(1);
  });

  it("renders MarkdownRevisionExitModal, MindMapModals, and WorkspaceAttachmentPicker with role=dialog, aria-modal=true, Escape close, and icon aria-labels", () => {
    const onCancelRevision = vi.fn();
    render(<MarkdownRevisionExitModal pendingCount={3} onCancel={onCancelRevision} onConfirm={vi.fn()} />);
    const revDialog = screen.getByRole("dialog");
    expect(revDialog.getAttribute("aria-modal")).toBe("true");
    fireEvent.keyDown(revDialog, { key: "Escape" });
    expect(onCancelRevision).toHaveBeenCalledTimes(1);
    cleanup();

    const doc: MindMapDocument = {
      version: 1,
      title: "Root",
      rootId: "root",
      layout: "mind",
      edgeStyle: "curve",
      rainbow: false,
      links: [],
      frames: [],
      updatedAt: "2026-01-01T00:00:00Z",
      nodes: {
        root: { id: "root", label: "Root", parentId: null, children: [] },
      },
    };
    const onCloseMindMap = vi.fn();
    render(
      <MindMapModals
        dialog={{ kind: "keys" }}
        dialogValue=""
        dialogError=""
        analysisScope="map"
        selectedCount={0}
        editing
        doc={doc}
        filePath="/tmp/map.amind"
        projectRoot="/tmp"
        hasOpenLocalFile={false}
        onSetDialogValue={vi.fn()}
        onSetAnalysisScope={vi.fn()}
        onClose={onCloseMindMap}
        onToggleNodeFileRef={vi.fn()}
        onPickItems={vi.fn()}
        onSubmitUrl={vi.fn()}
        onOpenSingleRef={vi.fn()}
        onManageFileRefs={vi.fn()}
        onSubmitAiPrompt={vi.fn()}
      />
    );
    const mmDialog = screen.getByRole("dialog");
    expect(mmDialog.getAttribute("aria-modal")).toBe("true");
    fireEvent.keyDown(mmDialog, { key: "Escape" });
    expect(onCloseMindMap).toHaveBeenCalledTimes(1);
    cleanup();

    const onClosePicker = vi.fn();
    render(
      <WorkspaceAttachmentPicker
        open
        mode="manage"
        title="Manage Attachments"
        projectRoot="/tmp"
        mountedItems={[{ kind: "file", label: "a.md", target: "a.md", isExternal: false }]}
        onClose={onClosePicker}
        onToggleItem={vi.fn()}
      />
    );
    const pickerDialog = screen.getByRole("dialog");
    expect(pickerDialog.getAttribute("aria-modal")).toBe("true");
    const searchInput = within(pickerDialog).getByRole("textbox");
    fireEvent.change(searchInput, { target: { value: "abc" } });
    for (const btn of Array.from(pickerDialog.querySelectorAll<HTMLButtonElement>("button.icon-btn-sm"))) {
      expect(btn.getAttribute("aria-label")?.trim()).toBeTruthy();
    }
    fireEvent.keyDown(pickerDialog, { key: "Escape" });
    expect(onClosePicker).toHaveBeenCalledTimes(1);
  });
});
