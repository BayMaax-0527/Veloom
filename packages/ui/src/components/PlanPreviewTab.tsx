import type { PlanReviewStatus } from "@veloom/shared";
import { Check, ClipboardList, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, Button } from "../primitives/Index.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./PlanPreviewTab.module.css";

export interface PlanPreviewTabProps {
  reviewId: string;
  sessionId: string;
  title?: string;
  summary?: string;
  planMarkdown: string;
  status: PlanReviewStatus;
  active: boolean;
  projectRoot?: string | null;
  onApprove?: (sessionId: string, reviewId: string) => Promise<void> | void;
  onClose: () => void;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function PlanPreviewTab({
  reviewId,
  sessionId,
  title,
  summary,
  planMarkdown,
  status,
  active,
  projectRoot,
  onApprove,
  onClose,
  onOpenLocalFile,
  onOpenWebUrl,
}: PlanPreviewTabProps) {
  const { t } = useT();
  const [approving, setApproving] = useState(false);

  const isPending = status === "pending";
  const badgeTone = isPending ? "accent" : status === "approved" ? "success" : "neutral";
  const badgeLabel = isPending
    ? t("aw.plan.statusPending")
    : status === "approved"
      ? t("aw.plan.statusApproved")
      : t("aw.plan.statusDismissed");

  const handleApproveClick = async () => {
    if (!onApprove || !isPending || approving) return;
    setApproving(true);
    try {
      await onApprove(sessionId, reviewId);
    } finally {
      setApproving(false);
    }
  };

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("aw.plan.tabAria")}
    >
      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <span className={styles.headerIcon} aria-hidden="true">
            <ClipboardList size={15} />
          </span>
          <span className={styles.headerTitle}>{title || t("aw.plan.tabTitle")}</span>
          <Badge tone={badgeTone} size="sm">
            {badgeLabel}
          </Badge>
        </div>

        <div className={styles.headerActions}>
          {isPending && onApprove && (
            <Button variant="primary" size="sm" loading={approving} onClick={() => void handleApproveClick()}>
              <Check size={13} aria-hidden="true" />
              <span>{t("aw.plan.approveBtn")}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            title={t("aw.plan.closeTabAria")}
            aria-label={t("aw.plan.closeTabAria")}
            onClick={onClose}
          >
            <X size={14} />
          </Button>
        </div>
      </header>

      <div className={styles.scrollStage}>
        <div className={styles.paper}>
          {summary?.trim() && <div className={styles.summaryBanner}>{summary.trim()}</div>}
          {planMarkdown.trim() ? (
            <MarkdownView
              content={planMarkdown}
              projectRoot={projectRoot ?? undefined}
              onOpenLocalFile={onOpenLocalFile}
              onOpenWebUrl={onOpenWebUrl}
            />
          ) : (
            <p className={styles.emptyText}>{t("aw.plan.emptyMarkdown")}</p>
          )}
        </div>
      </div>
    </section>
  );
}
