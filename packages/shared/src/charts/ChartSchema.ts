import { z } from "zod";
import { assignChartCategoryColors } from "./ChartColors.js";
import { chartCategoryLabel, chartPlotNumber } from "./ChartFormat.js";

export const VELOOM_CHART_FENCE_LANG = "veloom-chart";
export const EVERCALC_COMPAT_FENCE_LANG = "evercalc-content";
export const VCHART_DEFAULT_EXT = ".vchart";

export const CHART_TYPES = [
  "line",
  "column",
  "bar",
  "area",
  "pie",
  "donut",
  "scatter",
  "combo",
  "ranking",
  "funnel",
  "waterfall",
  "heatmap",
  "treemap",
  "pareto",
  "boxplot",
  "histogram",
  "radar",
  "progress",
] as const;

export type VeloomChartType = (typeof CHART_TYPES)[number];

export const CHART_FIELD_TYPES = [
  "text",
  "identifier",
  "number",
  "integer",
  "decimal",
  "currency",
  "percentage",
  "boolean",
  "date",
] as const;

export type VeloomChartFieldType = (typeof CHART_FIELD_TYPES)[number];

export const veloomChartFieldSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(CHART_FIELD_TYPES).default("text"),
  unitLabel: z.string().optional(),
});

export type VeloomChartField = z.infer<typeof veloomChartFieldSchema>;

export const veloomChartCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type VeloomChartCell = z.infer<typeof veloomChartCellSchema>;

export const veloomChartDataSchema = z.object({
  fields: z.array(veloomChartFieldSchema).min(1),
  rows: z.array(z.record(z.string(), veloomChartCellSchema)),
  issues: z.array(z.record(z.string(), z.string())).optional(),
});

export type VeloomChartData = z.infer<typeof veloomChartDataSchema>;

export const veloomChartYFieldSchema = z
  .object({
    field: z.string().min(1),
    label: z.string().optional(),
    mark: z.enum(["line", "column", "area"]).optional(),
    axis: z.enum(["left", "right"]).optional(),
  })
  .strict();

export const veloomChartDefinitionSchema = z
  .object({
    type: z.enum(CHART_TYPES),
    xField: z.string().min(1),
    yFields: z.array(veloomChartYFieldSchema).min(1),
    seriesField: z.string().min(1).optional(),
    parentField: z.string().min(1).optional(),
    totalField: z.string().min(1).optional(),
    totalRows: z.array(z.number().int().nonnegative()).optional(),
    threshold: z.number().finite().min(1).max(100).optional(),
    targetValue: z.number().finite().positive().optional(),
    areaMode: z.enum(["independent", "stacked"]).optional(),
    colorMeaning: z.enum(["category", "magnitude", "deviation", "status"]).default("category"),
    colorField: z.string().min(1).optional(),
    center: z.number().finite().optional(),
    statusRoles: z.record(z.string(), z.enum(["positive", "negative", "warning", "neutral"])).optional(),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    unit: z.string().optional(),
    precision: z.number().int().nonnegative().max(12).optional(),
  })
  .strict();

export type VeloomChartDefinition = z.infer<typeof veloomChartDefinitionSchema>;

export const veloomChartBlockSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("chart").default("chart"),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  description: z.string().optional(),
  sourceNote: z.string().optional(),
  definition: veloomChartDefinitionSchema,
  data: veloomChartDataSchema,
  categoryColors: z.record(z.string(), z.string().regex(/^#[\da-fA-F]{6}$/u)).optional(),
});

export type VeloomChartBlock = z.infer<typeof veloomChartBlockSchema>;

export interface ChartCatalogEntry {
  type: VeloomChartType;
  label: string;
  family: "trend" | "comparison" | "part_to_whole" | "distribution" | "flow_and_goal";
  summary: string;
  requiredEncoding: string;
  guardrail: string;
}

