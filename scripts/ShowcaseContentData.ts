import type {
  DocxGenerationInput,
  PptxGenerationInput,
  XlsxGenerationInput,
} from "../packages/shared/src/OfficeDeliverables.js";
import type { MindMapGenerationInput } from "../packages/shared/src/MindmapGenerator.js";
import type { FlexibleChartInput } from "../packages/shared/src/charts/ChartSchema.js";

/**
 * Cohesive virtual enterprise dataset for Veloom's dual-purpose Showcase & E2E Master Kit:
 * "云帆科技 · 2026 年度经营复盘与新品发布筹备" (zero real PII/secrets, all figures cross-check).
 */

export const SHOWCASE_PROJECT_NAME = "云帆科技-2026年度复盘与新品发布";
export const BOUNDARY_ROOT_NAME = "外置边界测试夹";

export const COMBO_REVENUE_CHART: FlexibleChartInput = {
  id: "chart-quarterly-revenue-margin",
  title: "2026 季度营收规模与毛利率趋势",
  subtitle: "左轴：营收（万元） · 右轴：综合毛利率（%）",
  description:
    "全年营收 4,830 万元，Q4 单季达 1,680 万元；伴随企业版私有化组件复用，毛利率稳步提升至 73.4%。",
  sourceNote: "数据来源：表格/云帆2026年度经营与试点数据看板.xlsx · 经营总览",
  definition: {
    type: "combo",
    xField: "quarter",
    yFields: [
      { field: "revenue", label: "季度营收（万元）", mark: "column", axis: "left" },
      { field: "marginPct", label: "综合毛利率（%）", mark: "line", axis: "right" },
    ],
    colorMeaning: "category",
    xLabel: "季度",
    yLabel: "万元 / %",
  },
  rows: [
    { quarter: "2026 Q1", revenue: 820, marginPct: 68.2 },
    { quarter: "2026 Q2", revenue: 1040, marginPct: 70.5 },
    { quarter: "2026 Q3", revenue: 1290, marginPct: 71.8 },
    { quarter: "2026 Q4", revenue: 1680, marginPct: 73.4 },
  ],
};

export const FUNNEL_CONVERSION_CHART: FlexibleChartInput = {
  id: "chart-enterprise-funnel",
  title: "云帆 3.0 企业版销售转化漏斗",
  subtitle: "2026 全年线索至正式签约各阶段留存（家）",
  description: "全年累计线索 4,200 家，最终签约 112 家（整体转化率 2.67%）；POC 到签约转化率达 51.4%。",
  sourceNote: "数据来源：数据原件/2026区域月度营收.csv & CRM 统计口径",
  definition: {
    type: "funnel",
    xField: "stage",
    yFields: [{ field: "accounts", label: "客户数（家）" }],
    colorMeaning: "category",
    unit: "家",
  },
  rows: [
    { stage: "市场线索", accounts: 4200 },
    { stage: "有效商机", accounts: 1260 },
    { stage: "方案演示", accounts: 520 },
    { stage: "POC 试点", accounts: 218 },
    { stage: "正式签约", accounts: 112 },
  ],
};

export const WATERFALL_PROFIT_CHART: FlexibleChartInput = {
  id: "chart-q4-profit-waterfall",
  title: "2026 Q4 经营净利润增减桥（万元）",
  subtitle: "从 Q3 经营净利基数 310 万拆解至 Q4 经营净利 408 万",
  description: "新增 ARR (+142万) 与老客增购 (+48万) 覆盖云算力、渠道返点与 3.0 研发投入，净增 +98 万元。",
  sourceNote:
    "数据来源：文档/云帆3.0企业版项目验收与复盘报告.docx · 第 1 章 & 演示/云帆2026复盘与2027路线图汇报.pptx · 第 7 页",
  definition: {
    type: "waterfall",
    xField: "item",
    yFields: [{ field: "delta", label: "金额（万元）" }],
    totalRows: [0, 6],
    colorMeaning: "category",
    unit: "万元",
  },
  rows: [
    { item: "Q3 净利基数", delta: 310 },
    { item: "新增企业ARR", delta: 142 },
    { item: "老客增购续约", delta: 48 },
    { item: "云算力与带宽", delta: -36 },
    { item: "渠道伙伴返点", delta: -22 },
    { item: "3.0 研发加投", delta: -34 },
    { item: "Q4 经营净利", delta: 408 },
  ],
};

export const REGION_DONUT_CHART: FlexibleChartInput = {
  id: "chart-region-donut",
  title: "2026 全年四大区域营收贡献占比",
  subtitle: "总营收 4,830 万元 · 华东与华南合计占 65.2%",
  description: "华东以 1,890 万元位列第一，海外试点区全年实现 600 万元突破。",
  sourceNote: "数据来源：表格/云帆2026年度经营与试点数据看板.xlsx · 区域业绩明细",
  definition: {
    type: "donut",
    xField: "region",
    yFields: [{ field: "revenue", label: "营收（万元）" }],
    colorMeaning: "category",
    unit: "万元",
  },
  rows: [
    { region: "华东区", revenue: 1890 },
    { region: "华南区", revenue: 1260 },
    { region: "华北区", revenue: 1080 },
    { region: "海外试点区", revenue: 600 },
  ],
};

