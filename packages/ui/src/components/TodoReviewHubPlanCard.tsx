import React from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  FileText,
  MessageSquare,
  Pin,
  Play,
  Presentation,
  RotateCcw,
  Save,
  Send,
  Sparkles,
} from "lucide-react";
import type {
  LoomActionItem,
  LoomExecutionPlanCategory,
  LoomExecutionPlanDeliverable,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { formatBytes, PLAN_CATEGORY_LABEL } from "./TodoReviewHubHelpers.js";
import { TodoReviewHubPlanEditor } from "./TodoReviewHubPlanEditor.js";

export interface TodoPlanCardLabels {
  openPlanProgress: string;
  pinPlanProgress: string;
  reworkPlan: string;
  acceptPlan: string;
  acceptPlanWithDraft: string;
  approveAndRunPlan: string;
}

interface TodoReviewHubPlanCardProps {
  action: LoomActionItem;
  isClosed: boolean;
  busy: boolean;
  planCategory: LoomExecutionPlanCategory;
  planSummary: string;
  planDeliverables: LoomExecutionPlanDeliverable[];
  planStepsText: string;
  planAcceptanceText: string;
  planDirty: boolean;
  readyProviders: ProviderInfo[];
  selectedPlanProvider: string;
  acceptNote: string;
  isPlanExecuting: boolean;
  isPlanAwaitingReview: boolean;
  showPlanArtifactsCard: boolean;
  labels: TodoPlanCardLabels;
  onChangeSummary: (value: string) => void;
  onAddDeliverable: () => void;
  onUpdateDeliverable: (idx: number, field: "path" | "description", value: string) => void;
  onRemoveDeliverable: (idx: number) => void;
  onChangeSteps: (value: string) => void;
  onChangeAcceptance: (value: string) => void;
  onChangeProvider: (value: string) => void;
  onChangeAcceptNote: (value: string) => void;
  onSavePlanEdit: () => void;
  onApproveAndRunPlan: () => void;
  onAcceptPlan: (withFollowUpDraft: boolean) => void;
  onOpenPlanQuickPanel: (sessionId: string, pinned?: boolean) => void;
  onOpenSpaceFile: (relOrAbsPath: string) => void;
  onExportDeliverable?: (format: "markdown" | "docx" | "pptx") => void;
}

export function TodoReviewHubPlanCard({
  action,
  isClosed,
  busy,
  planCategory,
  planSummary,
  planDeliverables,
  planStepsText,
  planAcceptanceText,
  planDirty,
  readyProviders,
  selectedPlanProvider,
  acceptNote,
  isPlanExecuting,
  isPlanAwaitingReview,
  showPlanArtifactsCard,
  labels,
  onChangeSummary,
  onAddDeliverable,
  onUpdateDeliverable,
  onRemoveDeliverable,
  onChangeSteps,
  onChangeAcceptance,
  onChangeProvider,
  onChangeAcceptNote,
  onSavePlanEdit,
  onApproveAndRunPlan,
  onAcceptPlan,
  onOpenPlanQuickPanel,
  onOpenSpaceFile,
  onExportDeliverable,
}: TodoReviewHubPlanCardProps) {
  const artifactsCard = showPlanArtifactsCard ? (
    <section className="lv2-card" aria-label="产出物与验收">
      <div className="lv2-card-title">
        <div className="lv2-title-cluster">
          <span>产出物与验收</span>
          <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
        </div>
        {action.linkedSessionId && (
          <button
            type="button"
            className="lv2-btn sm subtle"
            onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
          >
            <MessageSquare size={13} />
            查看执行对话
          </button>
        )}
      </div>

      {action.executionSummary && <p className="lv2-exec-summary">{action.executionSummary}</p>}

      {action.producedArtifacts.length > 0 ? (
        <div className="lv2-field">
          <span>空间内已生成 / 修改的文件（点击在空间中预览与审阅）</span>
          <div className="lv2-artifact-list">
            {action.producedArtifacts.map((art) => (
              <div key={art.relativePath} className="lv2-artifact-row">
                <div className="lv2-artifact-meta" title={art.relativePath}>
                  <FileText size={14} className="lv2-muted-icon" />
                  <span className="lv2-artifact-path">{art.relativePath}</span>
                  <span className="lv2-artifact-size">{formatBytes(art.sizeBytes)}</span>
                </div>
                <button
                  type="button"
                  className="lv2-btn sm"
                  onClick={() => onOpenSpaceFile(art.relativePath)}
                >
                  <ArrowUpRight size={13} />
                  在空间打开预览
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="lv2-muted-note">
          本次执行未检测到新的空间文件变更，你可以打开执行对话查看详细输出或直接验收。
        </div>
      )}

      {isPlanAwaitingReview && (
        <>
          <label className="lv2-field">
            <span>验收备注（可选，会随成果指针回写到关联事项文档）</span>
            <input
              className="lv2-input"
              placeholder="例如：已核对全部数据与格式，可对外同步"
              value={acceptNote}
              onChange={(e) => onChangeAcceptNote(e.target.value)}
            />
          </label>

          <div className="lv2-action-bar">
            <div className="lv2-action-group">
              {action.linkedSessionId && (
                <button
                  type="button"
                  className="lv2-btn"
                  disabled={busy}
                  onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
                >
                  <RotateCcw size={14} />
                  {labels.reworkPlan}
                </button>
              )}
            </div>
            <div className="lv2-action-group">
              <button
                type="button"
                className="lv2-btn"
                disabled={busy}
                onClick={() => onAcceptPlan(false)}
              >
                <CheckCircle2 size={14} />
                {labels.acceptPlan}
              </button>
              <button
                type="button"
                className="lv2-btn primary"
                disabled={busy}
                onClick={() => onAcceptPlan(true)}
              >
                <Send size={14} />
                {labels.acceptPlanWithDraft}
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  ) : null;

  const planEditorBody = (
    <>
      <TodoReviewHubPlanEditor
        disabled={isClosed || isPlanExecuting}
        planSummary={planSummary}
        planDeliverables={planDeliverables}
        planStepsText={planStepsText}
        planAcceptanceText={planAcceptanceText}
        onChangeSummary={onChangeSummary}
        onAddDeliverable={onAddDeliverable}
        onUpdateDeliverable={onUpdateDeliverable}
        onRemoveDeliverable={onRemoveDeliverable}
        onChangeSteps={onChangeSteps}
        onChangeAcceptance={onChangeAcceptance}
      />

      {!isClosed && !isPlanExecuting && (
        <div className="lv2-action-bar">
          <div className="lv2-action-group">
            {readyProviders.length > 0 && (
              <label className="lv2-inline-select-label">
                <span>执行引擎</span>
                <select
                  className="lv2-select"
                  aria-label="执行引擎"
                  value={selectedPlanProvider}
                  onChange={(e) => onChangeProvider(e.target.value)}
                >
                  {readyProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              className="lv2-btn"
              disabled={busy || !planDirty}
              onClick={onSavePlanEdit}
            >
              <Save size={14} />
              暂存方案修改
            </button>
            {onExportDeliverable && (
              <>
                <button
                  type="button"
                  className="lv2-btn sm"
                  disabled={busy}
                  title="将完整方案与跨源依据导出为 Word (.docx) 落盘到当前空间"
                  onClick={() => onExportDeliverable("docx")}
                >
                  <FileText size={13} />
                  导出方案 Word
                </button>
                <button
                  type="button"
                  className="lv2-btn sm"
                  disabled={busy}
                  title="将完整方案导出为汇报 PPT (.pptx) 落盘到当前空间"
                  onClick={() => onExportDeliverable("pptx")}
                >
                  <Presentation size={13} />
                  导出汇报 PPT
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            className="lv2-btn accent"
            disabled={busy}
            onClick={onApproveAndRunPlan}
          >
            <Play size={14} />
            {busy
              ? "正在启动…"
              : isPlanAwaitingReview
              ? "按修订方案重新执行"
              : labels.approveAndRunPlan}
          </button>
        </div>
      )}
    </>
  );

  return (
    <>
      {isPlanExecuting && (
        <div className="lv2-callout info" role="status">
          <Sparkles size={16} className="lv2-callout-icon" />
          <div className="lv2-callout-body">
            <strong>正在后台执行本方案</strong>
            <span>
              你可以留在当前页面继续处理其他待办；如需实时查看执行过程、处理工具确认或中途追问，可随时打开右下角 AI 对话弹窗。
            </span>
            {action.linkedSessionId && (
              <div className="lv2-action-group" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className="lv2-btn sm primary"
                  onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
                >
                  <MessageSquare size={13} />
                  {labels.openPlanProgress}
                </button>
                <button
                  type="button"
                  className="lv2-btn sm"
                  onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, true)}
                >
                  <Pin size={13} />
                  {labels.pinPlanProgress}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* When awaiting review or completed, promote Artifacts & Acceptance ABOVE the fold! */}
      {showPlanArtifactsCard ? (
        <>
          {artifactsCard}
          <details className="lv2-card lv2-collapsible-card" aria-label="执行方案审核与配置">
            <summary className="lv2-collapsible-summary">
              <div className="lv2-title-cluster">
                <span>执行方案详情</span>
                <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
                {planDirty && <span className="lv2-badge tone-warn">有未暂存修改</span>}
              </div>
              <span className="lv2-collapsible-hint">展开查看或修订后重新执行</span>
            </summary>
            <div className="lv2-collapsible-body">{planEditorBody}</div>
          </details>
        </>
      ) : (
        <section className="lv2-card" aria-label="执行方案审核与配置">
          <div className="lv2-card-title">
            <div className="lv2-title-cluster">
              <span>执行方案</span>
              <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
            </div>
            {planDirty && <span className="lv2-badge tone-warn">有未暂存修改</span>}
          </div>
          {planEditorBody}
        </section>
      )}
    </>
  );
}
