import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { ArchivePreviewStage } from "./ArchivePreviewStage.js";
import { EmlPreviewStage } from "./EmlPreviewStage.js";
import type { EmlPreviewData, ZipArchivePreviewData } from "./ExtraFormatTypes.js";
import { SpaceExtraFormatStage } from "./SpaceExtraFormatStage.js";
import { classifyFileEntry } from "./SpaceViewHelpers.js";
import { FileTreeIcon } from "./WorkspaceFileTreeParts.js";

function installMockFilesApi(overrides: Record<string, unknown>) {
  const mockClient = {
    files: {
      revealInFinder: vi.fn(async () => undefined),
      ...overrides,
    },
  } as unknown as VeloomApi;
  setVeloomClient(mockClient);
  return mockClient;
}

describe("OfficeWave4FormatsUi", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
  });

  afterEach(() => {
    cleanup();
    resetVeloomClient();
    vi.restoreAllMocks();
  });

  describe("ArchivePreviewStage (.zip)", () => {
    const sampleZip: ZipArchivePreviewData = {
      fileName: "deliverables.zip",
      totalEntries: 3,
      totalUncompressedBytes: 24576,
      truncated: true,
      skippedUnsafeCount: 2,
      entries: [
        {
          path: "docs/",
          name: "docs",
          isDirectory: true,
          sizeBytes: 0,
          compressedBytes: 0,
        },
        {
          path: "docs/contract.pdf",
          name: "contract.pdf",
          isDirectory: false,
          sizeBytes: 16384,
          compressedBytes: 8192,
        },
        {
          path: "secret.xlsx",
          name: "secret.xlsx",
          isDirectory: false,
          sizeBytes: 8192,
          compressedBytes: 4096,
          encrypted: true,
        },
      ],
    };

    it("renders zip entry tree, unsafe-skipped warning, truncated hint, and triggers safe extraction", async () => {
      const extractZipToSubfolder = vi.fn(async () => ({
        ok: true,
        targetDir: "/workspace/demo/deliverables",
        relativeTargetDir: "deliverables",
        extractedCount: 3,
      }));
      const onExtracted = vi.fn();
      const onRefreshFiles = vi.fn(async () => undefined);
      installMockFilesApi({ extractZipToSubfolder });

      render(
        <ArchivePreviewStage
          filePath="/workspace/demo/deliverables.zip"
          projectRoot="/workspace/demo"
          fileName="deliverables.zip"
          data={sampleZip}
          onExtracted={onExtracted}
          onRefreshFiles={onRefreshFiles}
        />
      );

      expect(screen.getByTestId("archive-preview-stage")).toBeTruthy();
      expect(screen.getAllByText(/共 3 项 · 解压后 24\.0 KB/).length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(/仅展示前 3 项/)).toBeTruthy();
      expect(screen.getByTestId("archive-unsafe-warning").textContent).toContain("已自动跳过 2 个不安全条目");
      expect(screen.getByText("contract.pdf")).toBeTruthy();
      expect(screen.getByText("secret.xlsx")).toBeTruthy();
      expect(screen.getByText("已加密")).toBeTruthy();

      fireEvent.click(screen.getByTestId("archive-extract-btn"));
      await waitFor(() =>
        expect(extractZipToSubfolder).toHaveBeenCalledWith(
          "/workspace/demo/deliverables.zip",
          "/workspace/demo"
        )
      );
      expect(onExtracted).toHaveBeenCalledTimes(1);
      expect(onRefreshFiles).toHaveBeenCalledTimes(1);
    });

    it("auto-inspects entries via IPC when preloaded data is not provided", async () => {
      const inspectZipEntries = vi.fn(async () => ({
        ...sampleZip,
        skippedUnsafeCount: 0,
        truncated: false,
      }));
      installMockFilesApi({ inspectZipEntries });

      render(
        <ArchivePreviewStage
          filePath="/workspace/demo/bundle.zip"
          projectRoot="/workspace/demo"
          fileName="bundle.zip"
        />
      );

      await waitFor(() => expect(screen.getByText("contract.pdf")).toBeTruthy());
      expect(inspectZipEntries).toHaveBeenCalledWith("/workspace/demo/bundle.zip", "/workspace/demo");
      expect(screen.queryByTestId("archive-unsafe-warning")).toBeNull();
    });
  });

  describe("EmlPreviewStage (.eml)", () => {
    const sampleEml: EmlPreviewData = {
      subject: "Q4 采购合同终版确认",
      from: "法务部 <legal@example.com>",
      to: "采购部 <procurement@example.com>",
      cc: "财务部 <finance@example.com>",
      date: "2026-12-30 14:20",
      textBody: "请核对附件中的终版合同条款并安排盖章。",
      sanitizedHtmlBody: "<p>请核对附件中的<strong>终版合同</strong>条款。</p>",
      blockedRemoteImagesCount: 3,
      attachments: [
        {
          index: 0,
          fileName: "Q4采购合同.pdf",
          contentType: "application/pdf",
          sizeBytes: 204800,
        },
      ],
    };

    it("renders headers, privacy badge, sandboxed HTML iframe, plain toggle, and saves attachment", async () => {
      const saveEmlAttachment = vi.fn(async () => ({
        ok: true,
        savedPath: "/workspace/demo/Q4采购合同.pdf",
        relativePath: "Q4采购合同.pdf",
      }));
      const onAttachmentSaved = vi.fn();
      const onRefreshFiles = vi.fn(async () => undefined);
      installMockFilesApi({ saveEmlAttachment });

      const { container } = render(
        <EmlPreviewStage
          filePath="/workspace/demo/notice.eml"
          projectRoot="/workspace/demo"
          fileName="notice.eml"
          data={sampleEml}
          onAttachmentSaved={onAttachmentSaved}
          onRefreshFiles={onRefreshFiles}
        />
      );

      expect(screen.getByText("Q4 采购合同终版确认")).toBeTruthy();
      expect(screen.getByText("法务部 <legal@example.com>")).toBeTruthy();
      expect(screen.getByText("采购部 <procurement@example.com>")).toBeTruthy();
      expect(screen.getByText("财务部 <finance@example.com>")).toBeTruthy();
      expect(screen.getByText("2026-12-30 14:20")).toBeTruthy();
      expect(screen.getByTestId("eml-blocked-remote-banner").textContent).toContain(
        "已拦截 3 个远程图片与追踪像素"
      );

      // Renders HTML inside script-free sandboxed iframe with no-referrer
      const iframe = container.querySelector("iframe");
      expect(iframe).toBeTruthy();
      expect(iframe?.getAttribute("sandbox")).toBe("");
      expect(iframe?.getAttribute("srcdoc")).toContain("script-src 'none'");
      expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");

      // Switch to plain text view
      fireEvent.click(screen.getByRole("button", { name: "纯文本" }));
      expect(screen.getByText("请核对附件中的终版合同条款并安排盖章。")).toBeTruthy();

      // Save attachment to project folder
      const saveBtn = screen.getByTestId("eml-save-att-0");
      fireEvent.click(saveBtn);
      await waitFor(() =>
        expect(saveEmlAttachment).toHaveBeenCalledWith("/workspace/demo/notice.eml", "/workspace/demo", 0)
      );
      await waitFor(() => expect(saveBtn.textContent).toContain("已保存"));
      expect(onAttachmentSaved).toHaveBeenCalledTimes(1);
      expect(onRefreshFiles).toHaveBeenCalledTimes(1);
    });
  });

  describe("SpaceExtraFormatStage (.heic, .png, .zip, .eml)", () => {
    it("loads .heic images via readImageDataUrl rather than raw veloom-media://", async () => {
      const readImageDataUrl = vi.fn(async () => ({
        dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        size: 51200,
        mimeType: "image/jpeg",
      }));
      installMockFilesApi({ readImageDataUrl });

      const heicEntry: FileEntry = {
        name: "IMG_1024.heic",
        path: "/workspace/demo/IMG_1024.heic",
        relativePath: "IMG_1024.heic",
        isDirectory: false,
        size: 80000,
        ext: ".heic",
      };

      const { container } = render(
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

      await waitFor(() =>
        expect(readImageDataUrl).toHaveBeenCalledWith("/workspace/demo/IMG_1024.heic", "/workspace/demo")
      );
      const img = await waitFor(() => {
        const el = container.querySelector("img");
        expect(el).toBeTruthy();
        return el!;
      });
      expect(img.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/4AAQSkZJRg==");
      expect(img.getAttribute("src")).not.toContain("veloom-media://");
    });

    it("keeps standard .png images on veloom-media:// without calling readImageDataUrl", () => {
      const readImageDataUrl = vi.fn();
      installMockFilesApi({ readImageDataUrl });

      const pngEntry: FileEntry = {
        name: "diagram.png",
        path: "/workspace/demo/diagram.png",
        relativePath: "diagram.png",
        isDirectory: false,
        size: 12000,
        ext: ".png",
      };

      const { container } = render(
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

      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toContain("veloom-media://asset");
      expect(readImageDataUrl).not.toHaveBeenCalled();
    });

    it("routes .zip and .eml entries in SpaceExtraFormatStage to dedicated preview stages", async () => {
      const inspectZipEntries = vi.fn(async () => ({
        fileName: "pack.zip",
        totalEntries: 1,
        totalUncompressedBytes: 512,
        truncated: false,
        skippedUnsafeCount: 0,
        entries: [
          {
            path: "readme.txt",
            name: "readme.txt",
            isDirectory: false,
            sizeBytes: 512,
            compressedBytes: 256,
          },
        ],
      }));
      installMockFilesApi({ inspectZipEntries });

      const zipEntry: FileEntry = {
        name: "pack.zip",
        path: "/workspace/demo/pack.zip",
        relativePath: "pack.zip",
        isDirectory: false,
        size: 400,
        ext: ".zip",
      };

      render(
        <SpaceExtraFormatStage
          projectRoot="/workspace/demo"
          openFile={zipEntry}
          isSvg={false}
          isMedia={false}
          mediaZoom={1}
          onChangeMediaZoom={vi.fn()}
          onRefreshFiles={vi.fn(async () => undefined)}
          onAskAiInChat={vi.fn()}
        />
      );

      await waitFor(() => expect(screen.getByTestId("archive-preview-stage")).toBeTruthy());
      expect(screen.getByText("readme.txt")).toBeTruthy();
    });
  });

  describe("Classification & FileTreeIcon for Wave 4 formats", () => {
    it("classifies .xls, .ppt, .heic, .heif, .zip, and .eml accurately and renders icons", () => {
      const mk = (name: string, ext: string): FileEntry => ({
        name,
        path: `/p/${name}`,
        relativePath: name,
        isDirectory: false,
        size: 100,
        ext,
      });

      expect(classifyFileEntry(mk("bank.xls", ".xls"))).toBe("spreadsheet");
      expect(classifyFileEntry(mk("deck.ppt", ".ppt"))).toBe("office");
      expect(classifyFileEntry(mk("photo.heic", ".heic"))).toBe("media");
      expect(classifyFileEntry(mk("photo.heif", ".heif"))).toBe("media");
      expect(classifyFileEntry(mk("pack.zip", ".zip"))).toBe("other");
      expect(classifyFileEntry(mk("mail.eml", ".eml"))).toBe("other");

      const { container } = render(
        <div>
          <FileTreeIcon entry={mk("bank.xls", ".xls")} />
          <FileTreeIcon entry={mk("photo.heic", ".heic")} />
          <FileTreeIcon entry={mk("pack.zip", ".zip")} />
          <FileTreeIcon entry={mk("mail.eml", ".eml")} />
        </div>
      );
      expect(container.querySelectorAll("svg")).toHaveLength(4);
    });
  });
});
