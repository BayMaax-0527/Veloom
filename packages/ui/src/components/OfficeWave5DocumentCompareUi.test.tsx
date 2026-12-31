import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FileEntry, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import {
  clearCompareEventState,
  type DocumentCompareResult,
  getPendingCompareBase,
  subscribeDocumentCompare,
} from "./DocumentCompareEvents.js";
import { buildDocumentCompareMenuItems } from "./DocumentCompareMenu.js";
import { DocumentComparePanel } from "./DocumentComparePanel.js";
import { RightChangesTab } from "./RightChangesTab.js";

const SAMPLE_FILES: FileEntry[] = [
  {
    name: "contract-v1.docx",
    path: "/workspace/demo/contract-v1.docx",
    relativePath: "contract-v1.docx",
    isDirectory: false,
    size: 4096,
    ext: ".docx",
  },
  {
    name: "contract-v2.docx",
    path: "/workspace/demo/contract-v2.docx",
    relativePath: "contract-v2.docx",
    isDirectory: false,
    size: 4200,
    ext: ".docx",
  },
  {
    name: "quote-v1.xlsx",
    path: "/workspace/demo/quote-v1.xlsx",
    relativePath: "quote-v1.xlsx",
    isDirectory: false,
    size: 8192,
    ext: ".xlsx",
  },
  {
    name: "quote-v2.xlsx",
    path: "/workspace/demo/quote-v2.xlsx",
    relativePath: "quote-v2.xlsx",
    isDirectory: false,
    size: 8400,
    ext: ".xlsx",
  },
];

function installMockCompareClient(overrides: {
  gitStatus?: Record<string, unknown>;
  listProjectFiles?: () => Promise<FileEntry[]>;
  compareDocuments?: (input: unknown) => Promise<DocumentCompareResult>;
}) {
  const client = {
    git: {
      status: vi.fn(async () => ({
        isRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        files: [],
        ...overrides.gitStatus,
      })),
    },
    files: {
      listProjectFiles: overrides.listProjectFiles ?? vi.fn(async () => SAMPLE_FILES),
      compareDocuments: overrides.compareDocuments ?? vi.fn(async () => ({ ok: true })),
    },
  } as unknown as VeloomApi;
  setVeloomClient(client);
  return client;
}

