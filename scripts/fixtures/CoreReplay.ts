/** Offline model double for deterministic LLM-Native regressions. Not used by live acceptance. */
import type {
  Binding,
  Original,
  ReadPage,
  Request,
  Services,
} from "../../packages/context-loom/src/core/Contracts.js";
import { page } from "./CoreSamples.js";

const fixtureHeader = /(\S+组) (\d{4}年.季度) (\S+?)。/u;

export const decisionOptions = [
  { text: "按正式12人上报，3名候补另列", impact: "单列候补，便于辨认正式名单范围。" },
  { text: "按15人上报，包含3名候补", impact: "本次总数将包含候补，需要标明构成。" },
];

interface S1InputOrigin {
  id: string;
  file: string;
  title: string;
  when: string;
  actor: string;
  category: string;
  content: string;
}

interface S1InputDoc {
  docId: string;
  title: string;
  topic: string;
  group?: string;
}

function replaySynthesis(input: { origins?: S1InputOrigin[]; existingDocuments?: S1InputDoc[] }) {
  const origins = input.origins ?? [];
  const existingByTopic = new Map(
    (input.existingDocuments ?? []).map((d) => [d.topic.trim().toLowerCase(), d])
  );
  const grouped = new Map<
    string,
    {
      topic: string;
      group: string;
      period: string;
      paragraphs: Array<{
        text: string;
        kind: string;
        originIds: string[];
        quote: string;
        subject: string;
        attribute: string;
        value: string;
        effective: string;
      }>;
      originIds: string[];
    }
  >();
  const ignoredOrigins: Array<{ originId: string; reason: string }> = [];

  for (const item of origins) {
    const content = item.content ?? "";
    const found = content.match(fixtureHeader);
    if (!found) {
      ignoredOrigins.push({ originId: item.id, reason: "非测试事项" });
      continue;
    }
    const [, group, period, topic] = found;
    const tail = content.slice(content.indexOf(found[0]) + found[0].length).trim();
    const keyStr = `${group}|${topic}`;
    let entry = grouped.get(keyStr);
    if (!entry) {
      entry = { topic, group, period, paragraphs: [], originIds: [] };
      grouped.set(keyStr, entry);
    }
    entry.originIds.push(item.id);

    let kind = "fact";
    let subject = "";
    let attribute = "进展";
    let value = "";
    let effective = "";
    let text = `${period} ${topic}：${(tail || content).slice(0, 600)}`;

    if (tail.includes("回复确认")) {
      kind = "request";
      subject = "陈澈";
      attribute = "回复确认人数";
      text = `${period}来信请陈澈周三前确认是否按15人上报，附件由周南负责上传。`;
    } else if (tail.includes("核对名册")) {
      kind = "fact";
      attribute = "名册人数";
      text = `${period}已核对名册，正式12人，另有候补3人。`;
    } else if (tail.includes("本批确认")) {
      kind = "result";
      attribute = "已回复上报人数";
      text = `${period}本人已确认按正式12人上报，3名候补单列。`;
    } else if (tail.includes("尚未决定")) {
      kind = "open";
      subject = "陈澈";
      attribute = "候补口径";
      text = `${period}评审纪要提到候补是否计入上报人数尚待陈澈决定，附件由周南负责。`;
    } else if (tail.includes("已批准")) {
      kind = "decision";
      attribute = "批准人数";
      text = `${period}评审委员会已批准本批上报15人（含3名候补）。`;
    } else if (tail.includes("调整为二级标题")) {
      kind = "request";
      subject = "陈澈";
      attribute = "调整说明书";
      text = `${period}审批表载明试点人数为40人（尚未批准），另请陈澈将说明书格式调整为二级标题且保留人数不变。`;
    } else if (tail.includes("待核准")) {
      kind = "open";
      attribute = "说明书人数";
      text = content.trimStart().startsWith("## ")
        ? `${period}说明书标题已为二级标题（## 试点流程），试点人数为60人，仍待核准。`
        : `${period}说明书中试点人数为60人，仍待核准。`;
    } else if (tail.includes("董事会正式任命")) {
      kind = "appointment";
      subject = "李总";
      attribute = "项目负责人";
      effective = "即日生效";
      text = `${period}董事会已正式任命李总接替张总担任项目负责人，即日生效。`;
    } else if (tail.includes("张总负责")) {
      kind = "fact";
      subject = "张总";
      attribute = "负责人";
      text = `${period}由张总负责该项目。`;
    } else if (tail.includes("讨论")) {
      kind = "idea";
      attribute = "讨论";
      text = `${period}团队正在讨论重启方案，尚未作出决定。`;
    } else if (tail.includes("重复统计")) {
      kind = "correction";
      attribute = "营业额";
      value = "980万元";
      text = `${period}财务核定同期存在重复统计，原营业额1200万元更正为980万元。`;
    } else if (tail.includes("后发生退单")) {
      kind = "change";
      attribute = "营业额";
      value = "980万元";
      text = `${period}原1200万元结算正确，后因退单变更为980万元。`;
    } else if (tail.includes("营业额的10%")) {
      entry.paragraphs.push({
        text: `${period}结算营业额为1200万元。`,
        kind: "fact",
        originIds: [item.id],
        quote: content.slice(0, 200),
        subject: "",
        attribute: "营业额",
        value: "1200万元",
        effective: "",
      });
      entry.paragraphs.push({
        text: `${period}分成按营业额的10%计算。`,
        kind: "fact",
        originIds: [item.id],
        quote: content.slice(0, 200),
        subject: "",
        attribute: "分成比例",
        value: "10%",
        effective: "",
      });
      continue;
    }

    entry.paragraphs.push({
      text,
      kind,
      originIds: [item.id],
      quote: content.slice(0, 200),
      subject,
      attribute,
      value,
      effective,
    });
  }

  const documents = [...grouped.values()].map((g) => {
    const existing = existingByTopic.get(g.topic.trim().toLowerCase());
    return {
      ...(existing ? { docId: existing.docId } : {}),
      title: g.group ? `${g.group} · ${g.topic}` : g.topic,
      topic: g.topic,
      group: g.group,
      role: "matter" as const,
      paragraphs: g.paragraphs,
    };
  });

  const matters = [...grouped.values()].map((g) => ({
    topic: g.topic,
    title: g.group ? `${g.group} · ${g.topic}` : g.topic,
    summary: g.paragraphs
      .map((p) => p.text)
      .join(" ")
      .slice(0, 1000),
    status: "active" as const,
    participants: [...new Set(g.paragraphs.map((p) => p.subject).filter(Boolean))],
    originIds: [...new Set(g.originIds)],
  }));

  return { documents, matters, ignoredOrigins };
}