export const CHART_CATALOG_SPECS: readonly ChartCatalogEntry[] = [
  {
    type: "line",
    label: "折线图",
    family: "trend",
    summary: "连续时间或有序阶段的单/多指标趋势变化，首系列带柔光底纹与尾标防碰撞。",
    requiredEncoding: "xField（时间/阶段）+ 1..N 个数值 yFields（或 seriesField 分组）",
    guardrail: "无序分类对比请改用 column / bar / ranking。",
  },
  {
    type: "area",
    label: "面积图",
    family: "trend",
    summary: "趋势体量与结构演变，支持 independent（独立叠透）与 stacked（堆叠累计 + 尾端合计）。",
    requiredEncoding: "xField + yFields；areaMode='stacked' 时需 1 个度量 + seriesField 且无重复空缺单元格",
    guardrail: "多系列剧烈交叉且无需堆叠时优先用 line。",
  },
  {
    type: "column",
    label: "柱形图",
    family: "comparison",
    summary: "离散类别规模对比，顶圆底平渐变、顶部高光沿线，单系列正值自动标出均值参考线。",
    requiredEncoding: "xField（类别）+ 1..N 个数值 yFields（或 seriesField 分组）",
    guardrail: "类别名过长（>10 字）或超过 12 项时优先改用 bar 或 ranking。",
  },
  {
    type: "bar",
    label: "条形图 / 偏差条形图",
    family: "comparison",
    summary: "横向长标签对比；当 colorMeaning='deviation' 且指定 center 时自动渲染零轴红蓝正负偏差图。",
    requiredEncoding: "xField + yFields；偏差模式需 colorMeaning='deviation' 与显式 center",
    guardrail: "偏差图严禁省略 center，不能默认将 0 当作业务目标。",
  },
  {
    type: "combo",
    label: "双轴组合图",
    family: "trend",
    summary: "量纲不同的规模与比率同图对照（如左轴营收柱 + 右轴同比增长率折线 + 尾点数值胶囊）。",
    requiredEncoding:
      "xField + 至少 2 个 yFields（分别指定 mark: 'column'|'line'|'area' 与 axis: 'left'|'right'）",
    guardrail: "同量纲指标直接用多系列 line 或 column，避免不必要双轴。",
  },
  {
    type: "pie",
    label: "饼图",
    family: "part_to_whole",
    summary: "少量分类（≤6 项）的整体占比，配右侧三列双向高亮明细账本。",
    requiredEncoding: "xField（分类）+ 恰好 1 个非负数值 yFields",
    guardrail: "严禁包含负值；超过 6 项或含多层级时改用 donut / treemap / bar。",
  },
  {
    type: "donut",
    label: "环图",
    family: "part_to_whole",
    summary: "带四角刻度环、中心动态汇总/悬停占比读数与三列双向联动账本的结构占比图。",
    requiredEncoding: "xField（分类）+ 恰好 1 个非负数值 yFields",
    guardrail: "严禁包含负值；全部为 0 时无法构成有效占比。",
  },
  {
    type: "ranking",
    label: "排行榜（棒棒糖图）",
    family: "comparison",
    summary: "自动降序排列的 Top-N 榜单，前 3 名配染色领奖台徽章与光晕圆点。",
    requiredEncoding: "xField（对象）+ 恰好 1 个数值 yFields",
    guardrail: "仅用于单指标排序展示。",
  },
  {
    type: "funnel",
    label: "转化漏斗图",
    family: "flow_and_goal",
    summary: "多阶段递进留存与转化分析，配贝塞尔流向缎带、上步转化率胶囊与整体转化率汇总。",
    requiredEncoding: "xField（按业务顺序排列的阶段）+ 恰好 1 个非负数值 yFields",
    guardrail: "严禁包含负值，行顺序须保持实际业务漏斗阶段顺序。",
  },
  {
    type: "waterfall",
    label: "增减瀑布图",
    family: "flow_and_goal",
    summary: "从期初到期末的正负贡献拆解，累计/总计柱自动绘制 45° 矢量斜线纹理。",
    requiredEncoding:
      "xField + 1 个数值 yFields + 可选 totalField（布尔或 'total' 标记期初/合计行）或 totalRows",
    guardrail: "请通过 totalField 或 totalRows 明确标注期初基线行与期末合计行。",
  },
  {
    type: "heatmap",
    label: "二维热力矩阵",
    family: "distribution",
    summary: "横纵双维交叉矩阵，自动计算 WCAG 对比度切换深浅字色并标记峰值圆点。",
    requiredEncoding: "xField（横轴）+ seriesField（纵轴）+ 恰好 1 个数值 yFields（每格唯一）",
    guardrail: "每个 (xField, seriesField) 组合必须唯一，重复记录须先汇总。",
  },
  {
    type: "treemap",
    label: "层级矩形树图",
    family: "part_to_whole",
    summary: "多分类或二级层级（parentField -> xField）面积占比，采用 Oklab 柔和染色表面。",
    requiredEncoding: "xField（子项）+ 1 个正数 yFields + 可选 parentField / seriesField（一级分组）",
    guardrail: "严禁包含负值。",
  },
  {
    type: "pareto",
    label: "帕累托图（二八法则）",
    family: "distribution",
    summary: "自动降序左轴贡献柱 + 右轴累计占比曲线 + 阈值虚线（默认 80%），高亮核心贡献项。",
    requiredEncoding: "xField + 1 个非负贡献值 yFields（可选第 2 个已知累计占比 yField）+ 可选 threshold",
    guardrail: "严禁包含负值。",
  },
  {
    type: "boxplot",
    label: "箱线分布图",
    family: "distribution",
    summary: "展示各组中位数、四分位距 IQR、上下须、均值菱形与离群点。",
    requiredEncoding:
      "xField（分组）+ 1 个原始样本数值列（自动算分位与离群值）或 [下须,Q1,中位,Q3,上须] 5 列",
    guardrail: "yFields 数量只能为 1 或 5。",
  },
  {
    type: "histogram",
    label: "频数直方图",
    family: "distribution",
    summary: "分箱频数分布柱 + 平滑核趋势曲线 + 线性插值中位数参考胶囊。",
    requiredEncoding: "xField（分箱区间标签，如 '0-10'）+ 恰好 1 个非负频数 yFields",
    guardrail: "严禁包含负值。",
  },
  {
    type: "scatter",
    label: "象限散点图",
    family: "distribution",
    summary: "双连续数值变量相关性与分布，≥3 点时自动绘制均值十字线与右上高值象限底纹。",
    requiredEncoding: "数值型 xField + 1..N 个数值 yFields + 可选 seriesField（类别冗余点形编码）",
    guardrail: "xField 与 yFields 均须为数值类型。",
  },
  {
    type: "radar",
    label: "多维雷达图",
    family: "comparison",
    summary: "3 个及以上维度的综合能力/画像对比，按各轴上限归一化并在悬停提示中展示原值。",
    requiredEncoding: "xField（维度名，至少 3 个不同维度）+ 1..N 个数值 yFields（或 seriesField）",
    guardrail: "维度数少于 3 个时禁止使用雷达图。",
  },
  {
    type: "progress",
    label: "目标达成进度图",
    family: "flow_and_goal",
    summary: "单行数据自动渲染 224° 精密仪表盘 Gauge，多行数据渲染带尖端珠子的线性渐变胶囊进度条。",
    requiredEncoding: "xField + [当前值, 可选目标值] yFields（单列非百分比时须提供 targetValue）",
    guardrail: "单数值列且字段非 percentage 时必须显式提供正数 targetValue。",
  },
] as const;

