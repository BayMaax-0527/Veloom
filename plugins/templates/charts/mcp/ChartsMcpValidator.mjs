import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

export const CHART_TYPES = [
  "line", "column", "bar", "area", "pie", "donut", "scatter", "combo",
  "ranking", "funnel", "waterfall", "heatmap", "treemap", "pareto",
  "boxplot", "histogram", "radar", "progress",
];

const PALETTE = [
  "#518DDC", "#32B090", "#917FD6", "#DC9D47",
  "#DE7473", "#29ACCA", "#CF77A9", "#60AC6D",
  "#6F87D6", "#E2865E", "#3CB6B7", "#B780C7",
  "#96B15D", "#CFB254", "#469FD1", "#8B97A4",
];

export const CATALOG = [
  { type: "line", label: "折线图", encoding: "xField + 1..N yFields (or seriesField)", guardrail: "仅用于连续时间或有序阶段" },
  { type: "area", label: "面积图", encoding: "xField + yFields; areaMode: 'independent'|'stacked'", guardrail: "stacked 需 1 个 yField + seriesField 且无重复缺失" },
  { type: "column", label: "柱形图", encoding: "xField + 1..N yFields", guardrail: "类别名过长或 >12 项改用 bar / ranking" },
  { type: "bar", label: "条形图 / 偏差零轴图", encoding: "xField + yFields; 偏差图传 colorMeaning:'deviation', center:<基准>", guardrail: "deviation 严禁省略 center" },
  { type: "combo", label: "双轴组合图", encoding: "xField + 2+ yFields ({ field, label?, mark:'column'|'line'|'area', axis:'left'|'right' })", guardrail: "不同量纲指标同图对照" },
  { type: "pie", label: "饼图", encoding: "xField + 1 个非负 yField", guardrail: "严禁负值；建议 ≤6 项" },
  { type: "donut", label: "环图", encoding: "xField + 1 个非负 yField", guardrail: "严禁负值；带中心汇总读数与三列账本" },
  { type: "ranking", label: "排行榜", encoding: "xField + 1 个 yField", guardrail: "自动降序排列并高亮前三名" },
  { type: "funnel", label: "转化漏斗图", encoding: "xField（按业务阶段顺序）+ 1 个非负 yField", guardrail: "严禁负值" },
  { type: "waterfall", label: "增减瀑布图", encoding: "xField + 1 个 yField + totalField 或 totalRows:[0, N-1]", guardrail: "明确标记期初与合计行" },
  { type: "heatmap", label: "二维热力矩阵", encoding: "xField + seriesField + 1 个 yField", guardrail: "每个 (xField, seriesField) 单元格必须唯一" },
  { type: "treemap", label: "矩形树图", encoding: "xField + 可选 parentField + 1 个正数 yField", guardrail: "严禁负值" },
  { type: "pareto", label: "帕累托图", encoding: "xField + 1 个非负贡献 yField + 可选 threshold(默认80)", guardrail: "严禁负值" },
  { type: "boxplot", label: "箱线图", encoding: "xField + 1 列原始样本或 [下须,Q1,中位,Q3,上须] 5 列", guardrail: "yFields 数量只能为 1 或 5" },
  { type: "histogram", label: "频数直方图", encoding: "xField（区间标签）+ 1 个非负频数 yField", guardrail: "严禁负值" },
  { type: "scatter", label: "象限散点图", encoding: "数值 xField + 数值 yFields + 可选 seriesField", guardrail: "横纵轴均须数值型" },
  { type: "radar", label: "多维雷达图", encoding: "xField（≥3 个不同维度）+ 1..N yFields", guardrail: "少于 3 个维度禁止使用" },
  { type: "progress", label: "目标达成进度图", encoding: "xField + [当前值, 可选目标值] yFields + 可选 targetValue", guardrail: "单行渲染仪表盘，多行渲染胶囊条" },
];

function plotNum(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  const pct = s.endsWith("%");
  const clean = (pct ? s.slice(0, -1) : s).replace(/,/g, "").trim();
  if (!clean) return null;
  const n = Number(clean);
  if (!Number.isFinite(n)) return null;
  return pct ? n / 100 : n;
}

function catLabel(v) {
  if (v === null || v === undefined) return "空值";
  if (typeof v === "boolean") return v ? "是" : "否";
  const s = String(v).trim();
  return s || "空值";
}

