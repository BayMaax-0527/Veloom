import type React from "react";
import { Check, Sparkles, X } from "lucide-react";
import type { MindMapDiffItem, MindMapDocument } from "../../../../shared/src/Mindmap.js";
import type { CanvasDraftRecord } from "../../../../shared/src/Types.js";
import { useT } from "../../app/UseLocale.js";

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

  const { t } = useT();
  return (
    <div ref={panelRef} className="mm-ai-review-panel" onMouseDown={(e) => e.stopPropagation()}>
      <div className="mm-ai-review-head">
        <div className="mm-ai-review-title">
          <Sparkles size={13} />
          <strong>{t("ms.mm.aiReviewTitle")}</strong>
          <span className="pill-tag">
            {parsedDiffItems.length > 0
              ? t("ms.mm.aiReviewSelectedCount", {
                  selected: selectedDiffIds.size,
                  total: parsedDiffItems.length,
                })
              : t("ms.mm.aiReviewFullUpdate")}
          </span>
          {totalDraftCount > 1 && (
            <span className="pill-tag">{t("ms.mm.aiReviewBatchCount", { count: totalDraftCount })}</span>
          )}
        </div>
        <div className="mm-ai-review-actions">
          {parsedDiffItems.length > 0 && (
            <button type="button" className="btn-ghost mm-tool-btn" onClick={onToggleExpanded}>
              <span>{aiReviewExpanded ? t("ms.mm.aiReviewCollapse") : t("ms.mm.aiReviewExpand")}</span>
            </button>
          )}
          <button type="button" className="btn-ghost mm-tool-btn" disabled={applyingDraft} onClick={onReject}>
            <X size={11} />
            <span>{t("ms.mm.aiReviewReject")}</span>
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
                ? t("ms.mm.aiReviewApplying")
                : parsedDiffItems.length > 0
                  ? t("ms.mm.aiReviewApplySelected", { count: selectedDiffIds.size })
                  : t("ms.mm.aiReviewApplyAndSave")}
            </span>
          </button>
        </div>
      </div>

      {activeAiDraft.rationale && <div className="mm-ai-review-rationale">{activeAiDraft.rationale}</div>}

      {aiReviewExpanded && parsedDiffItems.length > 0 && (
        <div className="mm-ai-review-list">
          <div className="mm-ai-review-bulk">
            <button
              type="button"
              className="mm-status-link"
              onClick={() => onSelectDiffIds(new Set(parsedDiffItems.map((it) => it.id)))}
            >
              {t("ms.mm.selectAll")}
            </button>
            <button type="button" className="mm-status-link" onClick={() => onSelectDiffIds(new Set())}>
              {t("ms.mm.selectNone")}
            </button>
          </div>
          {parsedDiffItems.map((item) => {
            const checked = selectedDiffIds.has(item.id);
            const kindLabel =
              item.kind === "add_node"
                ? t("ms.mm.diffKind.add")
                : item.kind === "update_node"
                  ? t("ms.mm.diffKind.rename")
                  : item.kind === "update_note"
                    ? t("ms.mm.diffKind.note")
                    : item.kind === "delete_node"
                      ? t("ms.common.delete")
                      : item.kind === "add_link"
                        ? t("ms.mm.wire")
                        : t("ms.mm.diffKind.frame");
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
                    <div className="mm-ai-diff-note">
                      {t("ms.mm.diffNotePrefix", { note: item.note.slice(0, 120) })}
                    </div>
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
