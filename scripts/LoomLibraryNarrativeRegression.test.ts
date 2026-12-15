import assert from "node:assert/strict";
import test from "node:test";
import { setUp, task, names } from "./fixtures/CoreHarness.js";
import { workspace, original, noon } from "./fixtures/CoreSamples.js";
import { memoryInputs } from "./fixtures/MemoryCases.js";
import { completeParagraphs, verified } from "../packages/context-loom/src/core/LibraryMeaning.js";
import { organizeClaims } from "../packages/context-loom/src/core/LibraryComposition.js";
import { narrativeRequest } from "../packages/context-loom/src/core/LibraryNarrative.js";
import type { LibraryDraft, LibraryPart } from "../packages/context-loom/src/core/LibraryDraft.js";
import type { StoredClaim, Paragraph } from "../packages/context-loom/src/core/LibraryStorage.js";

test("Every relevant saved paragraph, including paragraphs with only one source, reaches both reasoning stages in reading order", async (t) => {
  for (const single of [false, true]) {
    const h = setUp(t);
    if (single) h.set(workspace, names()[0]);
    else h.seed();
    const read: string[] = [];
    const outcome = await h.run({
      ...h.service,
      async infer(q, signal) {
        const input = JSON.parse(q.input);
        if (["S2", "S3"].includes(q.stage) && !input.units) {
          const [doc] = h.docs.library();
          assert.ok(doc);
          assert.deepEqual(
            input.readings.map((r: { text: string }) => r.text),
            doc.paragraphs.map((p) => p.text)
          );
          assert.deepEqual(
            input.readings.map((r: { facts: number[] }) => r.facts.length),
            doc.paragraphs.map((p) => p.refs.length)
          );
          if (!single) assert.ok(doc.paragraphs.some((p) => p.refs.length > 1 && p.text.includes("候补")));
          read.push(q.stage);
        }
        return h.service.infer(q, signal);
      },
    });
    assert.equal(outcome.status, "completed", outcome.issues.join());
    assert.deepEqual(read, ["S2", "S3"]);
    assert.equal((await h.run()).calls.length, 0);
  }
});

test("Missing, duplicate, unsupported, copied or reassigned prose cannot publish a document or downstream work", async (t) => {
  for (const error of ["missing", "duplicate", "number", "copy", "actor", "deadline", "status"]) {
    const h = setUp(t);
    h.seed();
    const result = await h.run({
      ...h.service,
      async infer(q, signal) {
        const reply = await h.service.infer(q, signal);
        if (!JSON.parse(q.input).composition) return reply;
        const data = JSON.parse(reply.text);
        const parts = data.paragraphs as { units: number[]; text: string }[];
        const target = parts.find((p) => p.text.includes("周三"))!;
        switch (error) {
          case "missing":
            parts.pop();
            break;
          case "duplicate":
            parts.push(target);
            break;
          case "number":
            target.text += "另有8人。";
            break;
          case "copy":
            target.text += "陈澈，请你周三前回复确认本批是否按15人上报。";
            break;
          case "actor":
            target.text = target.text.replace("陈澈", "周南");
            break;
          case "deadline":
            target.text = target.text.replace("周三前", "周五前");
            break;
          case "status":
            target.text += "已经完成。";
            break;
        }
        return { ...reply, text: JSON.stringify(data) };
      },
    });
    assert.equal(result.status, "partial", error);
    assert.ok(
      result.issues.some((i) => i.includes("文档未写入")),
      error
    );
    assert.deepEqual(h.docs.library(), [], error);
    assert.deepEqual(h.docs.list(), [], error);
    assert.ok(
      result.calls.every((c) => c.stage !== "S3" && c.stage !== "S4"),
      error
    );
    assert.equal((await h.run()).status, "completed", error);
  }
});

