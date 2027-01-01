import type { SessionGoalState, SessionGoalStatus, SessionGoalUpdatePatch } from "@veloom/shared";
import { AlertTriangle, Check, Pause, Pencil, Play, Target, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { Badge, type BadgeTone, Button } from "../primitives/Index.js";
import styles from "./GoalBar.module.css";

export interface GoalBarProps {
  goal: SessionGoalState | null;
  onUpdate?: (
    sessionId: string,
    patch: SessionGoalUpdatePatch
  ) => Promise<{ ok: boolean; error?: string } | void>;
  onPause: (sessionId: string) => Promise<{ ok: boolean; error?: string } | void>;
  onResume: (sessionId: string) => Promise<{ ok: boolean; error?: string } | void>;
  onClear: (sessionId: string) => Promise<{ ok: boolean; cleared?: boolean; error?: string } | void>;
}

function goalStatusTone(status: SessionGoalStatus): BadgeTone {
  switch (status) {
    case "active":
      return "accent";
    case "complete":
      return "success";
    case "blocked":
      return "danger";
    default:
      return "neutral";
  }
}

function goalDotClass(goal: SessionGoalState): string {
  if (goal.status === "complete") return styles.dotComplete;
  if (goal.status === "blocked") return styles.dotBlocked;
  if (goal.status === "paused") return styles.dotPaused;
  if (goal.activation === "disarmed") return styles.dotDisarmed;
  return styles.dotActive;
}

/**
 * Sleek 1-line docked continuous goal bar plugged into ComposerDockStrip's goalSlot.
 * STRICTLY returns null when no goal is attached to the active session (zero idle chrome).
 */
export function GoalBar({ goal, onUpdate, onPause, onResume, onClear }: GoalBarProps) {
  const { t } = useT();
  const [editState, setEditState] = useState<{ goalKey: string; draft: string } | null>(null);
  const [busyAction, setBusyAction] = useState<"save" | "pause" | "resume" | "clear" | null>(null);
  const [errorState, setErrorState] = useState<{ goalKey: string; message: string } | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // In Loomi the resume request also carries the eventual answer, which can
  // arrive much later than the active event. Stop guarding the old click once
  // the goal is running so the next pause or clear is immediately effective.
  useEffect(() => {
    if (busyAction === "resume" && goal?.activation === "armed") setBusyAction(null);
  }, [busyAction, goal?.activation]);

  const currentGoalKey = goal ? `${goal.sessionId}:${goal.id}` : "";
  const editing = Boolean(goal && editState && editState.goalKey === currentGoalKey);
  const draft = editing ? (editState?.draft ?? "") : "";
  const errorMsg = goal && errorState && errorState.goalKey === currentGoalKey ? errorState.message : null;

  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [editing]);

  if (!goal) return null;

  const isDisarmed = goal.activation === "disarmed" && goal.status === "active";
  const canPause =
    (goal.status === "active" && goal.activation === "armed") ||
    (goal.status === "waiting_user" && Boolean(goal.replication));
  const showResume =
    goal.status !== "complete" && (isDisarmed || goal.status === "paused" || goal.status === "blocked");

  const statusLabel = (): string => {
    switch (goal.status) {
      case "active":
        return t("ac.goal.statusActive");
      case "waiting_user":
        return t("ac.goal.statusWaitingUser");
      case "paused":
        return t("ac.goal.statusPaused");
      case "blocked":
        return t("ac.goal.statusBlocked");
      case "complete":
        return t("ac.goal.statusComplete");
    }
  };

  const setError = (message: string | null) => {
    setErrorState(message ? { goalKey: currentGoalKey, message } : null);
  };

  const beginEdit = () => {
    setError(null);
    setEditState({ goalKey: currentGoalKey, draft: goal.objective });
  };

  const cancelEdit = () => {
    setEditState(null);
    setError(null);
  };

  const commitEdit = async () => {
    if (!onUpdate) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      cancelEdit();
      return;
    }
    if (trimmed === goal.objective) {
      cancelEdit();
      return;
    }
    if (busyAction) return;
    setBusyAction("save");
    setError(null);
    try {
      const res = await onUpdate(goal.sessionId, {
        expectedRevision: goal.revision,
        objective: trimmed,
      });
      if (!mountedRef.current) return;
      if (res && !res.ok) {
        setError(res.error || t("ac.goal.updateFailed"));
        return;
      }
      setEditState(null);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("ac.goal.updateFailed"));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commitEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    }
  };

  const handlePause = async () => {
    if (busyAction) return;
    setBusyAction("pause");
    setError(null);
    try {
      const res = await onPause(goal.sessionId);
      if (mountedRef.current && res && !res.ok && res.error) {
        setError(res.error);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("ac.goal.actionFailed"));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleResume = async () => {
    if (busyAction) return;
    setBusyAction("resume");
    setError(null);
    try {
      const res = await onResume(goal.sessionId);
      if (mountedRef.current && res && !res.ok && res.error) {
        setError(res.error);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("ac.goal.actionFailed"));
      }
    } finally {
      if (mountedRef.current) setBusyAction((busy) => (busy === "resume" ? null : busy));
    }
  };

  const handleClear = async () => {
    if (busyAction) return;
    setBusyAction("clear");
    setError(null);
    try {
      const result = await onClear(goal.sessionId);
      if (mountedRef.current && result && !result.ok) setError(result.error || t("ac.goal.actionFailed"));
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("ac.goal.actionFailed"));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const displayText = (goal.replication && goal.lastProgressSummary) || goal.objective;
  const objectiveTooltip = [
    goal.objective,
    goal.lastProgressSummary ? `— ${goal.lastProgressSummary}` : "",
    goal.blockedReason ? `(${goal.blockedReason})` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={[styles.barPanel, isDisarmed ? styles.barPanelDisarmed : ""].filter(Boolean).join(" ")}
      role="region"
      aria-label={t("ac.goal.regionAria")}
      data-goal-status={goal.status}
      data-goal-activation={goal.activation}
    >
      <div className={styles.barRow}>
        <span className={styles.leadGroup}>
          <span
            className={`${styles.statusDot} ${goalDotClass(goal)}`}
            title={statusLabel()}
            aria-hidden="true"
          />
          {!isDisarmed && <Target size={13} className={styles.leadIcon} aria-hidden="true" />}
          <Badge
            tone={isDisarmed ? "neutral" : goalStatusTone(goal.status)}
            size="sm"
            className={styles.roundBadge}
          >
            {t("ac.goal.roundBadge", { round: goal.roundCount, max: goal.maxRounds })}
          </Badge>
          {isDisarmed ? (
            <Badge tone="warn" size="sm" title={t("ac.goal.disarmedHint")}>
              <AlertTriangle size={10} aria-hidden="true" />
              <span>{t("ac.goal.disarmedBadge")}</span>
            </Badge>
          ) : goal.status !== "active" ? (
            <Badge tone={goalStatusTone(goal.status)} size="sm">
              {statusLabel()}
            </Badge>
          ) : null}
        </span>

        {!onUpdate ? (
          <span className={styles.objectiveText} title={objectiveTooltip}>
            {displayText}
          </span>
        ) : editing ? (
          <div className={styles.editGroup}>
            <input
              ref={inputRef}
              type="text"
              className={styles.editInput}
              aria-label={t("ac.goal.editInputAria")}
              placeholder={t("ac.goal.editPlaceholder")}
              value={draft}
              onChange={(e) => setEditState({ goalKey: currentGoalKey, draft: e.target.value })}
              onKeyDown={handleKeyDown}
              disabled={busyAction === "save"}
            />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              loading={busyAction === "save"}
              aria-label={t("ac.goal.saveEditAria")}
              title={t("ac.goal.saveEditAria")}
              onClick={() => void commitEdit()}
            >
              <Check size={12} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              disabled={busyAction === "save"}
              aria-label={t("ac.goal.cancelEditAria")}
              title={t("ac.goal.cancelEditAria")}
              onClick={cancelEdit}
            >
              <X size={12} />
            </Button>
          </div>
        ) : (
          <button
            type="button"
            className={styles.objectiveBtn}
            aria-label={t("ac.goal.editObjectiveAria")}
            title={objectiveTooltip}
            onClick={beginEdit}
          >
            <span className={styles.objectiveText}>{displayText}</span>
            <Pencil size={11} className={styles.editHintIcon} aria-hidden="true" />
          </button>
        )}

        <div className={styles.actions}>
          {showResume ? (
            <Button
              variant={isDisarmed ? "secondary" : "ghost"}
              size="sm"
              loading={busyAction === "resume"}
              aria-label={t("ac.goal.resumeAria")}
              title={isDisarmed ? t("ac.goal.disarmedHint") : t("ac.goal.resumeAria")}
              onClick={() => void handleResume()}
            >
              <Play size={11} aria-hidden="true" />
              <span>{t("ac.goal.resumeBtn")}</span>
            </Button>
          ) : canPause ? (
            <Button
              variant="ghost"
              size="sm"
              loading={busyAction === "pause"}
              aria-label={t("ac.goal.pauseAria")}
              title={t("ac.goal.pauseAria")}
              onClick={() => void handlePause()}
            >
              <Pause size={11} aria-hidden="true" />
              <span>{t("ac.goal.pauseBtn")}</span>
            </Button>
          ) : null}

          <Button
            variant="ghost"
            size="sm"
            iconOnly
            className={styles.clearBtn}
            loading={busyAction === "clear"}
            aria-label={t("ac.goal.clearAria")}
            title={t("ac.goal.clearAria")}
            onClick={() => void handleClear()}
          >
            <X size={12} />
          </Button>
        </div>
      </div>

      {errorMsg ? (
        <div className={styles.errorLine} role="alert">
          {errorMsg}
        </div>
      ) : null}
    </div>
  );
}