export const SHOWCASE_LEARNING_GUIDE_MD = `# 00 · 从这里开始学习 Veloom（云帆科技实战案例）

欢迎打开 **云帆科技 · 2026 年度经营复盘与新品发布筹备** 实战工作区！本工作区里的每一份 Word、Excel、PPT、PDF、思维导图、图表与代码样例数据前后严格勾稽，所有文件全部保存在你亲自选择的本地文件夹中（随时可修改或移入系统废纸篓）。

> **3 分钟快速体验 / 3-Minute Quick Start**
> 1. **跨文档溯源提问 / Cross-Document Citations**：直接复制下方任务 1 发给 AI，体验跨 Word / Excel / PDF 的可点击锚点溯源（Copy Task 1 below to test clickable anchors across Word, Excel, and PDF）。
> 2. **空间多格式编辑与独立窗口 / Space & Detached Windows**：切到左侧「空间」，打开思维导图（\`.vmap\`）、表格（\`.xlsx\`）或汇报 PPT（\`.pptx\`），试试把标签拖出或右键「在独立窗口打开」（Open MindMap/Excel/PPT in Space and tear out a tab into an independent window）。
> 3. **计划模式与无损备份 / Plan Mode & Lossless Backup**：在对话输入框试试 \`/plan\`，或前往「设置 → 存储与备份」体验一键无损导出（\`.zip\` / 加密 \`.vbackup\`）与还原（Try \`/plan\` or Settings → Storage & Backup for lossless \`.zip\` / encrypted \`.vbackup\` export & restore）。

> 提示：所有数字与客户名（华晨物流、远景制造、恒安医药）均为虚构业务数据，可放心用于测试、演示与二次改编。

## 经营核心速览（用于核对跨文档溯源）

| 指标项 | 2026 全年 / Q4 口径 | 对应源文件锚点 |
| --- | --- | --- |
| 全年总营收 | **4,830 万元**（Q4 1,680 万元） | [数据看板 · 经营总览](表格/云帆2026年度经营与试点数据看板.xlsx#sheet=经营总览&cell=B6) |
| Q4 综合毛利率 | **73.4%**（全年均值 71.0%） | [验收与复盘报告 · 第 2 章](文档/云帆3.0企业版项目验收与复盘报告.docx#block=15) |
| 企业版签约客户 | **112 家**（NDR 116%，NPS 58） | [年度汇报 PPT · 第 3 页](演示/云帆2026复盘与2027路线图汇报.pptx#slide=3) |
| 云帆 3.0 计划发布日 | **2027-03-15**（预算 260 万元） | [产品白皮书 · 第 1 页](PDF/云帆3.0企业版产品白皮书与验收签核表.pdf#p1) |
| 晨会预算复核结论 | 市场与渠道预留 15% 机动项 | [晨会逐字稿 · 00:01](交互与素材/晨会逐字稿.md#t=00:01) |

## 项目协作脉络示意

\`\`\`mermaid
flowchart LR
  A["原始数据 CSV / Excel"] --> B["Airy Modern 图表 (.vchart)"]
  A --> C["Word 验收复盘报告"]
  B --> D["16:9 经营汇报 PPT"]
  C --> E["PDF 白皮书与签核表"]
  E --> F["云帆 3.0 正式发布 (2027-03-15)"]
\`\`\`

---

## 8 个实战学习任务（可直接复制发给 AI）

1. **跨文档深度复盘与锚点溯源**
   > 请同时阅读本项目的 Word 复盘报告、Excel 数据看板和 PDF 产品白皮书，汇总 2026 全年营收、Q4 毛利率、三大标杆试点客户的表现，并在结论中附上可点击的源文件精准锚点链接。
2. **Airy Modern 专业图表与 .vchart 画布**
   > 读取 \`数据原件/2026区域月度营收.csv\`，帮我在对话里画一张「华东 vs 华南季度增长对比」折线图，并把图表另存到 \`待整理文件/区域增长趋势.vchart\`。
3. **Surface 交互面板（可调参数试算）**
   > 基于 2026 年 112 家企业客户、客单价 43.1 万元、NDR 116% 的现状，给我做一个可交互的「2027 ARR 增长试算面板」，支持拖动新增客户数、续费率与客单价滑块实时联动曲线。
4. **Word 划词定点改稿 + 草稿对比采纳**
   > 在右栏打开 \`文档/云帆3.0企业版项目验收与复盘报告.docx\`，用鼠标划选「风险与遗留项」段落并点击「发给 AI」，让它把表述改写为面向董事会的精简执行摘要，通过草稿对比后一键采纳。
5. **Excel 整行/多单元格选区 + 原格式保真修订**
   > 打开 \`表格/云帆2026年度经营与试点数据看板.xlsx\`，拖拽选中「试点客户台账」中的偏差列带给 AI 分析异常原因；再让 AI 保留原有公式与数字格式，在「发布预算追踪」新增一条“安全渗透复测 12 万元”。
6. **PDF 表单填写、批注与合并**
   > 打开 \`PDF/云帆3.0企业版产品白皮书与验收签核表.pdf\`，让 AI 填写第 5 页的验收签核表单并在第 2 页高亮关键 SLA 指标；再试试把 \`PDF/附页-合规与等保说明.pdf\` 合并进去并添加“内部评审稿”水印。
7. **思维导图多节点选区修订 & PPT 轻量编排**
   > 打开 \`脑图/云帆2027年度战略与发布规划.vmap\`，框选 Q2 与 Q3 分支节点发给 AI 细化交付里程碑；再打开 \`演示/云帆2026复盘与2027路线图汇报.pptx\` 体验结构/版式双模式、缩放条与左侧缩略图拖拽调序。
8. **计划模式（/plan）、持续目标（/goal）与轻度编程**
   > 试试输入 \`/plan 检查 轻代码/BudgetCalc.ts 中的税费舍入边界问题并给修复方案\`；确认后退出计划模式并运行测试，或在右栏体验 Sidechat 独立追问与设置页「存储与备份」的无损导出恢复。
`;

