import { prepareVeloomChartBlock } from "../charts/ChartSchema.js";
import type { Widget } from "./SurfaceCatalog.js";

export function prepareSurfaceChart(data: Extract<Widget, { type: "VeloomChart" }>["props"]) {
  const block =
    "block" in data
      ? data.block
      : "seriesExpr" in data
        ? {
            title: data.title,
            definition: {
              type: data.chartType,
              xField: "year",
              yFields: [{ field: "amount", label: "金额（万）" }],
            },
            rows: data.seriesExpr,
          }
        : data;
  return prepareVeloomChartBlock(block);
}
