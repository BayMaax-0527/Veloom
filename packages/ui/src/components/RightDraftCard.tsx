import type { CanvasDraftRecord, DocumentCompareWordSpan, OfficeDraftDiffRow } from "@veloom/shared";
import { isMarkdownExt } from "@veloom/shared/AttachmentTypes.js";
import { basenameWorkspacePath, relativeWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { Check, Columns2, ExternalLink, Rows2 } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { buildDiffRows } from "./RightChangesDiffHelpers.js";
import styles from "./RightDraftCard.module.css";

export type DraftDiffLayout = "unified" | "split";

export interface RightDraftCardProps {
  draft: CanvasDraftRecord;
  projectRoot: string | null;
  layout: DraftDiffLayout;
  focused?: boolean;
  /** True when a sibling draft targeting the same file is currently applying or rejecting. */
  fileBusy?: boolean;
  onToggleLayout: () => void;
  onOpenFile: (filePath: string) => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
}

function formatFriendlyPath(draft: CanvasDraftRecord, projectRoot: string | null): string {
  const rawPath = draft.filePath ?? "";
  if (rawPath && projectRoot) {
    const rel = relativeWorkspacePath(rawPath, projectRoot);
    if (rel !== null) return rel || basenameWorkspacePath(rawPath) || draft.targetId;
  }
  if (rawPath) return basenameWorkspacePath(rawPath) || draft.targetId;
  return draft.targetId;
}

function renderWordSpans(
  spans: readonly DocumentCompareWordSpan[] | undefined,
  side: "before" | "after",
  fallback: string
): React.ReactNode {
  if (!spans || spans.length === 0) return fallback;
  return spans.map((span, idx) => {
    if (side === "before" && span.kind === "added") return null;
    if (side === "after" && span.kind === "removed") return null;
    if (span.kind === "removed") {
      return (
        <del key={idx} className={styles.wordDel}>
          {span.value}
        </del>
      );
    }
    if (span.kind === "added") {
      return (
        <ins key={idx} className={styles.wordAdd}>
          {span.value}
        </ins>
      );
    }
    return <span key={idx}>{span.value}</span>;
  });
}

function OfficeDiffTable({ rows, layout }: { rows: readonly OfficeDraftDiffRow[]; layout: DraftDiffLayout }) {
  if (layout === "split") {
    return (
      <table className="vl-diff-table is-split" data-testid="draft-diff-table-split">
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td className={styles.anchorCol} title={row.anchor}>
                {row.anchor}
              </td>
              <td className={`vl-diff-code ${row.kind !== "added" ? "is-del" : ""}`}>
                {row.kind === "added" ? "" : renderWordSpans(row.wordDiff, "before", row.before)}
              </td>
              <td className={`vl-diff-code ${row.kind !== "removed" ? "is-add" : ""}`}>
                {row.kind === "removed" ? "" : renderWordSpans(row.wordDiff, "after", row.after)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <table className="vl-diff-table" data-testid="draft-diff-table-unified">
      <tbody>
        {rows.flatMap((row) => {
          const out: React.ReactNode[] = [];
          if (row.kind === "removed" || row.kind === "modified") {
            out.push(
              <tr key={`${row.id}:del`} className="vl-diff-row is-del">
                <td className={styles.anchorCol} title={row.anchor}>
                  {row.anchor}
                </td>
                <td className="vl-diff-sign">-</td>
                <td className="vl-diff-code">{renderWordSpans(row.wordDiff, "before", row.before)}</td>
              </tr>
            );
          }
          if (row.kind === "added" || row.kind === "modified") {
            out.push(
              <tr key={`${row.id}:add`} className="vl-diff-row is-add">
                <td className={styles.anchorCol} title={row.anchor}>
                  {row.kind === "added" ? row.anchor : ""}
                </td>
                <td className="vl-diff-sign">+</td>
                <td className="vl-diff-code">{renderWordSpans(row.wordDiff, "after", row.after)}</td>
              </tr>
            );
          }
          return out;
        })}
      </tbody>
    </table>
  );
}

export function RightDraftCard({
  draft,
  projectRoot,
  layout,
  focused = false,
  fileBusy = false,
  onToggleLayout,
  onOpenFile,
  onApplyDraft,
  onRejectDraft,
}: RightDraftCardProps) {
  const { t } = useT();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
  const isLocked = busy !== null || fileBusy;

  useEffect(() => {
    if (focused) {
      cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [focused]);

  const friendlyPath = formatFriendlyPath(draft, projectRoot);
  const isOffice = draft.kind === "office" && Boolean(draft.officeMeta);
  const isMindmap = draft.kind === "mindmap";
  const fileExt = draft.filePath?.includes(".")
    ? `.${draft.filePath.split(".").pop()?.toLowerCase() ?? ""}`
    : "";
  const isMarkdown = isMarkdownExt(fileExt);

  const textDiff = useMemo(() => {
    if (isOffice || isMindmap) return null;
    return buildDiffRows(draft.originalText || "", draft.replacement || "");
  }, [isOffice, isMindmap, draft.originalText, draft.replacement]);

  const textStats = useMemo(() => {
    if (!textDiff) return null;
    let added = 0;
    let removed = 0;
    for (const row of textDiff.unified) {
      if (row.kind === "add") added += 1;
      else if (row.kind === "del") removed += 1;
    }
    return { added, removed };
  }, [textDiff]);

  const kindLabel = isMindmap
    ? t("dr.git.mindmapDraft")
    : isOffice
      ? draft.officeMeta!.format === "xlsx"
        ? t("dr.draft.kindXlsx")
        : draft.officeMeta!.format === "docx"
          ? t("dr.draft.kindDocx")
          : t("dr.draft.kindPptx")
      : t("dr.git.aiDraft");

  const handleApply = async () => {
    if (isLocked) return;
    setBusy("apply");
    try {
      await onApplyDraft(draft);
    } finally {
      setBusy(null);
    }
  };

  const handleReject = async () => {
    if (isLocked) return;
    setBusy("reject");
    try {
      await onRejectDraft(draft.draftId);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      ref={cardRef}
      className={`${styles.draftCard}${focused ? ` ${styles.draftCardFocused}` : ""}`}
      data-testid="right-draft-card"
      data-draft-id={draft.draftId}
      data-draft-kind={draft.kind ?? "text"}
      data-focused={focused ? "true" : undefined}
    >
      <div className={styles.cardHeader}>
        <div className={styles.headerMeta}>
          <span className={styles.kindBadge}>{kindLabel}</span>
          <span className={styles.filePath} title={draft.filePath || draft.targetId}>
            {friendlyPath}
          </span>
        </div>
        {isOffice && draft.officeMeta ? (
          <span className={styles.statsGroup}>
            {draft.officeMeta.addedCount > 0 && (
              <span className={styles.statAdd}>+{draft.officeMeta.addedCount}</span>
            )}
            {draft.officeMeta.removedCount > 0 && (
              <span className={styles.statDel}>-{draft.officeMeta.removedCount}</span>
            )}
            {draft.officeMeta.modifiedCount > 0 && (
              <span className={styles.statMod}>~{draft.officeMeta.modifiedCount}</span>
            )}
          </span>
        ) : textStats ? (
          <span className={styles.statsGroup}>
            {textStats.added > 0 && <span className={styles.statAdd}>+{textStats.added}</span>}
            {textStats.removed > 0 && <span className={styles.statDel}>-{textStats.removed}</span>}
          </span>
        ) : null}
        {!isMindmap && (
          <button
            type="button"
            className={styles.layoutToggle}
            data-testid="draft-diff-layout-toggle"
            onClick={onToggleLayout}
            title={layout === "unified" ? t("dr.git.splitDiff") : t("dr.git.unifiedDiff")}
          >
            {layout === "unified" ? <Columns2 size={12} /> : <Rows2 size={12} />}
            <span>{layout === "unified" ? t("dr.git.splitDiff") : t("dr.git.unifiedDiff")}</span>
          </button>
        )}
      </div>

      {draft.rationale && <div className={styles.rationale}>{draft.rationale}</div>}

      {isOffice && draft.officeMeta ? (
        <>
          <div className={styles.diffViewport}>
            <OfficeDiffTable rows={draft.officeMeta.diffRows} layout={layout} />
          </div>
          {draft.officeMeta.invalidatedCaches && (
            <div className={styles.truncatedNote}>
              {t("dr.draft.formulaRecalc", { count: draft.officeMeta.invalidatedCaches })}
            </div>
          )}
          {draft.officeMeta.truncated && (
            <div className={styles.truncatedNote}>{t("dr.draft.truncatedNotice")}</div>
          )}
        </>
      ) : textDiff ? (
        <div className={styles.diffViewport}>
          {layout === "split" ? (
            <table className="vl-diff-table is-split" data-testid="draft-diff-table-split">
              <tbody>
                {textDiff.split.map((row, idx) => (
                  <tr key={idx}>
                    <td className={`vl-diff-ln ${row.left?.kind === "del" ? "is-del" : ""}`}>
                      {row.left?.line ?? ""}
                    </td>
                    <td className={`vl-diff-code ${row.left?.kind === "del" ? "is-del" : ""}`}>
                      {row.left?.text ?? ""}
                    </td>
                    <td className={`vl-diff-ln ${row.right?.kind === "add" ? "is-add" : ""}`}>
                      {row.right?.line ?? ""}
                    </td>
                    <td className={`vl-diff-code ${row.right?.kind === "add" ? "is-add" : ""}`}>
                      {row.right?.text ?? ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="vl-diff-table" data-testid="draft-diff-table-unified">
              <tbody>
                {textDiff.unified.map((row, idx) => (
                  <tr key={idx} className={`vl-diff-row is-${row.kind}`}>
                    <td className="vl-diff-ln">{row.oldLine ?? ""}</td>
                    <td className="vl-diff-ln">{row.newLine ?? ""}</td>
                    <td className="vl-diff-sign">
                      {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
                    </td>
                    <td className="vl-diff-code">{row.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : null}

      <div className={styles.cardFooter}>
        <button
          type="button"
          className="vl-modal-text-btn is-danger vl-rev-btn-reject"
          disabled={isLocked}
          onClick={() => void handleReject()}
        >
          {t("dr.git.rejectDraft")}
        </button>
        {!isMindmap && (
          <button
            type="button"
            className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
            disabled={isLocked}
            onClick={() => void handleApply()}
          >
            <Check size={12} />
            <span>{t("dr.draft.acceptAndWrite")}</span>
          </button>
        )}
        {draft.filePath && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            disabled={isLocked}
            onClick={() => onOpenFile(draft.filePath)}
          >
            <ExternalLink size={12} />
            <span>{isMarkdown || isMindmap ? t("dr.git.reviewInEditor") : t("dr.git.openSourceFile")}</span>
          </button>
        )}
      </div>
    </div>
  );
}
