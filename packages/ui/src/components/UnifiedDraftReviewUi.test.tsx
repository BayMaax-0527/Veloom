import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CanvasDraftRecord, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { OfficeDraftBanner } from "./OfficeDraftBanner.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { RightDraftCard } from "./RightDraftCard.js";
import {
  clearWorkbenchFocusState,
  publishWorkbenchFocus,
  subscribeWorkbenchFocus,
  type WorkbenchFocusRequest,
} from "./WorkbenchFocusEvents.js";

const SAMPLE_OFFICE_DRAFT: CanvasDraftRecord = {
  draftId: "draft-xlsx-1",
  targetId: "表格/预算看板.xlsx",
  filePath: "/workspace/demo/表格/预算看板.xlsx",
  kind: "office",
  originalText: "[预算!B2] 10000",
  replacement: "[预算!B2] 12500",
  rationale: "按复盘结论调整云服务年度预算",
  status: "pending",
  createdAt: "2026-12-31T10:00:00.000Z",
  baseRevision: "sha-base-1",
  projectRoot: "/workspace/demo",
  officeMeta: {
    format: "xlsx",
    stagedPath: "/data/canvas-drafts/office/draft-xlsx-1.xlsx",
    baseRevision: "sha-base-1",
    opsSummary: "设置 预算!B2 = 12500",
    diffRows: [
      {
        id: "row-1",
        anchor: "预算!B2",
        sheet: "预算",
        kind: "modified",
        before: "10000",
        after: "12500",
        wordDiff: [
          { kind: "removed", value: "10000" },
          { kind: "added", value: "12500" },
        ],
      },
    ],
    addedCount: 0,
    removedCount: 0,
    modifiedCount: 1,
    totalChanges: 1,
  },
};

const SAMPLE_TEXT_DRAFT: CanvasDraftRecord = {
  draftId: "draft-md-1",
  targetId: "说明.md",
  filePath: "/workspace/demo/说明.md",
  kind: "text",
  originalText: "旧版本交付周期为 30 天",
  replacement: "新版本交付周期为 20 天",
  rationale: "同步最新交付排期",
  status: "pending",
  createdAt: "2026-12-31T10:01:00.000Z",
  projectRoot: "/workspace/demo",
};

describe("UnifiedDraftReviewUi", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
    clearWorkbenchFocusState();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    resetVeloomClient();
    clearWorkbenchFocusState();
    vi.restoreAllMocks();
  });

  it("RightDraftCard renders Office draft in Unified and Split code-style red/green diff and triggers actions", async () => {
    const onApplyDraft = vi.fn(async () => undefined);
    const onRejectDraft = vi.fn(async () => undefined);
    const onOpenFile = vi.fn();
    let layout: "unified" | "split" = "unified";

    const { rerender } = render(
      <RightDraftCard
        draft={SAMPLE_OFFICE_DRAFT}
        projectRoot="/workspace/demo"
        layout={layout}
        onToggleLayout={() => {
          layout = layout === "unified" ? "split" : "unified";
        }}
        onOpenFile={onOpenFile}
        onApplyDraft={onApplyDraft}
        onRejectDraft={onRejectDraft}
      />
    );

    expect(screen.getByTestId("draft-diff-table-unified")).toBeTruthy();
    expect(screen.getByText("预算!B2")).toBeTruthy();
    expect(screen.getByText("10000")).toBeTruthy();
    expect(screen.getByText("12500")).toBeTruthy();

    fireEvent.click(screen.getByTestId("draft-diff-layout-toggle"));
    rerender(
      <RightDraftCard
        draft={SAMPLE_OFFICE_DRAFT}
        projectRoot="/workspace/demo"
        layout={layout}
        onToggleLayout={() => {
          layout = layout === "unified" ? "split" : "unified";
        }}
        onOpenFile={onOpenFile}
        onApplyDraft={onApplyDraft}
        onRejectDraft={onRejectDraft}
      />
    );
    expect(screen.getByTestId("draft-diff-table-split")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText("采纳并写入"));
    });
    expect(onApplyDraft).toHaveBeenCalledWith(SAMPLE_OFFICE_DRAFT);

    await act(async () => {
      fireEvent.click(screen.getByText("拒绝"));
    });
    expect(onRejectDraft).toHaveBeenCalledWith("draft-xlsx-1");

    fireEvent.click(screen.getByText("打开源文件"));
    expect(onOpenFile).toHaveBeenCalledWith(SAMPLE_OFFICE_DRAFT.filePath);
  });

  it("OfficeDraftBanner shows pending count and publishes workbench_focus to Pending Drafts", async () => {
    const received: WorkbenchFocusRequest[] = [];
    const unsub = subscribeWorkbenchFocus((req) => received.push(req));
    const onApply = vi.fn(async () => undefined);
    const onReject = vi.fn(async () => undefined);

    try {
      render(
        <OfficeDraftBanner
          projectRoot="/workspace/demo"
          drafts={[SAMPLE_OFFICE_DRAFT, SAMPLE_TEXT_DRAFT]}
          onApplyDraft={onApply}
          onRejectDraft={onReject}
        />
      );

      expect(screen.getByTestId("office-draft-banner")).toBeTruthy();
      expect(screen.getByText(/1 处待审 AI 修改/)).toBeTruthy();

      fireEvent.click(screen.getByTestId("office-draft-view-diff"));
      expect(received).toHaveLength(1);
      expect(received[0]?.view).toBe("changes_drafts");
      expect(received[0]?.draftId).toBe("draft-xlsx-1");

      await act(async () => {
        fireEvent.click(screen.getByTestId("office-draft-accept"));
      });
      expect(onApply).toHaveBeenCalledWith(SAMPLE_OFFICE_DRAFT);
    } finally {
      unsub();
    }
  });

  it("RightChangesTab has only Git Changes & Pending Drafts tabs (no manual Compare) and highlights focused draft", async () => {
    setVeloomClient({
      git: {
        status: vi.fn(async () => ({ isRepo: true, branch: "main", ahead: 0, behind: 0, files: [] })),
      },
    } as unknown as VeloomApi);

    render(
      <RightChangesTab
        projectRoot="/workspace/demo"
        active
        initialSubTab="git"
        drafts={[SAMPLE_OFFICE_DRAFT, SAMPLE_TEXT_DRAFT]}
        onOpenFile={vi.fn()}
        onApplyDraft={vi.fn(async () => undefined)}
        onRejectDraft={vi.fn(async () => undefined)}
      />
    );

    expect(screen.getByText("Git 变更")).toBeTruthy();
    expect(screen.getByText("待审修订")).toBeTruthy();
    expect(screen.queryByText("文档对比")).toBeNull();

    await act(async () => {
      publishWorkbenchFocus({
        projectRoot: "/workspace/demo",
        view: "changes_drafts",
        draftId: "draft-xlsx-1",
      });
    });

    const cards = screen.getAllByTestId("right-draft-card");
    expect(cards).toHaveLength(2);
    const officeCard = cards.find((el) => el.getAttribute("data-draft-id") === "draft-xlsx-1");
    expect(officeCard?.getAttribute("data-focused")).toBe("true");
  });
});
