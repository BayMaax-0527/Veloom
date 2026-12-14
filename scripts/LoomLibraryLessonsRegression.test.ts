import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvidenceView } from "../packages/shared/src/LoomCoreTypes.js";
import { key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import type { LibraryDraft, LibrarySource } from "../packages/context-loom/src/core/LibraryDraft.js";
import { lessonDrafts } from "../packages/context-loom/src/core/LibraryLessons.js";
import { composeLibrary, libraryRetirements } from "../packages/context-loom/src/core/LibraryEditorial.js";

const context = { owner: "陈澈", now: Date.parse("2026-12-31T16:00:00.000Z") };
const approval = "财务正式批准提交经营月报前先核对退款口径。";
const finding = "财务复核确认，核对退款口径时发现一笔跨月退款，差异已消除，经营月报审核通过。";
const accepted = "核对退款口径后，经营月报审核通过。";
const rejection = "核对退款口径后，经营月报仍因漏列跨月退款被退回。";
const body = (doc: LibraryDraft) => doc.parts.map((v) => v.text).join("\n\n");
const run = (...sources: LibrarySource[]) => lessonDrafts(sources, context);
const methods = (...sources: LibrarySource[]) => run(...sources).filter((v) => v.role === "playbook");

function group(
  n = 1,
  period = "2026年第" + n + "季度",
  topic = "经营月报",
  scope = "account-a",
  team = "运营组"
) {
  const record: LibrarySource["record"] = {
    id: key(scope, team, topic, period),
    domain: "work",
    group: team,
    period,
    topic,
    evidence: [],
  };
  const originals = new Map<string, StoredOriginal>();
  const source = { record, scope, originals };
  function add(type: string, quote: string, term: string, day = 1, patch: Partial<StoredOriginal> = {}) {
    const object = n + "-" + type + "-" + day;
    const when = new Date(Date.UTC(2026, (n - 1) * 3, day)).toISOString();
    const start = [team, period, topic].join(" ") + "。";
    const original: StoredOriginal = {
      id: key(object, quote),
      account: scope,
      category: "workspace",
      source: "workspace:" + scope,
      domain: record.domain,
      when,
      collected: when,
      locator: object,
      origin: object,
      object,
      title: object,
      text: start + quote,
      version: key(quote),
      actor: "",
      ...patch,
    };
    const offset = original.text.indexOf(quote);
    const e: EvidenceView = {
      id: key(original.id, type, term),
      origin: original.id,
      source: original.source,
      version: original.version,
      quote,
      when: original.when,
      type,
      start: offset,
      end: offset + quote.length,
      actor: original.actor,
      title: original.title,
      locator: original.locator,
      subject: "",
      effective: "",
      attribute: "安排",
      value: term,
      positions: [original.locator],
    };
    record.evidence.push(e);
    originals.set(original.id, original);
    return { e, original };
  }
  function pair(result = accepted, decision = approval, term = "退款口径") {
    const a = add("decision", decision, term);
    const b = add("result", result, term, 2);
    return { a, b };
  }
  return { source, record, originals, add, pair };
}

function checkReferences(drafts: LibraryDraft[], sources: LibrarySource[]) {
  const slots = new Set<string>();
  for (const doc of drafts) {
    assert.ok(doc.title.trim() && doc.title.length <= 200);
    assert.ok(body(doc).length < 2000 && !body(doc).includes("- [ ]"));
    assert.ok(doc.priority > 0 && doc.priority <= 100);
    assert.ok(doc.slot && !slots.has(doc.slot));
    slots.add(doc.slot);
    assert.equal(new Set(doc.parts.map((v) => v.key)).size, doc.parts.length);
    const scopes = new Set<string>();
    for (const part of doc.parts) {
      assert.ok(part.key && part.text.trim() && part.refs.length);
      for (const ref of part.refs) {
        const source = sources.find((v) => v.record.id === ref.record)!;
        const e = source.record.evidence.find((v) => v.id === ref.ref)!;
        const original = source.originals.get(e.origin)!;
        assert.equal(original.text.slice(e.start, e.end), e.quote);
        scopes.add(source.scope);
      }
    }
    assert.equal(scopes.size, 1);
  }
}

test("D47 raw S1 evidence alone yields a bounded failure case with the actual decision and reason", () => {
  const g = group(1, "2026年一季度", "排班优化");
  const failed = "反馈结果，因漏填周三的12条月度轮值记录，审计未通过。";
  const { a, b } = g.pair(failed, "正式批准月度轮值。", "月度轮值");
  const before = structuredClone(g.source);
  const docs = run(g.source);
  assert.deepEqual(
    docs.map((v) => v.role),
    ["case"]
  );
  checkReferences(docs, [g.source]);
  assert.match(body(docs[0]), /正式批准月度轮值。/);
  assert.ok(body(docs[0]).includes(failed));
  assert.deepEqual(
    new Set(docs[0].parts.flatMap((v) => v.refs.map((r) => r.ref))),
    new Set([a.e.id, b.e.id])
  );
  assert.deepEqual(g.source, before);
});

test("D47 one independently checked outcome can support an explicit step, with evidence on every paragraph", (t) => {
  const g = group();
  g.pair(finding);
  const docs = run(g.source);
  assert.deepEqual(docs.map((v) => v.role).sort(), ["case", "playbook"]);
  checkReferences(docs, [g.source]);
  const method = docs.find((v) => v.role === "playbook")!;
  assert.match(body(method), /适用范围.*运营组/);
  assert.match(body(method), /做法.*核对退款口径/);
  assert.ok(body(method).includes(finding));
  assert.doesNotMatch(body(method), /确保通过|导致|肯定能|必然|确认成功/);
  t.diagnostic(method.title + "\n" + body(method));
});

test("D47 comparable periods merge into one method, stable through source reorder and wording revisions", () => {
  const a = group(),
    b = group(2),
    c = group(3);
  a.pair();
  b.pair();
  c.pair();
  assert.deepEqual(
    run(a.source).map((v) => v.role),
    ["case"]
  );
  const docs = run(a.source, b.source);
  assert.deepEqual(docs.map((v) => v.role).sort(), ["case", "case", "playbook"]);
  assert.deepEqual(run(b.source, a.source), docs);
  assert.deepEqual(run(a.source, a.source, b.source), docs);
  checkReferences(docs, [a.source, b.source]);
  const [method] = methods(a.source, b.source);
  assert.deepEqual(
    new Set(method.parts.flatMap((p) => p.refs.map((r) => r.record))),
    new Set([a.record.id, b.record.id])
  );
  const updated = group(2);
  updated.pair("按要求核对退款口径后，经营月报审核通过。", "财务正式批准先核对退款口径。");
  const identity = (list: LibraryDraft[]) => list.map((v) => [v.slot, v.parts.map((p) => p.key)]);
  assert.deepEqual(identity(run(updated.source, a.source)), identity(docs));
  const extended = methods(a.source, b.source, c.source);
  assert.equal(extended.length, 1);
  assert.equal(extended[0].slot, method.slot);
  assert.equal(methods(a.source).length, 0);
});

test("D47 no result, a lone result, a routine update or a receipt cannot establish an outcome", () => {
  const g = group();
  g.add("decision", approval, "退款口径");
  assert.deepEqual(run(g.source), []);
  const h = group(2);
  h.add("result", finding, "退款口径", 2);
  assert.deepEqual(run(g.source, h.source), []);
  for (const text of [
    "退款口径已采纳。",
    "退款口径已发送给审核组。",
    "核对退款口径后，审核通过的通知已发出。",
    "核对退款口径后，预计经营月报审核通过。",
    "据说核对退款口径后，经营月报审核通过。",
    "核对退款口径后，经营月报审核通过？",
    "AI总结，核对退款口径后，经营月报审核通过。",
    "模型推测，核对退款口径后，经营月报审核通过。",
    "本次例会已讨论退款口径。",
    "退款口径审核通过。",
    "核对退款口径后，财务已读。",
  ]) {
    const item = group();
    item.pair(text);
    assert.deepEqual(run(item.source), [], text);
  }
});

test("D47 a decision label does not turn a preference, relay, denial, draft or guess into a commitment", () => {
  for (const text of [
    "更喜欢核对退款口径。",
    "是否决定核对退款口径？",
    "我猜财务决定核对退款口径。",
    "财务并未决定核对退款口径。",
    "财务没有正式批准核对退款口径。",
    "草案拟核准核对退款口径。",
    "财务决定暂时不核对退款口径。",
    "等待财务决定核对退款口径。",
    "请财务决定核对退款口径。",
    "财务拒绝签发核对退款口径的决定。",
  ]) {
    const g = group();
    g.pair(finding, text);
    assert.deepEqual(run(g.source), [], text);
  }
});

test("D47 a stale, mangled, missing, future, repeated or indirectly reported source cannot act as a second witness", () => {
  const patches: Array<
    (g: ReturnType<typeof group>, facts: ReturnType<ReturnType<typeof group>["pair"]>) => void
  > = [
    (g, { b }) => {
      g.originals.delete(b.original.id);
    },
    (_g, { b }) => {
      b.e.version = "old";
    },
    (_g, { b }) => {
      b.e.start++;
    },
    (_g, { b }) => {
      b.e.quote = "核对退款口径后已验收通过。";
    },
    (_g, { b }) => {
      b.e.value = "伪造的主题";
    },
    (_g, { b }) => {
      b.original.domain = "personal";
    },
    (_g, { b }) => {
      b.original.collected = "2029-01-01T00:00:00.000Z";
    },
    (_g, { b }) => {
      b.e.when = b.original.when = "2029-01-01T00:00:00.000Z";
    },
    (_g, { b }) => {
      b.e.when = b.original.when = "2025-02-01T00:00:00.000Z";
    },
    (_g, { a, b }) => {
      b.original.origin = a.original.origin;
    },
    (_g, { a, b }) => {
      b.original.object = a.original.object;
    },
    (_g, { b }) => {
      b.original.category = "chat";
    },
    (_g, { b }) => {
      b.original.category = "sent";
    },
    (_g, { b }) => {
      b.original.category = "mail";
    },
    (_g, { b }) => {
      b.original.title = "AI生成的复盘";
    },
    (_g, { b }) => {
      b.original.text = "我猜" + b.e.quote;
      b.e.start = 2;
      b.e.end = b.original.text.length;
    },
    (_g, { b }) => {
      b.original.text = "未经核实" + b.e.quote;
      b.e.start = 4;
      b.e.end = b.original.text.length;
    },
  ];
  for (const patch of patches) {
    const g = group();
    patch(g, g.pair(finding));
    assert.deepEqual(run(g.source), [], String(patch));
  }
});

test("D47 explicit conflicts in batch and subject cannot be bridged by a common approver or activity", () => {
  const g = group();
  g.pair("第二批核对退款口径后，审核通过。", "第一批正式批准核对退款口径。");
  assert.deepEqual(run(g.source), []);
  const h = group();
  const { a, b } = h.pair("王小明因票据丢失，采购申请被退回。", "王小明正式批准夜班轮值。", "王小明");
  a.e.subject = b.e.subject = "王小明";
  assert.deepEqual(run(h.source), []);
});

test("D47 unlike scopes, groups, subjects, operations, duplicate periods or copied sources never prove repetition", () => {
  const one = group();
  const { b } = one.pair();
  for (const two of [
    group(2, undefined, undefined, "account-b"),
    group(2, undefined, undefined, "account-a", "渠道组"),
    group(2, undefined, "预算申报"),
    group(2, "2026Q1"),
    group(2, ""),
  ]) {
    two.pair();
    assert.equal(methods(one.source, two.source).length, 0, two.record.id);
  }
  const copied = group(2);
  copied.pair().b.original.origin = b.original.origin;
  assert.equal(methods(one.source, copied.source).length, 0);
  const other = group(2);
  other.pair("抽样核对退款口径后，经营月报审核通过。", "财务正式批准抽样核对退款口径。");
  assert.equal(methods(one.source, other.source).length, 0);
});

test("D47 revoked evidence withdraws the case, while a later policy change suspends only the method", () => {
  for (const text of ["原结论有误，现予撤回。", "退款口径原决定作废。", "撤回核对退款口径的批示。"]) {
    const g = group();
    g.pair(finding);
    g.add("correction", text, text, 3);
    assert.deepEqual(run(g.source), [], text);
  }
  const a = group(),
    b = group(2),
    next = group(3);
  a.pair();
  b.pair();
  next.add("change", "新规不再采用核对退款口径的做法。", "退款口径");
  const docs = run(a.source, b.source, next.source);
  assert.deepEqual(
    docs.map((v) => v.role),
    ["case", "case"]
  );
  next.source.scope = "other-account";
  assert.equal(methods(a.source, b.source, next.source).length, 1);
});

test("D47 a counterexample with or without its own decision invalidates the generalization", () => {
  const a = group(),
    b = group(2),
    c = group(3);
  a.pair();
  b.pair();
  c.add("result", rejection, "退款口径", 2);
  assert.equal(methods(a.source, b.source, c.source).length, 0);
  c.add("decision", approval, "退款口径");
  const docs = run(a.source, b.source, c.source);
  assert.deepEqual(
    docs.map((v) => v.role),
    ["case", "case", "case"]
  );
  assert.ok(docs.some((v) => body(v).includes(rejection)));
});

test("D47 concurrent changes do not establish the independent effect of a step", () => {
  const g = group();
  g.pair("核对退款口径后，财务复核确认差异已解决，恰逢审批流程简化，审核通过。");
  const docs = run(g.source);
  assert.deepEqual(
    docs.map((v) => v.role),
    ["case"]
  );
  assert.match(body(docs[0]), /无法分清/);
});

test("D47 the writing pass sees grouped cases, never a list of quotations, and single-case chronology alone cannot establish a playbook", () => {
  const a = group(),
    b = group(2);
  a.pair();
  b.pair();
  const drafts = composeLibrary([a.source, b.source], context);
  assert.deepEqual(drafts.map((d) => d.role).sort(), ["case", "playbook"]);
  const parts = drafts.flatMap((d) => d.parts);
  assert.ok(parts.some((p) => p.needsSynthesis));
  const body = parts.map((p) => p.text).join("\n");
  assert.doesNotMatch(body, /原文写道|实际结果|核验记录|「|\*\*/);
  assert.ok(!body.includes(approval) && !body.includes(accepted));
  const chronological = group();
  chronological.pair("核对退款口径后，财务复核确认差异已解决，经营月报审核通过。");
  assert.equal(methods(chronological.source).length, 0);
});

test("D47 a scoped disproof retires an existing method and its proof paragraphs even after the originals leave the window", () => {
  const a = group(),
    b = group(2),
    c = group(3);
  a.pair();
  b.pair();
  c.add("result", rejection, "退款口径", 2);
  const current = composeLibrary([a.source, b.source], context);
  const method = current.find((d) => d.role === "playbook")!;
  const learned = {
    ...context,
    history: [a.source, b.source].map(({ record, scope }) => ({ record, scope })),
  };
  assert.deepEqual(libraryRetirements([c.source], learned), method.parts.map((p) => p.key).sort());
  const after = composeLibrary([a.source, b.source], { ...context, history: [c.source] });
  assert.equal(after.filter((d) => d.role === "playbook").length, 0);
  assert.equal(after.filter((d) => d.role === "case").length, 1);
  assert.deepEqual(libraryRetirements([{ ...c.source, scope: "other" }], learned), []);
});

test("D47 one original per persisted record preserves the two actual citation keys", () => {
  const g = group();
  const { a, b } = g.pair(finding);
  const split = [a, b].map(({ e, original }) => ({
    scope: g.source.scope,
    record: { ...g.record, id: key("excerpt", original.id), evidence: [e] },
    originals: new Map([[original.id, original]]),
  }));
  const drafts = run(...split);
  checkReferences(drafts, split);
  assert.deepEqual(drafts.map((v) => v.role).sort(), ["case", "playbook"]);
  assert.deepEqual(drafts, run(...split.reverse()));
  assert.deepEqual(
    run(split[0], { ...split[1], record: { ...split[1].record, period: "2026年二季度" } }),
    []
  );
});
