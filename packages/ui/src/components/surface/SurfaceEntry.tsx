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
  const loading = (
    <div className="md-code-block" role="status" aria-busy="true">
      <div className="md-code-head">
        {kind === "veloom-ui" ? "正在生成交互面板…" : "正在准备离线应用…"}
        {pending && code && <span>已接收 {code.split("\n").length} 行</span>}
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
            key={JSON.stringify([bridge.location, bridge.draftKey]) + code}
            code={code}
            expand={expand}
            active={active}
            location={bridge.location}
            prefill={bridge.prefill}
          />
        )}
      </Suspense>
    </ErrorBoundary>
  );
}
