---
name: veloom-charts
description: 使用 Evercalc 同源 Airy Modern 18 类数据图表规范在对话内联卡片、工作空间 .vchart 画布及 Word/PPT 报告中生成高水准可视化图表。
---

# Veloom Airy Modern 数据图表规范（18 类标准范式）

当用户需要趋势分析、分类对比、占比拆解、漏斗留存、增减瀑布、分布检验或经营仪表盘时，优先使用本插件的标准化图表范式，**严禁手写粗糙的 ASCII 图或随意拼凑原始 hex 颜色**。

## 一、核心视觉与数据铁律（Host-Owned Airy Modern）

1. **禁止模型传入任意 CSS/Hex 颜色**：图表配色完全由宿主按 Oklab 感知对比度从 **Airy Modern 16 色板**（亮/暗双主题校准）确定性分配。你只需声明业务语义 `colorMeaning`（`"category"` | `"magnitude"` | `"deviation"` | `"status"`）。
2. **严格数据不变量（违反将直接报错拦截）**：
   - **禁止用默认值掩盖缺失**：每个引用的字段在每行必须显式存在（空值传 `null`，不得静默填 `0`）。
   - **非负约束**：`pie`、`donut`、`funnel`、`treemap`、`pareto`、`histogram` 严禁包含负数；含负贡献请改用 `waterfall`、`column` 或偏差模式 `bar`。
   - **偏差基准必填**：`colorMeaning: "deviation"` 必须显式传入业务比较基准 `center`（如目标值 `100` 或盈亏线 `0`）。
   - **唯一单元格约束**：`heatmap` 与 `areaMode: "stacked"` 的每个 `(xField, seriesField)` 组合必须唯一，重复明细需先聚合再绘图。
   - **维度下限**：`radar` 至少需要 3 个不同维度；`boxplot` 的 `yFields` 只能是 1 列原始样本或 `[下须, Q1, 中位数, Q3, 上须]` 5 列分位数；`progress` 单列非百分比时必须传 `targetValue`。

## 二、18 类图表选型速查表

| 业务问题 | `definition.type` | 关键字段编码 |
| --- | --- | --- |
| 连续时间/阶段趋势 | `line` | `xField` + 1..N 个 `yFields`（或 `seriesField`） |
| 趋势体量 / 累计结构演变 | `area` | `areaMode: "independent"` 或 `"stacked"`（堆叠需 1 个 `yField` + `seriesField`） |
| 离散类别对比（≤12 项） | `column` | 单系列正值自动绘制均值虚线 |
| 长标签对比 / 目标正负偏差 | `bar` | 偏差零轴图传 `colorMeaning: "deviation", center: <基准>` |
| 规模 + 比率双量纲同图 | `combo` | 2+ 个 `yFields`，分别声明 `mark: "column"\|"line"\|"area"` 与 `axis: "left"\|"right"` |
| 少量类别占比（≤6 项） | `pie` / `donut` | 1 个非负 `yField`；`donut` 带中心动态汇总与三列联动账本 |
| Top-N 榜单排名 | `ranking` | 1 个 `yField`，自动降序并为前 3 名绘制染色领奖台徽章 |
| 多阶段递进转化留存 | `funnel` | 按业务阶段顺序排列行，自动计算上步转化率与整体转化率 |
| 期初到期末正负贡献拆解 | `waterfall` | 用 `totalField` 或 `totalRows: [0, N-1]` 标记期初/期末合计柱（自动绘 45° 斜线纹理） |
| 双维交叉矩阵分布 | `heatmap` | `xField`（列）+ `seriesField`（行）+ 1 个数值 `yField` |
| 多分类或二级层级占比 | `treemap` | `xField`（子项）+ 可选 `parentField`（一级分组）+ 1 个正数 `yField` |
| 二八法则核心因子识别 | `pareto` | 1 个贡献值 `yField` + 可选 `threshold`（默认 `80`） |
| 多组中位数/四分位与离群值 | `boxplot` | `xField`（组名）+ 1 列原始样本或 5 列分位数 |
| 连续区间频数分布 | `histogram` | `xField`（分箱标签如 `"0-10"`）+ 1 个频数 `yField`，自动绘制中位区间胶囊 |
| 双连续数值相关性与象限 | `scatter` | 数值型 `xField` + 数值型 `yFields`，≥3 点自动绘均值十字线与高值象限 |
| 多维能力/画像均衡度 | `radar` | 至少 3 个维度的 `xField` + 1..N 个系列 |
| KPI 目标达成度 | `progress` | 单行自动渲染 224° 精密仪表盘，多行渲染渐变胶囊进度条 |

## 三、三种交付方式（推荐先调用 `veloom_chart_render` 校验并锁定配色）

1. **对话内联交互图表**：
   调用 MCP 工具 `veloom_chart_render`（可直接传 `rows`，或传 `sourceFile: "data/xxx.xlsx"` 直接读取工作空间表格），将工具返回的 ```veloom-chart 代码块原样粘贴到回复正文中，前端会自动渲染可悬停提示、查看数据快照、导出 SVG/2x PNG 及右栏放大的交互图表卡片。
2. **独立 `.vchart` 工作空间文件**：
   调用 `veloom_chart_render` 时传入 `saveAs: "charts/经营复盘.vchart"`，用户即可在右侧工作台画布中随时打开预览并点选数据项向 AI 追问。
3. **Word (`.docx`) / PowerPoint (`.pptx`) 高清图表直出**：
   在调用 `veloom_generate_docx` 或 `veloom_generate_pptx` 时，直接在 `markdown` 参数中嵌入 ```veloom-chart 代码块（或在结构化 `sections[].chart` / `slides[].chart` 中传入图表对象），宿主会自动按 2x Retina 分辨率栅格化为高清图表嵌入文档与幻灯片中。