function tone(hex) {
  const [r, g, b] = [1, 3, 5].map((st) => {
    const c = Number.parseInt(hex.slice(st, st + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    hex,
    lab: [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ],
  };
}

const CATALOG_TONES = PALETTE.map(tone);
const gap = (a, b) => Math.hypot(a.lab[0] - b.lab[0], a.lab[1] - b.lab[1], a.lab[2] - b.lab[2]);

function drawRank(role, key, color) {
  let v = (3920850845 ^ 0x811c9dc5) >>> 0;
  for (const ch of [role, key, color].join(":")) {
    v = Math.imul(v ^ ch.charCodeAt(0), 0x01000193);
  }
  v = Math.imul(v ^ (v >>> 16), 0x7feb352d);
  v = Math.imul(v ^ (v >>> 15), 0x846ca68b);
  return (v ^ (v >>> 16)) >>> 0;
}

function extendTone(index) {
  const hue = (index * 137.507764 * Math.PI) / 180;
  const light = 0.675 + ((index * 3) % 7) * 0.008;
  let chroma = 0.105 + (index % 4) * 0.006;
  for (;;) {
    const a = chroma * Math.cos(hue);
    const b = chroma * Math.sin(hue);
    const l = (light + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (light - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (light - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (rgb.every((v) => v >= 0 && v <= 1)) {
      const hex =
        "#" +
        rgb
          .map((v) =>
            Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255)
              .toString(16)
              .padStart(2, "0")
          )
          .join("")
          .toUpperCase();
      return tone(hex);
    }
    chroma *= 0.95;
  }
}

function assignDeterministicColors(identities, role = "category") {
  const norm = (k) => k.normalize("NFC").trim();
  const names = [...new Set(identities.map(norm))].sort();
  const lightnessPenalty = (item) => Number(role === "metric" && item.lab[0] > 0.785);
  const result = Object.create(null);

  const candidates = [...CATALOG_TONES];
  const occupied = new Set(candidates.map((t) => t.hex));
  for (let i = 0; candidates.length < names.length; i++) {
    const next = extendTone(i);
    if (occupied.has(next.hex)) continue;
    occupied.add(next.hex);
    candidates.push(next);
  }

  if (names.length <= CATALOG_TONES.length) {
    const ordered = names.map((key) =>
      [...candidates].sort(
        (a, b) => lightnessPenalty(a) - lightnessPenalty(b) || drawRank(role, key, a.hex) - drawRank(role, key, b.hex)
      )
    );
    for (const strength of [1, 0.9, 0.8, 0.67, 0.5, 0.35, 0]) {
      const minGap = 0.09 * strength;
      let attempts = 0;
      const chosen = [];
      const dfs = (idx) => {
        if (idx === names.length) return true;
        if (++attempts > 2048) return false;
        for (const item of ordered[idx]) {
          if (!chosen.every((other) => other.hex !== item.hex && gap(item, other) >= minGap)) continue;
          chosen.push(item);
          if (dfs(idx + 1)) return true;
          chosen.pop();
        }
        return false;
      };
      if (dfs(0)) {
        names.forEach((k, i) => { result[k] = chosen[i].hex; });
        for (const orig of identities) result[orig] = result[norm(orig)];
        return result;
      }
    }
  }
  names.forEach((k, i) => { result[k] = candidates[i].hex; });
  for (const orig of identities) result[orig] = result[norm(orig)];
  return result;
}

const CAT_BY_X = new Set(["column", "bar", "pie", "donut", "ranking", "funnel", "treemap", "boxplot", "progress"]);
const NUMERIC_TYPES = new Set(["number", "integer", "decimal", "currency", "percentage"]);
const COLOR_MEANINGS = new Set(["category", "magnitude", "deviation", "status"]);
const STATUS_ROLES = new Set(["positive", "negative", "warning", "neutral"]);
const Y_MARKS = new Set(["line", "column", "area"]);
const Y_AXES = new Set(["left", "right"]);
const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export function validateAndPrepareChart(input) {
  if (!input || typeof input !== "object") throw new Error("缺少有效的图表参数对象");
  const title = String(input.title ?? "").trim();
  if (!title) throw new Error("图表 title 不能为空");
  const def = input.definition;
  if (!def || typeof def !== "object") throw new Error("缺少 definition 图表编码定义");
  if (!CHART_TYPES.includes(def.type)) {
    throw new Error(`不支持的图表类型“${def.type}”。支持类型：${CHART_TYPES.join(", ")}`);
  }
  if (typeof def.xField !== "string" || !def.xField.trim()) {
    throw new Error("definition.xField 不能为空");
  }
  if (!Array.isArray(def.yFields) || def.yFields.length === 0) {
    throw new Error("definition.yFields 至少需要包含 1 项数值字段");
  }
  for (const yf of def.yFields) {
    if (!yf || typeof yf !== "object" || typeof yf.field !== "string" || !yf.field.trim()) {
      throw new Error("definition.yFields 每项必须包含有效的 field 字段名");
    }
    if (yf.mark !== undefined && !Y_MARKS.has(yf.mark)) {
      throw new Error(`不支持的 yFields.mark：“${yf.mark}”`);
    }
    if (yf.axis !== undefined && !Y_AXES.has(yf.axis)) {
      throw new Error(`不支持的 yFields.axis：“${yf.axis}”`);
    }
  }
  if (def.colorMeaning !== undefined && !COLOR_MEANINGS.has(def.colorMeaning)) {
    throw new Error(`不支持的 colorMeaning：“${def.colorMeaning}”`);
  }
  if (def.areaMode !== undefined && def.areaMode !== "independent" && def.areaMode !== "stacked") {
    throw new Error(`不支持的 areaMode：“${def.areaMode}”`);
  }
  if (def.totalRows !== undefined) {
    if (!Array.isArray(def.totalRows) || !def.totalRows.every((n) => Number.isInteger(n) && n >= 0)) {
      throw new Error("totalRows 必须是非负整数数组");
    }
  }
  if (def.threshold !== undefined && (typeof def.threshold !== "number" || !Number.isFinite(def.threshold) || def.threshold < 1 || def.threshold > 100)) {
    throw new Error("threshold 必须是 1 到 100 之间的有效数值");
  }
  if (def.targetValue !== undefined && (typeof def.targetValue !== "number" || !Number.isFinite(def.targetValue) || def.targetValue <= 0)) {
    throw new Error("targetValue 必须是大于 0 的有效数值");
  }
  if (def.center !== undefined && (typeof def.center !== "number" || !Number.isFinite(def.center))) {
    throw new Error("center 必须是有效数值");
  }
  if (def.precision !== undefined && (!Number.isInteger(def.precision) || def.precision < 0 || def.precision > 12)) {
    throw new Error("precision 必须是 0 到 12 之间的整数");
  }
  if (def.statusRoles !== undefined) {
    if (!def.statusRoles || typeof def.statusRoles !== "object" || Array.isArray(def.statusRoles)) {
      throw new Error("statusRoles 必须是键值对对象");
    }
    for (const roleVal of Object.values(def.statusRoles)) {
      if (!STATUS_ROLES.has(roleVal)) {
        throw new Error(`statusRoles 包含不支持的状态语义：“${roleVal}”`);
      }
    }
  }
  const rows = Array.isArray(input.rows) ? input.rows : Array.isArray(input.data?.rows) ? input.data.rows : null;
  if (!rows) throw new Error("缺少 rows 数据行数组（或请传入有效的 sourceFile）");

  const numericHints = new Set(def.yFields.map((y) => y.field));
  if (def.type === "scatter") numericHints.add(def.xField);

  const rawFields = Array.isArray(input.fields) ? input.fields : Array.isArray(input.data?.fields) ? input.data.fields : null;
  const keys = [];
  const seen = new Set();
  const VALID_FIELD_TYPES = new Set([
    "text",
    "identifier",
    "number",
    "integer",
    "decimal",
    "currency",
    "percentage",
    "boolean",
    "date",
  ]);
  const isChartCellPrimitive = (v) =>
    v === null || v === undefined || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      throw new Error(`第 ${i + 1} 行数据必须为对象记录`);
    }
    for (const [k, v] of Object.entries(r)) {
      if (!isChartCellPrimitive(v)) {
        throw new Error(`第 ${i + 1} 行字段“${k}”包含不支持的嵌套对象、数组或非有限数值，请展平为字符串、数字或布尔值`);
      }
      if (!seen.has(k)) { seen.add(k); keys.push(k); }
    }
  }
  const fields = rawFields && rawFields.length > 0
    ? rawFields.map((f) => {
        const resolvedType = f.type || (numericHints.has(f.id) ? "number" : "text");
        if (!VALID_FIELD_TYPES.has(resolvedType)) {
          throw new Error(`字段“${f.id}”的类型“${resolvedType}”无效。允许类型：${[...VALID_FIELD_TYPES].join("、")}`);
        }
        return {
          id: String(f.id),
          name: String(f.name || f.id).trim(),
          type: resolvedType,
          ...(f.unitLabel ? { unitLabel: String(f.unitLabel) } : {}),
        };
      })
    : keys.map((k) => {
        const vals = rows.map((r) => r?.[k]).filter((v) => v !== null && v !== undefined);
        const allBool = vals.length > 0 && vals.every((v) => typeof v === "boolean");
        const allPct = vals.length > 0 && vals.every((v) => typeof v === "string" && v.trim().endsWith("%") && plotNum(v) !== null);
        const allNum = vals.length > 0 && vals.every((v) => typeof v === "number" || (typeof v === "string" && plotNum(v) !== null));
        return {
          id: k,
          name: k,
          type: allBool ? "boolean" : allPct ? "percentage" : allNum || (vals.length === 0 && numericHints.has(k)) ? "number" : "text",
        };
      });

  const resolveId = (key) => {
    const exact = fields.find((f) => f.id === key);
    if (exact) return exact.id;
    const byName = fields.filter((f) => f.name === key);
    return byName.length === 1 ? byName[0].id : key;
  };

  const normDef = {
    type: def.type,
    xField: resolveId(def.xField),
    yFields: def.yFields.map((yf) => ({
      field: resolveId(yf.field),
      ...(yf.label ? { label: String(yf.label) } : {}),
      ...(yf.mark ? { mark: yf.mark } : {}),
      ...(yf.axis ? { axis: yf.axis } : {}),
    })),
    ...(def.seriesField ? { seriesField: resolveId(def.seriesField) } : {}),
    ...(def.parentField ? { parentField: resolveId(def.parentField) } : {}),
    ...(def.totalField ? { totalField: resolveId(def.totalField) } : {}),
    ...(Array.isArray(def.totalRows) ? { totalRows: def.totalRows } : {}),
    ...(typeof def.threshold === "number" ? { threshold: def.threshold } : {}),
    ...(typeof def.targetValue === "number" ? { targetValue: def.targetValue } : {}),
    ...(def.areaMode ? { areaMode: def.areaMode } : {}),
    colorMeaning: def.colorMeaning || "category",
    ...(def.colorField ? { colorField: resolveId(def.colorField) } : {}),
    ...(typeof def.center === "number" ? { center: def.center } : {}),
    ...(def.statusRoles ? { statusRoles: def.statusRoles } : {}),
    ...(def.xLabel ? { xLabel: String(def.xLabel) } : {}),
    ...(def.yLabel ? { yLabel: String(def.yLabel) } : {}),
    ...(def.unit ? { unit: String(def.unit) } : {}),
    ...(typeof def.precision === "number" ? { precision: def.precision } : {}),
  };

  const fieldMap = new Map(fields.map((f) => [f.id, f]));
  for (const fid of [
    normDef.xField,
    ...normDef.yFields.map((f) => f.field),
    ...(normDef.seriesField ? [normDef.seriesField] : []),
    ...(normDef.parentField ? [normDef.parentField] : []),
    ...(normDef.totalField ? [normDef.totalField] : []),
    ...(normDef.colorField ? [normDef.colorField] : []),
  ]) {
    if (!fieldMap.has(fid)) {
      throw new Error(`图表字段“${fid}”不在数据列中。可用字段：${fields.map((f) => f.id).join("、")}`);
    }
  }

  if (normDef.areaMode !== undefined && normDef.type !== "area") {
    throw new Error("只有面积图（area）支持 areaMode 参数");
  }
  if (normDef.parentField !== undefined && normDef.type !== "treemap") {
    throw new Error("只有矩形树图（treemap）支持一级分组字段 parentField");
  }
  if ((normDef.totalField !== undefined || normDef.totalRows !== undefined) && normDef.type !== "waterfall") {
    throw new Error("只有瀑布图（waterfall）支持累计行标记 totalField / totalRows");
  }
  if (normDef.threshold !== undefined && normDef.type !== "pareto") {
    throw new Error("只有帕累托图（pareto）支持累计占比阈值 threshold");
  }
  if (normDef.targetValue !== undefined && normDef.type !== "progress") {
    throw new Error("只有进度图（progress）支持目标值 targetValue");
  }
  if (normDef.yFields.some((yf) => !NUMERIC_TYPES.has(fieldMap.get(yf.field)?.type))) {
    throw new Error("yFields 必须指向数值型列（请检查该列是否包含非数值文本）");
  }
  if (normDef.type === "scatter" && !NUMERIC_TYPES.has(fieldMap.get(normDef.xField)?.type)) {
    throw new Error("散点图（scatter）的 xField 必须为数值型列");
  }
  if ((normDef.type === "pie" || normDef.type === "donut") && normDef.yFields.length !== 1) {
    throw new Error("饼图和环图仅接受 1 项数值字段");
  }
  if (["ranking", "funnel", "waterfall", "treemap", "histogram"].includes(normDef.type) && normDef.yFields.length !== 1) {
    throw new Error(`图表类型“${normDef.type}”需要恰好 1 项数值字段`);
  }
  if (normDef.type === "pareto" && normDef.yFields.length > 2) {
    throw new Error("帕累托图（pareto）最多接受贡献值与累计占比 2 项数值字段");
  }
  const reqIds = [
    normDef.xField,
    ...normDef.yFields.map((y) => y.field),
    ...(normDef.seriesField ? [normDef.seriesField] : []),
    ...(normDef.parentField ? [normDef.parentField] : []),
    ...(normDef.colorField ? [normDef.colorField] : []),
  ];
  const normRows = rows.map((r, idx) => {
    const out = {};
    for (const f of fields) {
      if (Object.hasOwn(r, f.id)) out[f.id] = r[f.id] ?? null;
      else if (Object.hasOwn(r, f.name)) out[f.id] = r[f.name] ?? null;
    }
    for (const reqId of reqIds) {
      if (!Object.hasOwn(out, reqId) || out[reqId] === undefined) {
        throw new Error(`第 ${idx + 1} 行缺少字段“${reqId}”`);
      }
    }
    return out;
  });

  if (["pie", "donut", "funnel", "treemap", "pareto", "histogram"].includes(normDef.type)) {
    const yf = normDef.yFields[0].field;
    if (normRows.some((r) => { const v = plotNum(r[yf]); return v !== null && v < 0; })) {
      throw new Error(`图表类型“${normDef.type}”不能包含负值，请改用柱形图、偏差条形图或瀑布图`);
    }
  }
  if (normDef.colorMeaning === "deviation" && normDef.center === undefined) {
    throw new Error("偏差配色（colorMeaning='deviation'）必须显式指定比较基准 center");
  }
  if (normDef.colorMeaning === "status" && (!normDef.colorField || !normDef.statusRoles)) {
    throw new Error("状态配色（colorMeaning='status'）必须同时提供 colorField 与 statusRoles 映射");
  }
  if (normDef.type === "heatmap") {
    if (!normDef.seriesField || normDef.yFields.length !== 1) {
      throw new Error("热力图（heatmap）需要 xField、seriesField 和 1 项 yField");
    }
    const cells = new Set();
    for (const r of normRows) {
      const k = JSON.stringify([catLabel(r[normDef.seriesField]), catLabel(r[normDef.xField])]);
      if (cells.has(k)) throw new Error("热力图每个 (xField, seriesField) 组合必须唯一，请先聚合重复行");
      cells.add(k);
    }
  }
  if (normDef.areaMode === "stacked") {
    if (
      !normDef.seriesField ||
      normDef.yFields.length !== 1 ||
      normDef.colorMeaning !== "category" ||
      (normDef.colorField && normDef.colorField !== normDef.seriesField)
    ) {
      throw new Error("堆叠面积图需要 1 个 yField 与用作分类的 seriesField");
    }
    const cells = new Set();
    for (const r of normRows) {
      const k = JSON.stringify([r[normDef.xField], r[normDef.seriesField]]);
      if (cells.has(k) || r[normDef.yFields[0].field] == null) {
        throw new Error("堆叠面积图要求每个横轴与系列组合唯一且非空");
      }
      cells.add(k);
    }
  }
  if (normDef.type === "boxplot" && normDef.yFields.length !== 1 && normDef.yFields.length !== 5) {
    throw new Error("箱线图（boxplot）需要 1 列原始样本或 5 列分位数");
  }
  if (normDef.type === "radar") {
    const axCount = new Set(normRows.map((r) => catLabel(r[normDef.xField]))).size;
    if (normRows.length > 0 && axCount < 3) throw new Error("雷达图（radar）至少需要 3 个不同维度");
  }
  if (normDef.type === "progress") {
    if (normDef.yFields.length > 2) throw new Error("进度图最多接受 2 项 yFields");
    if (normDef.yFields.length === 1 && normDef.targetValue === undefined && fieldMap.get(normDef.yFields[0].field)?.type !== "percentage") {
      throw new Error("进度图单列非百分比模式必须提供正数 targetValue");
    }
  }

  const cats = new Set();
  const catByX = CAT_BY_X.has(normDef.type);
  for (const r of normRows) {
    for (const s of normDef.yFields) {
      const sName = s.label || fieldMap.get(s.field)?.name || s.field;
      const sVal = normDef.seriesField ? catLabel(r[normDef.seriesField]) : "";
      const pVal = normDef.parentField ? catLabel(r[normDef.parentField]) : sVal;
      const c = normDef.type === "treemap"
        ? pVal || catLabel(r[normDef.xField])
        : normDef.colorMeaning === "category" && normDef.colorField
          ? catLabel(r[normDef.colorField])
          : sVal
            ? `${sVal}${normDef.yFields.length > 1 ? ` · ${sName}` : ""}`
            : normDef.yFields.length > 1 || !catByX
              ? sName
              : catLabel(r[normDef.xField]);
      cats.add(c);
    }
  }
  const role = !normDef.colorField && !normDef.seriesField && !catByX ? "metric" : "category";
  const categoryColors = assignDeterministicColors([...cats], role);

  return {
    id: String(input.id || `chart-${Math.random().toString(36).slice(2, 10)}`),
    kind: "chart",
    title,
    ...(input.subtitle ? { subtitle: String(input.subtitle).trim() } : {}),
    ...(input.description ? { description: String(input.description).trim() } : {}),
    ...(input.sourceNote ? { sourceNote: String(input.sourceNote).trim() } : {}),
    definition: normDef,
    data: { fields, rows: normRows },
    categoryColors,
  };
}

const SENSITIVE_SEGMENT_RE =
  /^(?:\.env(?:\..+)?|credentials\.json|\.netrc|\.npmrc|\.pypirc|id_rsa|id_ed25519|id_ecdsa)$|\.(?:pem|key)$/i;

async function resolveSafeWorkspacePath(projectRoot, rawRelPath, allowMissing = false) {
  if (!projectRoot || !String(projectRoot).trim()) {
    throw new Error("当前会话未绑定工作空间目录，无法读写相对文件");
  }
  const cleanRaw = String(rawRelPath ?? "").trim();
  if (!cleanRaw || cleanRaw.endsWith("/") || cleanRaw.endsWith("\\")) {
    throw new Error("无效的工作空间文件路径");
  }
  const realRoot = await realpath(projectRoot);
  if (!(await lstat(realRoot)).isDirectory()) {
    throw new Error("工作空间根目录无效");
  }
  let candidate = isAbsolute(cleanRaw) ? resolve(cleanRaw) : resolve(realRoot, cleanRaw);
  let rel = relative(realRoot, candidate);
  if (
    isAbsolute(cleanRaw) &&
    process.platform === "darwin" &&
    (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) &&
    /^\/(?:tmp|var|etc)(?:\/|$)/i.test(candidate)
  ) {
    const privateCandidate = `/private${candidate}`;
    const privateRel = relative(realRoot, privateCandidate);
    if (privateRel && privateRel !== ".." && !privateRel.startsWith(`..${sep}`) && !isAbsolute(privateRel)) {
      candidate = privateCandidate;
      rel = privateRel;
    }
  }
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("文件路径超出当前工作空间目录范围");
  }
  const parts = rel.split(sep);
  for (const part of parts) {
    if (SENSITIVE_SEGMENT_RE.test(part)) {
      throw new Error(`拒绝访问受保护敏感文件：${part}`);
    }
  }
  let current = realRoot;
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error("工作空间图表文件操作不支持符号链接");
      }
    } catch (err) {
      if (allowMissing && err && typeof err === "object" && err.code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
  return { realRoot, safeTarget: candidate, rel: parts.join("/") };
}

function parseDelimitedText(text, sepChar, maxRows) {
  const rows = [];
  let row = [], cur = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sepChar) {
      row.push(cur.trim()); cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur.trim()); cur = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      if (rows.length > maxRows + 1) break;
    } else {
      cur += ch;
    }
  }
  if (cur.length || row.length) {
    row.push(cur.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h, idx) => h || `col_${idx + 1}`);
  return rows.slice(1, maxRows + 1).map((cells) => {
    const obj = {};
    headers.forEach((h, idx) => {
      const raw = cells[idx] ?? "";
      if (raw === "") { obj[h] = null; return; }
      const isStrictNum = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(raw) && !/^0\d+$/.test(raw);
      const n = isStrictNum ? Number(raw.replace(/,/g, "")) : NaN;
      obj[h] = Number.isFinite(n) ? n : raw;
    });
    return obj;
  });
}