export const SHOWCASE_DOCX_INPUT: DocxGenerationInput = {
  title: "云帆 3.0 企业版项目验收与 2026 年度复盘报告",
  subtitle: "阶段验收 · 经营指标 · 标杆试点 · 2027 发布准备",
  author: "云帆经营与产品办公室",
  date: "2026-12-28",
  includeCover: true,
  includeToc: true,
  sections: [
    {
      heading: "一、执行摘要与年度总览",
      level: 1,
      callout:
        "2026 全年实现营业收入 4,830 万元（同比增长 62.4%），Q4 单季达 1,680 万元；综合毛利率提升至 73.4%，企业版累计签约 112 家，净金额留存率（NDR）达 116%，客户净推荐值（NPS）升至 58。",
      paragraphs: [
        "过去十二个月中，云帆科技完成了从 2.3 企业版向 3.0 架构演进的关键跨越。研发侧聚焦多租户细粒度权限、异步大批量导出与离线容灾同步；商业化侧在物流、离散制造与生物医药三个重点行业跑通标杆交付。",
        "从季度节奏看，Q1 至 Q4 营收依次为 820 万元、1,040 万元、1,290 万元与 1,680 万元，连续四个季度保持环比 20% 以上增长。其中华东区（1,890 万元）与华南区（1,260 万元）合计贡献 65.2%，海外试点区首年突破 600 万元。",
        "经财务与经营分析团队交叉核验，Q4 经营净利润由 Q3 基数 310 万元增至 408 万元（净增 +98 万元），主要受益于新增企业 ARR (+142 万元) 与老客增购 (+48 万元)，完全覆盖云算力扩容 (-36 万元)、渠道返点 (-22 万元) 与 3.0 研发加投 (-34 万元)。",
      ],
    },
    {
      heading: "二、季度营收与毛利率趋势分析",
      level: 1,
      chart: COMBO_REVENUE_CHART,
      paragraphs: [
        "随着私有化部署镜像标准化及自动化巡检脚本上线，单客户实施人天由年初的 18 人天下降至 Q4 的 9.5 人天，推动综合毛利率从 Q1 的 68.2% 稳步攀升至 Q4 的 73.4%（全年算术均值 71.0%）。",
        "建议 2027 Q1 继续压缩定制化脚本比例，将标准模块交付率稳定在 85% 以上，以确保全年综合毛利率站稳 74% 区间。",
      ],
      table: {
        headers: ["季度", "营收（万元）", "综合毛利率", "期末签约客户", "季度 NPS", "实施均耗（人天）"],
        rows: [
          ["2026 Q1", "820", "68.2%", "42", "44", "18.0"],
          ["2026 Q2", "1,040", "70.5%", "58", "49", "14.5"],
          ["2026 Q3", "1,290", "71.8%", "79", "53", "11.8"],
          ["2026 Q4", "1,680", "73.4%", "112", "58", "9.5"],
        ],
      },
    },
    {
      heading: "三、三大标杆试点客户验收结果",
      level: 1,
      paragraphs: [
        "云帆 3.0 预发版本在华晨物流、远景制造与恒安医药三家头部试点客户完成了为期 60 天的生产级灰度验证，覆盖总计 3,200 个活跃席位与日均 42 万次 API 调用。",
        "三家客户核心 SLA 指标全部达标：核心查询接口 P95 延迟控制在 185ms 以内（目标 ≤ 250ms），大文件异步导出任务成功率 99.94%，审计日志覆盖 63 类敏感操作且零数据泄露事件。",
      ],
      table: {
        headers: ["试点客户", "所属行业", "上线席位", "合同金额（万）", "核心 P95 延迟", "验收结论"],
        rows: [
          ["华晨物流", "冷链与干线物流", "1,200", "156.0", "172 ms", "通过（已签增购意向）"],
          ["远景制造", "精密装备制造", "1,150", "142.5", "184 ms", "通过（待补车间离线包）"],
          ["恒安医药", "生物医药合规", "850", "118.0", "168 ms", "通过（通过 GxP 审计）"],
        ],
      },
    },
    {
      heading: "四、关键功能与安全合规验收明细",
      level: 1,
      bullets: [
        "细粒度 RBAC + ABAC 权限模型：支持按组织架构、项目空间与字段密级三级授权，全部 48 项越权渗透测试用例 100% 拦截。",
        "本地优先容灾与加密备份：支持单项目独立快照与 AES-256-GCM 口令加密完整包，实测 10,000 条消息与 2,000 条脉络记录还原耗时 < 1.8 秒。",
        "SSO 与身份治理：完成 OIDC / SAML 2.0 与钉钉/飞书/企微组织同步联调，支持离职员工 30 秒内会话强制吊销。",
        "等保三级与 ISO 27001 预评：日志留存、脱敏导出与密钥轮换机制均已通过外部测评机构初审，预计 2027 Q2 正式拿证。",
      ],
      paragraphs: ["验收评审组一致认为，云帆 3.0 企业版已具备 2027-03-15 正式发布的工程与合规前提。"],
    },
    {
      heading: "五、风险与遗留项（适合用于划词定点改稿练习）",
      level: 1,
      paragraphs: [
        "当前仍有三项遗留问题需要在 2027 年 2 月底前收敛完毕：第一，远景制造部分老旧车间终端仍运行低带宽内网环境，离线增量同步包在弱网中断后偶发需要手动重试，需要补齐断点续传与指数退避机制；第二，华南区渠道伙伴在 Q4 末临时补录了 4 笔跨季结算单，当前仍在「待整理文件」草稿中待财务复核，尚未并入最终审计底稿；第三，3.0 发布会总预算 260 万元目前已承诺支出 214 万元，剩余机动空间 46 万元，需严控场地搭建与外包视频制作超支风险。",
        "建议每周五由 PMO 牵头在 Veloom 中汇总三项风险的关闭状态，并在 2027-02-20 召开 Go/No-Go 最终放行评审会。",
      ],
    },
    {
      heading: "六、2027 Q1-Q2 行动路线与里程碑",
      level: 1,
      bullets: [
        "2027-01-25：完成弱网断点续传补丁与全量压测回归，交付远景制造复测签字。",
        "2027-02-15：冻结云帆 3.0 正式版发布镜像，完成三家标杆客户案例白皮书定稿。",
        "2027-02-20：召开跨部门 Go/No-Go 评审，锁死 260 万元发布预算与应急预案。",
        "2027-03-15：举办「云帆 3.0 企业版」春季发布会并同步开放全渠道商用。",
        "2027-05-30：完成等保三级复测取证，启动海外新加坡节点合规上线。",
      ],
    },
  ],
};

