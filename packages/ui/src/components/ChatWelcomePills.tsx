import { AlertCircle, CalendarClock, FileText, Sparkles } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { WelcomeQuickPill } from "./ChatWelcomeModel.js";
import styles from "./ChatWelcomePills.module.css";
import { LoomiNavIcon } from "./LoomiNavIcon.js";

export interface ChatWelcomePillsProps {
  pills: readonly WelcomeQuickPill[];
  onSelect: (pill: WelcomeQuickPill) => void;
}

function PillIcon({ pill }: { pill: WelcomeQuickPill }) {
  if (pill.kind === "schedule_run") {
    return pill.tone === "danger" ? (
      <AlertCircle size={13.5} strokeWidth={1.85} />
    ) : (
      <CalendarClock size={13.5} strokeWidth={1.8} />
    );
  }
  if (pill.kind === "loomi_pending") {
    return <LoomiNavIcon size={13.5} strokeWidth={1.8} />;
  }
  if (pill.kind === "template") {
    return <FileText size={13.5} strokeWidth={1.75} />;
  }
  return <Sparkles size={13.5} strokeWidth={1.75} />;
}

export function ChatWelcomePills({ pills, onSelect }: ChatWelcomePillsProps) {
  const { t } = useT();
  if (pills.length === 0) return null;

  return (
    <div className={styles.strip} role="region" aria-label={t("cc.hero.pillsAria")}>
      {pills.map((pill) => {
        const toneClass =
          pill.tone === "danger" ? styles.pillDanger : pill.tone === "accent" ? styles.pillAccent : "";
        return (
          <button
            key={pill.id}
            type="button"
            className={[styles.pill, toneClass].filter(Boolean).join(" ")}
            title={pill.tooltip}
            onClick={() => onSelect(pill)}
          >
            <span className={styles.icon} aria-hidden="true">
              <PillIcon pill={pill} />
            </span>
            <span className={styles.label}>{pill.label}</span>
          </button>
        );
      })}
    </div>
  );
}
