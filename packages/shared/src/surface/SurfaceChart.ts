import { prepareVeloomChartBlock } from "../charts/ChartSchema.js";
import type { Widget } from "./SurfaceCatalog.js";

export function prepareSurfaceChart(data: Extract<Widget, { type: "VeloomChart" }>["props"]) {
  const block =
    "block" in data
      ? data.block
      : "seriesExpr" in data
        ? {
            title: data.title,
            fields: [
              { id: "year", name: "年份", type: "text" as const },
              { id: "amount", name: data.yLabel ?? "数值", type: "number" as const },
            ],
            definition: {
              type: data.chartType,
              xField: "year",
              yFields: [{ field: "amount", label: data.yLabel ?? "数值" }],
            },
            rows: data.seriesExpr,
          }
        : data;
  return prepareVeloomChartBlock(block);
}
