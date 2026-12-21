import { useDeferredValue, useMemo, type ReactNode } from "react";
import { surfacePrefix } from "@veloom/shared/surface/SurfaceStream.js";
import { surfaceOutline } from "@veloom/shared/surface/SurfaceProtocol.js";
import { Badge } from "../../primitives/Badge.js";
import styles from "./Surface.module.css";

export default function SurfacePreview({ code, fallback }: { code: string; fallback: ReactNode }) {
  const source = useDeferredValue(code);
  const prefix = useMemo(() => surfacePrefix(source), [source]);
  const outline = useMemo(() => (prefix ? surfaceOutline(prefix) : undefined), [prefix]);
  if (!outline || !code.startsWith(source)) return fallback;
  return (
    <div className={styles.panel} role="status" aria-busy="true" data-surface-preview="">
      <div className={styles.toolbar}>
        <strong>{outline.title}</strong>
        <span>正在生成 · 已接收 {outline.count} 个组件</span>
      </div>
      {outline.labels.length > 0 && (
        <div className={styles.row}>
          {outline.labels.map((label, i) => (
            <Badge key={i} size="md">
              {label}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}