interface S2InputDoc {
  id: string;
  title: string;
  topic: string;
  group?: string;
  paragraphs: Array<{ id: string; human: boolean; text: string; sources?: string[] }>;
}

interface S2InputSent {
  source: string;
  category: string;
  complete: boolean;
}

interface S2ExistingMatter {
  topic: string;
  decisions?: string[];
}

function replayReasoning(input: {
  documents?: S2InputDoc[];
  sentCoverage?: S2InputSent[];
  existingMatters?: S2ExistingMatter[];
}) {
  const docs = input.documents ?? [];
  const byTopic = new Map<string, S2InputDoc[]>();
  for (const doc of docs) {
    const list = byTopic.get(doc.topic) ?? [];
    list.push(doc);
    byTopic.set(doc.topic, list);
  }

  const sentIncomplete =
    (input.sentCoverage ?? []).some((c) => c.category === "mail") &&
    !(input.sentCoverage ?? []).some((c) => c.category === "sent" && c.complete);

  const decisionsByTopic = new Map<string, string[]>();
  for (const m of input.existingMatters ?? []) {
    if (m.decisions?.length) decisionsByTopic.set(m.topic, m.decisions);
  }

  const matters = [...byTopic.entries()].map(([topic, topicDocs]) => {
    const allParas = topicDocs.flatMap((d) => d.paragraphs);
    const allIds = allParas.map((p) => p.id);
    const allText = allParas.map((p) => p.text).join("\n");
    const group = topicDocs.find((d) => d.group)?.group ?? "";
    const decisions = decisionsByTopic.get(topic) ?? [];
    const unknowns: string[] = [];
    const links: Array<{ left: string; right: string; relation: string; why: string }> = [];
    const proposals: Array<{
      kind: string;
      title: string;
      why: string;
      due: string;
      priority: string;
      paragraphIds: string[];
      target: string;
      risk: string;
      options: typeof decisionOptions;
      body: string;
      before?: string;
      after?: string;
    }> = [];

    const p40 = allParas.find((p) => p.text.includes("40人"));
    const p60 = allParas.find((p) => p.text.includes("60人"));
    if (p40 && p60) {
      links.push({
        left: p40.id,
        right: p60.id,
        relation: "conflict",
        why: "审批表人数为40人，说明书人数为60人，两项记录不一致。",
      });
      unknowns.push("试点人数尚未核准。");
    } else if (allIds.length > 1) {
      for (let i = 1; i < allIds.length; i += 1) {
        links.push({
          left: allIds[0]!,
          right: allIds[i]!,
          relation: "detail",
          why: "同一事项的关联依据",
        });
      }
    }

    const p1200 = allParas.find((p) => p.text.includes("结算营业额为1200万元"));
    const p980 = allParas.find((p) => p.text.includes("更正为980万元") || p.text.includes("变更为980万元"));
    const periodOf = (s: string) => s.match(/\d{4}年.季度/)?.[0] ?? "";
    if (p1200 && p980 && periodOf(p1200.text) === periodOf(p980.text)) {
      const corrected = p980.text.includes("更正为980万元");
      links.push({
        left: p1200.id,
        right: p980.id,
        relation: corrected ? "correction" : "revision",
        why: corrected ? "原结算重复统计，营业额更正为980万元。" : "退单后营业额变更为980万元。",
      });
    }

    const guideAlreadyH2 = allText.includes("标题已为二级标题");
    if (allText.includes("调整为二级标题") && allText.includes("说明书") && !guideAlreadyH2) {
      const targetPara =
        allParas.find(
          (p) => p.text.includes("说明书中试点人数") || p.sources?.some((s) => s.includes("说明书"))
        ) ?? allParas[0]!;
      const targetFile = targetPara.sources?.[0]?.split(" (")[0] ?? "说明书.md";
      proposals.push({
        kind: "patch",
        title: "调整说明书标题格式",
        why: "只调整标题级别，保留待核准的人数。",
        due: "",
        priority: "high",
        paragraphIds: allIds,
        target: targetFile,
        risk: "",
        options: [],
        body: "",
        before: "# 试点流程",
        after: "## 试点流程",
      });
    }

    const alreadyReplied = allText.includes("本人已确认") || allText.includes("本批确认");
    const askParas = allParas.filter(
      (p) => p.text.includes("周三前确认是否按15人上报") || p.text.includes("回复确认")
    );
    if (askParas.length > 0) {
      if (sentIncomplete && !alreadyReplied) {
        unknowns.push("已发送范围尚未核实，无法确认是否已回复，暂缓回复建议。");
      } else if (!alreadyReplied) {
        const hasDecision = decisions.length > 0 || allText.includes("已批准");
        if (hasDecision) {
          const replyBody = decisions.some((d) => d.includes("12人"))
            ? "本批按正式12人上报，另有3名候补单列。"
            : "本批确认按15人上报，含3名候补。";
          for (const askPara of askParas) {
            const targetLoc = askPara.sources?.[0]?.split(" (")[0] ?? "lead@example.test";
            proposals.push({
              kind: "draft",
              title: "回复本批上报人数",
              why: "对方明确要求本人确认。",
              due: "周三前",
              priority: "high",
              paragraphIds: allIds,
              target: targetLoc,
              risk: "仅向原发件人确认汇总人数，避免披露实名名单。",
              options: [],
              body: replyBody,
            });
          }
        } else if (allText.includes("候补") && (allText.includes("尚待") || allText.includes("尚未决定"))) {
          unknowns.push("候补是否计入本次上报尚未确定。");
          proposals.push({
            kind: "decision",
            title: "候补是否计入本批上报人数？",
            why: "名册把正式和候补分列，来信中的人数包含候补，会议尚未定下口径。",
            due: "周三前",
            priority: "high",
            paragraphIds: allIds,
            target: "",
            risk: "仅向原发件人确认汇总人数，避免披露实名名单。",
            options: decisionOptions,
            body: "",
          });
        }
      }
    } else if (allText.includes("候补") && (allText.includes("尚待") || allText.includes("尚未决定"))) {
      unknowns.push("候补是否计入本次上报尚未确定。");
    }

    const conclusion = guideAlreadyH2
      ? "说明书标题级别符合要求，无需再次修改。"
      : alreadyReplied
        ? "本人已经回复本次要求，无需重复答复。"
        : sentIncomplete && allText.includes("周三前确认")
          ? "已发送范围尚未核实，无法确认是否已回复，暂缓回复建议。"
          : proposals[0]?.kind === "decision"
            ? "先确认候补口径，再回复本批人数。"
            : proposals.length > 0
              ? "已能准备待审内容。"
              : unknowns.length > 0
                ? unknowns[0]!
                : `已整理${topic}的最新材料。`;

    return {
      topic,
      title: group ? `${group} · ${topic}` : topic,
      group,
      period: allParas.map((p) => periodOf(p.text)).find(Boolean) || "2026年四季度",
      summary: allParas
        .map((p) => p.text)
        .join(" ")
        .slice(0, 1000),
      conclusion,
      status: proposals.length > 0 ? "active" : unknowns.length > 0 ? "waiting" : "exploring",
      participants: [],
      paragraphIds: allIds,
      links,
      unknowns,
      risk: "",
      insights: [],
      proposals,
    };
  });

  return { matters };
}

export function replay(request: Pick<Request, "input" | "stage">) {
  const input = JSON.parse(request.input);
  if (request.stage === "S1") {
    return replaySynthesis(input);
  }
  return replayReasoning(input);
}

export const fixtureModel = "offline-replay";
export function offline(sources: Map<string, Original[]>): Services & { calls: Request[] } {
  const calls: Request[] = [];
  return {
    calls,
    async *read(b: Binding, { until }): AsyncGenerator<ReadPage> {
      yield page(b, sources.get(b.source) ?? [], until);
    },
    async infer(request, signal) {
      signal.throwIfAborted();
      calls.push(request);
      return { text: JSON.stringify(replay(request)), reported: fixtureModel, tokens: 1 };
    },
    async check(signal) {
      signal.throwIfAborted();
    },
    progress() {},
  };
}
