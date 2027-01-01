import type { CanvasDraftRecord } from "@veloom/shared";
import { Check, FileDiff } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Select.js";
import styles from "./OfficeDraftBanner.module.css";
import { publishWorkbenchFocus } from "./WorkbenchFocusEvents.js";

export interface OfficeDraftBannerProps {
  projectRoot: string;
  drafts: readonly CanvasDraftRecord[];
  /** Include pending non-Office text drafts (used for .csv/.tsv Table mode so AI edits stay visible). */
  includeTextDrafts?: boolean;
  /** Optional action to switch into source editor view for reviewing text drafts inline. */
  onSwitchToSource?: () => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
}

/**
 * Thin top review banner mounted above Office previews (.xlsx / .docx / .pptx) when pending
 * AI office drafts exist (and optionally .csv/.tsv text drafts in Table mode). Points directly
 * to the unified code-style Red/Green Diff in Right Workbench.
 */
export function OfficeDraftBanner({
  projectRoot,
  drafts,
  includeTextDrafts = false,
  onSwitchToSource,
  onApplyDraft,
  onRejectDraft,
}: OfficeDraftBannerProps) {
  const { t } = useT();
  const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const officeDrafts = drafts.filter(
    (d) => d.status === "pending" && (d.kind === "office" || (includeTextDrafts && d.kind !== "mindmap"))
  );
  if (officeDrafts.length === 0) return null;

  const primary = officeDrafts.find((d) => d.draftId === selectedId) ?? officeDrafts[0]!;
  const changeCount = (draft: CanvasDraftRecord) =>
    draft.officeMeta?.totalChanges ?? draft.officeMeta?.diffRows.length ?? 1;

  return (
    <div className={styles.banner} role="status" data-testid="office-draft-banner">
      <div className={styles.summary}>
        <FileDiff size={14} className={styles.summaryIcon} aria-hidden="true" />
        {officeDrafts.length === 1 ? (
          <span className={styles.summaryText}>
            {t("dr.draft.officeBannerSummary", { count: changeCount(primary) })}
          </span>
        ) : (
          <Select
            size="sm"
            className={styles.draftPicker}
            value={primary.draftId}
            disabled={busy !== null}
            aria-label={t("dr.draft.viewDiff")}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {officeDrafts.map((draft, index) => (
              <option key={draft.draftId} value={draft.draftId}>
                {t("dr.draft.officeDraftOption", {
                  index: index + 1,
                  total: officeDrafts.length,
                  count: changeCount(draft),
                })}{" "}
                · {draft.rationale}
              </option>
            ))}
          </Select>
        )}
      </div>
      <div className={styles.actions}>
        {primary.kind !== "office" && onSwitchToSource && (
          <button
            type="button"
            className="vl-modal-pill-btn"
            disabled={busy !== null}
            data-testid="office-draft-switch-source"
            onClick={onSwitchToSource}
          >
            <span>{t("cm.doc.sourceEdit")}</span>
          </button>
        )}
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={busy !== null}
          data-testid="office-draft-view-diff"
          onClick={() =>
            publishWorkbenchFocus({
              projectRoot,
              view: "changes_drafts",
              draftId: primary.draftId,
              path: primary.filePath,
            })
          }
        >
          <span>{t("dr.draft.viewDiff")}</span>
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn is-primary"
          disabled={busy !== null}
          data-testid="office-draft-accept"
          onClick={() => {
            if (busy) return;
            setBusy("apply");
            void onApplyDraft(primary).finally(() => setBusy(null));
          }}
        >
          <Check size={12} />
          <span>{t("dr.draft.acceptAndWrite")}</span>
        </button>
        <button
          type="button"
          className="vl-modal-text-btn is-danger"
          disabled={busy !== null}
          data-testid="office-draft-reject"
          onClick={() => {
            if (busy) return;
            setBusy("reject");
            void onRejectDraft(primary.draftId).finally(() => setBusy(null));
          }}
        >
          {t("dr.git.rejectDraft")}
        </button>
      </div>
    </div>
  );
}
