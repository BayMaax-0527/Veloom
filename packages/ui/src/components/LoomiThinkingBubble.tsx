import { getLoomiDisplayName, type LoomiAppearanceConfig } from "@veloom/shared";
import { Square } from "lucide-react";
import { useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { LoomiAvatar } from "./LoomiAvatar.js";
import styles from "./ProactiveAgentView.module.css";

export function LoomiThinkingBubble({
  appearance,
  activityLabel,
  onStop,
  origin,
}: {
  appearance?: LoomiAppearanceConfig;
  activityLabel?: string;
  onStop?: () => Promise<void>;
  origin?: string;
}) {
  const { t } = useT();
  const [stopping, setStopping] = useState(false);
  const locked = useRef(false);
  async function stop() {
    if (locked.current || !onStop) return;
    locked.current = true;
    setStopping(true);
    try {
      await onStop();
    } finally {
      locked.current = false;
      setStopping(false);
    }
  }
  const loomiName = getLoomiDisplayName(appearance);
  const text = stopping ? t("lc.thinking.stopping") : activityLabel || t("loomi.submitting");
  return (
    <div
      className={styles.thinkingBubble}
      role="status"
      aria-live="polite"
      aria-label={`${loomiName} ${text}`}
    >
      <LoomiAvatar appearance={appearance} size={20} state="thinking" showShadow={false} />
      <span className={styles.thinkingDots} aria-hidden="true">
        <span className={styles.thinkingDot} />
        <span className={styles.thinkingDot} />
        <span className={styles.thinkingDot} />
      </span>
      <span className={styles.thinkingText} title={text}>
        {origin && origin + " · "}
        {text}
      </span>
      {onStop && (
        <button
          type="button"
          className="vl-icon-button"
          aria-label={origin ? t("lc.thinking.stopOriginAria", { origin }) : t("lc.thinking.stopAria")}
          title={t("lc.thinking.stopAria")}
          disabled={stopping}
          onClick={() => void stop()}
        >
          <Square size={12} fill="currentColor" />
        </button>
      )}
    </div>
  );
}
