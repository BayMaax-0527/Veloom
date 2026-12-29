import { useMemo } from "react";
import type { PreviewArtifact } from "../RightWorkbenchTypes.js";
import {
  tryPrepareVeloomChart,
  VeloomChartCard,
  VeloomChartErrorCard,
  VeloomChartStreamingCard,
} from "./VeloomChartCard.js";

export function MarkdownChartFence({
  code,
  isStreaming = false,
  onPreviewArtifact,
}: {
  code: string;
  isStreaming?: boolean;
  onPreviewArtifact?: PreviewArtifact;
}) {
  const chartResult = useMemo(() => tryPrepareVeloomChart(code), [code]);

  if (chartResult.ok) {
    return (
      <VeloomChartCard
        block={chartResult.block}
        onPreviewInWorkbench={
          onPreviewArtifact
            ? () =>
                onPreviewArtifact(
                  "veloom-chart",
                  JSON.stringify(chartResult.block, null, 2),
                  chartResult.block.title
                )
            : undefined
        }
      />
    );
  }
  if (isStreaming) {
    return <VeloomChartStreamingCard rawCode={code} />;
  }
  return <VeloomChartErrorCard rawCode={code} errorMessage={chartResult.error} />;
}
