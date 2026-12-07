export interface OfficeTemplateItem {
  id: string;
  name: string;
  category: string;
  description: string;
  builtin: boolean;
  defaultFormat: "markdown" | "docx" | "xlsx" | "pptx";
  relativePath?: string;
  content: string;
}

export type BatchOfficeActionKind =
  | "compare_table"
  | "diff_risk"
  | "summarize_deck"
  | "draft_from_template";

export const BUILTIN_OFFICE_TEMPLATES: ReadonlyArray<OfficeTemplateItem> = [
  {
    id: "builtin:weekly-report",
    name: "工作周报模板",
    category: "汇报与复盘",
    description: "结论先行：本周关键产出、数据进展、卡点与需协调项、下周重点计划",
    builtin: true,
    defaultFormat: "docx",
    content: `# 工作周报（YYYY-MM-DD ~ YYYY-MM-DD）

> **一句话总结**：用 1–2 句话概括本周最关键的推进结果与核心变化。

## 一、本周核心产出
- **事项一**：具体交付物 / 可量化结果（附证据来源）
- **事项二**：具体交付物 / 可量化结果

## 二、关键进展与指标
| 模块 / 项目 | 当前状态 | 本周进展 | 责任人 | 目标节点 |
| --- | --- | --- | --- | --- |
| 示例项目 A | 正常推进 | 完成方案评审并进入执行 | 待补充 | MM-DD |

## 三、风险、卡点与需协调事项
- **风险 / 卡点**：影响范围、当前已采取措施、需要协助的具体决策点

## 四、下周重点计划
1. 重点任务一（预期交付标准与截止时间）
2. 重点任务二（预期交付标准与截止时间）
`,
  },
  {
    id: "builtin:proposal-plan",
    name: "立项与业务方案模板",
    category: "方案与决策",
    description: "适合项目立项、方案汇报、跨部门评审：背景目标、方案对比、排期与风险",
    builtin: true,
    defaultFormat: "docx",
    content: `# 【项目/主题名称】实施方案

> **执行摘要**：简述要解决的核心问题、推荐方案及预期收益。

## 一、背景与业务目标
- **当前痛点**：
- **核心目标与验收指标（KPI / OKR）**：

## 二、方案设计与选型对比
| 维度 | 方案 A（推荐） | 方案 B（备选） |
| --- | --- | --- |
| 实施周期 | | |
| 资源与成本 | | |
| 核心优势 | | |
| 主要风险 | | |

## 三、里程碑与排期计划
| 阶段 | 核心交付物 | 负责人 | 截止日期 |
| --- | --- | --- | --- |
| 阶段 1 | | | |
| 阶段 2 | | | |

## 四、资源投入与风险兜底
- **依赖与资源需求**：
- **关键风险及应对预案**：
`,
  },
  {
    id: "builtin:meeting-minutes",
    name: "会议纪要与行动项模板",
    category: "会议与协作",
    description: "精准记录会议结论、分歧待拍板点以及带负责人与 DDL 的行动项清单",
    builtin: true,
    defaultFormat: "markdown",
    content: `# 会议纪要：【会议主题】

- **时间**：YYYY-MM-DD HH:mm
- **参会人**：
- **记录人**：

## 一、核心结论（已对齐）
1. 结论一：
2. 结论二：

## 二、待拍板与关键分歧
- **议题**：各方观点 / 阻塞原因 / 预计拍板节点

## 三、行动项清单（Action Items）
| 行动项 | 负责人 | 截止时间 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- |
| 待补充 | | | | 待开始 |
`,
  },
  {
    id: "builtin:vendor-comparison",
    name: "多方案 / 供应商报价对比模板",
    category: "比对与分析",
    description: "用于对比多家供应商报价单、竞品方案或采购清单，支持直接生成带公式 Excel",
    builtin: true,
    defaultFormat: "xlsx",
    content: `# 多方案 / 供应商横向对比分析

> **选型建议**：先给推荐结论与核心理由。

## 一、核心指标横向对比
| 评估维度 | 候选方 A | 候选方 B | 候选方 C | 备注 |
| --- | --- | --- | --- | --- |
| 总报价（元） | | | | |
| 交付周期 | | | | |
| 核心能力匹配度 | | | | |
| 售后与 SLA | | | | |
| 隐性成本 / 风险项 | | | | |

## 二、差异重点与议价抓手
- 差异点 1：
- 差异点 2：

## 三、最终建议与下一步动作
1. 
`,
  },
  {
    id: "builtin:contract-review",
    name: "合同与条款审查清单",
    category: "法务与风控",
    description: "逐项核查商业条款、付款交付、违约责任、知识产权与红线风险",
    builtin: true,
    defaultFormat: "docx",
    content: `# 合同与条款审查报告：【合同名称】

> **总体风险评级**：低 / 中 / 高 — 简述是否建议签署及必须修改的红线条款。

## 一、核心商业条款核对
| 条款项 | 合同约定内容 | 是否符合预期 | 风险提示 |
| --- | --- | --- | --- |
| 标的与范围 | | | |
| 金额与付款节点 | | | |
| 交付标准与验收 | | | |
| 违约责任与赔偿上限 | | | |
| 知识产权与保密 | | | |
| 争议解决与管辖 | | | |

## 二、重点修改建议（红线 & 建议项）
1. **【高风险】条款位置**：原文问题 → 建议改写文案
2. **【中风险】条款位置**：原文问题 → 建议改写文案
`,
  },
];