export const SHOWCASE_XLSX_INPUT: XlsxGenerationInput = {
  title: "云帆 2026 年度经营与试点数据看板",
  creator: "云帆经营分析部",
  sheets: [
    {
      name: "经营总览",
      freezeHeader: true,
      autoFilter: true,
      columns: [
        { header: "季度", width: 14 },
        { header: "营收（万元）", width: 16, numFmt: "#,##0.0" },
        { header: "目标营收（万元）", width: 18, numFmt: "#,##0.0" },
        { header: "达成率", width: 12, numFmt: "0.0%" },
        { header: "综合毛利率", width: 14, numFmt: "0.0%" },
        { header: "期末签约客户", width: 15, numFmt: "#,##0" },
        { header: "季度 NPS", width: 12, numFmt: "0" },
      ],
      rows: [
        ["2026 Q1", 820, 800, { formula: "B2/C2", result: 1.025 }, 0.682, 42, 44],
        ["2026 Q2", 1040, 1000, { formula: "B3/C3", result: 1.04 }, 0.705, 58, 49],
        ["2026 Q3", 1290, 1250, { formula: "B4/C4", result: 1.032 }, 0.718, 79, 53],
        ["2026 Q4", 1680, 1550, { formula: "B5/C5", result: 1.0839 }, 0.734, 112, 58],
        [
          "全年合计 / 均值",
          { formula: "SUM(B2:B5)", result: 4830 },
          { formula: "SUM(C2:C5)", result: 4600 },
          { formula: "B6/C6", result: 1.05 },
          { formula: "AVERAGE(E2:E5)", result: 0.70975 },
          112,
          { formula: "AVERAGE(G2:G5)", result: 51 },
        ],
      ],
    },
    {
      name: "区域业绩明细",
      freezeHeader: true,
      autoFilter: true,
      columns: [
        { header: "区域", width: 14 },
        { header: "Q1（万）", width: 12, numFmt: "#,##0" },
        { header: "Q2（万）", width: 12, numFmt: "#,##0" },
        { header: "Q3（万）", width: 12, numFmt: "#,##0" },
        { header: "Q4（万）", width: 12, numFmt: "#,##0" },
        { header: "全年合计（万）", width: 16, numFmt: "#,##0" },
        { header: "年度目标（万）", width: 16, numFmt: "#,##0" },
        { header: "目标偏差（万）", width: 16, numFmt: "+#,##0;-#,##0;0" },
      ],
      rows: [
        [
          "华东区",
          320,
          410,
          505,
          655,
          { formula: "SUM(B2:E2)", result: 1890 },
          1800,
          { formula: "F2-G2", result: 90 },
        ],
        [
          "华南区",
          215,
          275,
          335,
          435,
          { formula: "SUM(B3:E3)", result: 1260 },
          1200,
          { formula: "F3-G3", result: 60 },
        ],
        [
          "华北区",
          195,
          235,
          285,
          365,
          { formula: "SUM(B4:E4)", result: 1080 },
          1120,
          { formula: "F4-G4", result: -40 },
        ],
        [
          "海外试点区",
          90,
          120,
          165,
          225,
          { formula: "SUM(B5:E5)", result: 600 },
          480,
          { formula: "F5-G5", result: 120 },
        ],
        [
          "全国总计",
          { formula: "SUM(B2:B5)", result: 820 },
          { formula: "SUM(C2:C5)", result: 1040 },
          { formula: "SUM(D2:D5)", result: 1290 },
          { formula: "SUM(E2:E5)", result: 1680 },
          { formula: "SUM(F2:F5)", result: 4830 },
          { formula: "SUM(G2:G5)", result: 4600 },
          { formula: "F6-G6", result: 230 },
        ],
      ],
    },
    {
      name: "试点客户台账",
      freezeHeader: true,
      autoFilter: true,
      columns: [
        { header: "客户名称", width: 16 },
        { header: "行业", width: 16 },
        { header: "上线席位", width: 12, numFmt: "#,##0" },
        { header: "年合同额（万）", width: 16, numFmt: "#,##0.0" },
        { header: "激活率", width: 12, numFmt: "0.0%" },
        { header: "工单关闭率", width: 13, numFmt: "0.0%" },
        { header: "交付周期偏差（天）", width: 18, numFmt: "+0;-0;0" },
        { header: "复购评估备注", width: 26 },
      ],
      rows: [
        ["华晨物流", "冷链物流", 1200, 156.0, 0.912, 0.985, -3, "提前 3 天上线，拟增购 400 席位"],
        ["远景制造", "装备制造", 1150, 142.5, 0.864, 0.952, 4, "弱网离线包待补齐，整体满意"],
        ["恒安医药", "生物医药", 850, 118.0, 0.938, 0.991, -1, "已过合规复核，续约概率高"],
        ["星海零售", "连锁零售", 420, 62.0, 0.785, 0.91, 6, "门店 POS 同步仍在联调"],
        ["新锐能源", "新能源", 310, 48.0, null, 0.88, -2, "首批试点未满 30 天，激活率待采"],
      ],
    },
    {
      name: "发布预算追踪",
      freezeHeader: true,
      columns: [
        { header: "预算科目", width: 22 },
        { header: "核定预算（万）", width: 16, numFmt: "#,##0.0" },
        { header: "已承诺支出（万）", width: 16, numFmt: "#,##0.0" },
        { header: "剩余额度（万）", width: 16, numFmt: "#,##0.0" },
        { header: "执行率", width: 12, numFmt: "0.0%" },
        { header: "负责人", width: 12 },
        { header: "状态", width: 14 },
      ],
      rows: [
        [
          "主会场与直播制作",
          82.0,
          74.5,
          { formula: "B2-C2", result: 7.5 },
          { formula: "C2/B2", result: 0.9085 },
          "林策",
          "已签合同",
        ],
        [
          "产品宣传片与视觉物料",
          46.0,
          41.0,
          { formula: "B3-C3", result: 5.0 },
          { formula: "C3/B3", result: 0.8913 },
          "苏晚",
          "制作中",
        ],
        [
          "云算力压测与灾备演练",
          42.0,
          38.5,
          { formula: "B4-C4", result: 3.5 },
          { formula: "C4/B4", result: 0.9167 },
          "周衡",
          "执行中",
        ],
        [
          "媒体投放与标杆案例推广",
          52.0,
          44.0,
          { formula: "B5-C5", result: 8.0 },
          { formula: "C5/B5", result: 0.8462 },
          "陈露",
          "排期中",
        ],
        [
          "渠道伙伴答谢与培训",
          20.0,
          16.0,
          { formula: "B6-C6", result: 4.0 },
          { formula: "C6/B6", result: 0.8 },
          "顾明",
          "进行中",
        ],
        [
          "不可预见机动预留",
          18.0,
          0.0,
          { formula: "B7-C7", result: 18.0 },
          { formula: "C7/B7", result: 0 },
          "PMO",
          "锁定未动用",
        ],
        [
          "预算总计",
          { formula: "SUM(B2:B7)", result: 260 },
          { formula: "SUM(C2:C7)", result: 214 },
          { formula: "SUM(D2:D7)", result: 46 },
          { formula: "C8/B8", result: 0.8231 },
          "—",
          "整体可控",
        ],
      ],
    },
  ],
};

