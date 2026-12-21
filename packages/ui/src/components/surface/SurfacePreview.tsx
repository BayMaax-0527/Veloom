import { SlidersHorizontal } from "lucide-react";
import { useDeferredValue, useMemo, type ReactNode } from "react";
import { surfacePrefix } from "@veloom/shared/surface/SurfaceStream.js";
import { surfaceOutline } from "@veloom/shared/surface/SurfaceProtocol.js";
import styles from "./Surface.module.css";

export default function SurfacePreview({ code, fallback }: { code: string; fallback: ReactNode }) {
  const source = useDeferredValue(code);
  const prefix = useMemo(() => surfacePrefix(source), [source]);
  const outline = useMemo(() => (prefix ? surfaceOutline(prefix) : undefined), [prefix]);
  if (!outline || !code.startsWith(source)) return fallback;
  return (
    <div className={styles.panel} role="status" aria-busy="true" data-surface-preview="">
      <div className={styles.head}>
        <span className={styles.headIcon} aria-hidden="true">
          <SlidersHorizontal size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.headTitle}>{outline.title}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagAccent}`}>
              <span className={`${styles.statusDot} ${styles.statusDotPulse}`} />
              正在生成 · 已接收 {outline.count} 个组件
            </span>
          </div>
        </div>
      </div>
      {outline.labels.length > 0 && (
        <div className={styles.panelBody}>
          <div className={styles.row}>
            {outline.labels.map((label, i) => (
              <span key={i} className={styles.tag}>
                {label}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