export function isNumericFieldType(type: VeloomChartFieldType | string | undefined): boolean {
  return (
    type === "number" ||
    type === "integer" ||
    type === "decimal" ||
    type === "currency" ||
    type === "percentage"
  );
}

const WATERFALL_TOTAL_TOKENS = new Set([
  "true",
  "1",
  "total",
  "subtotal",
  "opening",
  "closing",
  "baseline",
  "initial",
  "start",
  "sum",
]);

const WATERFALL_OPENING_LABELS = new Set([
  "baseline",
  "opening",
  "initial",
  "start",
  "期初",
  "基期",
  "初始",
  "起始",
  "上期",
  "年初",
  "月初",
]);

const WATERFALL_CLOSING_LABELS = new Set([
  "total",
  "subtotal",
  "closing",
  "net",
  "总计",
  "合计",
  "期末",
  "净计",
  "累计",
  "小计",
]);

export function isWaterfallTotalRow(
  block: Pick<VeloomChartBlock, "definition" | "data">,
  rowIndex: number
): boolean {
  const { definition, data } = block;
  if (definition.totalRows?.includes(rowIndex)) return true;
  const row = data.rows[rowIndex];
  if (!row) return false;
  if (definition.totalField) {
    const marker = row[definition.totalField];
    if (marker === true || marker === 1) return true;
    const norm = String(marker ?? "")
      .trim()
      .toLowerCase();
    return WATERFALL_TOTAL_TOKENS.has(norm) || WATERFALL_CLOSING_LABELS.has(norm) || norm === "是";
  }
  const name = chartCategoryLabel(row[definition.xField]).trim().toLowerCase();
  if (rowIndex === 0 && WATERFALL_OPENING_LABELS.has(name)) return true;
  if (rowIndex > 0 && rowIndex === data.rows.length - 1 && WATERFALL_CLOSING_LABELS.has(name)) return true;
  return false;
}

