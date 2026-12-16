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

export function writingReplay(request: Pick<Request, "stage" | "input">) {
  const input = JSON.parse(request.input);
  const group = "运营组";
  const period = "2026年四季度";
  if (request.stage === "S1") {
    const origins: Array<{ id: string; content: string }> = input.origins ?? [];
    const grouped = new Map<string, Array<{ id: string; content: string }>>();
    for (const o of origins) {
      const s = writingSamples.find((item) => o.content.includes(item.topic));
      if (!s) continue;
      const list = grouped.get(s.topic) ?? [];
      list.push(o);
      grouped.set(s.topic, list);
    }
    const documents = [...grouped.entries()].map(([topic, items]) => {
      const s = writingSamples.find((item) => item.topic === topic)!;
      return {
        title: `${group} · ${topic}`,
        topic,
        group,
        role: "matter" as const,
        paragraphs: items.map((item) => ({
          text: item.content.includes("陈澈") ? `陈澈受托${s.goal}：${s.assignment}` : s.facts,
          kind: item.content.includes("陈澈") ? ("request" as const) : ("fact" as const),
          originIds: [item.id],
          quote: item.content.slice(0, 200),
          subject: item.content.includes("陈澈") ? "陈澈" : "",
          attribute: item.content.includes("陈澈") ? "编写要求" : "本期进展",
        })),
      };
    });
    return { documents, matters: [], ignoredOrigins: [] };
  }

  const docs: Array<{ id: string; topic: string; group?: string; paragraphs: Array<{ id: string }> }> =
    input.documents ?? [];
  const matters = docs.map((d) => {
    const s = writingSamples.find((item) => item.topic === d.topic) ?? writingSamples[0]!;
    const pIds = d.paragraphs.map((p) => p.id);
    const costly = s === writingSamples[3];
    return {
      topic: s.topic,
      title: `${group} · ${s.topic}`,
      group,
      period,
      summary: s.facts,
      conclusion: "先核对本期材料。",
      status: "active" as const,
      participants: ["陈澈"],
      paragraphIds: pIds,
      links:
        pIds.length > 1
          ? [{ left: pIds[0]!, right: pIds[1]!, relation: "detail", why: "所需材料来自本期进展。" }]
          : [],
      unknowns: [],
      risk: "",
      insights: [],
      proposals: [
        {
          kind: costly ? "plan" : "document",
          title: s.title,
          why: "原件中有明确写作要求。",
          due: "",
          priority: "high",
          paragraphIds: pIds,
          target: "",
          risk: "",
          options: [],
          body: costly ? writingPlan : s.title + "\n" + s.facts,
        },
      ],
    };
  });
  return { matters };
}
