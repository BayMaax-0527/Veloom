import type React from "react";
import { Check, Sparkles, X } from "lucide-react";
import type { MindMapDiffItem, MindMapDocument } from "../../../../shared/src/Mindmap.js";
import type { CanvasDraftRecord } from "../../../../shared/src/Types.js";

export interface MindMapAiReviewBarProps {
  panelRef: React.RefObject<HTMLDivElement | null>;
  activeAiDraft: CanvasDraftRecord;
  totalDraftCount: number;
  doc: MindMapDocument;
  parsedDiffItems: MindMapDiffItem[];
  selectedDiffIds: Set<string>;
  aiReviewExpanded: boolean;
  applyingDraft: boolean;
  onToggleExpanded: () => void;
  onSelectDiffIds: (ids: Set<string>) => void;
  onFocusNode: (nodeId: string) => void;
  onReject: () => void;
  onApply: () => void;
}

export function MindMapAiReviewBar(props: MindMapAiReviewBarProps) {
  const {
    panelRef,
    activeAiDraft,
    totalDraftCount,
    doc,
    parsedDiffItems,
    selectedDiffIds,
    aiReviewExpanded,
    applyingDraft,
    onToggleExpanded,
    onSelectDiffIds,
    onFocusNode,
    onReject,
    onApply,
  } = props;

  return (
    <div ref={panelRef} className="mm-ai-review-panel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="mm-ai-review-head">
        <div className="mm-ai-review-title">
          <Sparkles size={13} />
          <strong>AI 导图修订建议</strong>
          <span className="pill-tag">
            {parsedDiffItems.length > 0
              ? `${selectedDiffIds.size} / ${parsedDiffItems.length} 项已选`
              : "整图更新"}
          </span>
          {totalDraftCount > 1 && <span className="pill-tag">共 {totalDraftCount} 批待审</span>}
        </div>
        <div className="mm-ai-review-actions">
          {parsedDiffItems.length > 0 && (
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={onToggleExpanded}
            >
              <span>{aiReviewExpanded ? "收起明细" : "展开明细"}</span>
            </button>
          )}
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            disabled={applyingDraft}
            onClick={onReject}
          >
            <X size={11} />
            <span>拒绝</span>
          </button>
          <button
            type="button"
            className="btn-primary mm-tool-btn"
            disabled={applyingDraft || (parsedDiffItems.length > 0 && selectedDiffIds.size === 0)}
            onClick={onApply}
          >
            <Check size={12} />
            <span>
              {applyingDraft
                ? "应用中…"
                : parsedDiffItems.length > 0
                  ? `采纳所选 (${selectedDiffIds.size})`
                  : "采纳并保存"}
            </span>
          </button>
        </div>
      </div>

      {activeAiDraft.rationale && (
        <div className="mm-ai-review-rationale">{activeAiDraft.rationale}</div>
      )}

      {aiReviewExpanded && parsedDiffItems.length > 0 && (
        <div className="mm-ai-review-list">
          <div className="mm-ai-review-bulk">
            <button
              type="button"
              className="mm-status-link"
              onClick={() => onSelectDiffIds(new Set(parsedDiffItems.map((it) => it.id)))}
            >
              全选
            </button>
            <button
              type="button"
              className="mm-status-link"
              onClick={() => onSelectDiffIds(new Set())}
            >
              全不选
            </button>
          </div>
          {parsedDiffItems.map((item) => {
            const checked = selectedDiffIds.has(item.id);
            const kindLabel =
              item.kind === "add_node"
                ? "新增"
                : item.kind === "update_node"
                  ? "改名"
                  : item.kind === "update_note"
                    ? "批注"
                    : item.kind === "delete_node"
                      ? "删除"
                      : item.kind === "add_link"
                        ? "连线"
                        : "外框";
            const focusId =
              item.nodeId && doc.nodes[item.nodeId]
                ? item.nodeId
                : item.parentId && doc.nodes[item.parentId]
                  ? item.parentId
                  : null;
            return (
              <label
                key={item.id}
                className={`mm-ai-diff-item ${checked ? "checked" : ""}`}
                onClick={() => {
                  if (focusId) onFocusNode(focusId);
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => {
                    const next = new Set(selectedDiffIds);
                    if (e.target.checked) next.add(item.id);
                    else next.delete(item.id);
                    onSelectDiffIds(next);
                  }}
                />
                <span className={`mm-ai-diff-badge kind-${item.kind}`}>{kindLabel}</span>
                <div className="mm-ai-diff-body">
                  <div className="mm-ai-diff-summary">{item.summary}</div>
                  {item.note && (
                    <div className="mm-ai-diff-note">批注：{item.note.slice(0, 120)}</div>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
