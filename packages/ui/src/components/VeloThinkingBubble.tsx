import { getVeloDisplayName, type VeloAppearanceConfig } from "@veloom/shared";
import { useEffect, useState } from "react";
import styles from "./ProactiveAgentView.module.css";
import { VeloAvatar } from "./VeloAvatar.js";

export function VeloThinkingBubble({
  appearance,
  activityLabel,
}: {
  appearance?: VeloAppearanceConfig;
  activityLabel?: string;
}) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    setElapsed(false);
    const timer = window.setTimeout(() => setElapsed(true), 1600);
    return () => window.clearTimeout(timer);
  }, []);
  const veloName = getVeloDisplayName(appearance);
  const text = activityLabel || (elapsed ? "正在整理回复" : "正在检索记忆");
  return (
    <div
      className={styles.thinkingBubble}
      role="status"
      aria-live="polite"
      aria-label={`${veloName} ${text}`}
    >
      <VeloAvatar appearance={appearance} size={20} state="thinking" showShadow={false} />
      <span className={styles.thinkingDots} aria-hidden="true">
        <span className={styles.thinkingDot} />
        <span className={styles.thinkingDot} />
        <span className={styles.thinkingDot} />
      </span>
      <span className={styles.thinkingText}>{text}</span>
    </div>
  );
}