test("A rewritten or removed multi-source paragraph stays that way on replay", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [page] = h.docs.library();
  const counts = page.paragraphs.find((p) => p.refs.length >= 2 && p.text.includes("12人"))!;
  const edit = "名册已复核，正式12人，候补3人。人数由本人核定。";
  h.docs.change("edit", {
    ...task(page.id, page.revision),
    title: page.title,
    body: page.body.replace(counts.text, edit),
  });
  const first = await h.run();
  assert.equal(first.status, "completed", first.issues.join());
  const [changed] = h.docs.library();
  assert.equal(changed.paragraphs.find((p) => p.id === counts.id)?.text, edit);
  assert.equal(changed.paragraphs.filter((p) => p.text.includes("12人")).length, 1);
  h.docs.change("edit", {
    ...task(page.id, changed.revision),
    title: changed.title,
    body: changed.paragraphs
      .filter((p) => p.id !== counts.id)
      .map((p) => p.text)
      .join("\n\n"),
  });
  await h.run();
  assert.doesNotMatch(h.docs.library()[0].body, /12人|本人核定/);
});

const label = {
  id: "travel",
  group: "运营组",
  domain: "work" as const,
  topic: "差旅报销",
  period: "2026年四季度",
};
function proof(id: string, value: string, source: ReturnType<typeof original>, subject: string): StoredClaim {
  const start = source.text.indexOf("。") + 1;
  const quote = source.text.slice(start);
  return {
    label,
    physical: "p",
    authority: "a",
    evidence: {
      id,
      origin: source.origin,
      source: workspace.source,
      version: "1",
      quote,
      start,
      end: source.text.length,
      title: source.title,
      subject,
      attribute: "规定",
      type: "fact",
      effective: "",
      when: source.when,
      value,
      locator: "item",
      actor: "",
      positions: ["item"],
    },
  };
}
function part(c: StoredClaim): LibraryPart {
  return {
    key: c.evidence.id,
    topic: label.topic,
    period: label.period,
    text: "",
    needsSynthesis: true,
    refs: [{ record: c.label.id, ref: c.evidence.id }],
  };
}

test("Multiple extracts of a rate amendment update one joint paragraph, preserving the other clause and the original anchor", async () => {
  const { files, supplement } = memoryInputs("meaning");
  const all = [...files, supplement!];
  const originals = new Map(
    all.map((o) => [o.origin, { ...o, ...workspace, id: o.origin, collected: noon }])
  );
  const changes = ["每晚450元", "每晚520元", "2026年12月8日"].map((v, i) => {
    const c = proof("change" + i, v, supplement!, "境内住宿报销上限");
    c.label = { ...label, id: "later", topic: "差旅报销细则" };
    return c;
  });
  const claims = [
    proof("scope", "直营网点员工", files[0], "境内住宿报销"),
    proof("cap", "每晚450元", files[2], "境内住宿"),
    ...changes,
  ];
  const prior: Paragraph = {
    id: "scope",
    revision: 1,
    digest: "a",
    period: label.period,
    topic: label.topic,
    text: "适用于直营网点员工的住宿报销原为每晚450元。",
    human: false,
    refs: ["scope", "cap"],
    members: ["scope", "cap"],
  };
  const draft: LibraryDraft = {
    slot: "travel",
    title: "差旅报销",
    priority: 90,
    role: "domain",
    parts: claims.map(part),
  };
  let calls = 0;
  await completeParagraphs(
    [draft],
    workspace,
    new Map(claims.map((c) => [c.evidence.id, c])),
    [workspace],
    async (_id, q, verify) => {
      calls++;
      const request = JSON.parse(q.input);
      assert.equal(request.units.length, 1);
      assert.equal(request.units[0].facts.length, 5);
      return verify({
        paragraphs: [
          {
            units: [1],
            text: "直营网点员工须凭发票原件办理境内住宿报销。2026年12月8日起，上限从每晚450元提高至每晚520元。",
          },
        ],
      });
    },
    () => {},
    originals,
    () => ({ paragraphs: [prior], retire: new Set(), hidden: new Set() })
  );
  assert.equal(calls, 1);
  assert.equal(draft.parts.length, 1);
  assert.equal(draft.parts[0].key, prior.id);
  assert.equal(draft.parts[0].refs.length, 5);
  assert.match(draft.parts[0].text, /直营网点员工.*450元.*520元/);
});