const CATEGORY_BY_X_TYPES = new Set<VeloomChartType>([
  "column",
  "bar",
  "pie",
  "donut",
  "ranking",
  "funnel",
  "treemap",
  "boxplot",
  "progress",
]);

export function assertVeloomChartData(block: VeloomChartBlock): void {
  const fields = new Map(block.data.fields.map((field) => [field.id, field]));
  const definition = block.definition;

  for (const id of [
    definition.xField,
    ...definition.yFields.map((f) => f.field),
    ...(definition.seriesField ? [definition.seriesField] : []),
    ...(definition.parentField ? [definition.parentField] : []),
    ...(definition.totalField ? [definition.totalField] : []),
    ...(definition.colorField ? [definition.colorField] : []),
  ]) {
    if (!fields.has(id)) {
      const available = block.data.fields.map((f) => `${f.id}(${f.name})`).join("、");
      throw new Error(`图表字段“${id}”不在数据列中。可用字段：${available}`);
    }
  }

  if (definition.areaMode !== undefined && definition.type !== "area") {
    throw new Error("只有面积图（area）支持 areaMode 参数。");
  }
  if (definition.parentField !== undefined && definition.type !== "treemap") {
    throw new Error("只有矩形树图（treemap）支持一级分组字段 parentField。");
  }
  if (
    (definition.totalField !== undefined || definition.totalRows !== undefined) &&
    definition.type !== "waterfall"
  ) {
    throw new Error("只有瀑布图（waterfall）支持累计行标记 totalField / totalRows。");
  }
  if (definition.threshold !== undefined && definition.type !== "pareto") {
    throw new Error("只有帕累托图（pareto）支持累计占比阈值 threshold。");
  }
  if (definition.targetValue !== undefined && definition.type !== "progress") {
    throw new Error("只有进度图（progress）支持目标值 targetValue。");
  }

  if (definition.yFields.some((f) => !isNumericFieldType(fields.get(f.field)?.type))) {
    throw new Error("图表数值轴 yFields 需要数值型字段（number/integer/decimal/currency/percentage）。");
  }
  if (definition.type === "scatter" && !isNumericFieldType(fields.get(definition.xField)?.type)) {
    throw new Error("散点图（scatter）的横轴 xField 需要数值型字段。");
  }

  if (definition.areaMode === "stacked") {
    if (
      !definition.seriesField ||
      definition.yFields.length !== 1 ||
      definition.colorMeaning !== "category" ||
      (definition.colorField && definition.colorField !== definition.seriesField)
    ) {
      throw new Error("堆叠面积图需要 1 个度量 yField 和用作分类的 seriesField。");
    }
    const keys = new Set<string>();
    for (const row of block.data.rows) {
      const key = JSON.stringify([row[definition.xField], row[definition.seriesField]]);
      if (keys.has(key) || row[definition.yFields[0]!.field] == null) {
        throw new Error("堆叠面积图要求每个横轴类别与系列组合都有唯一且非空的数值。");
      }
      keys.add(key);
    }
  }

  if ((definition.type === "pie" || definition.type === "donut") && definition.yFields.length !== 1) {
    throw new Error("饼图和环图仅接受 1 项数值字段，多指标对比请改用柱形图或分图展示。");
  }
  if (
    (definition.type === "pie" || definition.type === "donut") &&
    block.data.rows.some((row) => {
      const v = chartPlotNumber(row[definition.yFields[0]!.field]);
      return v !== null && v < 0;
    })
  ) {
    throw new Error("饼图和环图不能表达负值，请改用柱形图、条形图或瀑布图。");
  }

  if (
    ["ranking", "funnel", "waterfall", "treemap", "histogram"].includes(definition.type) &&
    definition.yFields.length !== 1
  ) {
    throw new Error(`图表类型“${definition.type}”需要恰好 1 项数值字段 yFields。`);
  }

  if (definition.type === "heatmap") {
    if (!definition.seriesField || definition.yFields.length !== 1) {
      throw new Error("热力图（heatmap）需要横轴 xField、纵轴 seriesField 和 1 项数值字段。");
    }
    const cells = new Set<string>();
    for (const row of block.data.rows) {
      const key = JSON.stringify([
        chartCategoryLabel(row[definition.seriesField]),
        chartCategoryLabel(row[definition.xField]),
      ]);
      if (cells.has(key)) {
        throw new Error("热力图每个横纵类别组合只能对应一个单元格数值，请先按业务口径汇总重复项。");
      }
      cells.add(key);
    }
  }

  if (definition.type === "pareto" && definition.yFields.length > 2) {
    throw new Error("帕累托图（pareto）最多接受贡献值与累计占比 2 项数值字段。");
  }
  if (definition.type === "boxplot" && definition.yFields.length !== 1 && definition.yFields.length !== 5) {
    throw new Error(
      "箱线图（boxplot）需要 1 项原始数值字段，或按 [下须, Q1, 中位数, Q3, 上须] 顺序的 5 项数值字段。"
    );
  }
  if (definition.type === "progress") {
    if (definition.yFields.length > 2) {
      throw new Error("进度图（progress）最多接受当前值与目标值 2 项数值字段。");
    }
    const firstType = fields.get(definition.yFields[0]!.field)?.type;
    if (
      definition.yFields.length === 1 &&
      definition.targetValue === undefined &&
      firstType !== "percentage"
    ) {
      throw new Error("进度图单字段模式需要 percentage 类型字段，或显式提供正数 targetValue。");
    }
  }
  if (definition.type === "radar") {
    const axisCount = new Set(block.data.rows.map((row) => chartCategoryLabel(row[definition.xField]))).size;
    if (block.data.rows.length > 0 && axisCount < 3) {
      throw new Error("雷达图（radar）至少需要 3 个不同维度轴，请改用柱形图或条形图。");
    }
  }

  if (
    ["funnel", "treemap", "pareto", "histogram"].includes(definition.type) &&
    block.data.rows.some((row) => {
      const val = chartPlotNumber(row[definition.yFields[0]!.field]);
      return val !== null && val < 0;
    })
  ) {
    throw new Error("漏斗图、矩形树图、帕累托图与直方图不能表达负值，请改用柱形图、偏差条形图或瀑布图。");
  }

  if (definition.colorMeaning === "deviation" && definition.center === undefined) {
    throw new Error(
      "偏差配色（colorMeaning='deviation'）必须显式指定比较基准 center，不能默认把 0 当作目标。"
    );
  }
  if (definition.colorMeaning === "status" && (!definition.colorField || !definition.statusRoles)) {
    throw new Error("状态配色（colorMeaning='status'）必须同时提供 colorField 与 statusRoles 映射。");
  }

  for (const [rowIndex, row] of block.data.rows.entries()) {
    for (const id of [
      definition.xField,
      ...definition.yFields.map((f) => f.field),
      ...(definition.seriesField ? [definition.seriesField] : []),
      ...(definition.parentField ? [definition.parentField] : []),
      ...(definition.colorField ? [definition.colorField] : []),
    ]) {
      if (!Object.hasOwn(row, id) || row[id] === undefined || block.data.issues?.[rowIndex]?.[id]) {
        throw new Error(`第 ${rowIndex + 1} 行缺少字段“${id}”或存在问题值，禁止使用默认值掩盖。`);
      }
    }
  }
}

