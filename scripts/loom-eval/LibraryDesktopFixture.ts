import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { memoryInputs } from "../fixtures/MemoryCases.js";

export const model = "local-library-replay";
export const samples = [...memoryInputs("budget").files, memoryInputs("meaning").files[2]];
export const newTitle = "境内差旅住宿标准";
export const newParagraph = "请保留电子行程单以便核对。";
export const query = "电子行程单";
const assignment = "汇总年度预算并完成差异分析";
const budget = "年度预算";
const travel = "差旅报销";

// Deterministic responses for the six synthetic originals above. The host still
// performs all reading, grounding, cross-source checks, linking and persistence.
function extract({
  block,
  content,
  source,
  depth,
}: {
  block: number;
  content: string;
  source: string;
  depth: string;
}) {
  assert.equal(source, "workspace");
  assert.equal(depth, "full");
  const index = samples.findIndex((sample) => sample.text === content.trim());
  assert.ok(index >= 0, "非预期材料");
  const topic = index === 5 ? travel : budget;
  const claim = (kind: string, attribute: string, value: string, subject = "") => ({
    topic,
    period: "2026年四季度",
    group: "运营组",
    kind,
    subject,
    attribute,
    value,
    quote: content.trim(),
    effective: "",
  });
  const claims = [
    [claim("request", "工作分工", assignment, "陈澈")],
    [claim("fact", "纳入范围", "12个部门"), claim("fact", "已核验预算数据", "9份")],
    [claim("fact", "年度预算", "尚未提交", "市场部")],
    [claim("fact", "年度预算", "未提交", "销售部")],
    [claim("open", "统计口径", "需澄清", "财务部")],
    [claim("fact", "境内住宿报销上限", "每晚450元")],
  ][index];
  return { block, status: "facts", reason: "", claims };
}

interface Material {
  topic: string;
  facts: Array<{ n: number; subject: string; kind: string }>;
  myRequests: number[];
}

function review(stage: string, input: Material) {
  const { topic, facts } = input;
  assert.ok(topic === travel || topic === budget);
  const refs = facts.map((f) => f.n);
  if (stage === "S2") {
    const summary =
      topic === budget
        ? "年度预算覆盖12个部门，9份数据通过核验。市场部、销售部未提交，财务部的统计口径尚待澄清。"
        : "差旅报销中境内住宿每晚上限为450元。";
    const links = facts
      .slice(1)
      .map((f) => ({ left: refs[0], right: f.n, relation: "detail", why: "补充预算汇总的依据。" }));
    return { refs, summary, links, calculations: [], unknowns: [] };
  }
  if (topic === travel) {
    assert.deepEqual(input.myRequests, []);
    return { refs, conclusion: "这是差旅报销标准。", reasons: ["没有本人分工。"], actions: [] };
  }
  const [request] = input.myRequests;
  assert.ok(request && facts[request - 1]?.kind === "request");
  const plan = {
    kind: "plan",
    title: assignment,
    why: "陈澈负责预算汇总和差异分析。",
    request,
    refs,
    target: 0,
    priority: "high",
    cost: "high",
    risk: "",
    due: "",
    options: [],
  };
  const drafts = ["市场部", "销售部", "财务部"].map((focus) => {
    const fact = facts.find((f) => f.subject === focus)?.n;
    assert.ok(fact);
    const purpose = focus === "财务部" ? "澄清" : "催交";
    return {
      ...plan,
      kind: "document",
      title: purpose + " · " + focus,
      cost: "low",
      refs: [request, fact],
      artifact: { purpose, focus, fact },
    };
  });
  return { refs, conclusion: "年度预算需要汇总和分析。", reasons: [], actions: [plan, ...drafts] };
}

