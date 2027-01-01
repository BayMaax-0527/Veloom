import type {
  InterruptedSessionRecord,
  PlanReviewDecisionInput,
  PlanReviewRequest,
  UserQuestionRequest,
  UserQuestionSubmitInput,
} from "@veloom/shared";
import { AlertTriangle, Check, ClipboardList, Eye, MessageSquarePlus, Play } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Badge, Button, Card, CardBody, CardHeader } from "../primitives/Index.js";
import styles from "./ComposerInteractionTakeover.module.css";
import { QuestionComposerCard, type QuestionComposerCardProps } from "./QuestionComposerCard.js";

export { QuestionComposerCard, type QuestionComposerCardProps };

export type ComposerTakeoverKind = "none" | "question" | "plan_review";

/**
 * Single-slot precedence arbitration for Surface 2:
 * Active Permission/Approval > Pending Question > Pending Plan Review.
 * Never stacks two interactive cards simultaneously.
 */
export function resolveComposerTakeoverKind(input: {
  hasActivePermission: boolean;
  pendingQuestion: UserQuestionRequest | null;
  questionMinimized?: boolean;
  pendingPlanReview: PlanReviewRequest | null;
}): ComposerTakeoverKind {
  if (input.hasActivePermission) return "none";
  if (input.pendingQuestion) {
    return input.questionMinimized ? "none" : "question";
  }
  if (input.pendingPlanReview && input.pendingPlanReview.status === "pending") {
    return "plan_review";
  }
  return "none";
}

function derivePlanSummary(review: PlanReviewRequest): string {
  if (review.summary?.trim()) return review.summary.trim();
  const lines = review.planMarkdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .filter(Boolean);
  return lines.slice(0, 3).join("\n");
}

export interface PlanReviewComposerCardProps {
  review: PlanReviewRequest;
  onResolve: (decision: PlanReviewDecisionInput) => Promise<{ ok: boolean; error?: string } | void> | void;
  onPreviewPlan?: (review: PlanReviewRequest) => void;
  planPreviewActive?: boolean;
}

