import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Layers,
  Maximize2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type {
  LoomActionItem,
  LoomDocFullRecord,
  LoomDocRole,
} from "../../../shared/src/Types.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import { MarkdownView } from "./MarkdownView.js";

const ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};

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
  onSendDocPromptToChat?: (prompt: string) => void;
}

export function RightLoomV2DocTab({
  projectId,
  projectRoot,
  docId,
  fallbackTitle,
  active,
  onDirtyChange,
  onSaved,
  onOpenInLoomMain,
  onOpenCatalog,
  onOpenLocalFile,
  onOpenWebUrl,
  onRegisterSendAction,
  onSendDocPromptToChat,
}: RightLoomV2DocTabProps) {
  const [doc, setDoc] = useState<LoomDocFullRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAnchors, setShowAnchors] = useState(false);
  const bodyRef = useRef("");

  const loadSeqRef = useRef(0);
  const loadDoc = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const full = await window.veloom.loom2.readDoc(projectId, docId, "full");
      if (loadSeqRef.current !== seq) return;
      if (!full) {
        setError("未找到该脉络文档，可能已被归档或删除。");
        setDoc(null);
      } else {
        setDoc(full);
        bodyRef.current = full.body;
      }
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [projectId, docId]);

  useEffect(() => {
    void loadDoc();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadDoc]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && doc && onSendDocPromptToChat) {
      onRegisterSendAction(() => {
        const excerpt = (bodyRef.current || doc.body).trim().slice(0, 2000);
        onSendDocPromptToChat(
          `参考空间脉络文档「${doc.index.title}」（${ROLE_LABEL[doc.index.role]}）：\n\n${excerpt}`
        );
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, doc, onRegisterSendAction, onSendDocPromptToChat]);

  const handleSave = useCallback(
    async (nextBody: string) => {
      if (!doc) return;
      const res = await window.veloom.loom2.humanEditDoc(projectId, doc.index.docId, nextBody, doc.index.title);
      setDoc(res.doc);
      bodyRef.current = res.doc.body;
      await onSaved?.();
    },
    [doc, projectId, onSaved]
  );

  const fileActions = (
    <>
      {doc && (
        <button type="button" className="vl-menu-item" role="menuitem" onClick={() => setShowAnchors((v) => !v)}>
          {showAnchors ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <span>{showAnchors ? "收起摘要与锚点" : "摘要与段落锚点"}</span>
        </button>
      )}
      {onOpenInLoomMain && (
        <button type="button" className="vl-menu-item" role="menuitem" onClick={() => onOpenInLoomMain(docId)}>
          <Maximize2 size={14} />
          <span>在「脉络」主视图打开</span>
        </button>
      )}
      {onOpenCatalog && (
        <button type="button" className="vl-menu-item" role="menuitem" onClick={onOpenCatalog}>
          <Layers size={14} />
          <span>返回内容索引</span>
        </button>
      )}
      <button type="button" className="vl-menu-item" role="menuitem" onClick={() => void loadDoc()}>
        <RefreshCw size={14} />
        <span>重新读取</span>
      </button>
    </>
  );

  const anchorsBanner =
    doc && showAnchors ? (
      <div className="vl-loom2-anchors-card">
        {doc.semantics.semanticSummary && (
          <p className="vl-loom2-summary">{doc.semantics.semanticSummary}</p>
        )}
        {doc.semantics.sectionAnchors.length > 0 && (
          <div className="vl-loom2-anchor-list">
            {doc.semantics.sectionAnchors.map((a) => (
              <div key={a.anchorId} className="vl-loom2-anchor-item">
                <strong>{a.sectionHeading}</strong>
                {a.excerpt && <span>{a.excerpt}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    ) : null;

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      {loading ? (
        <div className="dp-placeholder">正在读取空间脉络文档…</div>
      ) : error || !doc ? (
        <div className="dp-placeholder">{error || "未找到文档"}</div>
      ) : (
        <MarkdownEditor
          key={`loom2-right:${doc.index.docId}`}
          value={doc.body}
          documentTitle={doc.index.title || fallbackTitle}
          documentBadge={ROLE_LABEL[doc.index.role]}
          documentFilePath={`loom2:${doc.index.docId}`}
          projectRoot={projectRoot ?? undefined}
          isMarkdown
          compact
          initialMode="preview"
          autoSaveScope="workbench"
          fileActions={fileActions}
          headerBanner={anchorsBanner}
          onSave={handleSave}
          onContentChange={(draft) => {
            bodyRef.current = draft;
          }}
          onDirtyChange={onDirtyChange}
          onAskAiForSelection={
            onSendDocPromptToChat
              ? (selectedText) =>
                  onSendDocPromptToChat(
                    `针对脉络文档「${doc.index.title}」的选中段落：\n> ${selectedText.slice(0, 600)}\n\n请帮我补充或优化：`
                  )
              : undefined
          }
          onOpenLocalFile={onOpenLocalFile}
          onOpenWebUrl={onOpenWebUrl}
        />
      )}
    </div>
  );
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
  onOpenLoomDoc,
  onRegisterSendAction,
  onSendActionPromptToChat,
}: RightLoomV2ActionTabProps) {
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && action && onSendActionPromptToChat) {
      onRegisterSendAction(() => {
        const detail = [
          `参考当前空间待办「${action.title}」（${ACTION_KIND_LABEL[action.actionKind] ?? action.actionKind}）：`,
          action.reasoningView?.goal ? `目标：${action.reasoningView.goal}` : "",
          action.reasoningView?.origin ? `缘起：${action.reasoningView.origin}` : "",
          action.draftText ? `预制草稿：\n${action.draftText.slice(0, 1200)}` : "",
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
              {action.draftText && (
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