export function buildBatchOfficePrompt(params: {
  action: BatchOfficeActionKind;
  fileRelativePaths: string[];
  template?: OfficeTemplateItem | null;
}): string {
  const fileList = params.fileRelativePaths.map((p) => `- ${p}`).join("\n");
  switch (params.action) {
    case "compare_table":
      return [
        "请阅读并横向对比以下资料文件，抽取最关键的评估维度与数值差异：",
        fileList,
        "",
        "输出要求：",
        "1. 先用 2–3 句话给出核心结论与推荐建议；",
        "2. 给出清晰的 Markdown 横向对比表（缺失字段明确标「未提及」，严禁编造数据）；",
        "3. 提炼 3–5 条最关键的差异点与风险/议价抓手；",
        "4. 如适合交付台账，可直接调用 `veloom_generate_xlsx`（带公式汇总）或 `veloom_generate_docx` 在当前空间产出正式对比成品文件。",
      ].join("\n");
    case "diff_risk":
      return [
        "请逐条比对以下文件（新旧版本或不同方案），核查实质性条款、数据或范围变更，并识别潜在业务/合规风险：",
        fileList,
        "",
        "输出要求：",
        "1. 给出总体变化摘要与风险等级（高/中/低）；",
        "2. 用表格列出「变更位置 / 原文要点 / 新版要点 / 影响与风险 / 建议修改意见」；",
        "3. 重点标出付款、交付、违约、权责边界、核心指标口径等红线变化；",
        "4. 如需正式审查报告，可调用 `veloom_generate_docx` 落盘到当前空间。",
      ].join("\n");
    case "summarize_deck":
      return [
        "请综合分析以下多份资料，去重归拢并提炼面向汇报的核心要点与演示结构：",
        fileList,
        "",
        "输出要求：",
        "1. 提炼跨文档共性结论、关键数据证据与未解决风险；",
        "2. 给出逻辑清晰的汇报大纲（按页拆分：封面、核心结论、分项进展/对比、风险与行动计划）；",
        "3. 请直接调用 `veloom_generate_pptx` 在当前空间生成结构化 `.pptx` 汇报演示稿（含演讲者备注），并告知保存路径。",
      ].join("\n");
    case "draft_from_template": {
      const tpl = params.template;
      return [
        `请严格按照办公模板「${tpl?.name ?? "自定义模板"}」的结构与章节骨架，结合以下参考资料起草正式文档：`,
        ...(fileList ? [fileList, ""] : []),
        "模板骨架如下（请完整保留结构并填入真实证据，缺失信息标注「待补充」勿杜撰）：",
        "```markdown",
        tpl?.content ?? "",
        "```",
        "",
        tpl?.defaultFormat === "xlsx"
          ? "完成后可直接调用 `veloom_generate_xlsx` 输出正式 Excel 成品到当前空间。"
          : tpl?.defaultFormat === "pptx"
            ? "完成后可直接调用 `veloom_generate_pptx` 输出正式 PPT 成品到当前空间。"
            : "完成后可直接调用 `veloom_generate_docx` 或写入 Markdown 成品到当前空间。",
      ].join("\n");
    }
  }
}
