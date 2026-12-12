import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Maximize2,
  Sparkles,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type {
  LoomActionItem,
  PromptAttachment,
} from "../../../shared/src/Types.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";

import { isSensitiveMatter } from "./CoreOverview.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { unavailableDocument } from "./CoreDocumentAccess.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";

const ACTION_KIND_LABEL: Record<string, string> = {
  decision: "决策建议",
  draft: "预制草稿",
  plan: "执行方案",
  todo: "人工待办",
};

interface RightLoomV2DocTabProps {
  projectId: string;
  projectRoot?: string | null;
  docId: string;
  fallbackTitle: string;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onOpenInLoomMain?: (docId: string) => void;
  onOpenCatalog?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendDocPromptToChat?: (prompt: string, reference: PromptAttachment) => void | Promise<boolean>;
}

export function RightLoomV2DocTab({
  active, docId, onDirtyChange, onSaved, onOpenInLoomMain, onRegisterSendAction, onSendDocPromptToChat,
}: RightLoomV2DocTabProps) {
  const [doc, setDoc] = useState<CoreDocument>();
  const [editingId, setEditingId] = useState<string>();
  const [scope, setScope] = useState<number>();
  const [error, setError] = useState("");
  const loadSeqRef = useRef(0);
  const loadDoc = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const state = await window.veloom.loom2.core.overview();
      if (loadSeqRef.current !== seq) return;
      const found = state.options.enabled ? state.documents.find(d => d.id === docId) : undefined;
      setScope(state.options.revision);
      setDoc(found);
      setError(found ? "" : "未找到事项或授权已改变。");
    } catch {
      if (loadSeqRef.current !== seq) return;
      setDoc(undefined);
      setError("事项暂时不可用");
    }
  }, [docId]);
  useEffect(() => {
    void loadDoc();
    const off = window.veloom.loom2.onUpdated(() => { void loadDoc(); });
    return () => { loadSeqRef.current++; off(); };
  }, [loadDoc]);
  useEffect(() => {
    if (!active || !onRegisterSendAction) return;
    onRegisterSendAction(onSendDocPromptToChat && doc?.id === docId && doc.status === "current" ? async () => {
      if (!(await flushAllAutoSaves("workbench"))) return false;
      const fresh = (await window.veloom.loom2.core.overview()).documents.find(d => d.id === docId && d.status === "current");
      if (!fresh) { await loadDoc(); return false; }
      return (await onSendDocPromptToChat("请结合所选脉络，帮我梳理接下来的重点。", {
        id: "loom2:" + fresh.id, kind: "loom_note", name: fresh.title,
        sourceLabel: isSensitiveMatter(fresh) ? "可能含敏感信息" : undefined,
      })) !== false;
    } : null);
    return () => onRegisterSendAction(null);
  }, [doc, docId, active, onRegisterSendAction, onSendDocPromptToChat, loadDoc]);
  const detail = doc?.id === docId ? doc : editingId === docId ? unavailableDocument(docId) : undefined;
  return <div className="lc lc-screen" style={{ display: active ? "flex" : "none" }}>
    <div className="lc-top lc-bar">
      <span>脉络文档</span>
      {doc?.id === docId && isSensitiveMatter(doc) && <span className="lc-urgent">可能含敏感信息</span>}
      {doc?.id === docId && <button className="vl-modal-pill-btn" onClick={async () => { if (await flushAllAutoSaves("workbench")) onOpenInLoomMain?.(docId); }}>
        <Maximize2 size={14}/>查看依据
      </button>}
    </div>
    <div className="lc-scroll">
      {detail ? <LoomWorkbenchV2DocDetail key={docId} compact doc={detail} scopeRevision={scope} retryRead={loadDoc}
        onDirtyChange={dirty => { setEditingId(dirty ? docId : undefined); onDirtyChange(dirty); }}
        onSaved={onSaved}/> : <p>{error || "读取中…"}</p>}
    </div>
  </div>;
}

