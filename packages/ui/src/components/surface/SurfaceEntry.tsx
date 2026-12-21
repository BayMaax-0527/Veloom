import { Code2, SlidersHorizontal } from "lucide-react";
import { lazy, Suspense } from "react";
import { ErrorBoundary } from "../ErrorBoundary.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import styles from "./Surface.module.css";

const SurfacePreview = lazy(() => import("./SurfacePreview.js"));
const SurfaceCard = lazy(() => import("./SurfaceCard.js"));
const AppBlock = lazy(() => import("./AppBlock.js"));

export function SurfaceEntry({
  kind,
  code,
  bridge,
  expand,
  pending = false,
  active = true,
  embedded = false,
}: {
  kind: "veloom-ui" | "veloom-app";
  code: string;
  bridge: SurfaceBridge;
  expand?: (title: string) => void;
  pending?: boolean;
  active?: boolean;
  embedded?: boolean;
}) {
  const isUi = kind === "veloom-ui";
  const lineCount = pending && code ? code.split("\n").length : 0;
  const progressText =
    pending && code ? (lineCount > 1 ? `已接收 ${lineCount} 行` : `已接收 ${code.length} 字符`) : "";
  const loadingLabel = pending
    ? isUi
      ? "正在生成交互面板…"
      : "正在准备离线应用…"
    : isUi
      ? "正在加载交互面板…"
      : "正在加载离线应用…";
  const loading = (
    <div
      className={styles.panel}
      role="status"
      aria-busy="true"
      data-surface-preview=""
      data-embedded={embedded ? "true" : undefined}
    >
      <div className={styles.head}>
        <span className={`${styles.headIcon} ${isUi ? "" : styles.headIconPurple}`} aria-hidden="true">
          {isUi ? <SlidersHorizontal size={15} strokeWidth={1.75} /> : <Code2 size={15} strokeWidth={1.75} />}
        </span>
        <div className={styles.headMain}>
          <span className={styles.headTitle}>{isUi ? "交互面板" : "离线应用"}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${isUi ? styles.tagAccent : styles.tagPurple}`}>
              <span className={`${styles.statusDot} ${styles.statusDotPulse}`} />
              {loadingLabel}
            </span>
            {progressText && <span>{progressText}</span>}
          </div>
        </div>
      </div>
    </div>
  );
  if (pending)
    return isUi && code ? (
      <Suspense fallback={loading}>
        <SurfacePreview code={code} fallback={loading} />
      </Suspense>
    ) : (
      loading
    );
  return (
    <ErrorBoundary variant="inline" resetKey={code} title="无法打开交互内容">
      <Suspense fallback={loading}>
        {isUi ? (
          <SurfaceCard code={code} bridge={bridge} expand={expand} embedded={embedded} />
        ) : (
          <AppBlock
            key={JSON.stringify([bridge.location, bridge.draftKey]) + code}
            code={code}
            expand={expand}
            active={active}
            embedded={embedded}
            location={bridge.location}
            draftKey={bridge.draftKey}
            prefill={bridge.prefill}
          />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
