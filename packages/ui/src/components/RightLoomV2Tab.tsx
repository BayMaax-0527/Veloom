import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  Layers,
  Maximize2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type {
  LoomActionItem,
  LoomDocFullRecord,
  LoomDocRole,
} from "../../../shared/src/Types.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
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
  onRegisterSendAction,
  onSendDocPromptToChat,
}: RightLoomV2DocTabProps) {
  const [doc, setDoc] = useState<LoomDocFullRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [titleBuf, setTitleBuf] = useState(fallbackTitle);
  const [bodyBuf, setBodyBuf] = useState("");
  const [showAnchors, setShowAnchors] = useState(false);
  const toast = useFloatingToast();
  const titleRef = useRef(titleBuf);
  const bodyRef = useRef(bodyBuf);
  titleRef.current = titleBuf;
  bodyRef.current = bodyBuf;

  const dirty = Boolean(doc && (titleBuf !== doc.index.title || bodyBuf !== doc.body));

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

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
        setTitleBuf(full.index.title);
        setBodyBuf(full.body);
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
        const excerpt = bodyBuf.trim().slice(0, 2000);
        onSendDocPromptToChat(
          `参考空间脉络文档「${titleBuf || doc.index.title}」（${ROLE_LABEL[doc.index.role]}）：\n\n${excerpt}`
        );
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, doc, titleBuf, bodyBuf, onRegisterSendAction, onSendDocPromptToChat]);

  const persistLoomDoc = useCallback(async () => {
    if (!doc) return;
    const nextTitle = titleRef.current.trim() || doc.index.title;
    const nextBody = bodyRef.current;
    if (nextTitle === doc.index.title && nextBody === doc.body) return;
    const res = await window.veloom.loom2.humanEditDoc(projectId, doc.index.docId, nextBody, nextTitle);
    setDoc(res.doc);
    await onSaved?.();
  }, [doc, projectId, onSaved]);

  const { saving, flushNow } = useDebouncedAutoSave({
    dirty,
    changeKey: `${titleBuf}\u0000${bodyBuf}`,
    enabled: Boolean(doc && editing),
    delayMs: 650,
    scope: "workbench",
    onSave: persistLoomDoc,
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const menuItems: ToolbarActionItem[] = [
    ...(doc
      ? [
          {
            id: "anchors",
            label: showAnchors ? "收起摘要与锚点" : "摘要与段落锚点",
            icon: showAnchors ? <ChevronUp size={14} /> : <ChevronDown size={14} />,
            priority: 10,
            active: showAnchors,
            activeHint: "已展开摘要与锚点",
            onSelect: () => setShowAnchors((v) => !v),
          },
        ]
      : []),
    ...(onOpenInLoomMain
      ? [
          {
            id: "open-main",
            label: "在「脉络」主视图打开",
            icon: <Maximize2 size={14} />,
            menuOnly: true,
            onSelect: () => onOpenInLoomMain(docId),
          },
        ]
      : []),
    ...(onOpenCatalog
      ? [
          {
            id: "open-catalog",
            label: "返回内容索引",
            icon: <Layers size={14} />,
            menuOnly: true,
            onSelect: onOpenCatalog,
          },
        ]
      : []),
    {
      id: "reload",
      label: "重新读取",
      icon: <RefreshCw size={14} />,
      menuOnly: true,
      onSelect: () => void loadDoc(),
    },
  ];

  const primaryBtn = doc ? (
    editing ? (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral"
        title="完成编辑并返回阅读（内容已自动保存）"
        onClick={async () => {
          if (await flushNow()) setEditing(false);
        }}
      >
        <Check size={14} />
        <span>{saving ? "保存中…" : "完成"}</span>
      </button>
    ) : (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-primary"
        onClick={() => setEditing(true)}
      >
        <Edit3 size={14} />
        <span>编辑</span>
      </button>
    )
  ) : null;

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="editor-header" role="toolbar" aria-label="脉络文档操作">
        <div className="editor-header-start">
          {editing && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回阅读"
              aria-label="返回阅读"
              onClick={async () => {
                if (await flushNow()) setEditing(false);
              }}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={titleBuf}>
            <Sparkles size={13} />
            <strong>{titleBuf}</strong>
            {doc && <span className="vl-capsule-count">{ROLE_LABEL[doc.index.role]}</span>}
          </span>
        </div>
        <div className="editor-header-actions">
          <ResponsiveToolbarActions items={menuItems} primary={primaryBtn} menuLabel="更多脉络文档操作" />
        </div>
      </header>

      <div className="dp-body vl-loom2-right-body">
        {loading ? (
          <div className="dp-placeholder">正在读取空间脉络文档…</div>
        ) : error || !doc ? (
          <div className="dp-placeholder">{error || "未找到文档"}</div>
        ) : (
          <div className="vl-loom2-right-scroll">
            {showAnchors && (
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
            )}
            {editing ? (
              <div className="vl-loom2-edit-stack">
                <input
                  className="lv2-input"
                  value={titleBuf}
                  onChange={(e) => setTitleBuf(e.target.value)}
                  placeholder="文档标题"
                />
                <textarea
                  className="vl-loom2-textarea"
                  value={bodyBuf}
                  onChange={(e) => setBodyBuf(e.target.value)}
                  spellCheck={false}
                />
              </div>
            ) : (
              <article className="vl-loom2-right-article">
                <MarkdownView content={bodyBuf} projectRoot={projectRoot ?? undefined} />
              </article>
            )}
          </div>
        )}
      </div>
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
                      <Layers size={12} />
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