interface RightLoomV2ActionTabProps {
  action: LoomActionItem | null;
  fallbackTitle: string;
  active: boolean;
  onOpenInTodoMain?: (actionId: string) => void;
  onOpenLoomDoc?: (docId: string, title: string) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendActionPromptToChat?: (prompt: string) => void;
}

export function RightLoomV2ActionTab({
  action,
  fallbackTitle,
  active,
  onOpenInTodoMain,
  onRegisterSendAction,
  onSendActionPromptToChat,
}: RightLoomV2ActionTabProps) {
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && action?.origin === "user" && onSendActionPromptToChat) {
      onRegisterSendAction(() => {
        const detail = [
          `参考当前空间待办「${action.title}」（${ACTION_KIND_LABEL[action.actionKind] ?? action.actionKind}）：`,
          action.reasoningView?.goal ? `目标：${action.reasoningView.goal}` : "",
          action.reasoningView?.origin ? `缘起：${action.reasoningView.origin}` : "",
          !action.reasoningView?.goal && action.draftText ? "备注 · " + action.draftText.slice(0, 1200) : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        onSendActionPromptToChat(detail);
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, action, onRegisterSendAction, onSendActionPromptToChat]);

  const items: ToolbarActionItem[] = action && onOpenInTodoMain
    ? [
        {
          id: "open-todo",
          label: "在「待办」中审阅",
          icon: <Maximize2 size={14} />,
          display: "pill",
          priority: 10,
          onSelect: () => onOpenInTodoMain(action.actionId),
        },
      ]
    : [];

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="editor-header" role="toolbar" aria-label="待办详情工具栏">
        <div className="editor-header-start">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={action?.title || fallbackTitle}>
            <Sparkles size={13} />
            <strong>{action?.title || fallbackTitle}</strong>
            {action && <span className="vl-capsule-count">{ACTION_KIND_LABEL[action.actionKind] ?? action.actionKind}</span>}
          </span>
        </div>
        <div className="editor-header-actions">
          <ResponsiveToolbarActions items={items} menuLabel="更多待办操作" />
        </div>
      </header>

      <div className="dp-body vl-loom2-right-body">
        {!action ? (
          <div className="dp-placeholder">该待办已处理或不在当前列表中。</div>
        ) : (
          <div className="vl-loom2-right-scroll">
            <div className="vl-loom2-anchors-card">
              {action.reasoningView?.goal && <p className="vl-loom2-summary">{action.reasoningView.goal}</p>}
              {action.reasoningView?.origin && <p className="vl-loom2-summary">{action.reasoningView.origin}</p>}
              {action.reasoningView.risks.map((risk,i) => <p key={i} className="lc-alert">可能含敏感信息 · {risk}</p>)}
              {action.origin === "ai" && action.draftText && (
                <div className="vl-loom2-draft-preview">
                  <div className="vl-loom2-section-label">预制草稿内容</div>
                  <pre className="vl-loom2-draft-pre">{action.draftText}</pre>
                </div>
              )}
              {action.executionPlan && action.executionPlan.steps.length > 0 && (
                <div className="vl-loom2-draft-preview">
                  <div className="vl-loom2-section-label">执行方案步骤</div>
                  <ol className="vl-loom2-plan-steps">
                    {action.executionPlan.steps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ol>
                </div>
              )}
              {action.compiledAnchorIds.length > 0 && onOpenInTodoMain && (
                <div className="vl-loom2-draft-preview">
                  <div className="vl-loom2-section-label">关联依据锚点（{action.compiledAnchorIds.length} 处）</div>
                  <div className="vl-loom2-anchor-links">
                    <button
                      type="button"
                      className="vl-capsule-pill vl-capsule-neutral"
                      onClick={() => onOpenInTodoMain(action.actionId)}
                    >
                      <LoomGraphIcon size={12} />
                      <span>在待办中查看完整星图依据</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
