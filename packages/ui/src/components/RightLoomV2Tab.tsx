import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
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
import { useT } from "../app/UseLocale.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";

const ACTION_KIND_KEYS: Record<string, I18nKey> = {
  decision: "dr.loom2.kindDecision",
  draft: "dr.loom2.kindDraft",
  plan: "dr.loom2.kindPlan",
  todo: "dr.loom2.kindTodo",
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
  const { t } = useT();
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
      setError(translate("dr.loom2.unavailable"));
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
              setNotice(t("dr.loom2.scopeChanged"));
              await refresh();
              return false;
            }
            setNotice("");
            if (current)
              return (
                (await onSendDocPromptToChat(t("dr.loom2.promptDoc"), libraryAttachment(current))) !== false
              );
            return (
              (await onSendDocPromptToChat(t("dr.loom2.promptLoom"), {
                id: "loom2:" + fresh.id,
                kind: "loom_note",
                name: fresh.title,
                sourceLabel: isSensitiveMatter(fresh) ? t("dr.sensitivePossible") : undefined,
              })) !== false
            );
          }
        : null
    );
    return () => onRegisterSendAction(null);
  }, [doc, docId, active, onRegisterSendAction, onSendDocPromptToChat, loadDoc, scope, library, catalog, t]);
  const detail = doc?.id === docId ? doc : editingId === docId ? unavailableDocument(docId) : undefined;
  return (
    <div className="lc lc-screen" style={{ display: active ? "flex" : "none" }}>
      {!library && (
        <div className="lc-top lc-bar">
          <span>{matter ? t("dr.loomMatters") : t("dr.loomDetail")}</span>
          {doc && isSensitiveMatter(doc) && <span className="lc-urgent">{t("dr.sensitivePossible")}</span>}
          {(doc || matter) && onOpenInLoomMain && (
            <button type="button" className="vl-modal-pill-btn" onClick={() => open(docId, anchor)}>
              <Maximize2 size={14} />
              {t("dr.loom2.openInLoom")}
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
          <p>{error || (standalone && !local ? t("dr.loom2.loading") : t("dr.loom2.outOfScope"))}</p>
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
  const { t } = useT();
  const kindLabel = action
    ? ACTION_KIND_KEYS[action.actionKind]
      ? t(ACTION_KIND_KEYS[action.actionKind])
      : action.actionKind
    : "";
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && action?.origin === "user" && onSendActionPromptToChat) {
      onRegisterSendAction(() => {
        const detail = [
          t("dr.loom2.actionPromptHeader", { title: action.title, kind: kindLabel }),
          action.reasoningView?.goal ? t("dr.loom2.goalLine", { goal: action.reasoningView.goal }) : "",
          action.reasoningView?.origin
            ? t("dr.loom2.originLine", { origin: action.reasoningView.origin })
            : "",
          !action.reasoningView?.goal && action.draftText
            ? t("dr.loom2.noteLine", { text: action.draftText.slice(0, 1200) })
            : "",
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
  }, [active, action, kindLabel, onRegisterSendAction, onSendActionPromptToChat, t]);

  const items: ToolbarActionItem[] =
    action && onOpenInTodoMain
      ? [
          {
            id: "open-todo",
            label: t("dr.loom2.reviewInTodo"),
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
      <header className="editor-header" role="toolbar" aria-label={t("dr.loom2.actionToolbarAria")}>
        <div className="editor-header-start">
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={action?.title || fallbackTitle}
          >
            <Sparkles size={13} />
            <strong>{action?.title || fallbackTitle}</strong>
            {action && <span className="vl-capsule-count">{kindLabel}</span>}
          </span>
        </div>
        <div className="editor-header-actions">
          <ResponsiveToolbarActions items={items} menuLabel={t("dr.loom2.moreActionMenu")} />
        </div>
      </header>

      <div className="dp-body vl-loom2-right-body">
        {!action ? (
          <div className="dp-placeholder">{t("dr.loom2.actionMissing")}</div>
        ) : (
          <div className="vl-loom2-right-scroll">
            <div className="vl-loom2-anchors-card">
              {action.reasoningView?.goal && <p className="vl-loom2-summary">{action.reasoningView.goal}</p>}
              {action.reasoningView?.origin && (
                <p className="vl-loom2-summary">{action.reasoningView.origin}</p>
              )}
              {action.reasoningView.risks.map((risk, i) => (
                <p key={i} className="lc-alert">
                  {t("dr.loom2.sensitiveRisk", { risk })}
                </p>
              ))}
              {action.origin === "ai" && action.draftText && (
                <div>
                  <div className="vl-loom2-section-label">{t("dr.loom2.draftSection")}</div>
                  <pre className="vl-loom2-draft-pre">{action.draftText}</pre>
                </div>
              )}
              {action.executionPlan && action.executionPlan.steps.length > 0 && (
                <div>
                  <div className="vl-loom2-section-label">{t("dr.loom2.planSection")}</div>
                  <ol className="vl-loom2-plan-steps">
                    {action.executionPlan.steps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ol>
                </div>
              )}
              {action.compiledAnchorIds.length > 0 && onOpenInTodoMain && (
                <div>
                  <div className="vl-loom2-section-label">
                    {t("dr.loom2.anchorsSection", { count: action.compiledAnchorIds.length })}
                  </div>
                  <div className="vl-loom2-anchor-links">
                    <button
                      type="button"
                      className="vl-capsule-pill vl-capsule-neutral"
                      onClick={() => onOpenInTodoMain(action.actionId)}
                    >
                      <LoomGraphIcon size={12} />
                      <span>{t("dr.loom2.viewStarMap")}</span>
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