export const SHOWCASE_PPTX_INPUT: PptxGenerationInput = {
  title: "云帆科技 2026 年度经营复盘与 2027 路线图",
  subtitle: "企业版 3.0 发布筹备董事会汇报 · 2026 年 12 月",
  author: "云帆经营与产品办公室",
  date: "2026-12-28",
  theme: "ocean",
  slides: [
    {
      layout: "title",
      title: "云帆科技 2026 年度经营复盘与 2027 战略路线图",
      subtitle: "全年营收 4,830 万 (+62.4%) · 112 家企业签约 · 云帆 3.0 蓄势待发",
      notes: "开场 1 分钟点明 2026 全年核心突破：营收、毛利率、客户留存三线超额完成目标。",
    },
    {
      layout: "bullets",
      title: "本次汇报议程",
      subtitle: "复盘 2026 关键成绩，锁定 2027 增长与 3.0 发布节奏",
      bullets: [
        "年度核心 KPI 达成情况与分区域结构拆解",
        "季度营收规模与毛利率爬坡曲线分析",
        "企业版销售转化漏斗与标杆试点客户验收",
        "Q4 经营净利润增减桥与 3.0 发布预算控制",
        "2027 战略四大支柱与 Q1-Q2 关键里程碑",
      ],
      notes: "总时长预计 15 分钟，重点讨论第 6-8 页的预算与风险收敛方案。",
    },
    {
      layout: "table",
      title: "2026 年度核心经营指标达成总览",
      subtitle: "关键经营与客户成功指标全面超越年初目标",
      table: {
        headers: ["核心指标", "2026 目标", "2026 实际", "达成 / 变化", "状态"],
        rows: [
          ["全年总营收", "4,600 万元", "4,830 万元", "105.0% (+62.4% YoY)", "超额达成"],
          ["Q4 综合毛利率", "72.0%", "73.4%", "+1.4 pct", "超额达成"],
          ["企业版累计签约", "100 家", "112 家", "112.0%", "超额达成"],
          ["净金额留存 (NDR)", "112%", "116%", "+4 pct", "健康扩张"],
          ["客户净推荐值 (NPS)", "50", "58", "+8 pts", "标杆口碑"],
        ],
      },
      notes: "强调 NDR 116% 与 NPS 58 说明增长质量扎实，并非靠低价换量。",
    },
    {
      layout: "chart",
      title: "季度营收连续四季度高增，毛利率升至 73.4%",
      subtitle: "标准化交付将实施周期从 18 人天压降至 9.5 人天",
      chart: COMBO_REVENUE_CHART,
      notes: "重点解释 Q4 单季 1,680 万不仅是季节性冲刺，更有 3 家头部客户增购拉动。",
    },
    {
      layout: "chart",
      title: "企业版销售漏斗健康，POC 签约转化率达 51.4%",
      subtitle: "线索 4,200 → 商机 1,260 → 演示 520 → POC 218 → 签约 112",
      chart: FUNNEL_CONVERSION_CHART,
      notes: "下一步瓶颈在“有效商机→方案演示”环节，2027 Q1 将引入行业样板间 Demo 提升演示转化。",
    },
    {
      layout: "two_column",
      title: "标杆试点验收成果 vs 竞争优势对比",
      subtitle: "华晨物流 / 远景制造 / 恒安医药 60 天生产验证全通过",
      leftTitle: "三大标杆试点验证",
      leftBullets: [
        "总计 3,200 活跃席位、日均 42 万次 API 调用",
        "核心查询 P95 延迟 168-184ms（目标 ≤ 250ms）",
        "异步批量导出任务成功率 99.94%，零越权漏洞",
        "恒安医药顺利通过 GxP 合规审计与日志留痕抽检",
      ],
      rightTitle: "云帆 3.0 差异化壁垒",
      rightBullets: [
        "本地优先数据主权：项目文件与加密快照可控可迁",
        "开箱即用私有化镜像：部署周期缩短近 50%",
        "细粒度 RBAC + ABAC 权限 + 30 秒离职吊销",
        "深度办公文档自动化与交互式数据看板联动",
      ],
      notes: "对比传统 SaaS 竞品，我们的本地主权与快速私有化部署是中大型客户买单的核心理由。",
    },
    {
      layout: "chart",
      title: "Q4 经营净利增至 408 万元（环比净增 +98 万）",
      subtitle: "高毛利新增 ARR 与增购完全覆盖算力与研发投入",
      chart: WATERFALL_PROFIT_CHART,
      notes: "指出研发加投 34 万主要用于 3.0 离线容灾与压测，属一次性高峰投入。",
    },
    {
      layout: "bullets",
      title: "2027 战略路线与 3.0 发布关键节点",
      subtitle: "以 2027-03-15 发布会为锚点，全力冲刺 7,800 万年度目标",
      bullets: [
        "1 月 25 日：交付弱网断点续传补丁，关闭远景制造唯一遗留项",
        "2 月 15 日：冻结 3.0 正式镜像，完成三家标杆客户白皮书签核",
        "2 月 20 日：Go/No-Go 放行评审，严守 260 万元发布总预算",
        "3 月 15 日：云帆 3.0 春季发布会，同步启动全国渠道伙伴激励",
        "Q2-Q3：拿下等保三级与 ISO 27001 认证，拓展新加坡与华南制造业",
      ],
      notes: "提醒管理层关注华北区年度微欠 40 万的问题，Q1 需补充华北行业售前团队。",
    },
    {
      layout: "summary",
      title: "董事会需拍板与关注的三项决策",
      subtitle: "确保 2027 Q1 起跑即冲刺",
      bullets: [
        "批准 2027 年度 7,800 万元营收目标与 18% 研发费用率上限",
        "确认 3.0 发布会 46 万元剩余预算中 18 万元继续作为应急机动预留",
        "授权合规与法务团队推进新加坡海外节点数据本地化评估",
      ],
      notes: "收尾感谢并进入 Q&A；如需实时试算 2027 增长模型，可直接在 Veloom 中打开交互面板。",
    },
  ],
};