function readZipEntries(buf) {
  const entries = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("无效的 .xlsx ZIP 文件结构");
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  let totalInflated = 0;
  for (let i = 0; i < total; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen > buf.length) throw new Error("损坏的 .xlsx 目录项");
    const name = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) throw new Error(".xlsx 工作表内容超过安全大小上限");
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error("损坏的 .xlsx 本地文件头");
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new Error("损坏的 .xlsx 压缩数据区间");
    const slice = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = slice;
    else if (method === 8) data = inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    else continue;
    totalInflated += data.byteLength;
    if (totalInflated > MAX_ZIP_TOTAL_BYTES) throw new Error(".xlsx 解压总大小超过安全上限");
    entries.set(name, data);
  }
  return entries;
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function readXmlAttr(attrs, attrName) {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? "") : "";
}

function normalizeXlsxTarget(target) {
  const cleaned = String(target || "").trim().replaceAll("\\", "/");
  if (!cleaned) return "";
  const joined = cleaned.startsWith("/") ? cleaned.slice(1) : posix.join("xl", cleaned);
  const normalized = posix.normalize(joined).replace(/^\/+/, "");
  return normalized.startsWith("..") ? "" : normalized;
}

function colLettersToIndex(ref) {
  const letters = (/^[A-Z]+/i.exec(ref)?.[0] || "A").toUpperCase();
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

function parseXlsxRows(buf, requestedSheet, maxRows) {
  const zip = readZipEntries(buf);
  const shared = [];
  const sstXml = zip.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  for (const si of sstXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const cleanedSi = si[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
    const parts = [...cleanedSi.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
    shared.push(parts.join(""));
  }
  const wbXml = zip.get("xl/workbook.xml")?.toString("utf8") || "";
  const relsXml = zip.get("xl/_rels/workbook.xml.rels")?.toString("utf8") || "";
  const relMap = new Map();
  for (const rm of relsXml.matchAll(/<Relationship\b([^>]+?)\/?>/gi)) {
    const id = readXmlAttr(rm[1], "Id");
    const target = readXmlAttr(rm[1], "Target");
    if (id && target) relMap.set(id, target);
  }
  const sheets = [];
  for (const sm of wbXml.matchAll(/<sheet\b([^>]+?)\/?>/gi)) {
    const name = readXmlAttr(sm[1], "name");
    const rId = readXmlAttr(sm[1], "r:id");
    if (name && rId) {
      const targetPath = normalizeXlsxTarget(relMap.get(rId) || "");
      if (targetPath) sheets.push({ name, targetPath });
    }
  }
  const cleanRequested = typeof requestedSheet === "string" ? requestedSheet.trim() : "";
  let sheetPath = "";
  if (cleanRequested) {
    const matched = sheets.find((s) => s.name.trim().toLowerCase() === cleanRequested.toLowerCase());
    if (!matched) {
      const available = sheets.map((s) => s.name).join("、");
      throw new Error(
        available
          ? `未找到工作表“${cleanRequested}”。可用工作表：${available}`
          : `未找到工作表“${cleanRequested}”`
      );
    }
    sheetPath = matched.targetPath;
  } else {
    sheetPath = sheets[0]?.targetPath || "xl/worksheets/sheet1.xml";
  }
  const wsXml = zip.get(sheetPath)?.toString("utf8");
  if (!wsXml) throw new Error(`未找到工作表数据：${cleanRequested || "Sheet1"}`);
  const matrix = [];
  let maxCols = 0;
  for (const rm of wsXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const rowArr = [];
    let implicitCol = 0;
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], inner = cm[2] ?? "";
      const refMatch = /\br="([A-Z]+\d+)"/i.exec(attrs);
      const cIdx = refMatch ? colLettersToIndex(refMatch[1]) : implicitCol;
      implicitCol = cIdx + 1;
      const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] || "";
      let val = null;
      if (!inner) {
        rowArr[cIdx] = null;
        continue;
      }
      if (cellType === "inlineStr") {
        val = [...inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => decodeXmlEntities(m[1]))
          .join("");
      } else {
        const rawV = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        if (rawV !== undefined) {
          if (cellType === "s") val = shared[Number(rawV)] ?? rawV;
          else if (cellType === "b") val = rawV === "1";
          else if (cellType === "str" || cellType === "e") val = decodeXmlEntities(rawV);
          else {
            const num = Number(rawV);
            val = Number.isFinite(num) ? num : decodeXmlEntities(rawV);
          }
        }
      }
      rowArr[cIdx] = val;
    }
    if (rowArr.length > maxCols) maxCols = rowArr.length;
    if (rowArr.some((v) => v !== null && v !== undefined && String(v).trim() !== "")) {
      matrix.push(rowArr);
      if (matrix.length > maxRows + 1) break;
    }
  }
  if (matrix.length < 2) return [];
  const headerRow = matrix[0];
  const headers = [];
  for (let i = 0; i < maxCols; i++) {
    const rawH = headerRow[i];
    const cleanH = rawH === null || rawH === undefined ? "" : String(rawH).trim();
    headers.push(cleanH || `col_${i + 1}`);
  }
  return matrix.slice(1, maxRows + 1).map((r) => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = r[i] ?? null;
    }
    return obj;
  });
}