export function PlanReviewComposerCard({
  review,
  onResolve,
  onPreviewPlan,
  planPreviewActive = false,
}: PlanReviewComposerCardProps) {
  const { t } = useT();
  const [trackedReviewId, setTrackedReviewId] = useState(review.id);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submittingAction, setSubmittingAction] = useState<"approve" | "revise" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(review.id);
  activeIdRef.current = review.id;
  const submitting = submittingAction !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (trackedReviewId !== review.id) {
    submittingRef.current = false;
    setTrackedReviewId(review.id);
    setReviseOpen(false);
    setFeedback("");
    setError(null);
    setSubmittingAction(null);
  }

  const summaryText = derivePlanSummary(review);

  const dispatchDecision = async (decision: PlanReviewDecisionInput) => {
    if (submittingRef.current) return;
    const revId = review.id;
    submittingRef.current = true;
    setSubmittingAction(decision.action);
    setError(null);
    try {
      const res = await onResolve(decision);
      if (!mountedRef.current || activeIdRef.current !== revId) return;
      if (res && !res.ok) {
        setError(res.error || t("error.actionFailed"));
      }
    } catch (err) {
      if (!mountedRef.current || activeIdRef.current !== revId) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeIdRef.current === revId) {
        submittingRef.current = false;
        if (mountedRef.current) setSubmittingAction(null);
      }
    }
  };

  const handleSubmitRevise = () => {
    const trimmed = feedback.trim();
    if (!trimmed) {
      setError(t("aw.plan.reviseEmptyError"));
      return;
    }
    void dispatchDecision({
      reviewId: review.id,
      action: "revise",
      feedback: trimmed,
    });
  };

  const handleFeedbackKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setReviseOpen(false);
      setError(null);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      handleSubmitRevise();
    }
  };

  return (
    <Card
      tone="default"
      padding="md"
      elevated
      className={styles.takeoverCard}
      role="region"
      aria-label={t("aw.plan.reviewRegionAria")}
    >
      <CardHeader
        title={
          <span className={styles.headerTitleRow}>
            <span className={styles.accentIcon} aria-hidden="true">
              <ClipboardList size={15} />
            </span>
            <span>{t("aw.plan.reviewTitle")}</span>
            <Badge tone="accent" size="sm">
              {t("aw.plan.modeChip")}
            </Badge>
          </span>
        }
        trailing={
          onPreviewPlan && !planPreviewActive ? (
            <Button variant="secondary" size="sm" onClick={() => onPreviewPlan(review)}>
              <Eye size={13} aria-hidden="true" />
              <span>{t("aw.plan.previewBtn")}</span>
            </Button>
          ) : undefined
        }
      />

      <CardBody>
        {summaryText && <div className={styles.planSummaryBox}>{summaryText}</div>}

        {reviseOpen && (
          <textarea
            className={styles.textarea}
            rows={3}
            autoFocus
            disabled={submitting}
            aria-label={t("aw.plan.reviseBtn")}
            placeholder={t("aw.plan.revisePlaceholder")}
            value={feedback}
            onChange={(e) => {
              setFeedback(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={handleFeedbackKeyDown}
          />
        )}

        {error && (
          <div className={styles.errorText} role="alert">
            {error}
          </div>
        )}

        <div className={styles.footerRow}>
          <div className={styles.footerActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={submitting}
              loading={submittingAction === "dismiss"}
              onClick={() => void dispatchDecision({ reviewId: review.id, action: "dismiss" })}
            >
              {t("aw.plan.dismissBtn")}
            </Button>

            {reviseOpen ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={submitting}
                loading={submittingAction === "revise"}
                onClick={handleSubmitRevise}
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>{t("aw.plan.submitReviseBtn")}</span>
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={submitting}
                onClick={() => {
                  setReviseOpen(true);
                  setError(null);
                }}
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>{t("aw.plan.reviseBtn")}</span>
              </Button>
            )}

            <Button
              variant="primary"
              size="sm"
              disabled={submitting}
              loading={submittingAction === "approve"}
              onClick={() => void dispatchDecision({ reviewId: review.id, action: "approve" })}
            >
              <Check size={13} aria-hidden="true" />
              <span>{t("aw.plan.approveBtn")}</span>
            </Button>
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

export interface RecoveryBannerCardProps {
  record: InterruptedSessionRecord | null;
  secondaryCta?: boolean;
  onResume: (sessionId: string) => Promise<{ ok: boolean; error?: string } | void> | void;
  onDismiss: (sessionId: string) => Promise<{ ok: boolean } | void> | void;
}

export function RecoveryBannerCard({
  record,
  secondaryCta = false,
  onResume,
  onDismiss,
}: RecoveryBannerCardProps) {
  const { t } = useT();
  const [trackedSessionId, setTrackedSessionId] = useState<string | null>(record?.sessionId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const currentSessionId = record?.sessionId ?? null;
  const sessionIdRef = useRef<string | null>(currentSessionId);
  sessionIdRef.current = currentSessionId;

  if (trackedSessionId !== currentSessionId) {
    busyRef.current = false;
    setTrackedSessionId(currentSessionId);
    setBusy(false);
    setError(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!record) return null;

  const subtitle = !record.canAutoResume ? t("aw.recovery.autoResumeBlocked") : record.reason || undefined;

  return (
    <div className={styles.bannerWrap}>
      <Card
        tone="tinted"
        padding="sm"
        className={styles.recoveryCard}
        role="region"
        aria-label={t("aw.recovery.regionAria")}
      >
        <div className={styles.recoveryRow}>
          <div className={styles.recoveryCopy}>
            <span className={styles.warnIcon} aria-hidden="true">
              <AlertTriangle size={15} />
            </span>
            <div className={styles.recoveryTexts}>
              <div className={styles.recoveryTitle}>{t("aw.recovery.title")}</div>
              {subtitle && <div className={styles.recoverySub}>{subtitle}</div>}
              {error && (
                <div className={styles.errorText} role="alert">
                  {error}
                </div>
              )}
            </div>
          </div>
          <div className={styles.recoveryActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                if (busyRef.current) return;
                const sid = record.sessionId;
                busyRef.current = true;
                setBusy(true);
                setError(null);
                void Promise.resolve(onDismiss(sid))
                  .then((res) => {
                    if (mountedRef.current && sessionIdRef.current === sid && res && !res.ok) {
                      setError(t("error.actionFailed"));
                    }
                  })
                  .catch((err) => {
                    if (mountedRef.current && sessionIdRef.current === sid) {
                      setError(err instanceof Error ? err.message : t("error.actionFailed"));
                    }
                  })
                  .finally(() => {
                    if (sessionIdRef.current === sid) {
                      busyRef.current = false;
                      if (mountedRef.current) setBusy(false);
                    }
                  });
              }}
            >
              {t("aw.recovery.dismissBtn")}
            </Button>
            <Button
              variant={secondaryCta ? "secondary" : "primary"}
              size="sm"
              loading={busy}
              disabled={busy}
              onClick={() => {
                if (busyRef.current) return;
                const sid = record.sessionId;
                busyRef.current = true;
                setBusy(true);
                setError(null);
                void Promise.resolve(onResume(sid))
                  .then((res) => {
                    if (mountedRef.current && sessionIdRef.current === sid && res && !res.ok) {
                      setError(res.error || t("error.actionFailed"));
                    }
                  })
                  .catch((err) => {
                    if (mountedRef.current && sessionIdRef.current === sid) {
                      setError(err instanceof Error ? err.message : t("error.actionFailed"));
                    }
                  })
                  .finally(() => {
                    if (sessionIdRef.current === sid) {
                      busyRef.current = false;
                      if (mountedRef.current) setBusy(false);
                    }
                  });
              }}
            >
              <Play size={12} aria-hidden="true" />
              <span>{busy ? t("aw.recovery.resumingBtn") : t("aw.recovery.resumeBtn")}</span>
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

export interface ComposerInteractionTakeoverProps {
  hasActivePermission: boolean;
  pendingQuestion: UserQuestionRequest | null;
  questionMinimized?: boolean;
  pendingPlanReview: PlanReviewRequest | null;
  onAnswerQuestion: (
    input: UserQuestionSubmitInput
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  onMinimizeQuestion?: () => void;
  onResolvePlanReview: (
    decision: PlanReviewDecisionInput
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  onPreviewPlanReview?: (review: PlanReviewRequest) => void;
  planPreviewActive?: boolean;
  dockSlot?: React.ReactNode;
}

export function ComposerInteractionTakeover({
  hasActivePermission,
  pendingQuestion,
  questionMinimized = false,
  pendingPlanReview,
  onAnswerQuestion,
  onMinimizeQuestion,
  onResolvePlanReview,
  onPreviewPlanReview,
  planPreviewActive = false,
  dockSlot,
}: ComposerInteractionTakeoverProps) {
  const kind = resolveComposerTakeoverKind({
    hasActivePermission,
    pendingQuestion,
    questionMinimized,
    pendingPlanReview,
  });

  if (kind === "none") return null;

  return (
    <div className={styles.seatWrap}>
      <div className={styles.seatInner}>
        {dockSlot}
        {kind === "question" && pendingQuestion && (
          <QuestionComposerCard
            request={pendingQuestion}
            onAnswer={onAnswerQuestion}
            onMinimize={onMinimizeQuestion}
          />
        )}
        {kind === "plan_review" && pendingPlanReview && (
          <PlanReviewComposerCard
            review={pendingPlanReview}
            onResolve={onResolvePlanReview}
            onPreviewPlan={onPreviewPlanReview}
            planPreviewActive={planPreviewActive}
          />
        )}
      </div>
    </div>
  );
}
