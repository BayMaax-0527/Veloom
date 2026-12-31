import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import {
  canMergeSelectedToPdf,
  computeTreeSelectionUpdate,
  isMergeablePdfFile,
  type MergeFilesToPdfResult,
  MergeToPdfDialog,
  type PackCleanZipResult,
  SpaceBatchPackButtons,
  TreeMultiSelectPackBar,
  useWorkspaceBatchPack,
} from "./WorkspaceBatchPackMenu.js";

function makeEntry(name: string, ext: string, isDirectory = false): FileEntry {
  return {
    name,
    path: `/workspace/demo/${name}`,
    relativePath: name,
    isDirectory,
    size: isDirectory ? 0 : 2048,
    ext,
  };
}

function installMockBatchPackClient(overrides: {
  mergeFilesToPdf?: (input: unknown) => Promise<MergeFilesToPdfResult>;
  packCleanZip?: (input: unknown) => Promise<PackCleanZipResult>;
}) {
  const client = {
    files: {
      mergeFilesToPdf:
        overrides.mergeFilesToPdf ??
        vi.fn(async () => ({
          ok: true,
          savedPath: "/workspace/demo/Merged.pdf",
          relativePath: "Merged.pdf",
          pageCount: 4,
          sourceCount: 3,
        })),
      packCleanZip:
        overrides.packCleanZip ??
        vi.fn(async () => ({
          ok: true,
          savedPath: "/workspace/demo/Archive.zip",
          relativePath: "Archive.zip",
          entryCount: 5,
          skippedJunkCount: 2,
          skippedSymlinks: [],
        })),
    },
  } as unknown as VeloomApi;
  setVeloomClient(client);
  return client;
}

function BatchPackHarness({
  entries,
  onRefresh,
  onOpenPdfPath,
  onNotify,
  onClearSelection,
}: {
  entries: FileEntry[];
  onRefresh: () => void;
  onOpenPdfPath: (p: string) => void;
  onNotify: (msg: string) => void;
  onClearSelection: () => void;
}) {
  const batch = useWorkspaceBatchPack({
    projectRoot: "/workspace/demo",
    onRefresh,
    onOpenPdfPath,
    onNotify,
    onClearSelection,
  });
  return (
    <div>
      <SpaceBatchPackButtons
        selectedEntries={entries}
        packingZip={batch.packingZip}
        onMergePdf={() => batch.openMergePdfDialog(entries)}
        onPackZip={() => void batch.runPackCleanZip(entries)}
      />
      {batch.dialog}
    </div>
  );
}