export function extractChartCategories(block: VeloomChartBlock): string[] {
  const { definition, data } = block;
  const fields = new Map(data.fields.map((f) => [f.id, f]));
  const categoryByX = CATEGORY_BY_X_TYPES.has(definition.type);
  const categories = new Set<string>();

  for (const row of data.rows) {
    for (const series of definition.yFields) {
      const seriesName = series.label ?? fields.get(series.field)?.name ?? series.field;
      const seriesValue = definition.seriesField ? chartCategoryLabel(row[definition.seriesField]) : "";
      const parentValue = definition.parentField
        ? chartCategoryLabel(row[definition.parentField])
        : seriesValue;
      const colorValue = definition.colorField ? row[definition.colorField] : undefined;
      const cat =
        definition.type === "treemap"
          ? parentValue || chartCategoryLabel(row[definition.xField])
          : definition.colorMeaning === "category" && definition.colorField
            ? chartCategoryLabel(colorValue)
            : seriesValue
              ? `${seriesValue}${definition.yFields.length > 1 ? ` · ${seriesName}` : ""}`
              : definition.yFields.length > 1 || !categoryByX
                ? seriesName
                : chartCategoryLabel(row[definition.xField]);
      categories.add(cat);
    }
  }
  return [...categories].sort();
}

export function computeVeloomChartCategoryColors(block: VeloomChartBlock): Record<string, string> {
  assertVeloomChartData(block);
  const categories = extractChartCategories(block);
  const role =
    !block.definition.colorField &&
    !block.definition.seriesField &&
    !CATEGORY_BY_X_TYPES.has(block.definition.type)
      ? "metric"
      : "category";
  return assignChartCategoryColors(categories, block.categoryColors, { role });
}

