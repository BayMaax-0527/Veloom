import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CanvasDraftRecord, VeloomApi } from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { OfficeDraftBanner } from "./OfficeDraftBanner.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { RightDraftCard } from "./RightDraftCard.js";
import { useWorkbenchFocusBridge } from "./UseWorkbenchFocus.js";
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

function ReviewWorkbench({
  projectRoot,
  selected,
  onApplyDraft,
  onRejectDraft,
  openFileInTab,
}: {
  projectRoot: string;
  selected: CanvasDraftRecord;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  openFileInTab: Parameters<typeof useWorkbenchFocusBridge>[0]["openFileInTab"];
}) {
  const [tab, setTab] = useState<"git" | "drafts">();
  useWorkbenchFocusBridge({ projectRoot, openOrFocusChanges: setTab, openFileInTab });
  return (
    <>
      <OfficeDraftBanner
        {...{ projectRoot, onApplyDraft, onRejectDraft }}
        drafts={[SAMPLE_OFFICE_DRAFT, selected]}
      />
      {tab && (
        <RightChangesTab
          {...{ projectRoot, onApplyDraft, onRejectDraft }}
          active
          initialSubTab={tab}
          drafts={[SAMPLE_TEXT_DRAFT, SAMPLE_OFFICE_DRAFT, selected]}
          onOpenFile={vi.fn()}
        />
      )}
    </>
  );
}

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

  it("opens the selected draft on first mount and applies or rejects only that draft", async () => {
    const projectRoot = "/workspace/demo";
    const selected = {
      ...SAMPLE_OFFICE_DRAFT,
      draftId: "second",
      rationale: "调整人数",
      officeMeta: { ...SAMPLE_OFFICE_DRAFT.officeMeta!, totalChanges: 3 },
    };
    const onApplyDraft = vi.fn(async () => {});
    const onRejectDraft = vi.fn(async () => {});
    const openFileInTab = vi.fn();
    setVeloomClient({ git: { status: async () => ({ isRepo: false, files: [] }) } } as unknown as VeloomApi);
    render(<ReviewWorkbench {...{ projectRoot, selected, onApplyDraft, onRejectDraft, openFileInTab }} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "second" } });
    expect((screen.getByRole("combobox") as HTMLSelectElement).selectedOptions[0]?.textContent).toContain(
      "3 处修改"
    );
    fireEvent.click(screen.getByTestId("office-draft-view-diff"));
    const cards = await screen.findAllByTestId("right-draft-card");
    expect(cards.filter((el) => el.dataset.focused === "true").map((el) => el.dataset.draftId)).toEqual([
      "second",
    ]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("office-draft-accept"));
    });
    expect(onApplyDraft).toHaveBeenCalledWith(selected);
    await act(async () => {
      fireEvent.click(screen.getByTestId("office-draft-reject"));
    });
    expect(onRejectDraft).toHaveBeenCalledWith("second");
    for (const [name, anchor, location, line] of [
      [
        "sheet.xlsx",
        "sheet=预算&cell=AA12",
        { kind: "spreadsheet", sheet: "预算", row: 12, column: 27 },
        undefined,
      ],
      ["text.docx", "block=86", { kind: "word", block: 86 }, undefined],
      ["text.docx", "#para=2", { kind: "word", block: 2, paragraph: true }, undefined],
      ["deck.pptx", "slide=4", { kind: "ppt", slide: 4 }, undefined],
      ["read.md", "L42", undefined, 42],
    ] as const) {
      const path = projectRoot + "/" + name;
      act(() => {
        publishWorkbenchFocus({ projectRoot, view: "file", path, anchor });
      });
      expect(openFileInTab).toHaveBeenLastCalledWith(
        expect.objectContaining({ path }),
        "preview",
        false,
        line,
        location
      );
    }
  });

  it.each([true, false])(
    "offers an independent copy without clearing local edits (unsaved %s)",
    async (unsaved) => {
      const projectRoot = "/workspace/demo";
      const path = projectRoot + "/plan.docx";
      const entry = {
        name: "plan.docx",
        relativePath: "plan.docx",
        path,
        isDirectory: false,
        size: 100,
        ext: ".docx",
      };
      const draft = {
        ...SAMPLE_OFFICE_DRAFT,
        filePath: path,
        targetId: "plan.docx",
        officeMeta: { ...SAMPLE_OFFICE_DRAFT.officeMeta!, format: "docx" as const },
      };
      const applyDraft = vi.fn(async () => ({ ok: false, conflict: true, error: "changed" }));
      const resolveDraft = vi.fn(async () => ({ ok: true, copyPath: projectRoot + "/plan-edited.docx" }));
      const onDirtyChange = vi.fn();
      const readOfficePreview = vi.fn(async () => ({
        kind: "word",
        warnings: [],
        wordBlocks: [{ id: "p-0", index: 0, type: "paragraph", text: "Original" }],
      }));
      const success = async () => ({ ok: true });
      setVeloomClient({
        files: {
          readOfficePreview,
          watchFile: success,
          unwatchFile: success,
          setActiveCanvas: success,
          applyDraft,
          resolveDraft,
        },
      } as unknown as VeloomApi);
      render(
        <>
          <ConfirmDialogHost />
          <DocumentPreviewTab
            projectRoot={projectRoot}
            entry={entry}
            active
            fileDrafts={[draft]}
            onAskAiForSelection={vi.fn()}
            onDirtyChange={onDirtyChange}
          />
        </>
      );
      const edit = await screen.findByRole("button", { name: "编辑" });
      if (unsaved) {
        fireEvent.click(edit);
        fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Local unsaved" } });
        expect(await flushAllAutoSaves("workbench")).toBe(false);
      }
      fireEvent.click(screen.getByTestId("office-draft-accept"));
      fireEvent.click(await screen.findByRole("button", { name: "另存为副本" }));
      await waitFor(() =>
        expect(resolveDraft).toHaveBeenCalledWith({
          draftId: draft.draftId,
          status: "applied",
          projectRoot,
          saveAsCopy: true,
        })
      );
      expect(applyDraft).toHaveBeenCalledTimes(unsaved ? 0 : 1);
      expect(readOfficePreview).toHaveBeenCalledTimes(1);
      if (unsaved) {
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByDisplayValue("Local unsaved")).toBeTruthy();
        expect(await flushAllAutoSaves("workbench")).toBe(false);
      }
    }
  );
});
