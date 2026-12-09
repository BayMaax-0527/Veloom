import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Check,
  Loader2,
  PencilLine,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD,
  LOOM_MAX_DOC_CHARS,
  type CanvasDraftRecord,
  type LoomDocFullRecord,
  type LoomDocLinkRecord,
  type LoomDocMetaPatch,
  type LoomDocSummaryCard,
} from "../../../shared/src/Types.js";
import type { DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import { LoomDocMetaBar } from "./LoomDocMetaBar.js";
import { makeLoomRevisionTarget } from "./markdown/LoomRevisionTarget.js";

interface RewriteInput {
  mode: "full" | "selection";
  selectedText?: string;
  selectionStart?: number;
  instruction?: string;
  previousReplacement?: string;
}

const FULL_REWRITE_PRESETS = [
  {
    label: "梳理结构与去重",
    instruction: "整篇重新梳理小节结构、合并重复信息、提炼要点列表，保持全部关键事实准确无遗漏。",
  },
  {
    label: "精简提炼要点",
    instruction: "保留全部核心结论、时间与关键人，大幅压缩冗余叙述，使文档更干练易读。",
  },
  {
    label: "润色排版",
    instruction: "优化中文表达与 Markdown 标题列表层级，让重点结论与待跟进项一目了然。",
  },
];

const SELECTION_REWRITE_PRESETS = [
  {
    label: "精简润色",
    instruction: "精简并润色所选片段，使其表达更干练准确，保持上下文语气一致。",
  },
  {
    label: "转为要点列表",
    instruction: "将所选片段整理为结构清晰的 Markdown 要点列表，提炼关键信息。",
  },
  {
    label: "补充条理",
    instruction: "在不编造新事实的前提下，重新组织所选片段的逻辑层次，使其更易读。",
  },
];

export interface LoomWorkbenchV2DocDetailProps {
  activeDoc: LoomDocFullRecord;
  roleLabel: string;
  lensLabel: string;
  projectPath: string;
  highlightedAnchorId: string | null;
  backLabel: string;
  autoOpenAiOrganize?: boolean;
  busy: boolean;
  showLensDrawer: boolean;
  docDeleteConfirmOpen: boolean;
  onBack: () => void;
  onSaveDoc: (nextBody: string, nextTitle?: string) => Promise<void>;
  onToggleLensDrawer: () => void;
  onDocDeleteConfirmOpenChange: (open: boolean) => void;
  onDeletePureDoc: () => void;
  onUpdateDocMeta?: (patch: LoomDocMetaPatch) => Promise<void>;
  docLinks?: LoomDocLinkRecord[];
  allDocs?: LoomDocSummaryCard[];
  onOpenLinkedDoc?: (docId: string) => void;
  onRemoveDocLink?: (linkId: string) => Promise<void>;
  onAskHere?: (prompt: string, label?: string) => void;
  onConsumeAutoOpenAiOrganize?: () => void;
  formatDate: (iso: string | null | undefined) => string;
}

export function LoomWorkbenchV2DocDetail({
  activeDoc,
  roleLabel,
  lensLabel,
  projectPath,
  highlightedAnchorId,
  backLabel,
  autoOpenAiOrganize = false,
  busy,
  showLensDrawer,
  docDeleteConfirmOpen,
  onBack,
  onSaveDoc,
  onToggleLensDrawer,
  onDocDeleteConfirmOpenChange,
  onDeletePureDoc,
  onUpdateDocMeta,
  docLinks = [],
  allDocs = [],
  onOpenLinkedDoc,
  onRemoveDocLink,
  onAskHere,
  onConsumeAutoOpenAiOrganize,
  formatDate,
}: LoomWorkbenchV2DocDetailProps) {
  const [liveBody, setLiveBody] = useState(activeDoc.body);
  const [rewriteBarOpen, setRewriteBarOpen] = useState(false);
  const [rewriteMode, setRewriteMode] = useState<"full" | "selection">("full");
  const [rewriteSelectedText, setRewriteSelectedText] = useState("");
  const [selectionStart, setSelectionStart] = useState<number>();
  const lastRewrite = useRef<{ input: RewriteInput; replacement: string; body: string } | null>(null);
  const [rewriteInstruction, setRewriteInstruction] = useState("");
  const [rewriteBusy, setRewriteBusy] = useState(false);
  const [rewriteError, setRewriteError] = useState<string | null>(null);
  const [aiDrafts, setAiDrafts] = useState<CanvasDraftRecord[]>([]);
  const [inlineAiStatus, setInlineAiStatus] = useState<DocumentAiStatus | null>(null);

  const [renamingTitle, setRenamingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState(activeDoc.index.title);
  const [renameBusy, setRenameBusy] = useState(false);

  const rewriteInputRef = useRef<HTMLInputElement | null>(null);
  const activeDocIdRef = useRef(activeDoc.index.docId);
  activeDocIdRef.current = activeDoc.index.docId;
  const rewriteSeqRef = useRef(0);
  const docFileKey = `loom://${activeDoc.index.docId}`;

  // Reset per-doc transient rewrite/rename state when switching documents
  useEffect(() => {
    rewriteSeqRef.current += 1;
    setLiveBody(activeDoc.body);
    setTitleInput(activeDoc.index.title);
    setRenamingTitle(false);
    setAiDrafts([]);
    setInlineAiStatus(null);
    setRewriteError(null);
    setRewriteBusy(false);
    setRewriteSelectedText("");
    setSelectionStart(undefined);
    lastRewrite.current = null;
    setRewriteInstruction("");
    if (autoOpenAiOrganize) {
      setRewriteMode("full");
      setRewriteBarOpen(true);
      onConsumeAutoOpenAiOrganize?.();
    } else {
      setRewriteBarOpen(false);
    }
  }, [activeDoc.index.docId]);

  useEffect(() => {
    setTitleInput(activeDoc.index.title);
  }, [activeDoc.index.title]);

  useEffect(() => {
    if (autoOpenAiOrganize) {
      setRewriteMode("full");
      setRewriteSelectedText("");
      setRewriteBarOpen(true);
      onConsumeAutoOpenAiOrganize?.();
    }
  }, [autoOpenAiOrganize, onConsumeAutoOpenAiOrganize]);

  useEffect(() => {
    if (rewriteBarOpen) {
      window.requestAnimationFrame(() => rewriteInputRef.current?.focus());
    }
  }, [rewriteBarOpen, rewriteMode]);

  const executeAiRewrite = useCallback(
    async (params: RewriteInput) => {
      if (rewriteBusy) return;
      const targetDocId = activeDoc.index.docId;
      const targetFileKey = docFileKey;
      const targetBody = liveBody;
      const seq = ++rewriteSeqRef.current;
      setRewriteBusy(true);
      setRewriteError(null);
      const statusLabel = params.mode === "full" ? "AI 正在整理重写整篇文档…" : "AI 正在改写所选片段…";
      setInlineAiStatus({ phase: "running", count: 0, label: statusLabel });
      try {
        const res = await window.veloom.loom2.rewriteDoc({
          docId: targetDocId,
          mode: params.mode,
          currentContent: targetBody,
          selectedText: params.selectedText,
          selectionStart: params.selectionStart,
          instruction: params.instruction,
          previousReplacement: params.previousReplacement,
        });
        if (rewriteSeqRef.current !== seq || activeDocIdRef.current !== targetDocId) return;
        if (!res.ok || !res.replacement || (params.mode === "selection" && (!res.originalText || res.matchedScope === "full"))) {
          setRewriteError(res.error || "AI 改写未返回有效内容，请重试。");
          setInlineAiStatus(null);
          return;
        }
        const revisionTarget =
          params.mode === "selection"
            ? makeLoomRevisionTarget(targetBody, res.originalText ?? targetBody, res.replacement, params.selectionStart)
            : { originalText: targetBody, replacement: res.replacement };
        const draftRecord: CanvasDraftRecord = {
          draftId: `loom-rewrite-${Date.now()}`,
          targetId: targetDocId,
          filePath: targetFileKey,
          kind: "text",
          ...revisionTarget,
          rationale: res.rationale || "已完成脉络文档 AI 整理",
          status: "pending",
          createdAt: new Date().toISOString(),
        };
        lastRewrite.current = { input: params, replacement: res.replacement, body: targetBody };
        setAiDrafts([draftRecord]);
        setInlineAiStatus(null);
        setRewriteBarOpen(false);
        setRewriteInstruction("");
      } catch (err) {
        if (rewriteSeqRef.current !== seq || activeDocIdRef.current !== targetDocId) return;
        setRewriteError(err instanceof Error ? err.message : String(err));
        setInlineAiStatus(null);
      } finally {
        if (rewriteSeqRef.current === seq && activeDocIdRef.current === targetDocId) {
          setRewriteBusy(false);
        }
      }
    },
    [activeDoc.index.docId, docFileKey, liveBody, rewriteBusy]
  );

  const handleAskAiForSelection = useCallback(
    (selectedText: string, instruction?: string, start?: number) => {
      const cleaned = selectedText.trim();
      if (!cleaned) return;
      if (instruction && instruction.trim()) {
        void executeAiRewrite({
          mode: "selection",
          selectedText: cleaned,
          selectionStart: start,
          instruction: instruction.trim(),
        });
        return;
      }
      setRewriteMode("selection");
      setRewriteSelectedText(cleaned);
      setSelectionStart(start);
      setRewriteError(null);
      setRewriteBarOpen(true);
    },
    [executeAiRewrite]
  );

  const handleSaveTitle = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = titleInput.trim();
    if (!trimmed || trimmed === activeDoc.index.title) {
      setRenamingTitle(false);
      return;
    }
    setRenameBusy(true);
    try {
      await onSaveDoc(liveBody, trimmed);
      setRenamingTitle(false);
    } finally {
      setRenameBusy(false);
    }
  };

  const handleSaveBody = useCallback(
    async (nextContent: string) => {
      if (nextContent.length > LOOM_MAX_DOC_CHARS) {
        throw new Error(`文档正文超出上限（最多 ${LOOM_MAX_DOC_CHARS} 字），请精简后再保存。`);
      }
      await onSaveDoc(nextContent, activeDoc.index.title);
    },
    [activeDoc.index.title, onSaveDoc]
  );

  const handleAcceptAiDraft = useCallback(
    async (_draft: CanvasDraftRecord, nextContent: string) => {
      if (lastRewrite.current?.body !== liveBody) throw new Error("文档内容已变化，请重新生成修订。");
      await onSaveDoc(nextContent, activeDoc.index.title);
      setAiDrafts([]);
      setInlineAiStatus(null);
    },
    [activeDoc.index.title, liveBody, onSaveDoc]
  );

  const handleRejectAiDraft = useCallback(async (draftId: string) => {
    setAiDrafts((prev) => prev.filter((d) => d.draftId !== draftId));
    setInlineAiStatus(null);
  }, []);

  const handleRefineAiDraft = useCallback(
    (_draft: CanvasDraftRecord, instruction: string) => {
      const previous = lastRewrite.current;
      if (!previous || previous.body !== liveBody) {
        setRewriteError("文档内容已变化，请重新选中目标片段。");
        setRewriteBarOpen(true);
        return;
      }
      void executeAiRewrite({
        ...previous.input,
        instruction,
        previousReplacement: previous.replacement,
      });
    },
    [executeAiRewrite, liveBody]
  );

  const handleAskHere = useCallback(
    (selectedText: string) => {
      if (!onAskHere) return;
      const title = activeDoc.index.title;
      const snippet = selectedText.trim() || liveBody.trim().slice(0, 1800);
      const intro = selectedText.trim()
        ? `关于脉络文档「${title}」（${roleLabel}）中的选中片段：\n\n${snippet}`
        : `关于脉络文档「${title}」（${roleLabel}）：\n\n${snippet}`;
      onAskHere(intro, title);
    },
    [activeDoc.index.title, liveBody, onAskHere, roleLabel]
  );

  const fileActions = useMemo(
    () => (
      <>
        <button
          type="button"
          className="vl-menu-item"
          role="menuitem"
          onClick={onToggleLensDrawer}
        >
          <Bookmark size={14} />
          <span>
            {showLensDrawer ? `收起${lensLabel}` : `${lensLabel}（${activeDoc.semantics.sectionAnchors.length}）`}
          </span>
        </button>
        <button
          type="button"
          className="vl-menu-item"
          role="menuitem"
          onClick={() => {
            setTitleInput(activeDoc.index.title);
            setRenamingTitle(true);
          }}
        >
          <PencilLine size={14} />
          <span>重命名文档标题</span>
        </button>
        <button
          type="button"
          className="vl-menu-item vl-menu-item-danger"
          role="menuitem"
          disabled={busy}
          onClick={() => onDocDeleteConfirmOpenChange(true)}
        >
          <Trash2 size={14} />
          <span>删除脉络文档</span>
        </button>
      </>
    ),
    [
      activeDoc.index.title,
      activeDoc.semantics.sectionAnchors.length,
      busy,
      lensLabel,
      onDocDeleteConfirmOpenChange,
      onToggleLensDrawer,
      showLensDrawer,
    ]
  );

  const presets = rewriteMode === "full" ? FULL_REWRITE_PRESETS : SELECTION_REWRITE_PRESETS;

  const relatedLinks = useMemo(() => {
    const id = activeDoc.index.docId;
    const byId = new Map(allDocs.map((d) => [d.docId, d]));
    return docLinks
      .filter((l) => l.sourceDocId === id || l.targetDocId === id)
      .map((l) => {
        const outgoing = l.sourceDocId === id;
        const otherId = outgoing ? l.targetDocId : l.sourceDocId;
        const other = byId.get(otherId);
        return { link: l, outgoing, otherId, otherTitle: other?.title ?? otherId };
      });
  }, [activeDoc.index.docId, allDocs, docLinks]);

  const headerBanner = (
    <>
      {onUpdateDocMeta && (
        <LoomDocMetaBar
          doc={activeDoc}
          busy={busy}
          onUpdateMeta={onUpdateDocMeta}
          relatedLinks={relatedLinks}
          onOpenLinkedDoc={onOpenLinkedDoc}
          onRemoveDocLink={onRemoveDocLink}
        />
      )}
      {renamingTitle && (
        <form className="vl-loom-doc-banner vl-loom-rename-bar" onSubmit={(e) => void handleSaveTitle(e)}>
          <span className="vl-loom-banner-label">重命名标题</span>
          <input
            type="text"
            className="lv2-input"
            value={titleInput}
            onChange={(e) => setTitleInput(e.target.value)}
            onBlur={() => {
              if (!renameBusy) {
                void handleSaveTitle({ preventDefault() {} } as React.FormEvent);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setTitleInput(activeDoc.index.title);
                setRenamingTitle(false);
              }
            }}
            placeholder="输入新的文档标题（回车或失焦自动保存）…"
            autoFocus
          />
        </form>
      )}

      {rewriteBarOpen && (
        <div className="vl-loom-doc-banner vl-loom-ai-bar" role="region" aria-label="AI 整理与改写">
          <div className="vl-loom-ai-bar-head">
            <div className="vl-loom-ai-mode-switch" role="tablist" aria-label="改写范围">
              <button
                type="button"
                role="tab"
                aria-selected={rewriteMode === "full"}
                className={`vl-loom-ai-tab${rewriteMode === "full" ? " is-active" : ""}`}
                onClick={() => setRewriteMode("full")}
              >
                <Wand2 size={12} />
                <span>整篇重写 / 整理</span>
              </button>
              {rewriteSelectedText && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={rewriteMode === "selection"}
                  className={`vl-loom-ai-tab${rewriteMode === "selection" ? " is-active" : ""}`}
                  onClick={() => setRewriteMode("selection")}
                >
                  <Sparkles size={12} />
                  <span>局部改写（已选 {rewriteSelectedText.length} 字）</span>
                </button>
              )}
            </div>

            <div className="vl-loom-ai-presets">
              {presets.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="vl-loom-ai-preset"
                  disabled={rewriteBusy}
                  onClick={() =>
                    void executeAiRewrite({
                      mode: rewriteMode,
                      selectedText: rewriteMode === "selection" ? rewriteSelectedText : undefined,
                      selectionStart: rewriteMode === "selection" ? selectionStart : undefined,
                      instruction: preset.instruction,
                    })
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="icon-btn-sm"
              title="关闭 AI 整理栏"
              aria-label="关闭 AI 整理栏"
              onClick={() => setRewriteBarOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          {rewriteMode === "selection" && rewriteSelectedText && (
            <div className="vl-loom-ai-selection-preview" title={rewriteSelectedText}>
              选中片段：{rewriteSelectedText.slice(0, 120)}
              {rewriteSelectedText.length > 120 ? "…" : ""}
            </div>
          )}

          <form
            className="vl-loom-ai-form"
            onSubmit={(e) => {
              e.preventDefault();
              void executeAiRewrite({
                mode: rewriteMode,
                selectedText: rewriteMode === "selection" ? rewriteSelectedText : undefined,
                selectionStart: rewriteMode === "selection" ? selectionStart : undefined,
                instruction: rewriteInstruction,
              });
            }}
          >
            <input
              ref={rewriteInputRef}
              type="text"
              className="lv2-input vl-loom-ai-input"
              value={rewriteInstruction}
              onChange={(e) => setRewriteInstruction(e.target.value)}
              disabled={rewriteBusy}
              placeholder={
                rewriteMode === "full"
                  ? "输入整理要求（可选，留空按默认结构化整理），例如：按时间线重排、合并重复条目…"
                  : "输入对选中片段的改写要求，例如：改得更口语、压缩成一句话、补充风险提示…"
              }
            />
            <button type="submit" className="lv2-btn sm primary" disabled={rewriteBusy}>
              {rewriteBusy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              <span>{rewriteBusy ? "生成修订中…" : rewriteMode === "full" ? "开始整理" : "开始改写"}</span>
            </button>
          </form>

          {rewriteError && (
            <div className="lv2-callout danger" role="alert">
              <AlertTriangle size={14} />
              <div className="lv2-callout-body">{rewriteError}</div>
            </div>
          )}
        </div>
      )}

      {!rewriteBarOpen && rewriteError && (
        <div className="vl-loom-doc-banner">
          <div className="lv2-callout danger" role="alert">
            <AlertTriangle size={14} />
            <div className="lv2-callout-body">{rewriteError}</div>
            <button type="button" className="lv2-btn sm subtle" onClick={() => setRewriteError(null)}>
              关闭
            </button>
          </div>
        </div>
      )}

      {docDeleteConfirmOpen && (
        <div className="vl-loom-doc-banner">
          <div className="lv2-inline-confirm">
            <span>
              确定删除「{activeDoc.index.title}」吗？引用该文档的推演会标为来源缺失，依赖它的待授权草稿将自动失效。
            </span>
            <div className="lv2-action-group">
              <button type="button" className="lv2-btn sm" onClick={() => onDocDeleteConfirmOpenChange(false)}>
                取消
              </button>
              <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={onDeletePureDoc}>
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}

      {showLensDrawer && (
        <div className="vl-loom-doc-banner vl-loom-lens-drawer" aria-label={lensLabel}>
          <div className="vl-loom-lens-head">
            <div className="vl-loom-lens-title">
              <Bookmark size={14} />
              <strong>{lensLabel}</strong>
              <span className="vl-loom-lens-hint">
                手工修订段落享 {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次证据冲突软保护
              </span>
            </div>
            <button
              type="button"
              className="icon-btn-sm"
              title="收起摘要与段落锚点"
              aria-label="收起摘要与段落锚点"
              onClick={onToggleLensDrawer}
            >
              <X size={14} />
            </button>
          </div>

          <div className="lv2-drawer-panel">
            <div className="lv2-thought-block">
              <span className="lv2-thought-label">隐形语义摘要</span>
              <div className="lv2-thought-text">
                {activeDoc.semantics.semanticSummary || "（暂无语义摘要）"}
              </div>
              {activeDoc.semantics.openQuestions.length > 0 && (
                <div className="lv2-chip-row" style={{ marginTop: 4 }}>
                  {activeDoc.semantics.openQuestions.map((q, i) => (
                    <span key={i} className="lv2-badge tone-warn">
                      待解问题：{q}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div>
              <strong style={{ fontSize: 12.5 }}>
                段落级锚点（{activeDoc.semantics.sectionAnchors.length} 个）
              </strong>
              <table className="lv2-mini-table" style={{ marginTop: 6 }}>
                <thead>
                  <tr>
                    <th>段落标题</th>
                    <th>摘要</th>
                    <th>人工软保护状态</th>
                  </tr>
                </thead>
                <tbody>
                  {activeDoc.semantics.sectionAnchors.map((anc) => {
                    const hi = highlightedAnchorId === anc.anchorId;
                    return (
                      <tr
                        key={anc.anchorId}
                        style={hi ? { background: "var(--vl-accent-blue-soft)" } : undefined}
                      >
                        <td style={{ fontWeight: 500, whiteSpace: "nowrap" }}>{anc.sectionHeading}</td>
                        <td>{anc.excerpt}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {anc.humanEditedAt ? (
                            <span className={`lv2-badge ${anc.conflictHitCount > 0 ? "tone-warn" : "tone-blue"}`}>
                              已修订 · 冲突 {anc.conflictHitCount}/{LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD}
                            </span>
                          ) : (
                            <span style={{ color: "var(--vl-muted)" }}>AI 维护</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {activeDoc.semantics.claims.length > 0 && (
              <div>
                <strong style={{ fontSize: 12.5 }}>
                  关键事实断言（{activeDoc.semantics.claims.length} 条）
                </strong>
                <table className="lv2-mini-table" style={{ marginTop: 6 }}>
                  <thead>
                    <tr>
                      <th>主题槽位</th>
                      <th>陈述</th>
                      <th>来源层级</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeDoc.semantics.claims.map((c) => (
                      <tr key={c.claimId}>
                        <td style={{ fontFamily: "var(--mono)", fontSize: 11.5 }}>{c.slotKey}</td>
                        <td>{c.statement}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <span className="lv2-badge">
                            {c.authority === "owner"
                              ? "本人"
                              : c.authority === "stakeholder"
                                ? "相关方"
                                : c.authority === "system"
                                  ? "系统"
                                  : "推断"}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {relatedLinks.length > 0 && (
              <div>
                <strong style={{ fontSize: 12.5 }}>
                  文档线索关联（{relatedLinks.length} 条）
                </strong>
                <div className="lv2-chip-row" style={{ marginTop: 6 }}>
                  {relatedLinks.map(({ link, outgoing, otherId, otherTitle }) => (
                    <button
                      key={link.linkId}
                      type="button"
                      className="lv2-btn sm subtle"
                      onClick={() => onOpenLinkedDoc?.(otherId)}
                    >
                      <span style={{ color: "var(--vl-muted)" }}>
                        {outgoing ? `${link.label} →` : `← ${link.label}`}
                      </span>
                      <strong>{otherTitle}</strong>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="lv2-preview-table">
              <span className="lv2-preview-key">关联实体键</span>
              <span className="lv2-preview-val">{activeDoc.index.entityKeys.join("、") || "—"}</span>
              <span className="lv2-preview-key">标签</span>
              <span className="lv2-preview-val">{activeDoc.index.tags.join("、") || "—"}</span>
              <span className="lv2-preview-key">事实时间</span>
              <span className="lv2-preview-val">{formatDate(activeDoc.index.eventAt)}</span>
              <span className="lv2-preview-key">可见范围 / 敏感度</span>
              <span className="lv2-preview-val">
                {activeDoc.semantics.audienceScope} / {activeDoc.semantics.sensitivity}
              </span>
              <span className="lv2-preview-key">正文校验哈希</span>
              <span className="lv2-preview-val" style={{ fontFamily: "var(--mono)", fontSize: 11.5 }}>
                {activeDoc.index.bodyHash.slice(0, 16)}
              </span>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return (
    <div className="space-page space-editor-page vl-loom-doc-editor-stage">
      <MarkdownEditor
        value={activeDoc.body}
        documentTitle={activeDoc.index.title}
        documentBadge={roleLabel}
        documentFilePath={docFileKey}
        projectRoot={projectPath || undefined}
        isMarkdown
        initialMode="preview"
        autoSaveScope="loom"
        onBack={onBack}
        backLabel={backLabel}
        placeholder="编辑脉络 Markdown 内容…"
        fileActions={fileActions}
        headerBanner={headerBanner}
        onSave={handleSaveBody}
        onContentChange={setLiveBody}
        onAskAiForSelection={handleAskAiForSelection}
        onAskHere={onAskHere ? handleAskHere : undefined}
        onRewriteDocument={() => {
          setRewriteMode("full");
          setRewriteError(null);
          setRewriteBarOpen((open) => (rewriteMode === "full" ? !open : true));
        }}
        rewriteDocumentLabel="AI 整理"
        rewriteDocumentActive={rewriteBarOpen}
        aiDrafts={aiDrafts}
        inlineAiStatus={inlineAiStatus}
        onAcceptAiDraft={handleAcceptAiDraft}
        onRejectAiDraft={handleRejectAiDraft}
        onRefineAiDraft={handleRefineAiDraft}
      />
    </div>
  );
}