function inferFieldsFromRows(
  rows: ReadonlyArray<Record<string, VeloomChartCell>>,
  hintedNumericFields: ReadonlySet<string>
): VeloomChartField[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys.map((key) => {
    const nonNull = rows.map((r) => r[key]).filter((v) => v !== null && v !== undefined);
    const allBool = nonNull.length > 0 && nonNull.every((v) => typeof v === "boolean");
    const allPct =
      nonNull.length > 0 &&
      nonNull.every((v) => typeof v === "string" && v.trim().endsWith("%") && chartPlotNumber(v) !== null);
    const allNumeric =
      nonNull.length > 0 &&
      nonNull.every((v) => typeof v === "number" || (typeof v === "string" && chartPlotNumber(v) !== null));
    const type: VeloomChartFieldType = allBool
      ? "boolean"
      : allPct
        ? "percentage"
        : allNumeric || (nonNull.length === 0 && hintedNumericFields.has(key))
          ? "number"
          : "text";
    return { id: key, name: key, type };
  });
}

export interface FlexibleChartInput {
  id?: string;
  title: string;
  subtitle?: string;
  description?: string;
  sourceNote?: string;
  definition: z.input<typeof veloomChartDefinitionSchema>;
  data?: {
    fields?: Array<{ id: string; name?: string; type?: VeloomChartFieldType; unitLabel?: string }>;
    rows: Array<Record<string, VeloomChartCell>>;
    issues?: Array<Record<string, string>>;
  };
  rows?: Array<Record<string, VeloomChartCell>>;
  fields?: Array<{ id: string; name?: string; type?: VeloomChartFieldType; unitLabel?: string }>;
}

/**
 * Resolves flexible AI inputs (matching field IDs or display names, inferring field types when omitted),
 * enforces all 18-chart business invariants, and freezes deterministic Airy Modern category colors.
 */
