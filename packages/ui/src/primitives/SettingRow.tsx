import type React from "react";
import styles from "./SettingRow.module.css";

export interface SettingSectionProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  trailing?: React.ReactNode;
  ariaLabel?: string;
  className?: string;
  children: React.ReactNode;
}

export function SettingSection({
  title,
  description,
  trailing,
  ariaLabel,
  className,
  children,
}: SettingSectionProps) {
  return (
    <section
      data-vl-primitive="setting-section"
      aria-label={ariaLabel}
      className={[styles.section, className ?? ""].filter(Boolean).join(" ")}
    >
      <header className={styles.sectionHeader}>
        <div>
          <h3 className={styles.sectionTitle}>{title}</h3>
          {description ? <p className={styles.sectionDesc}>{description}</p> : null}
        </div>
        {trailing ?? null}
      </header>
      <div className={styles.sectionList}>{children}</div>
    </section>
  );
}

export interface SettingRowProps {
  label: React.ReactNode;
  description?: React.ReactNode;
  stacked?: boolean;
  className?: string;
  children?: React.ReactNode;
}

export function SettingRow({ label, description, stacked = false, className, children }: SettingRowProps) {
  return (
    <div
      data-vl-primitive="setting-row"
      className={[styles.row, stacked ? styles.rowStacked : "", className ?? ""].filter(Boolean).join(" ")}
    >
      <div className={styles.copy}>
        <div className={styles.label}>{label}</div>
        {description ? <p className={styles.description}>{description}</p> : null}
      </div>
      {children !== undefined && children !== null ? <div className={styles.control}>{children}</div> : null}
    </div>
  );
}
