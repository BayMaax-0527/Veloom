import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, PromptAttachment, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { LiteMemoryDrawerView, LitePreMeetingBriefView } from "@veloom/shared/LoomLite.js";
import { createDefaultMindMap } from "@veloom/shared/Mindmap.js";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addReference, buildProjectReference } from "../app/AppTypes.js";
import { Dialog, DialogContent, DialogTitle } from "../primitives/Dialog.js";
import { installMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { ComposerAttachmentRail } from "./ChatAttachments.js";
import {
  clearCompareEventState,
  type DocumentCompareResult,
  getPendingCompareBase,
  setPendingCompareBase,
} from "./DocumentCompareEvents.js";
import { buildDocumentCompareMenuItems } from "./DocumentCompareMenu.js";
import { DocumentComparePanel } from "./DocumentComparePanel.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { ArchivePreviewStage } from "./ArchivePreviewStage.js";
import { EmlPreviewStage, wrapSanitizedEmailHtml } from "./EmlPreviewStage.js";
import type { EmlPreviewData, ZipArchivePreviewData } from "./ExtraFormatTypes.js";
import { MindMapCanvas } from "./MindMapCanvas.js";
import { estimateAnnotateTextWidth } from "./ImageAnnotateCanvas.js";
import { ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import { applyRedactionsToImageData } from "./ImageAnnotateRaster.js";
import { readLoomiPastedImage } from "./LoomiComposerAttachments.js";
import { LoomiMemoryPanel } from "./LoomiMemoryPanel.js";
import { LoomiPreMeetingPanel } from "./LoomiPreMeetingPanel.js";
import { useMediaTranscribeRunner } from "./MediaTranscribeActions.js";
import { type MarkdownDocAudioBarHandle, MarkdownDocAudioOverlay } from "./markdown/MarkdownDocAudioBar.js";
import {
  extractMarkdownTableData,
  renderRichMarkdownForClipboard,
  renderTableToHtml,
  renderTableToTsv,
} from "./markdown/RichClipboardCopy.js";
import { parseRichMarkdownAst } from "./markdown/RichFormattingPure.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import { PptSlideThumbRail } from "./PptSlideThumbRail.js";
import {
  buildMindMapBranchAttachment,
  buildScopedFileAttachment,
  buildWordDocScope,
  docScopeKey,
} from "./ScopedPreviewSelection.js";
import { SpaceExtraFormatStage } from "./SpaceExtraFormatStage.js";
import { TreeMultiSelectPackBar, useWorkspaceTreeSelection } from "./WorkspaceBatchPackMenu.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBrief(query: string, coverageNote: string): { preMeetingBrief: LitePreMeetingBriefView } {
  return {
    preMeetingBrief: {
      domain: "work",
      generatedAt: Date.now(),
      query,
      matchedEntities: [query],
      ambiguousAliases: [],
      openTodos: [],
      awaitingOthers: [],
      ownCommitments: [],
      recentOriginals: [],
      applicableConstraints: [],
      coverageNote,
    },
  };
}

function makeFile(name: string, root = "/workspace/projA"): FileEntry {
  const dot = name.lastIndexOf(".");
  return {
    name,
    path: `${root}/${name}`,
    relativePath: name,
    isDirectory: false,
    size: 1024,
    ext: dot >= 0 ? name.slice(dot) : "",
  };
}

function TreeSelectionHarness({
  entries,
  onSnapshot,
}: {
  entries: FileEntry[];
  onSnapshot: (sel: ReturnType<typeof useWorkspaceTreeSelection>) => void;
}) {
  const sel = useWorkspaceTreeSelection(entries, {}, {}, "/workspace/demo");
  onSnapshot(sel);
  return (
    <div>
      <TreeMultiSelectPackBar
        selectedEntries={sel.selectedEntries}
        packingZip={false}
        onMergePdf={vi.fn()}
        onPackZip={vi.fn()}
        onClear={sel.clear}
      />
      {entries.map((entry) => (
        <button
          key={entry.path}
          type="button"
          data-testid={`row-${entry.name}`}
          onClick={(e) => sel.handleRowClick(entry, e)}
        >
          {entry.name}
        </button>
      ))}
    </div>
  );
}

function MediaTranscribeHarness({
  projectRoot,
  onCreatedMarkdown,
  onRefreshedFiles,
  onSnapshot,
}: {
  projectRoot: string;
  onCreatedMarkdown: (path: string) => void;
  onRefreshedFiles: () => void;
  onSnapshot: (runner: ReturnType<typeof useMediaTranscribeRunner>) => void;
}) {
  const runner = useMediaTranscribeRunner({
    projectRoot,
    onCreatedMarkdown,
    onRefreshedFiles,
  });
  onSnapshot(runner);
  return <span data-testid="busy">{runner.busyMode ?? "idle"}</span>;
}

describe("AuditTwoBatchHardeningUi", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
    clearCompareEventState();
  });

  afterEach(() => {
    cleanup();
    resetVeloomClient();
    clearCompareEventState();
    vi.restoreAllMocks();
  });

  describe("1. MindMap root selection & docScope / attachment ID deduplication", () => {
    it("bounds long multi-node MindMap and 64-page PDF attachment IDs below 512 chars", () => {
      const deepRoot = `/workspace/${"very-long-segment/".repeat(12)}project`;
      const mapEntry = makeFile("architecture.amind", deepRoot);
      const manyUuids = Array.from(
        { length: 30 },
        (_, i) => `123e4567-e89b-12d3-a456-4266141740${String(i).padStart(2, "0")}`
      );
      const mapAtt = buildMindMapBranchAttachment(mapEntry, manyUuids);
      expect(mapAtt.id.length).toBeLessThanOrEqual(480);
      expect(mapAtt.nodeIds).toHaveLength(30);

      const pdfEntry = makeFile("report.pdf", deepRoot);
      const pages = Array.from({ length: 64 }, (_, i) => i * 2 + 1);
      const pdfAtt = buildScopedFileAttachment(pdfEntry, {
        kind: "pdf",
        pages,
        label: "64 pages",
      });
      expect(pdfAtt.id.length).toBeLessThanOrEqual(480);

      const projRef = buildProjectReference(
        {
          id: "p1",
          name: "proj",
          path: deepRoot,
          createdAt: "2026-12-31T00:00:00Z",
          lastOpenedAt: "2026-12-31T00:00:00Z",
        },
        mapEntry.path,
        { nodeIds: manyUuids }
      );
      expect(projRef?.id.length).toBeLessThanOrEqual(480);
    });

    it("sorts nodeIds for dedupe, distinguishes Word excerpts without blockIndex, and preserves multiple pathless base64 images", () => {
      const project = {
        id: "p1",
        name: "demo",
        path: "/workspace/demo",
        createdAt: "2026-12-31T00:00:00Z",
        lastOpenedAt: "2026-12-31T00:00:00Z",
      };
      const refA = buildProjectReference(project, "/workspace/demo/map.amind", { nodeIds: ["n-2", "n-1"] });
      const refB = buildProjectReference(project, "/workspace/demo/map.amind", { nodeIds: ["n-1", "n-2"] });
      let list = addReference([], refA);
      list = addReference(list, refB);
      expect(list).toHaveLength(1);

      const w1 = buildWordDocScope({ selectedText: "First paragraph quote" });
      const w2 = buildWordDocScope({ selectedText: "Second different quote" });
      expect(docScopeKey(w1)).not.toBe(docScopeKey(w2));
      const wordEntry = makeFile("spec.docx", "/workspace/demo");
      let wordList = addReference([], buildScopedFileAttachment(wordEntry, w1));
      wordList = addReference(wordList, buildScopedFileAttachment(wordEntry, w2));
      expect(wordList).toHaveLength(2);

      const img1: PromptAttachment = {
        id: "img-a",
        kind: "image",
        name: "a.png",
        mimeType: "image/png",
        dataBase64: TINY_PNG_BASE64,
      };
      const img2: PromptAttachment = {
        id: "img-b",
        kind: "image",
        name: "b.png",
        mimeType: "image/png",
        dataBase64: TINY_PNG_BASE64,
      };
      let imgs = addReference([], img1);
      imgs = addReference(imgs, img2);
      expect(imgs.map((a) => a.id)).toEqual(["img-a", "img-b"]);
    });

    it("MindMapCanvas sends undefined nodeIds when root is selected and DocumentPreviewTab treats root anchor as whole-file", async () => {
      const sampleMap = JSON.stringify(createDefaultMindMap("Root Topic"));
      const onAnchorChange = vi.fn();
      const onSendSelectionToAi = vi.fn();

      render(
        <MindMapCanvas
          filePath="/workspace/demo/plan.vmap"
          relativePath="plan.vmap"
          fileName="plan.vmap"
          projectRoot="/workspace/demo"
          rawContent={sampleMap}
          initialMode="read"
          onSave={vi.fn(async () => undefined)}
          onReload={vi.fn(async () => undefined)}
          onAnchorChange={onAnchorChange}
          onAskAiForBranch={vi.fn()}
          onSendSelectionToAi={onSendSelectionToAi}
        />
      );

      // Select root node via rendered node text and verify anchor.nodeIds is undefined (never ["root"])
      const rootLabel = await screen.findByText("Root Topic");
      fireEvent.click(rootLabel);
      await waitFor(() => {
        const lastCall = onAnchorChange.mock.calls.at(-1)?.[0];
        expect(lastCall).toBeTruthy();
        expect(lastCall?.nodeId).toBe("root");
        expect(lastCall?.nodeIds).toBeUndefined();
      });

      // Clicking "Send selection to AI" on the root node must pass undefined scopeIds (NOT ["root"])
      const sendBtn = screen.getByRole("button", { name: /发送到对话|发给 AI|引用/ });
      fireEvent.click(sendBtn);
      await waitFor(() => expect(onSendSelectionToAi).toHaveBeenCalledTimes(1));
      expect(onSendSelectionToAi.mock.calls[0]?.[1]).toBeUndefined();

      // Also verify DocumentPreviewTab registers null active preview selection (whole-file fallback) for root anchor
      const mapEntry = makeFile("plan.vmap", "/workspace/demo");
      const registerSelection = vi.fn();
      installMockVeloomClient({
        files: {
          readText: vi.fn(async () => ({ content: sampleMap, revision: "r1", size: sampleMap.length })),
          watchFile: vi.fn(async () => undefined),
          unwatchFile: vi.fn(async () => undefined),
          setActiveCanvas: vi.fn(async () => undefined),
          onFileChanged: vi.fn(() => () => undefined),
        } as unknown as NonNullable<VeloomApi["files"]>,
      });

      cleanup();
      render(
        <DocumentPreviewTab
          entry={mapEntry}
          projectRoot="/workspace/demo"
          active
          onAskAiForSelection={vi.fn()}
          onRegisterActivePreviewSelection={registerSelection}
        />
      );
      const tabRoot = await screen.findByText("Root Topic");
      fireEvent.click(tabRoot);
      await waitFor(() => {
        expect(registerSelection.mock.calls.at(-1)?.[0]).toBeNull();
      });
    });
  });

  describe("2. RichClipboardCopy <br> normalization", () => {
    it("normalizes <br> and <br/> inside Markdown tables and paragraphs without double-escaping", () => {
      const md = "| Col A | Col B |\n| --- | --- |\n| Foo<br>Bar | Baz<br/>Qux |\n\nLine1<br>Line2<br/>Line3";
      const ast = parseRichMarkdownAst(md);
      const tableNode = ast.children.find((n) => n.type === "table");
      expect(tableNode).toBeTruthy();
      const extracted = extractMarkdownTableData(tableNode as Parameters<typeof extractMarkdownTableData>[0]);
      expect(extracted.rows[0]).toEqual(["Foo\nBar", "Baz\nQux"]);

      const tableHtml = renderTableToHtml(extracted.headers, extracted.rows, extracted.alignments);
      expect(tableHtml).toContain("Foo<br>Bar");
      expect(tableHtml).not.toContain("&lt;br&gt;");

      const tsv = renderTableToTsv(extracted.headers, extracted.rows);
      expect(tsv).toContain('"Foo\nBar"');
      expect(tsv).not.toContain("<br");

      const rich = renderRichMarkdownForClipboard(md);
      expect(rich.html).toContain("Line1<br>Line2<br>Line3");
      expect(rich.html).not.toContain("&lt;br");
      expect(rich.plain).toContain("Line1\nLine2\nLine3");
    });
  });

  describe("3. ImageAnnotate keyboard/IME, CJK badge width, mosaic slivers, path revoke & HEIC paste", () => {
    it("does not hijack Space on focused lightbox buttons and cancels pendingText on Escape regardless of focus", () => {
      const onClose = vi.fn();
      render(
        <ImageAnnotateLightbox
          mode="compose"
          src={TINY_PNG_DATA_URL}
          alt="shot.png"
          onClose={onClose}
          onSaveComposeEdit={vi.fn()}
        />
      );

      // Space on a focused button should NOT be prevented
      const zoomInBtn = screen.getByRole("button", { name: "放大" });
      zoomInBtn.focus();
      const spaceEvt = new KeyboardEvent("keydown", {
        code: "Space",
        key: " ",
        bubbles: true,
        cancelable: true,
      });
      zoomInBtn.dispatchEvent(spaceEvt);
      expect(spaceEvt.defaultPrevented).toBe(false);

      // Enter text tool, click canvas to open pendingText, move focus to toolbar button, press Escape -> cancels text without closing lightbox
      const textToolBtn = screen.getByRole("button", { name: /文字/ });
      fireEvent.click(textToolBtn);
      const stage = document.querySelector("[data-annotate-stage='true']") as HTMLElement;
      fireEvent.pointerDown(stage, { button: 0, clientX: 100, clientY: 100 });
      expect(document.querySelector("[data-annotate-text-editor='true']")).toBeTruthy();

      zoomInBtn.focus();
      fireEvent.keyDown(zoomInBtn, { key: "Escape", code: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector("[data-annotate-text-editor='true']")).toBeNull();
    });

    it("estimates wider SVG badge pill width for full-width CJK text than ASCII", () => {
      const cjkWidth = estimateAnnotateTextWidth("请核对这六个字", 16);
      const asciiWidth = estimateAnnotateTextWidth("abcdefg", 16);
      expect(cjkWidth).toBeGreaterThanOrEqual(7 * 16);
      expect(cjkWidth).toBeGreaterThan(asciiWidth);
    });

    it("anchors mosaic blocks to (rx0, ry0) and merges trailing slivers so zero 1px corner slivers remain unblurred", () => {
      const w = 64;
      const h = 64;
      const data = new Uint8ClampedArray(w * h * 4);
      // Paint unique corner pixel (15, 15) bright red (255, 0, 0) and rest blue (0, 0, 200)
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const idx = (y * w + x) * 4;
          data[idx] = x === 15 && y === 15 ? 255 : 0;
          data[idx + 1] = 0;
          data[idx + 2] = x === 15 && y === 15 ? 0 : 200;
          data[idx + 3] = 255;
        }
      }
      // Redact [15, 33) x [15, 33) (18x18 starting 1px before 16px block boundary)
      applyRedactionsToImageData(
        { width: w, height: h, data },
        [{ style: "mosaic", rect: { x: 15 / w, y: 15 / h, w: 18 / w, h: 18 / h } }],
        w,
        h,
        { x: 0, y: 0, w, h }
      );
      const cornerIdx = (15 * w + 15) * 4;
      // Corner pixel must be averaged across the whole 18x18 block (~1 red, ~199 blue), never 255 red!
      expect(data[cornerIdx]!).toBeLessThan(10);
      expect(data[cornerIdx + 2]!).toBeGreaterThan(190);
    });

    it("revokes shared external path when removing the last remaining attachment referencing that path", () => {
      const revokeTempAttachmentPaths = vi.fn(async () => ({ ok: true, revokedCount: 1 }));
      installMockVeloomClient({
        chat: { revokeTempAttachmentPaths } as unknown as NonNullable<VeloomApi["chat"]>,
      });

      const sharedPath = "/Users/alice/Desktop/invoice.png";
      const fileRef: PromptAttachment = {
        id: "file-ref-1",
        kind: "file",
        name: "invoice.png",
        path: sharedPath,
        isExternal: true,
      };
      const onRemove = vi.fn();
      render(<ComposerAttachmentRail attachments={[fileRef]} onRemove={onRemove} />);
      fireEvent.click(screen.getByRole("button", { name: /移除/ }));
      expect(revokeTempAttachmentPaths).toHaveBeenCalledWith([sharedPath]);
      expect(onRemove).toHaveBeenCalledTimes(1);
    });

    it("transcodes pasted .heic images in LoomiComposerAttachments into JPEG", async () => {
      const resolveDroppedFiles = vi.fn(async () => ({
        attachments: [
          {
            id: "converted-1",
            kind: "image" as const,
            name: "IMG_001.jpg",
            mimeType: "image/jpeg",
            dataBase64: "SlBFRw==",
            size: 4,
          },
        ],
        warnings: [],
      }));
      installMockVeloomClient({
        files: { resolveDroppedFiles } as unknown as NonNullable<VeloomApi["files"]>,
      });

      const heicFile = new File([new Uint8Array([0, 1, 2])], "IMG_001.heic", { type: "image/heic" });
      const att = await readLoomiPastedImage(heicFile, "/workspace/demo");
      expect(resolveDroppedFiles).toHaveBeenCalledWith([heicFile], "/workspace/demo");
      expect(att.kind).toBe("image");
      if (att.kind === "image") {
        expect(att.mimeType).toBe("image/jpeg");
        expect(att.dataBase64).toBe("SlBFRw==");
      }
    });
  });

  describe("4. Dialog IME Escape guard, LoomiMemoryPanel & LoomiPreMeetingPanel", () => {
    it("blocks Escape inside DialogContent during IME composition and forwards normal Escape", () => {
      const onOpenChange = vi.fn();
      const onEscapeKeyDown = vi.fn();
      render(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent onEscapeKeyDown={onEscapeKeyDown}>
            <DialogTitle>Test Dialog</DialogTitle>
            <input aria-label="test-input" />
          </DialogContent>
        </Dialog>
      );

      const input = screen.getByLabelText("test-input");
      input.focus();
      fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(onEscapeKeyDown).not.toHaveBeenCalled();

      fireEvent.keyDown(input, { key: "Escape", isComposing: false });
      expect(onEscapeKeyDown).toHaveBeenCalledTimes(1);
    });

    it("cancels inline editing on Escape without bubbling, guards IME Escape, and syncs domain", async () => {
      const lite = vi.fn(async (req: { op: string; domain?: "work" | "personal" }) => {
        const domain = req.domain ?? "work";
        const ts = Date.now();
        return {
          memoryDrawer: {
            domain,
            generatedAt: ts,
            rulesAndPreferences: [
              {
                id: `f-${domain}`,
                text: `Rule ${domain}`,
                factKind: "preference" as const,
                createdAt: ts,
                validFrom: ts,
                citations: [],
              },
            ],
            keyFacts: [],
            aliases: [],
            unboundAliases: [],
            mutedWorks: [],
            downgradedTopics: [],
          } satisfies LiteMemoryDrawerView,
        };
      });
      setVeloomClient({ loom2: { core: { lite } } } as unknown as VeloomApi);
      const onOpenChange = vi.fn();
      const parentKeyDown = vi.fn();
      const wrap = (domain: "work" | "personal") => (
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Host</DialogTitle>
            <div onKeyDown={parentKeyDown}>
              <LoomiMemoryPanel active domain={domain} loomiName="Loomi" />
            </div>
          </DialogContent>
        </Dialog>
      );
      const { rerender } = render(wrap("work"));
      await waitFor(() => expect(screen.getByText("Rule work")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      const editBox = screen.getByLabelText("编辑记忆内容");
      fireEvent.keyDown(editBox, { key: "Escape", isComposing: true, keyCode: 229 });
      expect(screen.getByLabelText("编辑记忆内容")).toBeTruthy();
      expect(onOpenChange).not.toHaveBeenCalled();
      fireEvent.keyDown(editBox, { key: "Escape" });
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("编辑记忆内容")).toBeNull();
      rerender(wrap("personal"));
      await waitFor(() => expect(screen.getByText("Rule personal")).toBeTruthy());
    });

    it("ignores stale out-of-order responses in LoomiPreMeetingPanel", async () => {
      const first = deferred<{ preMeetingBrief: LitePreMeetingBriefView }>();
      const second = deferred<{ preMeetingBrief: LitePreMeetingBriefView }>();
      const lite = vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      setVeloomClient({ loom2: { core: { lite } } } as unknown as VeloomApi);
      render(<LoomiPreMeetingPanel variant="inline" initialQuery="Alice" />);
      const searchInput = screen.getByLabelText("搜索人物或会议关键词");
      fireEvent.change(searchInput, { target: { value: "Bob" } });
      fireEvent.submit(searchInput.closest("form")!);
      await act(async () => {
        second.resolve(makeBrief("Bob", "Fresh Bob brief"));
        await Promise.resolve();
      });
      await waitFor(() => expect(screen.getByText("Fresh Bob brief")).toBeTruthy());
      await act(async () => {
        first.resolve(makeBrief("Alice", "Stale Alice brief"));
        await Promise.resolve();
      });
      expect(screen.queryByText("Stale Alice brief")).toBeNull();
      expect(screen.getByText("Fresh Bob brief")).toBeTruthy();
    });
  });

  describe("5. PdfPageThumbRail & PptSlideThumbRail nested Space/Enter not hijacked", () => {
    it("does not intercept Space/Enter on nested buttons inside PdfPageThumbRail and PptSlideThumbRail", () => {
      const onJumpPage = vi.fn();
      render(
        <PdfPageThumbRail
          numPages={2}
          currentPage={1}
          editable
          onJumpPage={onJumpPage}
          onApply={vi.fn(async () => true)}
          onExtract={vi.fn(async () => true)}
          onMerge={vi.fn(async () => true)}
          onClose={vi.fn()}
        />
      );
      const optionEl = document.querySelector("[data-pdf-thumb-page='2']") as HTMLElement;
      const nestedBtn = optionEl.querySelector("button") as HTMLButtonElement;
      expect(nestedBtn).toBeTruthy();
      const btnKeyEvt = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      nestedBtn.dispatchEvent(btnKeyEvt);
      expect(btnKeyEvt.defaultPrevented).toBe(false);
      expect(onJumpPage).not.toHaveBeenCalled();

      fireEvent.keyDown(optionEl, { key: "Enter" });
      expect(onJumpPage).toHaveBeenCalledWith(2);

      const onSelect = vi.fn();
      render(
        <PptSlideThumbRail
          slides={[
            { key: "s1", slideNumber: 1, title: "S1" },
            { key: "s2", slideNumber: 2, title: "S2" },
          ]}
          activeIndex={0}
          editable
          onSelect={onSelect}
          onClose={vi.fn()}
          onReorder={vi.fn()}
          onDuplicate={vi.fn()}
          onDelete={vi.fn()}
          onAddSlide={vi.fn()}
        />
      );
      const slideOpt = document.querySelector("[data-slide-thumb-number='2']") as HTMLElement;
      const slideBtn = slideOpt.querySelector("button") as HTMLButtonElement;
      expect(slideBtn).toBeTruthy();
      const slideBtnEvt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      slideBtn.dispatchEvent(slideBtnEvt);
      expect(slideBtnEvt.defaultPrevented).toBe(false);
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  describe("6. MarkdownDocAudioBar synchronous effectiveRel & seekInCardAt", () => {
    it("derives effectiveRel synchronously and queues seekInCardAt before audio mounts", () => {
      const ref = createRef<MarkdownDocAudioBarHandle>();
      const { rerender, container } = render(
        <MarkdownDocAudioOverlay
          ref={ref}
          linkedAudioPaths={[]}
          documentFilePath="/workspace/demo/notes.md"
          projectRoot="/workspace/demo"
          isDictating={false}
        />
      );
      expect(container.querySelector("audio")).toBeNull();

      // Call seekInCardAt BEFORE audio mounts, then transition linkedAudioPaths from [] -> non-empty
      act(() => {
        ref.current?.seekInCardAt(42);
      });

      rerender(
        <MarkdownDocAudioOverlay
          ref={ref}
          linkedAudioPaths={["audio/rec.webm"]}
          documentFilePath="/workspace/demo/notes.md"
          projectRoot="/workspace/demo"
          isDictating={false}
        />
      );

      // Synchronously mounts <audio> and card region on the exact same render
      const audio = container.querySelector("audio") as HTMLAudioElement | null;
      expect(audio).toBeTruthy();
      expect(screen.getByRole("region", { name: "文档录音控制卡片" })).toBeTruthy();

      Object.defineProperty(audio!, "duration", { value: 120, configurable: true });
      fireEvent.loadedMetadata(audio!);
      expect(audio!.currentTime).toBe(42);
    });
  });

  describe("7. DocumentComparePanel !canCompare race & cross-project base clear", () => {
    it("aborts in-flight compare when canCompare flips false and clears base across projects", async () => {
      const pending = deferred<DocumentCompareResult>();
      const compareDocuments = vi.fn(() => pending.promise);
      const filesA = [makeFile("v1.docx", "/workspace/projA"), makeFile("v2.docx", "/workspace/projA")];
      setVeloomClient({
        files: {
          listProjectFiles: vi.fn(async () => filesA),
          compareDocuments,
        },
      } as unknown as VeloomApi);

      // Cross-project menu check: Project A pending base must NOT appear for Project B
      setPendingCompareBase(filesA[0]!.path);
      const projBItems = buildDocumentCompareMenuItems(
        makeFile("other.docx", "/workspace/projB"),
        undefined,
        "/workspace/projB"
      );
      expect(projBItems.some((it) => it && "label" in it && it.label.includes("v1.docx"))).toBe(false);

      const { rerender } = render(
        <DocumentComparePanel
          projectRoot="/workspace/projA"
          active
          initialFiles={filesA}
          initialBasePath={filesA[0]!.path}
          initialTargetPath={filesA[1]!.path}
        />
      );

      await waitFor(() => expect(compareDocuments).toHaveBeenCalledTimes(1));

      // Flip canCompare -> false mid-flight by clearing target select
      fireEvent.change(screen.getByTestId("compare-target-select"), { target: { value: "" } });
      expect(screen.getByTestId("compare-empty-hint")).toBeTruthy();

      // Late resolution must NOT repopulate stale result
      await act(async () => {
        pending.resolve({
          ok: true,
          kind: "text",
          summary: {
            addedCount: 1,
            removedCount: 0,
            modifiedCount: 0,
            totalChanges: 1,
            identical: false,
            elapsedMs: 5,
          },
          textHunks: [{ id: "h1", kind: "added", locationLabel: "P1", baseText: "", targetText: "Stale" }],
          aiReviewPrompt: "Review stale",
        });
        await Promise.resolve();
      });
      expect(screen.queryByTestId("compare-text-hunk")).toBeNull();
      expect(screen.getByTestId("compare-empty-hint")).toBeTruthy();

      // Switching projectRoot clears pending compare base state
      setPendingCompareBase(filesA[0]!.path);
      rerender(<DocumentComparePanel projectRoot="/workspace/projB" active />);
      expect(getPendingCompareBase()).toBeNull();
    });
  });

  describe("8. EmlPreviewStage script-free sandbox, savingIdx race & SpaceExtraFormatStage HEIC 0-flash", () => {
    it("uses script-free sandbox='' + ?noscript=1 and guards cross-file savingIdx race", async () => {
      const savePending = deferred<{ ok: boolean; relativePath?: string }>();
      const saveEmlAttachment = vi.fn(() => savePending.promise);
      const surfaceApp = vi.fn(async () => "veloom-app://sandbox/11111111-2222-3333-4444-555555555555");
      setVeloomClient({
        surface: { app: surfaceApp },
        files: { saveEmlAttachment },
      } as unknown as VeloomApi);

      const emlA: EmlPreviewData = {
        subject: "Mail A",
        from: "a@example.com",
        to: "me@example.com",
        cc: "",
        date: "2026-12-31",
        textBody: "Plain A",
        sanitizedHtmlBody: "<!doctype html><html><body><p>Body A</p></body></html>",
        blockedRemoteImagesCount: 0,
        attachments: [{ index: 0, fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 100 }],
      };
      const emlB: EmlPreviewData = {
        ...emlA,
        subject: "Mail B",
        attachments: [{ index: 0, fileName: "b.pdf", contentType: "application/pdf", sizeBytes: 200 }],
      };

      const wrapped = wrapSanitizedEmailHtml(emlA.sanitizedHtmlBody ?? "");
      expect(wrapped).toContain('name="color-scheme" content="light"');
      expect(wrapped).toContain("background:#ffffff;color:#111827");

      const { rerender } = render(
        <EmlPreviewStage
          filePath="/workspace/demo/a.eml"
          projectRoot="/workspace/demo"
          fileName="a.eml"
          data={emlA}
        />
      );

      await waitFor(() => {
        const iframe = document.querySelector("iframe") as HTMLIFrameElement | null;
        expect(iframe).toBeTruthy();
        expect(iframe!.getAttribute("sandbox")).toBe("");
        expect(iframe!.getAttribute("src")).toBe(
          "veloom-app://sandbox/11111111-2222-3333-4444-555555555555?noscript=1"
        );
      });

      const modeGroup = screen.getByRole("group", { name: "邮件视图切换" });
      expect(modeGroup).toBeTruthy();
      expect(screen.getByRole("button", { name: "富文本" }).getAttribute("aria-pressed")).toBe("true");

      // Start saving attachment 0 on Mail A, then switch to Mail B before it resolves
      fireEvent.click(screen.getByTestId("eml-save-att-0"));
      expect((screen.getByTestId("eml-save-att-0") as HTMLButtonElement).disabled).toBe(true);

      rerender(
        <EmlPreviewStage
          filePath="/workspace/demo/b.eml"
          projectRoot="/workspace/demo"
          fileName="b.eml"
          data={emlB}
        />
      );
      expect((screen.getByTestId("eml-save-att-0") as HTMLButtonElement).disabled).toBe(false);

      await act(async () => {
        savePending.resolve({ ok: true, relativePath: "a.pdf" });
        await Promise.resolve();
      });
      expect(screen.getByTestId("eml-save-att-0").textContent).not.toContain("已保存");
    });

    it("shows loading synchronously with zero error alert flash when switching from .png to .heic", () => {
      const heicPending = deferred<{ dataUrl: string; size: number; mimeType: string }>();
      setVeloomClient({
        files: {
          readImageDataUrl: vi.fn(() => heicPending.promise),
          revealInFinder: vi.fn(async () => undefined),
        },
      } as unknown as VeloomApi);

      const pngEntry = makeFile("photo.png", "/workspace/demo");
      const heicEntry = makeFile("IMG_999.heic", "/workspace/demo");

      const { rerender } = render(
        <SpaceExtraFormatStage
          projectRoot="/workspace/demo"
          openFile={pngEntry}
          isSvg={false}
          isMedia
          mediaZoom={1}
          onChangeMediaZoom={vi.fn()}
          onRefreshFiles={vi.fn(async () => undefined)}
          onAskAiInChat={vi.fn()}
        />
      );

      rerender(
        <SpaceExtraFormatStage
          projectRoot="/workspace/demo"
          openFile={heicEntry}
          isSvg={false}
          isMedia
          mediaZoom={1}
          onChangeMediaZoom={vi.fn()}
          onRefreshFiles={vi.fn(async () => undefined)}
          onAskAiInChat={vi.fn()}
        />
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("status")).toBeTruthy();
    });

    it("guards ArchivePreviewStage handleExtract against file switch mid-extraction", async () => {
      const extractPending = deferred<{ ok: boolean; relativeTargetDir?: string; extractedCount?: number }>();
      const extractZipToSubfolder = vi.fn(() => extractPending.promise);
      setVeloomClient({
        files: { extractZipToSubfolder },
      } as unknown as VeloomApi);

      const zipA: ZipArchivePreviewData = {
        fileName: "a.zip",
        totalEntries: 1,
        totalUncompressedBytes: 512,
        truncated: false,
        skippedUnsafeCount: 0,
        entries: [{ path: "a.txt", name: "a.txt", isDirectory: false, sizeBytes: 512, compressedBytes: 256 }],
      };
      const zipB: ZipArchivePreviewData = {
        ...zipA,
        fileName: "b.zip",
        entries: [{ path: "b.txt", name: "b.txt", isDirectory: false, sizeBytes: 512, compressedBytes: 256 }],
      };
      const onExtracted = vi.fn();
      const { rerender } = render(
        <ArchivePreviewStage
          filePath="/workspace/demo/a.zip"
          projectRoot="/workspace/demo"
          fileName="a.zip"
          data={zipA}
          onExtracted={onExtracted}
        />
      );
      fireEvent.click(screen.getByTestId("archive-extract-btn"));
      expect((screen.getByTestId("archive-extract-btn") as HTMLButtonElement).disabled).toBe(true);

      rerender(
        <ArchivePreviewStage
          filePath="/workspace/demo/b.zip"
          projectRoot="/workspace/demo"
          fileName="b.zip"
          data={zipB}
          onExtracted={onExtracted}
        />
      );
      expect((screen.getByTestId("archive-extract-btn") as HTMLButtonElement).disabled).toBe(false);

      await act(async () => {
        extractPending.resolve({ ok: true, relativeTargetDir: "a", extractedCount: 1 });
        await Promise.resolve();
      });
      expect(onExtracted).not.toHaveBeenCalled();
    });
  });

  describe("9. WorkspaceBatchPackMenu stale selection pruning & MediaTranscribe project-switch guard", () => {
    it("prunes stale selectedPaths and anchorRef when entries disappear and exposes region aria-label", () => {
      const f1 = makeFile("a.pdf", "/workspace/demo");
      const f2 = makeFile("b.pdf", "/workspace/demo");
      let latest!: ReturnType<typeof useWorkspaceTreeSelection>;
      const capture = (sel: ReturnType<typeof useWorkspaceTreeSelection>) => {
        latest = sel;
      };

      const { rerender } = render(<TreeSelectionHarness entries={[f1, f2]} onSnapshot={capture} />);
      fireEvent.click(screen.getByTestId("row-a.pdf"), { metaKey: true });
      fireEvent.click(screen.getByTestId("row-b.pdf"), { metaKey: true });
      expect(latest.selectedPaths).toEqual([f1.path, f2.path]);
      expect(screen.getByRole("region", { name: "多选批量打包操作栏" })).toBeTruthy();

      // Remove b.pdf from visible entries -> pruned from selectedPaths
      rerender(<TreeSelectionHarness entries={[f1]} onSnapshot={capture} />);
      expect(latest.selectedPaths).toEqual([f1.path]);

      // Re-adding b.pdf must NOT resurrect stale selection
      rerender(<TreeSelectionHarness entries={[f1, f2]} onSnapshot={capture} />);
      expect(latest.selectedPaths).toEqual([f1.path]);
    });

    it("resets busy state and ignores stale transcription completion after switching projectRoot", async () => {
      const pending = deferred<{ ok: boolean; markdownPath?: string }>();
      const transcribeWorkspaceMedia = vi.fn(() => pending.promise);
      setVeloomClient({
        speech: { transcribeWorkspaceMedia },
      } as unknown as VeloomApi);

      const onCreatedMarkdown = vi.fn();
      const onRefreshedFiles = vi.fn();
      let runner!: ReturnType<typeof useMediaTranscribeRunner>;
      const capture = (r: ReturnType<typeof useMediaTranscribeRunner>) => {
        runner = r;
      };

      const { rerender } = render(
        <MediaTranscribeHarness
          projectRoot="/workspace/projA"
          onCreatedMarkdown={onCreatedMarkdown}
          onRefreshedFiles={onRefreshedFiles}
          onSnapshot={capture}
        />
      );
      act(() => {
        void runner.run("/workspace/projA/call.mp3", false);
      });
      expect(screen.getByTestId("busy").textContent).toBe("doc");

      rerender(
        <MediaTranscribeHarness
          projectRoot="/workspace/projB"
          onCreatedMarkdown={onCreatedMarkdown}
          onRefreshedFiles={onRefreshedFiles}
          onSnapshot={capture}
        />
      );
      expect(screen.getByTestId("busy").textContent).toBe("idle");

      await act(async () => {
        pending.resolve({ ok: true, markdownPath: "/workspace/projA/call.md" });
        await Promise.resolve();
      });
      expect(onRefreshedFiles).not.toHaveBeenCalled();
      expect(onCreatedMarkdown).not.toHaveBeenCalled();
    });
  });
});