test("An attested completed check cannot be extended to a submission", () => {
  const c = proof("check", "已核对", names()[0], "名册");
  const { verify } = narrativeRequest([{ part: part(c), claims: [c] }], verified);
  const read = (text: string) => verify({ paragraphs: [{ units: [1], text }] });
  assert.ok(read("名册核对已经完成，其中正式12人，候补3人。"));
  assert.throws(() => read("名册核对已经完成，已提交正式12人和候补3人。"), /不能推测工作已经完成/);
});

test("The same source can support several sentences in one paragraph and a later edition updates that paragraph alone", async () => {
  const source = original("运营组 2026年四季度 差旅报销。甲组本期收到12份申请。乙组本期收到9份申请。");
  const originals = new Map([
    [source.origin, { ...source, ...workspace, id: source.origin, collected: noon }],
  ]);
  const a = proof("one", "12份", source, "甲组"),
    b = proof("two", "9份", source, "乙组");
  a.evidence.quote = "甲组本期收到12份申请。";
  a.evidence.end = a.evidence.start + a.evidence.quote.length;
  b.evidence.quote = "乙组本期收到9份申请。";
  b.evidence.start = a.evidence.end;
  let calls = 0;
  async function write(previous: Paragraph[], next: StoredClaim) {
    const draft: LibraryDraft = {
      slot: "travel",
      title: "申请",
      priority: 80,
      role: "domain",
      parts: [part(a), { ...part(next), key: "two" }],
    };
    const proof = new Map([a, next].map((c) => [c.evidence.id, c]));
    await completeParagraphs(
      [draft],
      workspace,
      proof,
      [workspace],
      async (_id, q, verify) => {
        calls++;
        const { composition, units } = JSON.parse(q.input);
        assert.equal(composition, true);
        return verify({
          paragraphs: [
            {
              units: units.map((v: { unit: number }) => v.unit),
              text: "本期的申请中，甲组收到12份，乙组收到" + next.evidence.value + "。",
            },
          ],
        });
      },
      () => {},
      originals,
      () => ({ paragraphs: previous, retire: new Set(), hidden: new Set() })
    );
    assert.equal(draft.parts.length, 1);
    const p = draft.parts[0];
    return {
      id: p.key,
      text: p.text,
      period: p.period,
      topic: p.topic,
      members: p.members,
      refs: p.refs.map((r) => r.ref),
      human: false,
      digest: "d",
      revision: 1,
    };
  }
  const initial = await write([], b);
  assert.deepEqual(await write([initial], b), initial);
  assert.equal(calls, 1);
  const next = structuredClone(b);
  next.evidence.id = "new";
  next.evidence.value = "7份";
  next.evidence.quote = next.evidence.quote.replace("9份", "7份");
  originals.get(source.origin)!.text = source.text.replace("9份", "7份");
  const after = await write([initial], next);
  assert.equal(after.id, initial.id);
  assert.equal(calls, 2);
  assert.doesNotMatch(after.text, /9份/);
  assert.match(after.text, /甲组收到12份，乙组收到7份/);
  assert.deepEqual(new Set(after.refs), new Set(["one", "new"]));
});

