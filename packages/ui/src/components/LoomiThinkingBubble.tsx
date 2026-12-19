import { getLoomiDisplayName, type LoomiAppearanceConfig } from "@veloom/shared";
import { Square } from "lucide-react";
import { useRef, useState } from "react";
import styles from "./ProactiveAgentView.module.css";
import { LoomiAvatar } from "./LoomiAvatar.js";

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
  const text = stopping ? "正在请求停止" : activityLabel || "正在提交请求";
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
          aria-label={"停止" + (origin || "") + "执行"}
          title="停止执行"
          disabled={stopping}
          onClick={() => void stop()}
        >
          <Square size={12} fill="currentColor" />
        </button>
      )}
    </div>
  );
}
