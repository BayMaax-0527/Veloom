import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Maximize2, Sparkles } from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type { LoomActionItem, PromptAttachment } from "../../../shared/src/Types.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";

import { isSensitiveMatter } from "./CoreOverview.js";
import { LoomWorkbenchV2DocDetail } from "./LoomWorkbenchV2DocDetail.js";
import { unavailableDocument } from "./CoreDocumentAccess.js";
import { accessibleLibrary, chatContexts, libraryAttachment } from "../../../shared/src/LibraryAccess.js";
import { buildLoomCatalog, type LoomCatalog, type OpenLoomItem } from "./LoomCatalog.js";
import { MatterDetail } from "./LoomCatalogViews.js";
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
  anchor?: string;
  anchorSeq?: number;
  catalog?: LoomCatalog | null;
  fallbackTitle: string;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onOpenInLoomMain?: OpenLoomItem;
  onOpenCatalog?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendDocPromptToChat?: (prompt: string, reference: PromptAttachment) => void | Promise<boolean>;
}

export function RightLoomV2DocTab({
  active,
  docId,
  anchor,
  anchorSeq,
  catalog: shared,
  onDirtyChange,
  onSaved,
  onOpenInLoomMain,
  onRegisterSendAction,
  onSendDocPromptToChat,
}: RightLoomV2DocTabProps) {
  const [local, setLocal] = useState<LoomCatalog>();
  const [editingId, setEditingId] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const loadSeqRef = useRef(0);
  // Every mounted right tab shares its host's authorized snapshot. Undefined
  // indicates a standalone host. A null snapshot is a failed read, never cached.
  const standalone = shared === undefined;
  const catalog = standalone ? local : shared;
  const library = catalog?.library.get(docId);
  const doc = library ?? catalog?.contexts.get(docId);
  const matter = catalog?.matters.get(docId);
  const scroll = useRef<HTMLDivElement>(null);
  const missing = active && !!library && !!anchor && !catalog?.paragraphs.has(anchor);
  useLayoutEffect(() => {
    // If a deep hit expired, show the reader's revision warning instead of the old offset.
    if ((!anchor || missing) && scroll.current && !scroll.current.querySelector(".lc-editor")) {
      scroll.current.scrollTop = 0;
      const preview = scroll.current.querySelector(".mde-preview");
      if (preview) preview.scrollTop = 0;
    }
  }, [anchor, anchorSeq, missing]);
  const scope = catalog?.scopeRevision;
  const sendScope = useRef(0);
  const written = useRef<number>(0);
  useLayoutEffect(() => {
    written.current = 0;
    setNotice("");
    return () => {
      sendScope.current++;
    };
  }, [active, scope, docId]);
  const loadDoc = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const state = await window.veloom.loom2.core.overview();
      if (loadSeqRef.current !== seq) return;
      setLocal(buildLoomCatalog(state));
      setError("");
    } catch {
      if (loadSeqRef.current !== seq) return;
      setLocal(undefined);
      setError("内容暂时不可用");
    }
  }, [docId]);
  useEffect(() => {
    if (!standalone) return;
    void loadDoc();
    const off = window.veloom.loom2.onUpdated(() => {
      void loadDoc();
    });
    return () => {
      loadSeqRef.current++;
      off();
    };
  }, [loadDoc, standalone]);
  async function refresh() {
    await onSaved?.();
    if (standalone) await loadDoc();
  }
  const open: OpenLoomItem = async (id, anchor) => {
    if (await flushAllAutoSaves("workbench")) onOpenInLoomMain?.(id, anchor);
  };
  useEffect(() => {
    if (!active || !onRegisterSendAction) return;
    const seq = sendScope.current;
    onRegisterSendAction(
      onSendDocPromptToChat &&
        doc?.id === docId &&
        doc.status === "current" &&
        catalog?.chatDocuments.has(docId)
        ? async () => {
            if (!(await flushAllAutoSaves("workbench"))) return false;
            const state = await window.veloom.loom2.core.overview();
            if (seq !== sendScope.current) return false;
            const current = library ? accessibleLibrary(state).find((d) => d.id === docId) : undefined;
            const contexts = library ? [] : chatContexts(state).filter((d) => d.id === docId);
            const fresh = current ?? (contexts.length === 1 ? contexts[0] : undefined);
            if (
              !state.options.enabled ||
              state.options.revision !== scope ||
              !fresh ||
              (fresh.revision !== doc.revision && fresh.revision !== written.current)
            ) {
              setNotice("内容或读取范围已变化，本次未带入对话。请核对后重试。");
              await refresh();
              return false;
            }
            setNotice("");
            if (current)
              return (
                (await onSendDocPromptToChat(
                  "请结合所选文档，帮我梳理接下来的重点。",
                  libraryAttachment(current)
                )) !== false
              );
            return (
              (await onSendDocPromptToChat("请结合所选脉络，帮我梳理接下来的重点。", {
                id: "loom2:" + fresh.id,
                kind: "loom_note",
                name: fresh.title,
                sourceLabel: isSensitiveMatter(fresh) ? "可能含敏感信息" : undefined,
              })) !== false
            );
          }
        : null
    );
    return () => onRegisterSendAction(null);
  }, [doc, docId, active, onRegisterSendAction, onSendDocPromptToChat, loadDoc, scope, library, catalog]);
  const detail = doc?.id === docId ? doc : editingId === docId ? unavailableDocument(docId) : undefined;
  return (
    <div className="lc lc-screen" style={{ display: active ? "flex" : "none" }}>
      {!library && (
        <div className="lc-top lc-bar">
          <span>{matter ? "脉络事项" : "脉络详情"}</span>
          {doc && isSensitiveMatter(doc) && <span className="lc-urgent">可能含敏感信息</span>}
          {(doc || matter) && onOpenInLoomMain && (
            <button type="button" className="vl-modal-pill-btn" onClick={() => open(docId, anchor)}>
              <Maximize2 size={14} />
              在脉络中查看
            </button>
          )}
        </div>
      )}
      {notice && (
        <p className="lc-alert" role="status">
          {notice}
        </p>
      )}
      <div className="lc-scroll" ref={scroll}>
        {matter && catalog ? (
          <MatterDetail compact catalog={catalog} matter={matter} open={open} />
        ) : detail ? (
          <LoomWorkbenchV2DocDetail
            key={docId}
            compact
            doc={detail}
            scopeRevision={scope}
            catalog={catalog ?? undefined}
            highlight={anchor}
            highlightSeq={anchorSeq}
            onOpen={open}
            retryRead={refresh}
            maximize={onOpenInLoomMain && (() => open(docId, anchor))}
            onWritten={(revision) => {
              written.current = revision;
            }}
            onDirtyChange={(dirty) => {
              setEditingId(dirty ? docId : undefined);
              onDirtyChange(dirty);
            }}
            onSaved={refresh}
          />
        ) : (
          <p>{error || (standalone && !local ? "读取中…" : "内容已变化或不在当前读取范围内。")}</p>
        )}
      </div>
    </div>
  );
}