async function readBoundedRegularFile(filePath, maxBytes) {
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("目标路径不是普通文件");
    if (info.size > maxBytes) {
      throw new Error(`数据文件超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 安全读取上限`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function loadRowsFromWorkspaceFile(projectRoot, sourceFile, sheet, maxRows = 200) {
  const { safeTarget } = await resolveSafeWorkspacePath(projectRoot, sourceFile, false);
  const ext = extname(safeTarget).toLowerCase();
  const cap = Math.max(1, Math.min(2000, Math.trunc(maxRows || 200)));
  if (ext === ".csv" || ext === ".tsv") {
    const text = (await readBoundedRegularFile(safeTarget, MAX_SOURCE_FILE_BYTES)).toString("utf8");
    return parseDelimitedText(text, ext === ".tsv" ? "\t" : ",", cap);
  }
  if (ext === ".json") {
    const parsed = JSON.parse((await readBoundedRegularFile(safeTarget, MAX_SOURCE_FILE_BYTES)).toString("utf8"));
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rows) ? parsed.rows : Array.isArray(parsed?.data?.rows) ? parsed.data.rows : null;
    if (!arr) throw new Error("JSON 文件未包含 rows 数组");
    return arr.slice(0, cap);
  }
  if (ext === ".xlsx") {
    const buf = await readBoundedRegularFile(safeTarget, MAX_SOURCE_FILE_BYTES);
    return parseXlsxRows(buf, sheet, cap);
  }
  throw new Error(`暂不支持从 ${ext || "该格式"} 直接提取图表行，请提供 .csv / .tsv / .json / .xlsx 或传入 rows`);
}

export async function saveChartToWorkspaceFile(projectRoot, saveAs, chartBlock) {
  const trimmed = String(saveAs ?? "").trim();
  if (!trimmed || trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    throw new Error("saveAs 必须指定有效的 .vchart 文件路径");
  }
  const cleanRel = trimmed.toLowerCase().endsWith(".vchart") ? trimmed : `${trimmed}.vchart`;
  const fileBase = basename(cleanRel);
  if (!fileBase || fileBase === ".vchart" || fileBase === "." || fileBase === "..") {
    throw new Error("saveAs 文件名无效");
  }
  const firstCheck = await resolveSafeWorkspacePath(projectRoot, cleanRel, true);
  await mkdir(dirname(firstCheck.safeTarget), { recursive: true });
  const { realRoot, safeTarget } = await resolveSafeWorkspacePath(projectRoot, cleanRel, true);
  const existing = await lstat(safeTarget).catch(() => null);
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new Error("saveAs 目标路径不能是目录或符号链接");
  }
  const handle = await open(
    safeTarget,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW,
    0o666
  );
  try {
    await handle.writeFile(JSON.stringify(chartBlock, null, 2) + "\n", "utf8");
  } finally {
    await handle.close();
  }
  return relative(realRoot, safeTarget).split(sep).join("/");
}
