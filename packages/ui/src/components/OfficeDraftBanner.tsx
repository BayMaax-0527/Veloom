import type { CanvasDraftRecord } from "@veloom/shared";
import { Check, FileDiff } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./OfficeDraftBanner.module.css";
import { publishWorkbenchFocus } from "./WorkbenchFocusEvents.js";

export interface OfficeDraftBannerProps {
  projectRoot: string;
  drafts: readonly CanvasDraftRecord[];
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
}

/**
 * Thin top review banner mounted above Office previews (.xlsx / .docx / .pptx) when pending
 * AI office drafts exist. Points directly to the unified code-style Red/Green Diff in Right Workbench.
 */
export function OfficeDraftBanner({
  projectRoot,
  drafts,
  onApplyDraft,
  onRejectDraft,
}: OfficeDraftBannerProps) {
  const { t } = useT();
  const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
  const officeDrafts = drafts.filter((d) => d.status === "pending" && d.kind === "office");
  if (officeDrafts.length === 0) return null;

  const primary = officeDrafts[0]!;
  const totalChanges = officeDrafts.reduce(
    (sum, d) => sum + (d.officeMeta?.totalChanges ?? d.officeMeta?.diffRows.length ?? 1),
    0
  );

  return (
    <div className={styles.banner} role="status" data-testid="office-draft-banner">
      <div className={styles.summary}>
        <FileDiff size={14} className={styles.summaryIcon} aria-hidden="true" />
        <span className={styles.summaryText}>
          {t("dr.draft.officeBannerSummary", { count: totalChanges })}
        </span>
      </div>
      <div className={styles.actions}>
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