interface RightLoomV2ActionTabProps {
  action: LoomActionItem | null;
  catalog?: LoomCatalog | null;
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

  const items: ToolbarActionItem[] =
    action && onOpenInTodoMain
      ? [
          {
            id: "open-todo",
            label: "在「待办」中审阅",
            icon: <Maximize2 size={14} />,
            display: "pill",
            priority: 10,
            onSelect: async () => {
              if (await flushAllAutoSaves("workbench")) onOpenInTodoMain(action.actionId);
            },
          },
        ]
      : [];

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      <header className="editor-header" role="toolbar" aria-label="待办详情工具栏">
        <div className="editor-header-start">
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={action?.title || fallbackTitle}
          >
            <Sparkles size={13} />
            <strong>{action?.title || fallbackTitle}</strong>
            {action && (
              <span className="vl-capsule-count">
                {ACTION_KIND_LABEL[action.actionKind] ?? action.actionKind}
              </span>
            )}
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
              {action.reasoningView?.origin && (
                <p className="vl-loom2-summary">{action.reasoningView.origin}</p>
              )}
              {action.reasoningView.risks.map((risk, i) => (
                <p key={i} className="lc-alert">
                  可能含敏感信息 · {risk}
                </p>
              ))}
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
                  <div className="vl-loom2-section-label">
                    关联依据锚点（{action.compiledAnchorIds.length} 处）
                  </div>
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
