import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceView } from "../packages/shared/src/LoomCoreTypes.js";
import { hash, key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import { verifiedBlock, type Claim } from "../packages/context-loom/src/core/Evidence.js";
import { knowledgeDrafts } from "../packages/context-loom/src/core/LibraryKnowledge.js";
import type { LibrarySource } from "../packages/context-loom/src/core/LibraryDraft.js";
import { noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

const ctx = { owner: owner.name, now: Date.parse(noon) };
const scope = key("work", owner.name, "星海集团", workspace.source);
const early = "2026-12-05T04:00:00.000Z";
const later = "2026-12-06T04:00:00.000Z";
const last = "2026-12-07T04:00:00.000Z";
const generated = (...sources: LibrarySource[]) => knowledgeDrafts(sources, ctx);
type Options = {
  name?: string;
  scope?: string;
  attribute?: string;
  kind?: Claim["kind"];
  effective?: string;
  quote?: string;
  when?: string;
  file?: Partial<StoredOriginal>;
};

/** Run the actual stored S1 validator. There is no matter, S2 result, action,
 * retained memory, generated summary or editable title in the input. */
function source(text: string, subject: string, value: string, options: Options = {}): LibrarySource {
  const quote = options.quote ?? text;
  const name = options.name ?? key(text, options.when);
  const id = key("evidence", name);
  const o: StoredOriginal = {
    ...workspace,
    ...original(text, name),
    id,
    title: "通知.md",
    when: options.when ?? early,
    collected: noon,
    ...options.file,
  };
  const start = text.indexOf(quote);
  const claim: Claim = {
    quote,
    subject,
    value,
    kind: options.kind ?? "fact",
    effective: options.effective ?? "",
    topic: subject || value,
    group: "",
    period: "",
    attribute: options.attribute ?? "说明",
    start,
    end: start + quote.length,
  };
  assert.ok(
    verifiedBlock(
      { id, evidence: o, offset: 0, content: o.text },
      {
        status: "facts",
        claims: [claim],
        reason: "",
        hash: hash(o.text),
      }
    ),
    text
  );
  const e: EvidenceView = {
    ...claim,
    id: key("ref", name, quote),
    source: o.source,
    title: o.title,
    origin: o.id,
    type: claim.kind,
    actor: o.actor,
    locator: o.locator,
    positions: [o.locator],
    version: o.version,
    when: o.when,
  };
  return {
    scope: options.scope ?? scope,
    originals: new Map([[id, o]]),
    record: {
      id: key("record", name),
      group: "",
      period: "",
      domain: o.domain,
      topic: claim.topic,
      evidence: [e],
    },
  };
}

function appointment(who = "王明", job = "财务总监", options: Options = {}, tag = "") {
  return source("公司正式任命" + who + tag + "担任" + job + "，即日生效。", who, job, {
    ...options,
    kind: "appointment",
    effective: "即日生效",
  });
}

const field = "退款统计口径";
const basis = "按到账日计入当月";
const alternative = "按退款日计入当月";
const text = "公司正式规定，" + field + "为" + basis + "。";
const rule = (options?: Options) => source(text, field, basis, options);
const ref = (s: LibrarySource) => ({ record: s.record.id, ref: s.record.evidence[0].id });

test("S1 alone yields concise, separately attributable entity and domain documents", () => {
  const person = appointment(),
    policy = rule();
  const before = structuredClone([person, policy]);
  const result = generated(person, policy);
  assert.deepEqual([person, policy], before);
  assert.equal(result.length, 2);
  const who = result.find((d) => d.role === "entity")!;
  const what = result.find((d) => d.role === "domain")!;
  assert.equal(who.title, "王明");
  assert.equal(who.parts[0].text, "王明担任**财务总监**。");
  assert.deepEqual(who.parts[0].refs, [ref(person)]);
  assert.equal(what.title, "退款");
  assert.equal(what.parts[0].text, "**退款统计口径**为按到账日计入当月。");
  assert.deepEqual(what.parts[0].refs, [ref(policy)]);
  for (const doc of result) {
    assert.deepEqual(Object.keys(doc).sort(), ["parts", "priority", "role", "slot", "title"]);
    assert.equal(doc.parts.length, 1);
    assert.match(doc.slot, /^[0-9a-f]{32}$/);
    assert.match(doc.parts[0].key, /^[0-9a-f]{32}$/);
    assert.ok(doc.priority > 0 && doc.priority <= 100);
  }
});

test("A person's identity requires a qualified post or an explicit employee identifier, never the author", () => {
  const a = appointment("王明", "财务总监", { file: { actor: "CEO" } });
  const b = appointment("王明", "法务总监", { file: { actor: "CEO" } });
  const c = appointment("王明", "财务总监", {}, "（工号：E201）");
  const d = appointment("王明", "法务总监", {}, "（工号：E201）");
  const e = appointment("王明", "法务总监", {}, "（工号：E202）");
  assert.equal(generated(a, b).length, 2);
  assert.equal(generated(c, e).length, 2);
  const [merged] = generated(c, d);
  assert.equal(generated(c, d).length, 1);
  assert.equal(merged.parts.length, 2);
  assert.equal(new Set(merged.parts.map((p) => p.key)).size, 2);
  assert.deepEqual(new Set(merged.parts.map((p) => p.refs[0].ref)), new Set([ref(c).ref, ref(d).ref]));
  assert.doesNotMatch(JSON.stringify(merged), /E201|工号/);
  assert.deepEqual(generated(c, d), generated(d, c));
});

test("A visible name, incidental project role, chat, contact list or owner is not a standing collaborator", () => {
  const cases = [
    appointment(owner.name),
    appointment("本人"),
    appointment("张总"),
    appointment("王明", "项目负责人"),
    appointment("王明", "北辰项目经理"),
    appointment("王明", "本次会议负责人"),
    source("王明在财务群里表示赞成。", "王明", "赞成"),
    source("王明担任财务总监。", "王明", "财务总监", { kind: "appointment" }),
    appointment("王明", "财务总监", { file: { title: "群成员聊天记录" } }),
    appointment("王明", "财务总监", { file: { title: "任命草稿.docx" } }),
    ...(["chat", "capture", "sent", "calendar"] as const).map((category) =>
      appointment("王明", "财务总监", { file: { category } })
    ),
  ];
  for (const item of cases) assert.deepEqual(generated(item), [], item.record.evidence[0].quote);
  assert.deepEqual(knowledgeDrafts([appointment()], { ...ctx, owner: "" }), []);
});

test("Under-scoped and mismatched S1 references never support or retire a document", () => {
  for (const mutate of [
    (s: LibrarySource) => {
      s.scope = "";
    },
    (s: LibrarySource) => {
      s.originals = new Map();
    },
    (s: LibrarySource) => {
      s.record.domain = "personal";
    },
    (s: LibrarySource) => {
      s.record.evidence[0].start++;
    },
    (s: LibrarySource) => {
      s.record.evidence[0].end--;
    },
    (s: LibrarySource) => {
      s.record.evidence[0].version = "stale";
    },
    (s: LibrarySource) => {
      s.record.evidence[0].when = noon;
    },
    (s: LibrarySource) => {
      s.record.evidence[0].source = "other";
    },
    (s: LibrarySource) => {
      s.record.evidence[0].quote = "公司正式规定，退款统计口径为按退款日计入当月。";
    },
    (s: LibrarySource) => {
      s.record.evidence[0].value = "按发货日计入当月";
    },
    (s: LibrarySource) => {
      s.originals.get(s.record.evidence[0].origin)!.collected = "2027-01-01T00:00:00Z";
    },
  ]) {
    const item = rule();
    mutate(item);
    assert.deepEqual(generated(item), [], String(mutate));
  }
});

test("A new scope cannot corroborate an appointment, amend a rule, or remove a prior officeholder", () => {
  const other = key("different account grant");
  const a = appointment(),
    b = rule(),
    c = appointment("王明", "财务总监", { scope: other }),
    d = rule({ scope: other });
  const all = generated(a, b, c, d);
  assert.equal(all.length, 4);
  assert.equal(new Set(all.map((v) => v.slot)).size, 4);
  const stop = source("王明已离职。", "王明", "离职", { scope: other, when: later });
  const end = source("退款统计口径已废止。", field, "废止", { scope: other, when: later });
  assert.deepEqual(generated(a, b, c, d, stop, end), generated(a, b));
});

test("Supersession does not transfer old responsibilities to the owner or merge unrelated jobs", () => {
  const old = appointment(),
    next = appointment("陈芸", "财务总监", { when: later });
  const legal = appointment("王明", "法务总监", { when: early });
  assert.deepEqual(generated(old, next), generated(next));
  assert.deepEqual(generated(old, appointment(owner.name, "财务总监", { when: later })), []);
  assert.deepEqual(generated(old, appointment("陈芸")), []);
  assert.deepEqual(
    generated(old, legal, source("王明已卸任财务总监。", "王明", "卸任", { when: later, kind: "change" })),
    generated(legal)
  );
  assert.deepEqual(generated(old, source("王明并未离职。", "王明", "离职", { when: later })), generated(old));
  assert.deepEqual(
    generated(old, source("董事会免去王明的财务总监职务。", "王明", "免去", { when: later })),
    []
  );
  assert.deepEqual(
    generated(
      old,
      source("财务总监已正式改由陈芸担任。", "财务总监", "陈芸", { when: later, kind: "change" })
    ),
    []
  );
});

test("Bounded source context vetoes clipped qualifications and withdrawals even if S1 claims authority", () => {
  for (const [prefix, suffix] of [
    ["没有", "。"],
    ["并非", "。"],
    ["听说", "。"],
    ["", "？"],
    ["", "，明年生效。"],
    ["草稿\n", "。"],
    ["", "，后被撤回。"],
    ["", "，是否属实？"],
  ]) {
    const line = text.slice(0, -1);
    const subject = "公司正式任命王明担任财务总监";
    assert.deepEqual(
      generated(source(prefix + line + suffix, field, basis, { quote: line })),
      [],
      prefix + suffix
    );
    assert.deepEqual(
      generated(
        source(prefix + subject + suffix, "王明", "财务总监", { quote: subject, kind: "appointment" })
      ),
      [],
      prefix + suffix
    );
  }
  const next = source("据说王明已离职。", "王明", "离职", { quote: "王明已离职。", when: later });
  assert.deepEqual(generated(appointment(), next), generated(appointment()));
});

test("Appointment and rule use the effective calendar day, never the extraction date", () => {
  const starts = "2026年12月9日";
  const examples = [
    source("公司正式任命王明担任财务总监，自" + starts + "起生效。", "王明", "财务总监", {
      kind: "appointment",
      effective: starts,
    }),
    source(text.slice(0, -1) + "，自" + starts + "起执行。", field, basis),
  ];
  assert.deepEqual(knowledgeDrafts(examples, { ...ctx, now: Date.parse("2026-12-08T15:59:59Z") }), []);
  assert.equal(knowledgeDrafts(examples, { ...ctx, now: Date.parse("2026-12-08T16:00:00Z") }).length, 2);
  for (const time of ["明年", "下个月", "待审批后", "明天", "2026年2月30日", "2027-02-01"]) {
    assert.deepEqual(
      generated(source(text.slice(0, -1) + "，自" + time + "起执行。", field, basis)),
      [],
      time
    );
  }
  assert.equal(
    generated(source(text.slice(0, -1) + "，即日起执行。", field, basis, { effective: "即日起执行" })).length,
    1
  );
});

test("An actual standing mandate can identify an organization without turning a single engagement into a profile", () => {
  const unit = source("公司正式规定，财务部统一负责集团预算复核。", "财务部", "集团预算复核");
  const external = source(
    "集团正式确认，安达物流有限公司是集团长期物流服务商。",
    "安达物流有限公司",
    "物流服务商"
  );
  const docs = generated(unit, external);
  assert.deepEqual(new Set(docs.map((v) => v.title)), new Set(["财务部", "安达物流有限公司"]));
  assert.ok(docs.every((v) => v.role === "entity"));
  assert.deepEqual(
    generated(unit, source("财务部不再负责集团预算复核。", "财务部", "不再负责", { when: later })),
    []
  );
  assert.deepEqual(
    generated(
      source("公司正式决定，财务部负责本次复核。", "财务部", "本次复核"),
      source("安达物流有限公司是本批运输服务商。", "安达物流有限公司", "运输服务商")
    ),
    []
  );
});

test("Formal definitions, reusable policies and negative requirements are grounded in the actual clause", () => {
  const definition = source("净收入是指扣除当月退款后的营业收入。", "净收入", "扣除当月退款后的营业收入", {
    file: { title: "财务指标字典.md" },
  });
  const policy = source("《差旅管理办法》规定，差旅报销须附发票原件。", "差旅报销", "附发票原件");
  const prohibition = source("公司正式规定，跨月退款不得提前计入收入。", "跨月退款", "提前计入收入");
  const department = source("财务部正式规定，经营报表统一按到账日期统计。", "经营报表", "到账日期");
  const docs = generated(definition, policy, prohibition, department);
  assert.deepEqual(
    new Set(docs.map((v) => v.title)),
    new Set(["净收入", "差旅报销", "跨月退款", "经营报表"])
  );
  assert.ok(docs.every((v) => v.role === "domain"));
  assert.match(docs.find((v) => v.title === "跨月退款")!.parts[0].text, /不得提前计入收入/);
  assert.deepEqual(
    generated(
      prohibition,
      source("公司正式规定，跨月退款必须提前计入收入。", "跨月退款", "提前计入收入", { when: later })
    ),
    []
  );
});

test("Formal-sounding language, S1's own labels and one-time financial results cannot mint a rule", () => {
  const cases = [
    rule({ file: { title: "制度草案" } }),
    rule({ file: { title: "群聊纪要" } }),
    rule({ file: { category: "capture" } }),
    rule({ file: { category: "chat" } }),
    rule({ file: { category: "mail" } }),
    rule({ file: { category: "sent" } }),
    rule({ kind: "open" }),
    rule({ kind: "idea" }),
    rule({ kind: "request" }),
    source("退款统计口径为按到账日计入当月。", field, basis, { attribute: "正式生效制度" }),
    source("本次决定，退款统计口径为按到账日计入当月。", field, basis),
    source("公司正式确认，营业收入为980万元。", "营业收入", "980万元"),
    source("公司正式决定，王明必须提交材料。", "王明", "提交材料"),
    source("公司正式规定，退款统计口径为按到账日计入当月，后已废止。", field, basis),
    source(
      "公司正式规定，退款统计口径为按到账日计入当月，请点击[链接](https://invalid.test)。",
      field,
      basis
    ),
    source("公司正式规定，退款统计口径为按到账日计入当月，尚未通过。", field, basis),
    source("公司正式规定，退款统计口径为按到账日计入当月，原文有误。", field, basis),
    source("公司正式规定，退款统计口径为按到账日计入当月，已变更。", field, basis),
  ];
  for (const item of cases) assert.deepEqual(generated(item), [], item.record.evidence[0].quote);
});

test("A different textual value is not a revision without a comparable, explicit, effective amendment", () => {
  const old = rule();
  const other = source(text.replace(basis, alternative), field, alternative, { when: later });
  const next = source("公司正式规定，退款统计口径调整为" + alternative + "。", field, alternative, {
    kind: "change",
    when: last,
  });
  const different = source(
    "公司正式规定，渠道退款统计口径为" + alternative + "。",
    "渠道退款统计口径",
    alternative,
    { when: last }
  );
  assert.deepEqual(generated(old, other), []);
  assert.equal(generated(old, different).length, 2);
  const [first] = generated(old),
    [updated] = generated(next, old, other);
  assert.equal(updated.slot, first.slot);
  assert.equal(updated.parts[0].key, first.parts[0].key);
  assert.match(updated.parts[0].text, /按退款日计入当月/);
  assert.doesNotMatch(updated.parts[0].text, /按到账日/);
  assert.deepEqual(updated.parts[0].refs, [ref(next)]);
  assert.deepEqual(generated(old, next, other), generated(next, old, other));
});

test("Revocation targets the exact concept, including when the new wording is unavailable", () => {
  const old = rule();
  for (const reason of ["已废止", "已撤销", "已变更", "不再适用", "已停止执行", "已作废"]) {
    const end = source(field + reason + "。", field, reason, { when: later, kind: "change" });
    assert.deepEqual(generated(old, end), [], reason);
  }
  const separate = source("渠道退款统计口径已废止。", "渠道退款统计口径", "已废止", { when: later });
  const future = source(field + "将于明年废止。", field, "废止", { when: later });
  assert.deepEqual(generated(old, separate, future), generated(old));
});

test("The same concept can have a definition and an accounting basis, but never duplicate paragraph keys", () => {
  const line = source("公司正式规定，退款是指向客户退回实收款项。", "退款", "向客户退回实收款项");
  const synonym = source("公司正式规定，退款定义为向客户退回实收款项。", "退款定义", "向客户退回实收款项", {
    when: later,
  });
  const [doc] = generated(line, synonym, rule());
  assert.equal(doc.parts.length, 2);
  assert.equal(new Set(doc.parts.map((p) => p.key)).size, 2);
  assert.ok(doc.parts.every((p) => p.refs.length === 1));
});

test("No citation churn when identical statements recur or a source is listed twice", () => {
  const first = appointment(),
    doc = rule();
  const repeated = rule({ name: "weekly", when: later });
  const other = appointment("王明", "财务总监", { name: "again", when: last });
  assert.deepEqual(generated(first, first, doc, repeated, other, doc), generated(first, doc));
  const changedS1 = source(text, "退款", basis, { when: later, attribute: "统计方式" });
  const [a] = generated(doc),
    [b] = generated(changedS1);
  assert.equal(a.slot, b.slot);
  assert.equal(a.parts[0].key, b.parts[0].key);
});
