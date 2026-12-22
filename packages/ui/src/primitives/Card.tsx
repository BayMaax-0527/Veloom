import type React from "react";
import styles from "./Card.module.css";

export type CardTone = "default" | "tinted" | "inset";
export type CardPadding = "none" | "sm" | "md";

export interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: CardTone;
  padding?: CardPadding;
  elevated?: boolean;
}

const TONE_CLASS: Record<CardTone, string> = {
  default: styles.toneDefault,
  tinted: styles.toneTinted,
  inset: styles.toneInset,
};

const PAD_CLASS: Record<CardPadding, string> = {
  none: styles.padNone,
  sm: styles.padSm,
  md: styles.padMd,
};

export function Card({
  tone = "default",
  padding = "md",
  elevated = false,
  className,
  children,
  ...rest
}: CardProps) {
  return (
    <div
      data-vl-primitive="card"
      className={[
        styles.card,
        TONE_CLASS[tone],
        PAD_CLASS[padding],
        elevated ? styles.elevated : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface CardHeaderProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  trailing?: React.ReactNode;
  className?: string;
}

export function CardHeader({ title, subtitle, trailing, className }: CardHeaderProps) {
  return (
    <div
      data-vl-primitive="card-header"
      className={[styles.header, className ?? ""].filter(Boolean).join(" ")}
    >
      <div className={styles.headerCopy}>
        <div className={styles.title}>{title}</div>
        {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
      </div>
      {trailing ?? null}
    </div>
  );
}

export function CardBody({ className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-vl-primitive="card-body"
      className={[styles.body, className ?? ""].filter(Boolean).join(" ")}
      {...rest}
    >
      {children}
    </div>
  );
}
