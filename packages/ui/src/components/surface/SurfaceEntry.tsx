import { lazy, Suspense } from "react";
import { ErrorBoundary } from "../ErrorBoundary.js";
import type { SurfaceBridge } from "./SurfaceSession.js";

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
}: {
  kind: "veloom-ui" | "veloom-app";
  code: string;
  bridge: SurfaceBridge;
  expand?: (title: string) => void;
  pending?: boolean;
  active?: boolean;
}) {
  const lineCount = pending && code ? code.split("\n").length : 0;
  const progressText =
    pending && code ? (lineCount > 1 ? `已接收 ${lineCount} 行` : `已接收 ${code.length} 字符`) : "";
  const loadingLabel = pending
    ? kind === "veloom-ui"
      ? "正在生成交互面板…"
      : "正在准备离线应用…"
    : kind === "veloom-ui"
      ? "正在加载交互面板…"
      : "正在加载离线应用…";
  const loading = (
    <div className="md-code-block" role="status" aria-busy="true">
      <div className="md-code-head">
        {loadingLabel}
        {progressText && <span>{progressText}</span>}
      </div>
    </div>
  );
  if (pending)
    return kind === "veloom-ui" && code ? (
      <Suspense fallback={loading}>
        <SurfacePreview code={code} fallback={loading} />
      </Suspense>
    ) : (
      loading
    );
  return (
    <ErrorBoundary variant="inline" resetKey={code} title="无法打开交互内容">
      <Suspense fallback={loading}>
        {kind === "veloom-ui" ? (
          <SurfaceCard code={code} bridge={bridge} expand={expand} />
        ) : (
          <AppBlock
            key={JSON.stringify(bridge.location) + code}
            code={code}
            expand={expand}
            active={active}
            prefill={bridge.location?.owner.kind === "loomi" ? undefined : bridge.prefill}
          />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