export const SHOWCASE_MINDMAP_INPUT: MindMapGenerationInput = {
  title: "云帆 2027 年度战略与 3.0 发布规划",
  rootNote:
    "年度总目标：营收 7,800 万（+61.5%）、企业客户 190 家、毛利率 ≥ 74%、3.0 于 2027-03-15 正式发布。",
  branches: [
    {
      label: "Q1 · 云帆 3.0 正式发布",
      note: "预算 260 万（已承诺 214 万 / 剩余 46 万）",
      children: [
        { label: "1 月 25 日关闭弱网断点续传遗留项", note: "对应远景制造车间终端复测" },
        { label: "2 月 15 日冻结镜像与标杆白皮书", note: "华晨物流 / 远景制造 / 恒安医药联名案例" },
        { label: "2 月 20 日 Go/No-Go 放行评审" },
        { label: "3 月 15 日春季新品发布会" },
      ],
    },
    {
      label: "Q2 · 行业化复制与合规取证",
      note: "攻克冷链物流、装备制造、医药合规三大垂直行业",
      children: [
        { label: "完成等保三级与 ISO 27001 取证" },
        { label: "推出 3 套行业样板间 Demo", note: "提升商机到演示转化率至 50%+" },
        { label: "华北区售前与渠道能力补强", note: "弥补 2026 年华北 -40 万小幅偏差" },
        { label: "标准模块交付率 ≥ 85%", note: "实施均耗压降至 8 人天以内" },
      ],
    },
    {
      label: "Q3 · 生态协同与大客增购",
      note: "目标净金额留存率 NDR 保持 ≥ 118%",
      children: [
        { label: "上线自动化工作流与插件市场 2.0" },
        { label: "老客增购专项行动（Top 30 客户）" },
        { label: "渠道伙伴分层返点与联合交付认证" },
        { label: "发布离线语音与跨文档智能审阅套件" },
      ],
    },
    {
      label: "Q4 · 海外拓展与年度冲刺",
      note: "海外区全年营收目标从 600 万提升至 1,200 万",
      children: [
        { label: "新加坡合规节点正式商用" },
        { label: "英文版与多币种结算体系上线" },
        { label: "客户峰会与 2028 年度路线图共创" },
        { label: "年度经营审计与无损归档复盘" },
      ],
    },
  ],
};

