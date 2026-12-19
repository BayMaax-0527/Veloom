import { Clock3, X } from "lucide-react";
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
  const triggerLabel = hasDue && dueLabel ? `调整截止时间，当前 ${dueLabel}` : "设置截止时间";
  return (
    <Popover
      align="start"
      ariaLabel="快捷设置截止时间"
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
          <span>{hasDue && dueLabel ? dueLabel : "+ 截止时间"}</span>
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
                <span>清除截止期</span>
              </button>
            </>
          )}
        </>
      )}
    </Popover>
  );
}
