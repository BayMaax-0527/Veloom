import assert from "node:assert/strict";
import test from "node:test";
import { applyAmendments, organizeClaims } from "../packages/context-loom/src/core/LibraryComposition.js";
import type { LibraryDraft, LibraryPart } from "../packages/context-loom/src/core/LibraryDraft.js";
import { authorRequest, completeParagraphs } from "../packages/context-loom/src/core/LibraryMeaning.js";
import type { StoredClaim } from "../packages/context-loom/src/core/LibraryStorage.js";
import { noon, original, workspace } from "./fixtures/CoreSamples.js";
import { memoryInputs } from "./fixtures/MemoryCases.js";

const { files, supplement } = memoryInputs("meaning");
const line = (text: string) => text.slice(text.indexOf("。") + 1);
const quote = line(files[1].text);
const label = {
  id: "context",
  group: "运营组",
  domain: "work" as const,
  topic: "差旅报销",
  period: "2026年四季度",
};
function claim(i: number, subject: string, value: string, source = quote, when = files[1].when): StoredClaim {
  return {
    authority: "workspace",
    physical: "claim" + i,
    label,
    evidence: {
      id: "fact" + i,
      source: workspace.source,
      origin: "proof" + source.length,
      version: "12345678",
      locator: "proof",
      when,
      actor: "",
      title: "差旅报销",
      start: 0,
      end: source.length,
      positions: ["正文"],
      quote: source,
      type: "fact",
      subject,
      attribute: "规定",
      value,
      effective: "",
    },
  };
}
function part(c: StoredClaim): LibraryPart {
  return {
    key: c.evidence.id,
    topic: label.topic,
    period: label.period,
    text: "待归纳",
    refs: [{ record: label.id, ref: c.evidence.id }],
    needsSynthesis: true,
  };
}
const proof = [
  claim(1, "电子凭证", "可用电子凭证替代发票原件"),
  claim(2, "税务系统", "税务系统停机"),
  claim(3, "财务主管", "已取得财务主管书面批准"),
];
const result = "电子凭证只有在税务系统停机且财务主管已出具书面批准的情况下，才可以替代发票原件。";

test("One conditional split across three facts is written once, with all three independent citations", async () => {
  const draft: LibraryDraft = {
    role: "domain",
    slot: "travel",
    title: "差旅报销",
    priority: 90,
    parts: proof.map(part),
  };
  const calls: string[] = [];
  await completeParagraphs(
    [draft],
    workspace,
    new Map(proof.map((c) => [c.evidence.id, c])),
    [workspace],
    async (_id, request, verify) => {
      calls.push(request.stage);
      const input = JSON.parse(request.input);
      assert.equal(input.units.length, 1);
      assert.deepEqual(
        input.units[0].facts.map((f: { value: string }) => f.value),
        proof.map((c) => c.evidence.value)
      );
      return verify({ paragraphs: [{ unit: 1, text: result }] });
    },
    () => {},
    new Map()
  );
  assert.deepEqual(calls, ["S2"]);
  assert.equal(draft.parts.length, 1);
  assert.equal(draft.parts[0].text, result);
  assert.deepEqual(
    draft.parts[0].refs,
    proof.flatMap((c) => part(c).refs)
  );
  assert.equal(draft.parts[0].needsSynthesis, undefined);
});

test("A conditional retains both requirements, necessity, outcome, direction and applicable objects", () => {
  const verify = (text: string) =>
    authorRequest([{ part: part(proof[0]), proof }]).verify({ paragraphs: [{ unit: 1, text }] });
  assert.deepEqual(verify(result), [result]);
  const equivalent = "以电子凭证代替发票原件，必须同时满足税务系统停机和取得财务主管书面批准两个条件。";
  assert.deepEqual(verify(equivalent), [equivalent]);
  for (const altered of [
    quote,
    result.replace("且", "或"),
    result.replace("停机", "正常运行"),
    result.replace("停机", "未停机"),
    result.replace("财务主管", "财务专员"),
    result.replace("书面", "口头"),
    result.replace("已出具", "未出具"),
    result.replace("才可以", "仍不能"),
    result.replace("电子凭证", "收款凭证"),
    result.replace("发票原件", "身份证原件"),
    result.replace("只有在", "在").replace("才可以", "也可以"),
    "税务系统停机且已经取得财务主管书面批准是必要条件，两者缺一不可。",
    "只有税务系统停机且已取得财务主管书面批准，才可用发票原件替代电子凭证。",
    "只有税务系统停机且已取得财务主管书面批准，才可用电子凭证替代发票复印件。",
    result.replace("已出具", "已出具2份"),
  ])
    assert.throws(() => verify(altered), altered);
});