describe("OfficeWave5DocumentCompareUi", () => {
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

  it("defaults RightChangesTab to Compare sub-tab in non-Git folders with zero drafts, and allows switching back to Git", async () => {
    installMockCompareClient({
      gitStatus: { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] },
    });

    render(
      <RightChangesTab
        projectRoot="/workspace/demo"
        active
        drafts={[]}
        onOpenFile={vi.fn()}
        onApplyDraft={vi.fn(async () => undefined)}
        onRejectDraft={vi.fn(async () => undefined)}
      />
    );

    await waitFor(() => expect(screen.getByTestId("document-compare-panel")).toBeTruthy());
    expect(screen.getByTestId("compare-empty-hint")).toBeTruthy();

    // User can still explicitly switch back to Git tab without auto-bouncing
    fireEvent.click(screen.getByRole("button", { name: "Git 变更" }));
    await waitFor(() => expect(screen.queryByTestId("document-compare-panel")).toBeNull());
  });

  it("renders text hunks with word-level diff, supports swap + side-by-side toggle, and sends AI risk review prompt", async () => {
    const compareDocuments = vi.fn(
      async (): Promise<DocumentCompareResult> => ({
        ok: true,
        kind: "text",
        baseFileName: "contract-v1.docx",
        targetFileName: "contract-v2.docx",
        summary: {
          addedCount: 1,
          removedCount: 0,
          modifiedCount: 1,
          totalChanges: 2,
          identical: false,
          elapsedMs: 18,
        },
        textHunks: [
          {
            id: "h1",
            kind: "modified",
            locationLabel: "第 8 段",
            baseLocation: "v1 · 第 8 段",
            targetLocation: "v2 · 第 8 段",
            baseText: "违约金上限为 10%",
            targetText: "违约金上限为 30%",
            wordDiff: [
              { kind: "equal", value: "违约金上限为 " },
              { kind: "removed", value: "10%" },
              { kind: "added", value: "30%" },
            ],
          },
          {
            id: "h2",
            kind: "added",
            locationLabel: "第 12 段",
            baseText: "",
            targetText: "新增不可抗力免责条款。",
          },
        ],
        aiReviewPrompt: "请审阅 contract-v1.docx 与 contract-v2.docx 的 2 处条款变更风险",
      })
    );
    installMockCompareClient({ compareDocuments });

    const onSendToChat = vi.fn(() => true);
    let registeredSendAction: (() => Promise<boolean> | boolean) | null = null;
    const onRegisterSendAction = vi.fn((fn: (() => Promise<boolean> | boolean) | null) => {
      registeredSendAction = fn;
    });

    const { container } = render(
      <DocumentComparePanel
        projectRoot="/workspace/demo"
        active
        initialFiles={SAMPLE_FILES}
        initialBasePath="/workspace/demo/contract-v1.docx"
        initialTargetPath="/workspace/demo/contract-v2.docx"
        onSendToChat={onSendToChat}
        onRegisterSendAction={onRegisterSendAction}
      />
    );

    await waitFor(() => expect(screen.getAllByTestId("compare-text-hunk")).toHaveLength(2));
    expect(screen.getByTestId("compare-stats-pill").textContent).toContain("共 2 处变更");
    expect(container.querySelector("del")?.textContent).toBe("10%");
    expect(container.querySelector("ins")?.textContent).toBe("30%");

    // Toggle to side-by-side mode
    fireEvent.click(screen.getByRole("button", { name: "并排对照" }));
    expect(screen.getAllByTestId("compare-side-by-side")).toHaveLength(2);

    // Click "Let AI review change risks"
    fireEvent.click(screen.getByTestId("compare-ask-ai-btn"));
    await waitFor(() =>
      expect(onSendToChat).toHaveBeenCalledWith(
        "请审阅 contract-v1.docx 与 contract-v2.docx 的 2 处条款变更风险"
      )
    );

    // Verify left-edge Send-to-AI action is registered and works
    expect(registeredSendAction).toBeTypeOf("function");
    await registeredSendAction!();
    expect(onSendToChat).toHaveBeenCalledTimes(2);

    // Swap base and target files triggers re-comparison with swapped paths
    fireEvent.click(screen.getByTestId("compare-swap-btn"));
    await waitFor(() =>
      expect(compareDocuments).toHaveBeenLastCalledWith({
        projectRoot: "/workspace/demo",
        basePath: "/workspace/demo/contract-v2.docx",
        targetPath: "/workspace/demo/contract-v1.docx",
        sheetAlignMode: "coordinate",
      })
    );
  });

  it("renders spreadsheet cell diffs and switches between coordinate and first_column_key alignment", async () => {
    const compareDocuments = vi.fn(async (input: unknown): Promise<DocumentCompareResult> => {
      const req = input as { sheetAlignMode?: "coordinate" | "first_column_key" };
      return {
        ok: true,
        kind: "spreadsheet",
        sheetAlignMode: req.sheetAlignMode ?? "coordinate",
        summary: {
          addedCount: 0,
          removedCount: 0,
          modifiedCount: 1,
          totalChanges: 1,
          identical: false,
          elapsedMs: 12,
        },
        sheetDiffs: [
          {
            sheetName: "报价明细",
            status: "modified",
            changedCells: [
              {
                rowKey: req.sheetAlignMode === "first_column_key" ? "服务器集群" : undefined,
                address: "D14",
                baseValue: "120,000",
                targetValue: "135,000",
                baseFormula: "=B14*C14",
                targetFormula: "=B14*C14*1.125",
              },
            ],
          },
        ],
        aiReviewPrompt: "请审阅报价明细表 D14 变更",
      };
    });
    installMockCompareClient({ compareDocuments });

    render(
      <DocumentComparePanel
        projectRoot="/workspace/demo"
        active
        initialFiles={SAMPLE_FILES}
        initialBasePath="/workspace/demo/quote-v1.xlsx"
        initialTargetPath="/workspace/demo/quote-v2.xlsx"
      />
    );

    await waitFor(() => expect(screen.getByTestId("compare-sheet-card")).toBeTruthy());
    expect(screen.getByText("报价明细!D14")).toBeTruthy();
    expect(screen.getByText("120,000")).toBeTruthy();
    expect(screen.getByText("135,000")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "按首列主键对齐" }));
    await waitFor(() =>
      expect(compareDocuments).toHaveBeenLastCalledWith({
        projectRoot: "/workspace/demo",
        basePath: "/workspace/demo/quote-v1.xlsx",
        targetPath: "/workspace/demo/quote-v2.xlsx",
        sheetAlignMode: "first_column_key",
      })
    );
    await waitFor(() => expect(screen.getByText("服务器集群")).toBeTruthy());
  });

  it("handles identical files banner and right-click compare-base menu workflow", async () => {
    const compareDocuments = vi.fn(
      async (): Promise<DocumentCompareResult> => ({
        ok: true,
        kind: "text",
        summary: {
          addedCount: 0,
          removedCount: 0,
          modifiedCount: 0,
          totalChanges: 0,
          identical: true,
          elapsedMs: 5,
        },
        textHunks: [],
      })
    );
    installMockCompareClient({ compareDocuments });

    render(
      <DocumentComparePanel
        projectRoot="/workspace/demo"
        active
        initialFiles={SAMPLE_FILES}
        initialBasePath="/workspace/demo/contract-v1.docx"
        initialTargetPath="/workspace/demo/contract-v2.docx"
      />
    );

    await waitFor(() => expect(screen.getByTestId("compare-identical-banner")).toBeTruthy());

    // Context menu workflow: set base on v1, then compare with v1 on v2
    const notify = vi.fn();
    const received: Array<{ basePath: string; targetPath?: string }> = [];
    const unsub = subscribeDocumentCompare((req) => received.push(req));

    const v1Items = buildDocumentCompareMenuItems(SAMPLE_FILES[0], notify);
    const setBaseItem = v1Items.find((i) => i && i.label === "设为对比基准");
    expect(setBaseItem).toBeTruthy();
    setBaseItem!.run();
    expect(getPendingCompareBase()).toBe("/workspace/demo/contract-v1.docx");
    expect(notify).toHaveBeenCalledTimes(1);

    const v2Items = buildDocumentCompareMenuItems(SAMPLE_FILES[1], notify);
    const compareWithBaseItem = v2Items.find((i) => i && i.label === "与「contract-v1.docx」对比");
    expect(compareWithBaseItem).toBeTruthy();
    compareWithBaseItem!.run();

    expect(getPendingCompareBase()).toBeNull();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      basePath: "/workspace/demo/contract-v1.docx",
      targetPath: "/workspace/demo/contract-v2.docx",
    });
    unsub();
  });
});