export function prepareVeloomChartBlock(raw: FlexibleChartInput): VeloomChartBlock {
  const rows = raw.data?.rows ?? raw.rows;
  if (!Array.isArray(rows)) {
    throw new Error("图表缺少 data.rows 数据行数组。");
  }
  const rawFields = raw.data?.fields ?? raw.fields;
  const numericHints = new Set<string>(raw.definition.yFields.map((y) => y.field));
  if (raw.definition.type === "scatter") numericHints.add(raw.definition.xField);

  const fields: VeloomChartField[] =
    Array.isArray(rawFields) && rawFields.length > 0
      ? rawFields.map((f) => ({
          id: f.id,
          name: f.name?.trim() || f.id,
          type: f.type ?? (numericHints.has(f.id) ? "number" : "text"),
          ...(f.unitLabel ? { unitLabel: f.unitLabel } : {}),
        }))
      : inferFieldsFromRows(rows, numericHints);

  const resolveFieldId = (key: string): string => {
    const exact = fields.find((f) => f.id === key);
    if (exact) return exact.id;
    const byName = fields.filter((f) => f.name === key);
    if (byName.length === 1) return byName[0]!.id;
    return key;
  };

  const normalizedDef: VeloomChartDefinition = veloomChartDefinitionSchema.parse({
    ...raw.definition,
    xField: resolveFieldId(raw.definition.xField),
    yFields: raw.definition.yFields.map((yf) => ({
      ...yf,
      field: resolveFieldId(yf.field),
    })),
    ...(raw.definition.seriesField ? { seriesField: resolveFieldId(raw.definition.seriesField) } : {}),
    ...(raw.definition.parentField ? { parentField: resolveFieldId(raw.definition.parentField) } : {}),
    ...(raw.definition.totalField ? { totalField: resolveFieldId(raw.definition.totalField) } : {}),
    ...(raw.definition.colorField ? { colorField: resolveFieldId(raw.definition.colorField) } : {}),
  });

  const normalizedRows = rows.map((r) => {
    const out: Record<string, VeloomChartCell> = {};
    for (const f of fields) {
      if (Object.hasOwn(r, f.id)) out[f.id] = r[f.id] ?? null;
      else if (Object.hasOwn(r, f.name)) out[f.id] = r[f.name] ?? null;
    }
    return out;
  });

  const block: VeloomChartBlock = veloomChartBlockSchema.parse({
    id: raw.id?.trim() || `chart-${Math.random().toString(36).slice(2, 10)}`,
    kind: "chart",
    title: raw.title.trim(),
    ...(raw.subtitle?.trim() ? { subtitle: raw.subtitle.trim() } : {}),
    ...(raw.description?.trim() ? { description: raw.description.trim() } : {}),
    ...(raw.sourceNote?.trim() ? { sourceNote: raw.sourceNote.trim() } : {}),
    definition: normalizedDef,
    data: {
      fields,
      rows: normalizedRows,
      ...(raw.data?.issues ? { issues: raw.data.issues } : {}),
    },
  });

  assertVeloomChartData(block);
  // Host always computes deterministic colors; any model-supplied arbitrary hex is discarded.
  block.categoryColors = computeVeloomChartCategoryColors({ ...block, categoryColors: undefined });
  return block;
}

export function serializeVeloomChartFence(block: VeloomChartBlock): string {
  return `\`\`\`${VELOOM_CHART_FENCE_LANG}\n${JSON.stringify(block)}\n\`\`\``;
}

export function parseVeloomChartBlock(rawText: string): VeloomChartBlock | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind && parsed.kind !== "chart") return null;
    return prepareVeloomChartBlock(parsed as unknown as FlexibleChartInput);
  } catch {
    return null;
  }
}

export function parseStreamingChartPreview(rawText: string): {
  title?: string;
  type?: VeloomChartType;
} {
  const titleMatch = /"title"\s*:\s*"([^"\\]{1,120})"/.exec(rawText);
  const typeMatch = /"type"\s*:\s*"([a-z]{3,16})"/.exec(rawText);
  const candidateType = typeMatch?.[1] as VeloomChartType | undefined;
  return {
    title: titleMatch?.[1]?.trim() || undefined,
    type:
      candidateType && (CHART_TYPES as readonly string[]).includes(candidateType) ? candidateType : undefined,
  };
}

export function summarizeVeloomChartText(block: VeloomChartBlock): string {
  const spec = CHART_CATALOG_SPECS.find((s) => s.type === block.definition.type);
  const lines: string[] = [`# ${block.title}（${spec?.label ?? block.definition.type}）`];
  if (block.subtitle) lines.push(block.subtitle);
  if (block.description) lines.push(block.description);
  const headers = block.data.fields.map((f) => (f.unitLabel ? `${f.name}(${f.unitLabel})` : f.name));
  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
  for (const row of block.data.rows.slice(0, 100)) {
    const cells = block.data.fields.map((f) => chartCategoryLabel(row[f.id]));
    lines.push(`| ${cells.join(" | ")} |`);
  }
  if (block.sourceNote) lines.push(`来源：${block.sourceNote}`);
  return lines.join("\n");
}