test("A changed ceiling can reuse only the same scope, subject, prior amount, period and unit", async () => {
  const old = claim(4, "境内住宿", "每晚450元", line(files[2].text), files[2].when);
  const update = claim(5, "境内住宿", "每晚520元", line(supplement!.text), supplement!.when);
  update.evidence.type = "change";
  const run = (before: StoredClaim, after: StoredClaim, period = label.period) => {
    const p = part(before),
      q = { ...part(after), period };
    return applyAmendments(
      [p, q],
      new Map([
        [p.key, before],
        [q.key, after],
      ])
    );
  };
  const [revision, ...rest] = run(old, update);
  assert.equal(rest.length, 0);
  assert.equal(revision.key, part(old).key);
  assert.deepEqual(revision.refs, [...part(old).refs, ...part(update).refs]);
  for (const q of [
    update.evidence.quote.replace("境内", "境外"),
    update.evidence.quote.replace("450", "480"),
    update.evidence.quote.replace("每晚520", "每月520"),
    update.evidence.quote.replace("520元", "520万元"),
    update.evidence.quote.replace("上限", "下限"),
    update.evidence.quote.replace("境内", "预计境内"),
  ]) {
    const other = structuredClone(update);
    other.evidence.quote = q;
    assert.equal(run(old, other).length, 2, q);
  }
  assert.equal(run(old, update, "2027年一季度").length, 2);
  const earlier = structuredClone(update);
  earlier.evidence.when = old.evidence.when;
  assert.equal(run(old, earlier).length, 2);
  const other = structuredClone(update);
  other.label.group = "行政组";
  assert.equal(run(old, other).length, 2);
  const verify = (text: string) =>
    authorRequest([{ part: part(old), proof: [old] }]).verify({ paragraphs: [{ unit: 1, text }] });
  for (const value of ["每月450元", "每晚450万元", "每晚45元", "每晚450人", "每晚450"]) {
    assert.throws(() => verify("境内住宿报销最高为" + value + "。"), value);
  }
});

test("Parallel verbs can share a passage only for an unqualified request to one person at one original position", () => {
  const read = (
    text: string,
    a: string,
    b: string,
    alter?: (claim: StoredClaim) => void,
    category: "workspace" | "sent" = "workspace"
  ) => {
    const left = claim(81, "陈澈", a, text),
      right = claim(82, "陈澈", b, text);
    left.evidence.type = right.evidence.type = "request";
    alter?.(right);
    const id = left.evidence.origin;
    const o = { ...original(text), ...workspace, id, category, collected: noon };
    const draft: LibraryDraft = {
      role: "domain",
      slot: "a",
      title: "交接",
      priority: 95,
      parts: [part(left), part(right)],
    };
    organizeClaims(
      draft,
      new Map([
        [left.evidence.id, left],
        [right.evidence.id, right],
      ]),
      new Map([[id, o]])
    );
    return draft.parts;
  };
  const a = "整理到岗名单",
    b = "核对人员信息",
    text = "陈澈，请" + a + "并" + b + "。";
  const [p, ...rest] = read(text, a, b);
  assert.equal(rest.length, 0);
  assert.equal(p.refs.length, 2);
  assert.match(p.text, /陈澈.*整理到岗名单.*核对人员信息/);
  assert.doesNotMatch(p.text, /完成了|已确认/);
  for (const altered of [
    read(text, a, b, (c) => {
      c.evidence.subject = "李月";
    }),
    read(text, a, b, (c) => {
      c.evidence.start++;
    }),
    read(text, a, b, (c) => {
      c.evidence.origin = "another";
    }),
    read(text, a, b, (c) => {
      c.evidence.version = "new";
    }),
    read(text, a, b, (c) => {
      c.label = { ...c.label, group: "产品组" };
    }),
    read(text, a, b, undefined, "sent"),
    read(text.replace("并", "并由李月"), a, "由李月" + b),
    read(text.replace("并", "并在周五前"), a, "在周五前" + b),
    read(text.replace("并", "并暂缓"), a, "暂缓" + b),
    read(text.replace("并", "获批后并"), a + "获批后", b),
    read(text.replace("陈澈", "如果获批，陈澈"), a, b),
    read(text.replace("。", "，前一项已撤回。"), a, b),
  ])
    assert.equal(altered.length, 2);
});
