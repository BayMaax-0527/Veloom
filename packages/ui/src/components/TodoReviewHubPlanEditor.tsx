import React from "react";
import { Plus, X } from "lucide-react";
import type { LoomExecutionPlanDeliverable } from "../../../shared/src/Types.js";

interface TodoReviewHubPlanEditorProps {
  disabled: boolean;
  planSummary: string;
  planDeliverables: LoomExecutionPlanDeliverable[];
  planStepsText: string;
  planAcceptanceText: string;
  onChangeSummary: (value: string) => void;
  onAddDeliverable: () => void;
  onUpdateDeliverable: (idx: number, field: "path" | "description", value: string) => void;
  onRemoveDeliverable: (idx: number) => void;
  onChangeSteps: (value: string) => void;
  onChangeAcceptance: (value: string) => void;
}

export function TodoReviewHubPlanEditor({
  disabled,
  planSummary,
  planDeliverables,
  planStepsText,
  planAcceptanceText,
  onChangeSummary,
  onAddDeliverable,
  onUpdateDeliverable,
  onRemoveDeliverable,
  onChangeSteps,
  onChangeAcceptance,
}: TodoReviewHubPlanEditorProps) {
  return (
    <>
      <label className="lv2-field">
        <span>方案摘要</span>
        <input
          className="lv2-input"
          disabled={disabled}
          value={planSummary}
          onChange={(e) => onChangeSummary(e.target.value)}
        />
      </label>

      <div className="lv2-field">
        <div className="lv2-field-head">
          <span>预计产出物（落盘至当前项目空间）</span>
          {!disabled && (
            <button
              type="button"
              className="lv2-btn sm subtle"
              onClick={onAddDeliverable}
            >
              <Plus size={12} />
              添加产出物
            </button>
          )}
        </div>
        <div className="lv2-plan-deliverables">
          {planDeliverables.map((item, idx) => (
            <div key={idx} className="lv2-plan-deliverable-row">
              <input
                className="lv2-input lv2-mono-input"
                disabled={disabled}
                placeholder="相对路径，如 docs/report.pptx"
                value={item.path}
                onChange={(e) => onUpdateDeliverable(idx, "path", e.target.value)}
              />
              <input
                className="lv2-input"
                disabled={disabled}
                placeholder="产出说明"
                value={item.description}
                onChange={(e) => onUpdateDeliverable(idx, "description", e.target.value)}
              />
              {!disabled && planDeliverables.length > 1 && (
                <button
                  type="button"
                  className="vl-icon-button"
                  title="移除该产出物"
                  aria-label="移除该产出物"
                  onClick={() => onRemoveDeliverable(idx)}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      <label className="lv2-field">
        <span>执行步骤（每行一步，可直接增删改顺序）</span>
        <textarea
          className="lv2-textarea lv2-textarea-compact"
          disabled={disabled}
          value={planStepsText}
          onChange={(e) => onChangeSteps(e.target.value)}
        />
      </label>

      <label className="lv2-field">
        <span>验收标准（可选，每行一条）</span>
        <textarea
          className="lv2-textarea lv2-textarea-mini"
          disabled={disabled}
          placeholder="例如：单测通过；图表数据与最新周报一致"
          value={planAcceptanceText}
          onChange={(e) => onChangeAcceptance(e.target.value)}
        />
      </label>
    </>
  );
}
