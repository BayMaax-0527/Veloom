export type BatchOfficeActionKind =
  | "compare_table"
  | "diff_risk"
  | "summarize_deck"
  | "draft_document";

export function buildBatchOfficePrompt(params: {
  action: BatchOfficeActionKind;
  fileRelativePaths: string[];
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
    case "draft_document":
      return [
        "请结合以下参考文件（如其中包含你希望沿用的结构范本、大纲或历史文档，请直接参考其风格与章节框架）起草一份正式文档：",
        fileList,
        "",
        "输出要求：",
        "1. 所有数据、时间与结论严格以所附资料为依据，缺失信息标注「待补充」勿杜撰；",
        "2. 先给出清晰的结构化正文；",
        "3. 如需直接交付正式成品，可调用 `veloom_generate_docx` / `veloom_generate_pptx` / `veloom_generate_xlsx` 输出到当前空间。",
      ].join("\n");
  }
}
