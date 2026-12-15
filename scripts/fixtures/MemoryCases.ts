import type { Binding, Original } from "../../packages/context-loom/src/core/Contracts.js";
import { mailbox, original, samples, sent, workspace } from "./CoreSamples.js";

/** Only the synthetic source material lives here. The checks are never model input. */
export type MemoryCase = "meaning" | "roster" | "budget";
export interface MemoryInputs {
  bindings: Binding[];
  files: Original[];
  supplement?: Original;
  incoming?: Original;
}

export function memoryInputs(scenario: MemoryCase): MemoryInputs {
  if (scenario === "meaning") {
    const policy = "运营组 2026年四季度 差旅报销。";
    return {
      bindings: [workspace],
      files: [
        original(policy + "境内住宿报销仅适用于直营网点员工，报销时须提供发票原件。", "适用范围.md", {
          when: "2026-12-03T02:00:00.000Z",
        }),
        original(
          policy + "仅在税务系统停机且已取得财务主管书面批准时，才可用电子凭证替代发票原件。",
          "凭证说明.md",
          { when: "2026-12-04T02:00:00.000Z" }
        ),
        original(policy + "境内住宿的报销上限为每晚450元。", "住宿标准.md", {
          when: "2026-12-05T02:00:00.000Z",
        }),
      ],
      supplement: original(
        "运营组 2026年四季度 差旅报销细则。自2026年12月8日起，《差旅报销》境内住宿报销上限由每晚450元调整为每晚520元。",
        "标准调整.md",
        { when: "2026-12-08T03:00:00.000Z" }
      ),
    };
  }
  if (scenario === "roster") {
    return {
      bindings: [workspace, mailbox, sent],
      files: [original(samples.roster, "名册.md"), original(samples.meeting, "评审纪要.md")],
      incoming: original(samples.ask, "ask", {
        title: "运营组 2026年四季度 人才盘点",
        actor: "lead@example.test",
        locator: "INBOX/ask",
        origin: "incoming:ask",
        mail: {
          message: "<ask@example.test>",
          direct: true,
          sentBySelf: false,
          recipient: mailbox.account,
          replyTo: "",
        },
      }),
    };
  }
  const topic = "运营组 2026年四季度 年度预算。";
  return {
    bindings: [workspace],
    files: [
      original(topic + "陈澈，请汇总年度预算并完成差异分析。", "工作分工.md"),
      original(topic + "本轮纳入12个部门，已有9份预算数据通过核验，可用于汇总。", "收集清单.md"),
      original(topic + "市场部尚未提交年度预算。", "市场部进度.md"),
      original(topic + "销售部年度预算未提交。", "销售部进度.md"),
      original(topic + "财务部编制口径调整，需澄清年度预算的统计口径。", "财务部进度.md"),
    ],
  };
}
