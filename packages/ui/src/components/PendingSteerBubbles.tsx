import type { TurnInboxItem, TurnSteerMode } from "@veloom/shared";
import { Paperclip, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import styles from "./PendingSteerBubbles.module.css";

export interface PendingSteerBubblesProps {
  items: readonly TurnInboxItem[];
  steerMode?: TurnSteerMode;
  onWithdraw: (itemId: string) => void;
}

export function PendingSteerBubbles({ items, steerMode = "inject", onWithdraw }: PendingSteerBubblesProps) {
  const { t } = useT();
  const steers = items.filter((item) => item.kind === "steer");
  if (steers.length === 0) return null;

  const statusText =
    steerMode === "interrupt_restart" ? t("aw.steer.pendingInterrupt") : t("aw.steer.pendingInject");

  return (
    <div className={styles.group} role="region" aria-label={t("aw.steer.regionAria")}>
      {steers.map((item) => (
        <div key={item.id} className={`msg-row user ${styles.row}`} data-pending-steer="true">
          {item.attachments && item.attachments.length > 0 && (
            <div className={styles.attachments}>
              {item.attachments.map((att) => (
                <span key={att.id} className={styles.attChip} title={att.path || att.name}>
                  <Paperclip size={11} aria-hidden="true" />
                  <span className={styles.attName}>{att.name}</span>
                </span>
              ))}
            </div>
          )}
          {item.text.trim() && <div className={`msg-bubble-user ${styles.bubble}`}>{item.text}</div>}
          <div className={styles.metaBar}>
            <span className={styles.statusPill} role="status">
              <span className={styles.pulseDot} aria-hidden="true" />
              <span>{statusText}</span>
            </span>
            <button
              type="button"
              className={styles.withdrawBtn}
              title={t("aw.steer.withdrawAria")}
              aria-label={t("aw.steer.withdrawAria")}
              onClick={() => onWithdraw(item.id)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
