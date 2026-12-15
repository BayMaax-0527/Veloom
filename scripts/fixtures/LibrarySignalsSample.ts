import type { Original } from "../../packages/context-loom/src/core/Contracts.js";
import { original } from "./CoreSamples.js";
import { approvalFiles, type MonthOptions } from "./LibraryMonths.js";

const group = "海桥集团";
const focus = "华东交付中心";
const topic = focus + "招聘审批";
export const signalTimes = {
  base: "2026-12-31T04:00:00.000Z",
  funded: "2026-12-31T05:00:00.000Z",
  filled: "2026-12-31T06:00:00.000Z",
};

function context(when: string, heading: string, fact: string) {
  const month = "2026年" + Number(when.slice(5, 7)) + "月";
  return original(group + " " + month + " " + heading + "。" + focus + fact + "。", heading + ".md", {
    when,
  });
}

/** Layer the independent source documents on the existing six-month input.
 * The final two observations arrive after the December run on the same day. */
export function signalFiles(
  stage: keyof typeof signalTimes = "base",
  options: MonthOptions = {}
): Original[] {
  const rows = approvalFiles(options).map((file) =>
    original(
      file.text.replace("供应链组", group).replace("采购审批", topic),
      file.object.replace("采购审批", topic),
      { when: file.when }
    )
  );
  return [
    ...rows,
    context("2026-08-20T02:00:00.000Z", "发展方向", "正式确定下一阶段业务扩张目标为增长30%"),
    context("2026-10-01T02:00:00.000Z", "财务安排", "成本压降要求为15%"),
    context("2026-11-01T02:00:00.000Z", "人员动态", "核心人员流失3人"),
    ...(stage !== "base" ? [context(signalTimes.funded, "增补经费", "专项招聘预算已获批")] : []),
    ...(stage === "filled" ? [context(signalTimes.filled, "岗位情况", "核心岗位已全部补齐")] : []),
  ];
}

/** Offline S1 double. Reads one complete sentence from the visible block,
 * without consulting the stage, expected outcome or any later material. */
export function extractSignal({ content, block }: { content: string; block: number }) {
  const header = /^([^ ]+) ([^ ]+) ([^。]+)。(.+。)$/u.exec(content);
  if (!header) throw new Error("缺少组织、期间、标题或原文");
  const [, group, period, topic, quote] = header;
  const row = /^审批单号 ([A-Z]+-\d+)，环节：[^，]+，口径：[^，]+，([^：]+)：([^。]+)。$/u.exec(quote);
  const fact = /^(.+?中心)(.+?)(\d+[%人]|获批|补齐)。$/u.exec(quote);
  if (!row && !fact) throw new Error("原文缺少可直接提取的主体或事实");
  const [, subject, attribute, value] = (row ?? fact)!;
  return {
    block,
    status: "facts",
    reason: "",
    claims: [
      {
        group,
        period,
        topic,
        quote,
        subject,
        attribute,
        value,
        kind: row ? "result" : /正式确定/.test(quote) ? "decision" : "fact",
        effective: "",
      },
    ],
  };
}