export const SHOWCASE_BUDGET_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>云帆 3.0 发布预算与 ARR 交互试算器</title>
  <style>
    :root { --bg:#f8fafc; --card:#ffffff; --ink:#0f172a; --muted:#64748b; --line:#e2e8f0; --accent:#2563eb; --ok:#059669; }
    * { box-sizing: border-box; }
    body { margin:0; padding:24px; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; background:var(--bg); color:var(--ink); }
    .wrap { max-width:760px; margin:0 auto; background:var(--card); border:1px solid var(--line); border-radius:16px; padding:24px; }
    h1 { margin:0 0 6px; font-size:20px; }
    .sub { margin:0 0 20px; color:var(--muted); font-size:13px; }
    .grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; margin-bottom:20px; }
    .kpi { border:1px solid var(--line); border-radius:12px; padding:12px 14px; background:#f8fafc; }
    .kpi span { display:block; font-size:12px; color:var(--muted); margin-bottom:4px; }
    .kpi strong { font-size:20px; color:var(--ink); }
    .kpi strong.ok { color:var(--ok); }
    .ctrl { margin-bottom:14px; }
    .ctrl label { display:flex; justify-content:space-between; font-size:13px; font-weight:500; margin-bottom:6px; }
    input[type=range] { width:100%; accent-color:var(--accent); }
    .bar { height:12px; border-radius:999px; background:#e2e8f0; overflow:hidden; margin-top:16px; }
    .bar > i { display:block; height:100%; background:linear-gradient(90deg,#2563eb,#10b981); transition:width 150ms ease; }
    .note { margin-top:10px; font-size:12px; color:var(--muted); }
  </style>
</head>
<body>
  <main class="wrap">
    <h1>云帆 3.0 发布预算与 2027 ARR 试算器</h1>
    <p class="sub">纯本地离线交互页面 · 拖动滑块即可模拟 2027 预期 ARR 与发布投入产出比（ROI）</p>
    <section class="grid">
      <div class="kpi"><span>2027 预测总 ARR</span><strong id="arrOut">7,830 万元</strong></div>
      <div class="kpi"><span>发布会总投入</span><strong id="budgetOut">260 万元</strong></div>
      <div class="kpi"><span>新增营收 / 发布预算 ROI</span><strong id="roiOut" class="ok">11.5x</strong></div>
    </section>
    <div class="ctrl">
      <label><span>2027 计划新签企业客户数</span><strong id="newCustVal">78 家</strong></label>
      <input id="newCust" type="range" min="30" max="150" step="2" value="78" />
    </div>
    <div class="ctrl">
      <label><span>新签平均客单价（ACV）</span><strong id="acvVal">42 万元</strong></label>
      <input id="acv" type="range" min="25" max="80" step="1" value="42" />
    </div>
    <div class="ctrl">
      <label><span>老客净金额留存率（NDR）</span><strong id="ndrVal">116%</strong></label>
      <input id="ndr" type="range" min="95" max="135" step="1" value="116" />
    </div>
    <div class="ctrl">
      <label><span>云帆 3.0 发布会预算</span><strong id="budgetVal">260 万元</strong></label>
      <input id="budget" type="range" min="180" max="360" step="10" value="260" />
    </div>
    <div class="bar"><i id="progressBar" style="width:100%"></i></div>
    <p class="note" id="goalNote">已达到 2027 年度 7,800 万元营收目标（+30 万元安全垫）。</p>
  </main>
  <script>
    const baseArr = 4830;
    const targetArr = 7800;
    const ids = ["newCust", "acv", "ndr", "budget"];
    function update() {
      const newCust = Number(document.getElementById("newCust").value);
      const acv = Number(document.getElementById("acv").value);
      const ndr = Number(document.getElementById("ndr").value);
      const budget = Number(document.getElementById("budget").value);
      const retained = baseArr * (ndr / 100);
      const added = newCust * acv * 0.68;
      const total = Math.round(retained + added);
      const incremental = Math.max(0, total - baseArr);
      const roi = (incremental / budget).toFixed(1);
      document.getElementById("newCustVal").textContent = newCust + " 家";
      document.getElementById("acvVal").textContent = acv + " 万元";
      document.getElementById("ndrVal").textContent = ndr + "%";
      document.getElementById("budgetVal").textContent = budget + " 万元";
      document.getElementById("arrOut").textContent = total.toLocaleString("zh-CN") + " 万元";
      document.getElementById("budgetOut").textContent = budget + " 万元";
      document.getElementById("roiOut").textContent = roi + "x";
      const pct = Math.min(100, Math.round((total / targetArr) * 100));
      document.getElementById("progressBar").style.width = pct + "%";
      const diff = total - targetArr;
      document.getElementById("goalNote").textContent =
        diff >= 0
          ? "已达到 2027 年度 7,800 万元营收目标（+" + diff + " 万元安全垫）。"
          : "距离 2027 年度 7,800 万元目标还差 " + Math.abs(diff) + " 万元，可提高新签或 NDR。";
    }
    for (const id of ids) document.getElementById(id).addEventListener("input", update);
    update();
  </script>
</body>
</html>
`;

export const SHOWCASE_ARCH_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 420" fill="none">
  <rect width="800" height="420" rx="20" fill="#F8FAFC"/>
  <text x="40" y="54" font-family="PingFang SC,system-ui,sans-serif" font-size="22" font-weight="700" fill="#0F172A">云帆 3.0 企业版 · 本地优先与安全治理架构</text>
  <text x="40" y="80" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#64748B">全链路权限隔离 · 私有化部署 · 加密快照容灾</text>
  <rect x="40" y="110" width="210" height="120" rx="14" fill="#EFF6FF" stroke="#93C5FD" stroke-width="1.5"/>
  <text x="62" y="148" font-family="PingFang SC,system-ui,sans-serif" font-size="16" font-weight="600" fill="#1D4ED8">接入与身份层</text>
  <text x="62" y="176" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• OIDC / SAML 2.0 SSO</text>
  <text x="62" y="200" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• 30 秒离职会话吊销</text>
  <rect x="295" y="110" width="210" height="120" rx="14" fill="#ECFDF5" stroke="#6EE7B7" stroke-width="1.5"/>
  <text x="317" y="148" font-family="PingFang SC,system-ui,sans-serif" font-size="16" font-weight="600" fill="#047857">RBAC + ABAC 引擎</text>
  <text x="317" y="176" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• 组织/空间/字段三级授权</text>
  <text x="317" y="200" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• 63 类敏感操作全审计</text>
  <rect x="550" y="110" width="210" height="120" rx="14" fill="#EEF2FF" stroke="#A5B4FC" stroke-width="1.5"/>
  <text x="572" y="148" font-family="PingFang SC,system-ui,sans-serif" font-size="16" font-weight="600" fill="#4338CA">本地主权存储与容灾</text>
  <text x="572" y="176" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• SQLite WAL + 外部项目夹</text>
  <text x="572" y="200" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#334155">• AES-256-GCM 加密备份</text>
  <path d="M250 170H295M505 170H550" stroke="#64748B" stroke-width="2" stroke-linecap="round"/>
  <rect x="40" y="268" width="720" height="110" rx="14" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1.5"/>
  <text x="64" y="304" font-family="PingFang SC,system-ui,sans-serif" font-size="15" font-weight="600" fill="#0F172A">2026 Q4 标杆客户实测基线</text>
  <text x="64" y="334" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#475569">华晨物流 (1,200 席位 · 172ms)   |   远景制造 (1,150 席位 · 184ms)   |   恒安医药 (850 席位 · 168ms)</text>
  <text x="64" y="358" font-family="PingFang SC,system-ui,sans-serif" font-size="13" fill="#059669">全量 48 项渗透用例 100% 拦截 · 异步导出成功率 99.94% · 净金额留存率 NDR 116%</text>
</svg>
`;

export const SHOWCASE_MONTHLY_CSV = [
  "month,quarter,region,revenue_wan,new_customers,margin_pct",
  "2026-01,Q1,华东区,98,3,68.0",
  "2026-02,Q1,华东区,104,2,68.2",
  "2026-03,Q1,华东区,118,4,68.5",
  "2026-04,Q2,华东区,128,4,70.1",
  "2026-05,Q2,华东区,136,5,70.5",
  "2026-06,Q2,华东区,146,5,70.9",
  "2026-07,Q3,华东区,158,6,71.4",
  "2026-08,Q3,华东区,167,6,71.8",
  "2026-09,Q3,华东区,180,7,72.2",
  "2026-10,Q4,华东区,205,8,73.0",
  "2026-11,Q4,华东区,218,8,73.4",
  "2026-12,Q4,华东区,232,9,73.8",
  "2026-01,Q1,华南区,66,2,67.8",
  "2026-02,Q1,华南区,70,2,68.0",
  "2026-03,Q1,华南区,79,3,68.4",
  "2026-04,Q2,华南区,86,3,70.0",
  "2026-05,Q2,华南区,91,3,70.4",
  "2026-06,Q2,华南区,98,4,70.8",
  "2026-07,Q3,华南区,104,4,71.5",
  "2026-08,Q3,华南区,111,4,71.9",
  "2026-09,Q3,华南区,120,5,72.3",
  "2026-10,Q4,华南区,136,5,73.1",
  "2026-11,Q4,华南区,145,6,73.5",
  "2026-12,Q4,华南区,154,6,73.9",
  "2026-03,Q1,华北区,195,5,68.1",
  "2026-06,Q2,华北区,235,6,70.3",
  "2026-09,Q3,华北区,285,7,71.6",
  "2026-12,Q4,华北区,365,9,73.1",
  "2026-03,Q1,海外试点区,90,2,69.2",
  "2026-06,Q2,海外试点区,120,3,71.0",
  "2026-09,Q3,海外试点区,165,4,72.4",
  "2026-12,Q4,海外试点区,225,5,74.1",
].join("\n");

export const SHOWCASE_PILOT_CONFIG_JSON = JSON.stringify(
  {
    release: "Yunfan 3.0 Enterprise",
    plannedLaunchDate: "2027-03-15",
    totalBudgetWan: 260,
    committedBudgetWan: 214,
    pilots: [
      { id: "pilot-huachen", name: "华晨物流", seats: 1200, arrWan: 156.0, slaP95Ms: 172, passed: true },
      { id: "pilot-yuanjing", name: "远景制造", seats: 1150, arrWan: 142.5, slaP95Ms: 184, passed: true },
      { id: "pilot-hengan", name: "恒安医药", seats: 850, arrWan: 118.0, slaP95Ms: 168, passed: true },
    ],
  },
  null,
  2
);

export const SHOWCASE_TRANSCRIPT_MD = `<!-- veloom-audio: 晨会纪要录音样例.wav -->
# 云帆 3.0 发布筹备晨会逐字稿

关联录音：[晨会纪要录音样例.wav](晨会纪要录音样例.wav)

- **[00:00] PMO（林策）**：各位早，今天 3 分钟快速对齐云帆 3.0 发布预算与风险收敛。
- **[00:01] 财务（陈露）**：目前总预算 260 万元，已签合同与排期承诺 214 万元，建议主会场和渠道答谢合计保留至少 15% 机动项，防止现场搭建超支。
- **[00:02] 研发（周衡）**：远景制造的弱网离线包补丁已完成断点续传编码，本周五进压测环境，1 月 25 日前可完成复测签字。
`;

export const SHOWCASE_INBOX_DRAFT_1_MD = `# 未归档 · 华南区 Q4 末补录草稿

> 本文件位于 \`待整理文件/\` 目录，在空间「项目文件」中默认隐藏，切换顶部「待整理文件」标签或开启「显示隐藏文件」可见。

- 补录客户：珠江智造（深圳）、粤海冷链（广州）
- 暂估跨季金额：38.5 万元（待财务确认归属 2026 Q4 还是 2027 Q1）
- 联系人：华南区渠道总监
`;

export const SHOWCASE_INBOX_DRAFT_2_MD = `# 临时会议速记（2026-12-28）

1. 核对 PDF 白皮书第 5 页签核表单字段是否齐全。
2. 确认 2027 战略导图中 Q2 行业样板间负责人。
3. 导出一次完整备份到外部目录，验证重装无损还原。
`;

export const SHOWCASE_CODE_CALC_TS = `export interface BudgetLine {
  category: string;
  plannedWan: number;
  committedWan: number;
  taxRate?: number;
}

export interface BudgetSummary {
  plannedTotalWan: number;
  committedTotalWan: number;
  remainingTotalWan: number;
  utilizationPct: number;
  estimatedTaxWan: number;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Computes summary metrics for Yunfan 3.0 launch budget tracking.
 * Used as a lightweight coding / diff / checkpoint demo inside the Showcase workspace.
 */
export function summarizeLaunchBudget(lines: readonly BudgetLine[]): BudgetSummary {
  let planned = 0;
  let committed = 0;
  let tax = 0;
  for (const line of lines) {
    planned += line.plannedWan;
    committed += line.committedWan;
    const rate = typeof line.taxRate === "number" && line.taxRate > 0 ? line.taxRate : 0;
    tax += line.committedWan * rate;
  }
  const plannedTotalWan = round2(planned);
  const committedTotalWan = round2(committed);
  const remainingTotalWan = round2(plannedTotalWan - committedTotalWan);
  const utilizationPct = plannedTotalWan > 0 ? round2((committedTotalWan / plannedTotalWan) * 100) : 0;
  return {
    plannedTotalWan,
    committedTotalWan,
    remainingTotalWan,
    utilizationPct,
    estimatedTaxWan: round2(tax),
  };
}
`;

export const SHOWCASE_CODE_TEST_TS = `import assert from "node:assert/strict";
import test from "node:test";
import { summarizeLaunchBudget } from "./BudgetCalc.ts";

test("summarizeLaunchBudget calculates Yunfan 3.0 budget totals accurately", () => {
  const res = summarizeLaunchBudget([
    { category: "主会场与直播", plannedWan: 82, committedWan: 74.5, taxRate: 0.06 },
    { category: "宣传与物料", plannedWan: 46, committedWan: 41, taxRate: 0.06 },
    { category: "机动预留", plannedWan: 132, committedWan: 98.5, taxRate: 0 },
  ]);
  assert.equal(res.plannedTotalWan, 260);
  assert.equal(res.committedTotalWan, 214);
  assert.equal(res.remainingTotalWan, 46);
  assert.equal(res.utilizationPct, 82.31);
  assert.equal(res.estimatedTaxWan, 6.93);
});
`;
