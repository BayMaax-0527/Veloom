import type React from "react";
import type { LucideIcon } from "lucide-react";
import styles from "./Icon.module.css";

export type IconSize = "xs" | "sm" | "md" | "lg";
export type IconTone = "inherit" | "default" | "muted" | "accent" | "danger" | "success";

export interface IconProps extends React.HTMLAttributes<HTMLSpanElement> {
  as: LucideIcon;
  size?: IconSize;
  tone?: IconTone;
  strokeWidth?: number;
  label?: string;
}

const SIZE_PX: Record<IconSize, number> = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
};

const TONE_CLASS: Record<IconTone, string> = {
  inherit: styles.toneInherit,
  default: styles.toneDefault,
  muted: styles.toneMuted,
  accent: styles.toneAccent,
  danger: styles.toneDanger,
  success: styles.toneSuccess,
};

export function Icon({
  as: Glyph,
  size = "md",
  tone = "inherit",
  strokeWidth = 1.75,
  label,
  className,
  ...rest
}: IconProps) {
  const px = SIZE_PX[size];
  const classes = [styles.icon, TONE_CLASS[tone], className ?? ""].filter(Boolean).join(" ");
  if (label) {
    return (
      <span className={classes} role="img" aria-label={label} {...rest}>
        <Glyph size={px} strokeWidth={strokeWidth} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className={classes} aria-hidden="true" {...rest}>
      <Glyph size={px} strokeWidth={strokeWidth} aria-hidden="true" />
    </span>
  );
}
