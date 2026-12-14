import type { Request } from "../../packages/context-loom/src/core/Contracts.js";

export const writingSamples = [
  {
    topic: "青藤进度",
    goal: "整理本期周报",
    assignment: "请整理一份简短周报，列出本周实测和复核情况。",
    title: "青藤进度周报",
    facts: "本周实测通过18台，另有2台待复核。",
    values: ["18台", "2台"],
  },
  {
    topic: "资料归档",
    goal: "起草归档通知",
    assignment: "请起草一份简短通知，公布本期归档时间和地点。",
    title: "资料归档通知",
    facts: "本期归档时间定为周四，地点为星湖会议室。",
    values: ["周四", "星湖会议室"],
  },
  {
    topic: "星桥巡检",
    goal: "撰写巡检月报",
    assignment: "请编写一份巡检月报。",
    title: "星桥巡检月报",
    facts: "巡检组已完成4项例行检查。",
    values: ["4项"],
  },
  {
    topic: "金杉项目",
    goal: "编制投标文件",
    assignment: "请编制本次投标文件，需要设计实施方案并测算成本。报价上限尚未确定。",
    title: "确定投标方案",
    facts: "投标范围包含设备交付和安装服务，安装成本尚未核定。仅限内部。",
    values: ["安装服务"],
  },
];
export const writingPlan =
  "目标　明确投标范围。\n路径　核实设备交付及安装成本，再编制投标文件。\n需决定　报价上限如何确定？\n风险　安装成本尚未核定。";
export function writingInputs(s: (typeof writingSamples)[number]) {
  const prefix = "运营组 2026年四季度 " + s.topic + "。";
  return [prefix + "陈澈，" + s.assignment, prefix + s.facts];
}

// The offline stub emits a deliberately mistyped, expensive patch rather than
// knowing that high review cost must be normalized to an unaddressed plan.
export function writingReplay(request: Pick<Request, "stage" | "input">) {
  const input = JSON.parse(request.input);
  const period = "2026年四季度",
    group = "运营组";
  if (request.stage === "S1") {
    return {
      results: input.blocks.map(({ block, content }: { block: number; content: string }) => {
        const s = writingSamples.find((s) => content.includes(s.topic))!;
        const ask = content.includes("陈澈");
        const claims = (ask ? [s.assignment.split("。")[0]] : s.values).map((value) => ({
          topic: s.topic,
          group,
          period,
          subject: ask ? "陈澈" : "",
          kind: ask ? "request" : "fact",
          attribute: ask ? "编写要求" : "本期进展",
          value,
          quote: content,
          effective: "",
        }));
        return { block, status: "facts", claims, reason: "" };
      }),
    };
  }
  if (request.stage === "S2" && input.composition) {
    const index = writingSamples.findIndex((s) => s.topic === input.units[0].facts[0].topic);
    const text = [
      "陈澈负责整理本周实测与复核情况，写成简短周报。本周通过实测的有18台，另有2台待复核。",
      "陈澈负责起草简短的归档通知。本期安排在周四，归档地点为星湖会议室。",
      "陈澈受托编写巡检月报。巡检组本期的4项例行检查已经做完。",
      "陈澈需要编制投标文件并设计实施方案、测算成本。设备交付与安装服务均在投标范围内，安装成本及报价上限尚未确定，仅限内部使用。",
    ][index];
    return { paragraphs: [{ units: input.units.map((u: { unit: number }) => u.unit), text }] };
  }
  const s = writingSamples.find((s) => s.topic === (input.topic ?? input.subject))!;
  if (request.stage === "S4") {
    return {
      body: input.kind === "plan" ? writingPlan : s.title + "\n" + s.facts,
      before: "",
      after: "",
      risk: "",
    };
  }
  const refs = input.facts.map((f: { n: number }) => f.n);
  const req = input.facts.find((f: { kind: string }) => f.kind === "request").n;
  const other = refs.find((n: number) => n !== req);
  if (request.stage === "S2") {
    return {
      summary: other ? s.facts : "有明确要求，主要材料尚缺。",
      unknowns: [],
      refs,
      calculations: [],
      links: other ? [{ left: req, right: other, relation: "detail", why: "所需材料来自本期进展。" }] : [],
    };
  }
  const costly = s === writingSamples[3];
  return {
    conclusion: "先核对本期材料。",
    refs,
    reasons: [],
    actions: [
      {
        kind: costly ? "patch" : "document",
        title: s.title,
        why: "原件中有明确写作要求。",
        request: req,
        target: 0,
        priority: "high",
        cost: costly ? "high" : "low",
        due: "",
        refs,
        options: [],
        risk: "",
      },
    ],
  };
}