test("A shortened extracted topic must have an exact matching source title and standalone header before expansion", async (t) => {
  const title = "运营组 2026年四季度 人才盘点";
  for (const same of [true, false]) {
    const h = setUp(t);
    const [source] = names();
    h.set(workspace, { ...source, title: same ? title : "人才结构" });
    const run = await h.run({
      ...h.service,
      async infer(q, signal) {
        const answer = await h.service.infer(q, signal);
        if (q.stage !== "S1") return answer;
        const s = JSON.parse(answer.text);
        for (const c of s.results[0].claims) c.topic = "人才";
        return { ...answer, text: JSON.stringify(s) };
      },
    });
    assert.equal(run.status, "completed", run.issues.join());
    assert.equal(h.docs.library()[0].topic, same ? "人才盘点" : "人才");
  }
});

test("A targeted reread preserves the other half of a joint paragraph and a new matching status can update it", async () => {
  const files = ["甲组", "乙组", "丙组"].map((subject) =>
    original("运营组 2026年四季度 差旅报销。" + subject + "尚未提交报销单。", subject)
  );
  const items = files.map((o, i) => proof("team" + i, "尚未提交", o, o.title));
  const claims = new Map(items.map((c) => [c.evidence.id, c]));
  const initial: LibraryDraft = {
    slot: "travel",
    title: "差旅报销",
    priority: 90,
    role: "domain",
    parts: items.slice(0, 2).map(part),
  };
  organizeClaims(
    initial,
    claims,
    new Map(files.map((o) => [o.origin, { ...o, ...workspace, id: o.origin, collected: noon }]))
  );
  const prior: Paragraph = {
    id: initial.parts[0].key,
    revision: 1,
    digest: "a",
    period: label.period,
    topic: label.topic,
    text: "甲组和乙组的报销单均未提交。",
    human: false,
    refs: ["team0", "team1"],
    members: initial.parts.map((p) => p.key),
  };
  for (const refresh of [true, false]) {
    const inputs = refresh ? files.slice(1, 2) : files;
    const originals = new Map(
      inputs.map((o) => [o.origin, { ...o, ...workspace, id: o.origin, collected: noon }])
    );
    const draft: LibraryDraft = {
      slot: "travel",
      title: "差旅报销",
      priority: 90,
      role: "domain",
      parts: items.filter((c) => originals.has(c.evidence.origin)).map(part),
    };
    let calls = 0;
    await completeParagraphs(
      [draft],
      workspace,
      claims,
      [workspace],
      async (_id, q, verify) => {
        assert.ok(!refresh);
        calls++;
        const input = JSON.parse(q.input);
        assert.equal(input.units.length, 2);
        return verify({ paragraphs: [{ units: [1, 2], text: "甲组、乙组和丙组的报销单均未提交。" }] });
      },
      () => {},
      originals,
      () => ({
        paragraphs: [prior],
        retire: new Set(),
        hidden: new Set(),
        unchanged: new Set(refresh ? ["team0"] : []),
      })
    );
    const [updated] = draft.parts;
    assert.equal(calls, refresh ? 0 : 1);
    assert.equal(draft.parts.length, 1);
    assert.equal(updated.key, prior.id);
    assert.equal(updated.refs.length, refresh ? 2 : 3);
    assert.equal(updated.text.includes("丙组"), !refresh);
    if (refresh) assert.equal(updated.text, prior.text);
  }
});

test("A team that completed checks is not thereby the project lead", () => {
  const c = proof(
    "progress",
    "4项",
    original("渠道组 2026年四季度 北辰试点。渠道组已完成4项例行检查。"),
    "渠道组"
  );
  c.label = { ...c.label, topic: "北辰试点", group: "渠道组" };
  const sentence = "北辰试点由渠道组负责推进，该组已完成4项例行检查。";
  assert.throws(() => verified(sentence, [c]), /推断项目负责人/);
  assert.throws(() => verified("渠道组牵头北辰试点，4项例行检查已完成。", [c]), /推断项目负责人/);
  assert.ok(verified("北辰试点中，渠道组完成的例行检查共4项。", [c]));
  c.evidence.quote = "渠道组牵头北辰试点，已完成4项例行检查。";
  assert.ok(verified(sentence, [c]));
});
