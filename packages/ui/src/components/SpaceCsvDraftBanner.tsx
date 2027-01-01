import type { CanvasDraftRecord } from "@veloom/shared";
import { Check, FileDiff, FileText } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Select.js";
import styles from "./OfficeDraftBanner.module.css";
import { publishWorkbenchFocus } from "./WorkbenchFocusEvents.js";

export interface SpaceCsvDraftBannerProps {
  projectRoot: string;
  drafts: readonly CanvasDraftRecord[];
  onSwitchToSource: () => void;
  onAcceptDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
}

/**
 * Review banner rendered above CSV/TSV Table previews when pending non-office AI text drafts exist.
 */
export function SpaceCsvDraftBanner({
  projectRoot,
  drafts,
  onSwitchToSource,
  onAcceptDraft,
  onRejectDraft,
}: SpaceCsvDraftBannerProps) {
  const { t } = useT();
  const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const pendingDrafts = drafts.filter((d) => d.status === "pending" && d.kind !== "office");
  if (pendingDrafts.length === 0) return null;

  const primary = pendingDrafts.find((d) => d.draftId === selectedId) ?? pendingDrafts[0]!;

  return (
    <div className={styles.banner} role="status" data-testid="csv-draft-banner">
      <div className={styles.summary}>
        <FileDiff size={14} className={styles.summaryIcon} aria-hidden="true" />
        {pendingDrafts.length === 1 ? (
          <span className={styles.summaryText}>
            {t("dr.draft.officeBannerSummary", { count: pendingDrafts.length })}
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
            {pendingDrafts.map((draft, index) => (
              <option key={draft.draftId} value={draft.draftId}>
                {t("dr.draft.officeDraftOption", {
                  index: index + 1,
                  total: pendingDrafts.length,
                  count: 1,
                })}
                {draft.rationale ? ` · ${draft.rationale}` : ""}
              </option>
            ))}
          </Select>
        )}
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={busy !== null}
          data-testid="csv-draft-switch-source"
          onClick={onSwitchToSource}
        >
          <FileText size={12} />
          <span>{t("sf.stage.sourceEdit")}</span>
        </button>
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={busy !== null}
          data-testid="csv-draft-view-diff"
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
          data-testid="csv-draft-accept"
          onClick={() => {
            if (busy) return;
            setBusy("apply");
            void onAcceptDraft(primary).finally(() => setBusy(null));
          }}
        >
          <Check size={12} />
          <span>{t("dr.draft.acceptAndWrite")}</span>
        </button>
        <button
          type="button"
          className="vl-modal-text-btn is-danger"
          disabled={busy !== null}
          data-testid="csv-draft-reject"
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