export function reply(system: string, raw: string) {
  const input = JSON.parse(raw);
  // Current Loomi sends a structured context instead of a stage tag in the prompt.
  if (input.context?.materials && typeof input.context.newCount === "number") {
    type Material = { id: string; text: string; kind: string };
    const originals: Material[] = input.context.materials.slice(0, input.context.newCount);
    const memoryOps = [],
      workOps = [];
    for (const o of originals) {
      const sample = samples.find((s) => o.text.includes(s.text.trim()));
      assert.ok(sample && o.kind === "workspace", "非预期工作区材料");
      const citations = [{ originalId: o.id, quote: sample.text.trim() }];
      memoryOps.push({
        topicKey: o.text.includes(travel) ? travel : budget,
        factKind: "constraint",
        narrative: sample.text.trim(),
        citations,
      });
      if (o.text.includes(assignment))
        workOps.push({ itemKind: "owner_todo", progressState: "open", title: assignment, citations });
    }
    return {
      stage: "understand",
      data: {
        memoryOps,
        workOps,
        workDecisions: workOps.map((_, workIndex) => ({
          workIndex,
          notify: { when: "now" },
          prepare: { when: "now", neededFacets: ["advice"] },
        })),
      },
    };
  }
  if (input.context?.neededFacets?.includes("advice")) {
    assert.ok(JSON.stringify(input.context).includes(assignment));
    return {
      stage: "prepare",
      data: {
        proactiveMessageMd: assignment,
        card: {
          title: assignment,
          statusBadge: "待核对",
          facets: {
            advice: {
              summary: assignment,
              steps: ["催交市场部和销售部的年度预算", "澄清财务部年度预算口径"],
            },
          },
        },
      },
    };
  }
  const stage = system.match(/\bS[1-4]\b/)?.[0];
  assert.ok(stage, "不允许其他模型请求");
  if (stage === "S1") return { stage, data: { results: input.blocks.map(extract) } };
  if (stage === "S2" && input.composition) {
    type Unit = { unit: number; facts: Array<{ subject: string; attribute: string }> };
    const select = (predicate: (fact: Unit["facts"][number]) => boolean) =>
      input.units.filter((u: Unit) => u.facts.some(predicate)).map((u: Unit) => u.unit);
    const lead = select((f) => f.subject === "陈澈");
    const progress = select((f) => !f.subject || ["市场部", "销售部"].includes(f.subject));
    const change = select((f) => f.subject === "财务部");
    assert.ok(lead.length && progress.length && change.length);
    return {
      stage,
      data: {
        paragraphs: [
          { units: lead, text: "陈澈负责汇总年度预算，并分析各项差异。" },
          {
            units: progress,
            text: "这次预算汇总涉及12个部门。已有9份数据通过核验，可以纳入汇总。市场部和销售部尚未提交预算。",
          },
          { units: change, text: "财务部调整了预算编制口径，具体统计口径仍待澄清。" },
        ],
      },
    };
  }
  if (stage === "S2" || stage === "S3") {
    assert.ok(input.readings?.length, "缺少记忆正文");
    if (input.topic === budget) {
      assert.equal(input.readings.length, 3);
      assert.ok(input.readings[1].text.includes("市场部和销售部") && input.readings[1].facts.length === 4);
    }
    return { stage, data: review(stage, input) };
  }
  assert.equal(input.subject, budget);
  const { kind, focus, form } = input;
  assert.ok(kind === "plan" || (kind === "document" && ["市场部", "销售部", "财务部"].includes(focus)));
  const update = (input.progress ?? [])
    .map((p: { focus: string; status: string }) => p.focus + p.status + "。")
    .join("");
  const body =
    kind === "plan"
      ? "目标　汇总年度预算并完成差异分析。\n路径　" +
        update +
        "汇总已收材料并分析差异。\n需决定　财务部编制口径。\n风险　未交数据影响比较。"
      : focus + "，请" + (form === "催交" ? "提交年度预算。" : "澄清年度预算的统计口径。");
  return { stage, data: { body, before: "", after: "", risk: "" } };
}

export interface LocalReplay {
  baseUrl: string;
  token: string;
}

/** Random loopback endpoint, no upstream, tools, e-mail profile, chat or streaming. */
export async function withReplay(seed: (config: LocalReplay) => Promise<void>, verify: () => Promise<void>) {
  const token = randomUUID();
  const calls: string[] = [];
  let enabled = true,
    refused = 0;
  const server = createServer(async (req, res) => {
    try {
      assert.ok(
        enabled &&
          req.method === "POST" &&
          req.url === "/v1/chat/completions" &&
          req.headers.authorization === "Bearer " + token
      );
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        assert.ok(raw.length <= 100000);
      }
      const body = JSON.parse(raw);
      if (
        body.model === model &&
        body.tools?.length &&
        JSON.stringify(body.messages).includes("BUDGET-DOC-452")
      ) {
        assert.ok(
          body.tools.some((t: { function?: { name: string } }) => t.function?.name === "veloom_present")
        );
        const artifacts = ["汇总方案", "市场部催交", "销售部催交", "财务部澄清"].map((title) => ({
          title: budget + title,
          kind: "document",
          content: budget + title + "。请核对本季度材料。",
        }));
        const content =
          "年度预算材料已整理。\n<veloom_result>" +
          JSON.stringify({ title: budget, facets: { artifacts } }) +
          "</veloom_result>";
        const result = {
          model,
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
        calls.push("documents");
        if (body.stream)
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            "data: " +
              JSON.stringify({
                ...result,
                choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
              }) +
              "\n\ndata: [DONE]\n\n"
          );
        else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      assert.ok(
        body.stream === false &&
          body.model === model &&
          !body.tools &&
          body.messages.length === 2 &&
          body.messages[0].role === "system" &&
          body.messages[1].role === "user"
      );
      const { stage, data } = reply(body.messages[0].content, body.messages[1].content);
      calls.push(stage);
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          model,
          choices: [{ message: { role: "assistant", content: JSON.stringify(data) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
    } catch (error) {
      console.error("回放协议不符", error instanceof Error ? error.message : "");
      refused++;
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    await seed({ token, baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1" });
    enabled = false;
    if (calls.includes("understand"))
      assert.deepEqual([...new Set(calls)].sort(), ["documents", "prepare", "understand"]);
    else assert.deepEqual([...new Set(calls)].sort(), ["S1", "S2", "S3", "S4"]);
    await verify();
    assert.equal(refused, 0, "出现非预期回放请求");
    return calls;
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
