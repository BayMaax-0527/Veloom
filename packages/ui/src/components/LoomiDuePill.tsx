import { Clock3, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { Popover } from "../primitives/Popover.js";
import { DuePresetButtons } from "./RightAgentWorkEditors.js";
import styles from "./LoomiCards.module.css";

interface LoomiDuePillProps {
  dueLabel?: string;
  hasDue: boolean;
  disabled?: boolean;
  onSelect: (at: number) => void;
  onClear?: () => void;
  className?: string;
}

export function LoomiDuePill({
  dueLabel,
  hasDue,
  disabled,
  onSelect,
  onClear,
  className,
}: LoomiDuePillProps) {
  const { t } = useT();
  const triggerLabel = hasDue && dueLabel ? t("lc.due.adjustAria", { dueLabel }) : t("lc.due.setAria");
  return (
    <Popover
      align="start"
      ariaLabel={t("lc.due.popoverAria")}
      panelClassName={styles.duePanel}
      trigger={({ toggle, open: _, ...props }) => (
        <button
          type="button"
          {...props}
          disabled={disabled}
          aria-label={triggerLabel}
          className={[styles.duePill, !hasDue ? styles.duePillEmpty : "", className ?? ""]
            .filter(Boolean)
            .join(" ")}
          onClick={toggle}
        >
          <Clock3 size={12} />
          <span>{hasDue && dueLabel ? dueLabel : t("lc.due.addLabel")}</span>
        </button>
      )}
    >
      {({ close }) => (
        <>
          <DuePresetButtons
            disabled={disabled}
            onSelect={(at) => {
              onSelect(at);
              close();
            }}
          />
          {hasDue && onClear && (
            <>
              <div className={styles.dueSep} />
              <button
                type="button"
                className={styles.dueClearBtn}
                disabled={disabled}
                onClick={() => {
                  onClear();
                  close();
                }}
              >
                <X size={12} />
                <span>{t("lc.due.clear")}</span>
              </button>
            </>
          )}
        </>
      )}
    </Popover>
  );
}
