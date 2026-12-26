import { Compass, HelpCircle, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import styles from "./ComposerWorkflowControls.module.css";

export interface PlanModeChipProps {
  active: boolean;
  onExit: () => void;
}

export function PlanModeChip({ active, onExit }: PlanModeChipProps) {
  const { t } = useT();
  if (!active) return null;

  return (
    <span className={styles.planChip} role="status">
      <Compass size={13} aria-hidden="true" />
      <span>{t("aw.plan.modeChip")}</span>
      <button
        type="button"
        className={styles.planChipExit}
        title={t("aw.plan.modeExitAria")}
        aria-label={t("aw.plan.modeExitAria")}
        onClick={onExit}
      >
        <X size={11} />
      </button>
    </span>
  );
}

export interface MinimizedQuestionPillProps {
  visible: boolean;
  onReopen: () => void;
}

export function MinimizedQuestionPill({ visible, onReopen }: MinimizedQuestionPillProps) {
  const { t } = useT();
  if (!visible) return null;

  return (
    <button
      type="button"
      className={styles.questionPill}
      title={t("aw.question.reopenAria")}
      aria-label={t("aw.question.reopenAria")}
      onClick={onReopen}
    >
      <HelpCircle size={13} aria-hidden="true" />
      <span>{t("aw.question.reopenChip")}</span>
    </button>
  );
}
