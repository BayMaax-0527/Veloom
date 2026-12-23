import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { MindMapDiffItem, MindMapDocument } from "@veloom/shared/Mindmap.js";
import type { CanvasDraftRecord, ToolCallItem } from "@veloom/shared/Types.js";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatToolDisplayTitle } from "./MessageTimelineItems.js";
import { MindMapAiReviewBar } from "./mindmap/MindMapAiReviewBar.js";
import { MindMapToolbar } from "./mindmap/MindMapToolbar.js";

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
});

const sampleDoc: MindMapDocument = {
  version: 1,
  title: "交付计划",
  layout: "mind",
  edgeStyle: "curve",
  rainbow: true,
  rootId: "root",
  nodes: {
    root: { id: "root", label: "交付计划", parentId: null, children: ["n-1", "n-2"] },
    "n-1": { id: "n-1", label: "验收样品 MAP-420", parentId: "root", children: [] },
    "n-2": { id: "n-2", label: "输出结构化交付物", parentId: "root", children: [] },
  },
  links: [],
  frames: [],
  updatedAt: "2026-12-23T12:00:00.000Z",
};

const sampleDraft: CanvasDraftRecord = {
  draftId: "draft-1",
  targetId: "跟进.vmap",
  filePath: "/workspace/跟进.vmap",
  kind: "mindmap",
  originalText: "",
  replacement: "{}",
  rationale: "仅修改两个节点的标签文本，其余节点保持不变。",
  status: "pending",
  createdAt: "2026-12-23T12:00:00.000Z",
};

const sampleDiffs: MindMapDiffItem[] = [
  { id: "d1", kind: "update_node", nodeId: "n-1", summary: "修改节点「验收样品」→「周五验收」" },
  { id: "d2", kind: "update_node", nodeId: "n-2", summary: "修改节点「输出结构化交付物」→「发布报告」" },
];

describe("UI polish: tool labels and floating mindmap review card", () => {
  it("maps internal veloom_* tool names to target filename or localized label", () => {
    const withLoc: ToolCallItem = {
      toolCallId: "t1",
      title: "veloom_edit_xlsx",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "/proj/清单.xlsx" }],
    };
    expect(formatToolDisplayTitle(withLoc, "/proj")).toBe("清单.xlsx");

    const withoutLoc: ToolCallItem = {
      toolCallId: "t2",
      title: "veloom_edit_xlsx",
      kind: "edit",
      status: "in_progress",
    };
    expect(formatToolDisplayTitle(withoutLoc, "/proj")).toBe("表格");

    setActiveLocale("en-US");
    expect(formatToolDisplayTitle(withoutLoc, "/proj")).toBe("Spreadsheet");

    const winTool: ToolCallItem = {
      toolCallId: "t3",
      title: "mcp__veloom-workspace__veloom_edit_xlsx",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "C:\\Users\\demo\\reports\\季度汇总.xlsx" }],
    };
    expect(formatToolDisplayTitle(winTool, "C:\\Users\\demo")).toBe("季度汇总.xlsx");

    const rootOnlyPath: ToolCallItem = {
      toolCallId: "t4",
      title: "veloom_generate_mindmap",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: "   /   " }],
    };
    setActiveLocale("zh-CN");
    expect(formatToolDisplayTitle(rootOnlyPath, "/proj")).toBe("思维导图");
  });

  it("renders MindMapAiReviewBar as collapsible floating confirmation dialog with V3 controls", () => {
    const onToggleExpanded = vi.fn();
    const onSelectDiffIds = vi.fn();
    const onApply = vi.fn();
    const onReject = vi.fn();

    const { rerender } = render(
      <MindMapAiReviewBar
        panelRef={createRef()}
        activeAiDraft={sampleDraft}
        totalDraftCount={1}
        doc={sampleDoc}
        parsedDiffItems={sampleDiffs}
        selectedDiffIds={new Set(["d1"])}
        aiReviewExpanded
        applyingDraft={false}
        onToggleExpanded={onToggleExpanded}
        onSelectDiffIds={onSelectDiffIds}
        onFocusNode={vi.fn()}
        onReject={onReject}
        onApply={onApply}
      />
    );

    const dialog = screen.getByRole("dialog", { name: "AI 导图修订建议" });
    expect(dialog.className).toContain("mm-ai-review-panel");
    expect(screen.getByText("1 / 2 项已选")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "收起明细" }));
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /采纳所选/ }));
    expect(onApply).toHaveBeenCalledTimes(1);

    rerender(
      <MindMapAiReviewBar
        panelRef={createRef()}
        activeAiDraft={sampleDraft}
        totalDraftCount={1}
        doc={sampleDoc}
        parsedDiffItems={sampleDiffs}
        selectedDiffIds={new Set(["d1"])}
        aiReviewExpanded={false}
        applyingDraft={false}
        onToggleExpanded={onToggleExpanded}
        onSelectDiffIds={onSelectDiffIds}
        onFocusNode={vi.fn()}
        onReject={onReject}
        onApply={onApply}
      />
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("demotes MindMapToolbar edit button to neutral while AI review is active and exposes expanded state on status capsule", () => {
    render(
      <MindMapToolbar
        fileName="跟进.vmap"
        doc={sampleDoc}
        editing={false}
        dirty={false}
        saving={false}
        recoveryPending={false}
        pastCount={0}
        futureCount={0}
        selected={[]}
        primaryNode={null}
        isSingleSelected={false}
        mode={null}
        openMenu={null}
        exporting={false}
        backLabel="返回"
        effectiveAiStatus={{ phase: "ready", count: 2 }}
        aiReviewOpen
        onBrowseAiChanges={vi.fn()}
        onExitEditMode={vi.fn()}
        onEnterEditMode={vi.fn()}
        onSaveNow={vi.fn()}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onToggleMenu={vi.fn()}
        onCloseMenu={vi.fn()}
        onChangeLayout={vi.fn()}
        onChangeEdgeStyle={vi.fn()}
        onToggleRainbow={vi.fn()}
        onAddNode={vi.fn()}
        onPaintMarks={vi.fn()}
        onOpenLinkDialog={vi.fn()}
        onPickImageForNode={vi.fn()}
        onToggleLinkMode={vi.fn()}
        onTriggerFrameMode={vi.fn()}
        onExport={vi.fn()}
        onOpenKeysDialog={vi.fn()}
      />
    );

    const editBtn = screen.getByRole("button", { name: "编辑" });
    expect(editBtn.className).toContain("vl-capsule-neutral");
    expect(editBtn.className).not.toContain("vl-capsule-primary");

    const aiCapsule = screen.getByRole("button", { name: /查看 2 处修改/ });
    expect(aiCapsule.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("3 个节点")).toBeTruthy();
  });
});
