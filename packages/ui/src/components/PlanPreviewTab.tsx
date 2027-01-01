import type { PlanReviewStatus, SearchLocation } from "@veloom/shared";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
  onClose?: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function PlanPreviewTab({
  reviewId,
  sessionId,
  planMarkdown,
  status,
  active,
  projectRoot,
  onApprove,
  onOpenLocalFile,
  onOpenWebUrl,
}: PlanPreviewTabProps) {
  const { t } = useT();
  const [approving, setApproving] = useState(false);
  const approvingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isPending = status === "pending";
  const badgeTone = isPending ? "accent" : status === "approved" ? "success" : "neutral";
  const badgeLabel = isPending
    ? t("aw.plan.statusPending")
    : status === "approved"
      ? t("aw.plan.statusApproved")
      : t("aw.plan.statusDismissed");

  async function handleApprove() {
    if (!onApprove || approvingRef.current || !isPending) return;
    approvingRef.current = true;
    setApproving(true);
    try {
      await onApprove(sessionId, reviewId);
    } finally {
      approvingRef.current = false;
      if (mountedRef.current) setApproving(false);
    }
  }

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("aw.plan.tabAria")}
    >
      <div className={`rp-subtoolbar ${styles.subtoolbar}`}>
        <Badge tone={badgeTone} size="sm" dot={isPending}>
          {badgeLabel}
        </Badge>
        {isPending && onApprove && (
          <Button
            variant="primary"
            size="sm"
            loading={approving}
            disabled={approving}
            onClick={() => void handleApprove()}
          >
            <Check size={13} aria-hidden="true" />
            <span>{t("aw.plan.approveBtn")}</span>
          </Button>
        )}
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