describe("OfficeWave6BatchPackUi", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
  });

  afterEach(() => {
    cleanup();
    resetVeloomClient();
    vi.restoreAllMocks();
  });

  describe("eligibility & multi-select helpers", () => {
    it("checks mergeable PDF/image files accurately (including .heic/.webp, rejecting single files, .txt, and folders)", () => {
      const pdf1 = makeEntry("invoice-1.pdf", ".pdf");
      const jpg1 = makeEntry("receipt.jpg", ".jpg");
      const heic1 = makeEntry("ticket.heic", ".heic");
      const webp1 = makeEntry("shot.webp", ".webp");
      const txt1 = makeEntry("notes.txt", ".txt");
      const dir1 = makeEntry("docs", "", true);

      expect(isMergeablePdfFile(pdf1)).toBe(true);
      expect(isMergeablePdfFile(jpg1)).toBe(true);
      expect(isMergeablePdfFile(heic1)).toBe(true);
      expect(isMergeablePdfFile(webp1)).toBe(true);
      expect(isMergeablePdfFile(txt1)).toBe(false);
      expect(isMergeablePdfFile(dir1)).toBe(false);

      expect(canMergeSelectedToPdf([pdf1])).toBe(false);
      expect(canMergeSelectedToPdf([pdf1, jpg1, heic1, webp1])).toBe(true);
      expect(canMergeSelectedToPdf([pdf1, txt1])).toBe(false);
      expect(canMergeSelectedToPdf([pdf1, dir1])).toBe(false);
    });

    it("computes Cmd/Ctrl toggle and Shift contiguous range selection cleanly", () => {
      const ordered = ["/p/a.pdf", "/p/b.png", "/p/c.jpg", "/p/d.pdf"];
      const toggle1 = computeTreeSelectionUpdate({
        prevPaths: [],
        anchorPath: null,
        clickedPath: "/p/a.pdf",
        orderedPaths: ordered,
        multiKey: true,
      });
      expect(toggle1).toEqual({ nextPaths: ["/p/a.pdf"], nextAnchor: "/p/a.pdf" });

      const range = computeTreeSelectionUpdate({
        prevPaths: toggle1.nextPaths,
        anchorPath: toggle1.nextAnchor,
        clickedPath: "/p/c.jpg",
        orderedPaths: ordered,
        shiftKey: true,
      });
      expect(range.nextPaths).toEqual(["/p/a.pdf", "/p/b.png", "/p/c.jpg"]);

      const toggleOff = computeTreeSelectionUpdate({
        prevPaths: range.nextPaths,
        anchorPath: range.nextAnchor,
        clickedPath: "/p/b.png",
        orderedPaths: ordered,
        multiKey: true,
      });
      expect(toggleOff.nextPaths).toEqual(["/p/a.pdf", "/p/c.jpg"]);
    });
  });

  describe("MergeToPdfDialog reordering & submission", () => {
    it("reorders files with Up/Down buttons, accepts custom filename, submits updated order, and opens returned PDF", async () => {
      const pdf1 = makeEntry("01-invoice.pdf", ".pdf");
      const img1 = makeEntry("02-hotel.heic", ".heic");
      const img2 = makeEntry("03-taxi.png", ".png");
      const mergeFilesToPdf = vi.fn(async () => ({
        ok: true,
        savedPath: "/workspace/demo/Reimbursement.pdf",
        relativePath: "Reimbursement.pdf",
        pageCount: 5,
        sourceCount: 3,
      }));
      installMockBatchPackClient({ mergeFilesToPdf });

      const onSuccess = vi.fn();
      render(
        <MergeToPdfDialog
          open
          entries={[pdf1, img1, img2]}
          projectRoot="/workspace/demo"
          onClose={vi.fn()}
          onSuccess={onSuccess}
        />
      );

      expect(screen.getByTestId("merge-pdf-dialog")).toBeTruthy();

      // Move 03-taxi.png up once -> order becomes [01-invoice.pdf, 03-taxi.png, 02-hotel.heic]
      fireEvent.click(screen.getByRole("button", { name: "上移 03-taxi.png" }));
      // Move 01-invoice.pdf down once -> order becomes [03-taxi.png, 01-invoice.pdf, 02-hotel.heic]
      fireEvent.click(screen.getByRole("button", { name: "下移 01-invoice.pdf" }));

      fireEvent.change(screen.getByTestId("merge-pdf-filename-input"), {
        target: { value: "Reimbursement.pdf" },
      });
      fireEvent.click(screen.getByTestId("merge-pdf-confirm-btn"));

      await waitFor(() =>
        expect(mergeFilesToPdf).toHaveBeenCalledWith({
          projectRoot: "/workspace/demo",
          filePaths: [
            "/workspace/demo/03-taxi.png",
            "/workspace/demo/01-invoice.pdf",
            "/workspace/demo/02-hotel.heic",
          ],
          outputFileName: "Reimbursement.pdf",
        })
      );
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: true,
          savedPath: "/workspace/demo/Reimbursement.pdf",
          pageCount: 5,
        })
      );
    });

    it("renders parent directory only without duplicating filename in .orderRel and uses V3 Button/Input primitives", () => {
      const nestedZh: FileEntry = {
        name: "01-invoice.pdf",
        path: "/workspace/demo/财务报销/2026Q4/01-invoice.pdf",
        relativePath: "财务报销/2026Q4/01-invoice.pdf",
        isDirectory: false,
        size: 2048,
        ext: ".pdf",
      };
      const nestedEn: FileEntry = {
        name: "02-receipt.png",
        path: "/workspace/demo/docs/sub/02-receipt.png",
        relativePath: "docs/sub/02-receipt.png",
        isDirectory: false,
        size: 1024,
        ext: ".png",
      };
      const rootFile = makeEntry("03-cover.pdf", ".pdf");

      render(
        <MergeToPdfDialog
          open
          entries={[nestedZh, nestedEn, rootFile]}
          projectRoot="/workspace/demo"
          onClose={vi.fn()}
          onSuccess={vi.fn()}
        />
      );

      const dialog = screen.getByTestId("merge-pdf-dialog");

      // Uses Veloom V3 primitives for filename input and action buttons
      const filenameInput = dialog.querySelector<HTMLInputElement>("#merge-pdf-output-name");
      expect(filenameInput).toBeTruthy();
      expect(filenameInput?.getAttribute("data-vl-primitive")).toBe("input");

      const confirmBtn = screen.getByTestId("merge-pdf-confirm-btn");
      expect(confirmBtn.getAttribute("data-vl-primitive")).toBe("button");
      const primitiveButtons = dialog.querySelectorAll('[data-vl-primitive="button"]');
      // 3 rows * 3 icon controls + Cancel + Confirm = 11 V3 Button primitives
      expect(primitiveButtons.length).toBeGreaterThanOrEqual(11);

      // Order rows display parent directory only, never repeating the filename, and omit .orderRel for root files
      const listItems = Array.from(screen.getByTestId("merge-pdf-order-list").querySelectorAll("li"));
      expect(listItems).toHaveLength(3);

      const rel0 = listItems[0]!.querySelector(".orderRel");
      expect(rel0?.textContent).toBe("财务报销/2026Q4");
      expect(rel0?.textContent).not.toContain("01-invoice.pdf");

      const rel1 = listItems[1]!.querySelector(".orderRel");
      expect(rel1?.textContent).toBe("docs/sub");
      expect(rel1?.textContent).not.toContain("02-receipt.png");

      const rel2 = listItems[2]!.querySelector(".orderRel");
      expect(rel2).toBeNull();
    });
  });

  describe("Veloom V3 visual compliance & TreeMultiSelectPackBar", () => {
    it("renders concise V3 capsule buttons without trailing ellipsis in TreeMultiSelectPackBar", () => {
      const entries = [makeEntry("a.pdf", ".pdf"), makeEntry("b.png", ".png")];
      render(
        <TreeMultiSelectPackBar
          selectedEntries={entries}
          packingZip={false}
          onMergePdf={vi.fn()}
          onPackZip={vi.fn()}
          onClear={vi.fn()}
        />
      );

      expect(screen.getByTestId("tree-batch-pack-bar")).toBeTruthy();
      expect(screen.getByTestId("tree-merge-pdf-btn").textContent).toBe("合并 PDF");
      expect(screen.getByTestId("tree-pack-zip-btn").textContent).toBe("打包 .zip");
    });
  });

  describe("useWorkspaceBatchPack & SpaceBatchPackButtons", () => {
    it("triggers packCleanZip with junk/symlink toast feedback and refreshes files", async () => {
      const packCleanZip = vi.fn(async () => ({
        ok: true,
        savedPath: "/workspace/demo/deliverables.zip",
        relativePath: "deliverables.zip",
        entryCount: 6,
        skippedJunkCount: 3,
        skippedSymlinks: ["external-link"],
      }));
      installMockBatchPackClient({ packCleanZip });

      const onRefresh = vi.fn();
      const onNotify = vi.fn();
      const onClearSelection = vi.fn();
      const entries = [makeEntry("report.docx", ".docx"), makeEntry("assets", "", true)];

      render(
        <BatchPackHarness
          entries={entries}
          onRefresh={onRefresh}
          onOpenPdfPath={vi.fn()}
          onNotify={onNotify}
          onClearSelection={onClearSelection}
        />
      );

      // Non-mergeable entries hide Merge PDF button, keep Pack Clean Zip button
      expect(screen.queryByTestId("space-batch-merge-pdf-btn")).toBeNull();
      fireEvent.click(screen.getByTestId("space-batch-pack-zip-btn"));

      await waitFor(() =>
        expect(packCleanZip).toHaveBeenCalledWith({
          projectRoot: "/workspace/demo",
          paths: ["/workspace/demo/report.docx", "/workspace/demo/assets"],
        })
      );
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(onClearSelection).toHaveBeenCalledTimes(1);
      expect(onNotify).toHaveBeenCalledWith(
        expect.stringContaining("已打包 6 项至 deliverables.zip（已自动过滤 3 个系统杂项），跳过 1 个软链接")
      );
    });

    it("opens MergeToPdfDialog from SpaceBatchPackButtons and opens saved PDF upon success", async () => {
      const mergeFilesToPdf = vi.fn(async () => ({
        ok: true,
        savedPath: "/workspace/demo/Merged.pdf",
        relativePath: "Merged.pdf",
        pageCount: 3,
        sourceCount: 2,
      }));
      installMockBatchPackClient({ mergeFilesToPdf });

      const onRefresh = vi.fn();
      const onOpenPdfPath = vi.fn();
      const onNotify = vi.fn();
      const onClearSelection = vi.fn();
      const entries = [makeEntry("a.pdf", ".pdf"), makeEntry("b.png", ".png")];

      render(
        <BatchPackHarness
          entries={entries}
          onRefresh={onRefresh}
          onOpenPdfPath={onOpenPdfPath}
          onNotify={onNotify}
          onClearSelection={onClearSelection}
        />
      );

      fireEvent.click(screen.getByTestId("space-batch-merge-pdf-btn"));
      expect(screen.getByTestId("merge-pdf-dialog")).toBeTruthy();

      fireEvent.click(screen.getByTestId("merge-pdf-confirm-btn"));
      await waitFor(() => expect(onOpenPdfPath).toHaveBeenCalledWith("/workspace/demo/Merged.pdf"));
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(onClearSelection).toHaveBeenCalledTimes(1);
      expect(onNotify).toHaveBeenCalledWith(
        expect.stringContaining("已合并 2 份文件（共 3 页）至 Merged.pdf")
      );
    });
  });
});
