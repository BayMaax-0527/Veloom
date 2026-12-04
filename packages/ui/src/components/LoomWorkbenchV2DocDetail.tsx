import React from "react";
import { ChevronDown, ChevronUp, Eye, Pencil, Save, Sparkles, Trash2 } from "lucide-react";
import type { LoomDocFullRecord } from "../../../shared/src/Types.js";
import { LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD } from "../../../shared/src/Types.js";
import { MarkdownView } from "./MarkdownView.js";

function stripLeadingDuplicateHeading(body: string, title: string): string {
  const normalizedTitle = title.trim();
  if (!normalizedTitle) return body;
  const lines = body.replace(/^\uFEFF/, "").split(/\r?\n/);
  let firstIdx = 0;
  while (firstIdx < lines.length && lines[firstIdx].trim() === "") firstIdx++;
  const firstLine = lines[firstIdx]?.trim() ?? "";
  const headingMatch = firstLine.match(/^#\s+(.+?)\s*#*$/);
  if (headingMatch && headingMatch[1].trim() === normalizedTitle) {
    return lines.slice(firstIdx + 1).join("\n").replace(/^\s+/, "");
  }
  return body;
}

export interface LoomWorkbenchV2DocDetailProps {
  activeDoc: LoomDocFullRecord;
  roleLabel: string;
  lensLabel: string;
  projectPath: string;
  highlightedAnchorId: string | null;
  busy: boolean;
  docViewMode: "preview" | "edit";
  onDocViewModeChange: (mode: "preview" | "edit") => void;
  docTitleBuf: string;
  onDocTitleChange: (value: string) => void;
  docBodyBuf: string;
  onDocBodyChange: (value: string) => void;
  docDirty: boolean;
  onCancelDocEdit: () => void;
  onSavePureDoc: () => void;
  showLensDrawer: boolean;
  onToggleLensDrawer: () => void;
  docDeleteConfirmOpen: boolean;
  onDocDeleteConfirmOpenChange: (open: boolean) => void;
  onDeletePureDoc: () => void;
  onAskHere?: (prompt: string, label?: string) => void;
  formatDate: (iso: string | null | undefined) => string;
}

export function LoomWorkbenchV2DocDetail({
  activeDoc,
  roleLabel,
  lensLabel,
  projectPath,
  highlightedAnchorId,
  busy,
  docViewMode,
  onDocViewModeChange,
  docTitleBuf,
  onDocTitleChange,
  docBodyBuf,
  onDocBodyChange,
  docDirty,
  onCancelDocEdit,
  onSavePureDoc,
  showLensDrawer,
  onToggleLensDrawer,
  docDeleteConfirmOpen,
  onDocDeleteConfirmOpenChange,
  onDeletePureDoc,
  onAskHere,
  formatDate,
}: LoomWorkbenchV2DocDetailProps) {
  return (
    <div className="lv2-scroll-body">
      <div className="lv2-center-column">
        <section className="lv2-card">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div className="lv2-chip-row" style={{ alignItems: "center" }}>
              <span className="lv2-badge tone-blue">{roleLabel}</span>
              <div className="lv2-segmented" role="group" aria-label="文档阅读或编辑模式" style={{ width: "auto" }}>
                <button
                  type="button"
                  aria-pressed={docViewMode === "preview"}
                  style={{ padding: "0 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                  onClick={() => onDocViewModeChange("preview")}
                >
                  <Eye size={12} />
                  阅读
                </button>
                <button
                  type="button"
                  aria-pressed={docViewMode === "edit"}
                  style={{ padding: "0 10px", display: "inline-flex", alignItems: "center", gap: 4 }}
                  onClick={() => onDocViewModeChange("edit")}
                >
                  <Pencil size={12} />
                  编辑
                </button>
              </div>
            </div>

            <div className="lv2-action-group">
              {onAskHere && (
                <button
                  type="button"
                  className="lv2-btn sm"
                  onClick={() => {
                    const title = docTitleBuf || activeDoc.index.title;
                    const excerpt = docBodyBuf.trim().slice(0, 1800);
                    onAskHere(
                      `关于脉络文档「${title}」（${roleLabel}）：\n\n${excerpt}`,
                      title
                    );
                  }}
                >
                  <Sparkles size={13} />
                  在此询问
                </button>
              )}
              <button
                type="button"
                className="lv2-btn sm"
                onClick={onToggleLensDrawer}
              >
                {showLensDrawer ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                {lensLabel}
              </button>
              <button
                type="button"
                className="lv2-btn sm danger"
                disabled={busy}
                onClick={() => onDocDeleteConfirmOpenChange(!docDeleteConfirmOpen)}
              >
                <Trash2 size={13} />
                删除文档
              </button>
              {docViewMode === "edit" && (
                <>
                  {docDirty && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      onClick={onCancelDocEdit}
                    >
                      取消
                    </button>
                  )}
                  <button
                    type="button"
                    className="lv2-btn sm primary"
                    disabled={busy || !docDirty}
                    onClick={onSavePureDoc}
                  >
                    <Save size={13} />
                    保存正文修订
                  </button>
                </>
              )}
            </div>
          </div>

          {docDeleteConfirmOpen && (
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
          )}

          {docViewMode === "preview" ? (
            <article className="lv2-doc-reader">
              <h1 className="lv2-doc-title">{docTitleBuf || activeDoc.index.title}</h1>
              <MarkdownView
                content={stripLeadingDuplicateHeading(docBodyBuf, docTitleBuf || activeDoc.index.title)}
                className="lv2-doc-markdown"
                projectRoot={projectPath}
              />
            </article>
          ) : (
            <>
              <input
                className="lv2-input"
                style={{ fontSize: 15, fontWeight: 600, height: 38 }}
                value={docTitleBuf}
                onChange={(e) => onDocTitleChange(e.target.value)}
              />

              <div className="lv2-callout">
                <div className="lv2-callout-body">
                  <span>
                    你手工修订后的段落将进入 {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次证据碰撞软保护：新证据冲突 ≤ {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次时保留你的原文并在推演中明示冲突，超过 {LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD} 次允许 AI 按最新事实更新。
                  </span>
                </div>
              </div>

              <textarea
                className="lv2-textarea mono"
                value={docBodyBuf}
                onChange={(e) => onDocBodyChange(e.target.value)}
              />
            </>
          )}

          {/* Default-collapsed Hidden Semantic & Index Layer Lens */}
          {showLensDrawer && (
            <div className="lv2-drawer-panel" aria-label={lensLabel}>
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
                  段落级锚点（{activeDoc.semantics.sectionAnchors.length} 个 — 在星图中动态投影为行星或彗星）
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
          )}
        </section>
      </div>
    </div>
  );
}
