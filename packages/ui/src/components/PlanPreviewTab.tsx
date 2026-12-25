import type { PlanReviewStatus, SearchLocation } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { Badge } from "../primitives/Index.js";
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
  onClose?: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function PlanPreviewTab({
  planMarkdown,
  status,
  active,
  projectRoot,
  onOpenLocalFile,
  onOpenWebUrl,
}: PlanPreviewTabProps) {
  const { t } = useT();

  const isPending = status === "pending";
  const badgeTone = isPending ? "accent" : status === "approved" ? "success" : "neutral";
  const badgeLabel = isPending
    ? t("aw.plan.statusPending")
    : status === "approved"
      ? t("aw.plan.statusApproved")
      : t("aw.plan.statusDismissed");

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("aw.plan.tabAria")}
    >
      <div className={`rp-subtoolbar ${styles.subtoolbar}`}>
        <Badge tone={badgeTone} size="sm" dot={isPending}>
          {badgeLabel}
        </Badge>
      </div>

      <div className={styles.scrollStage}>
        <div className={styles.paper}>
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
