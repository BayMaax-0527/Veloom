import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceView, LibraryDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { hash, key, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import { verifiedBlock, type Claim } from "../packages/context-loom/src/core/Evidence.js";
import { composeLibrary } from "../packages/context-loom/src/core/LibraryEditorial.js";
import { halfYearStart, libraryPatterns } from "../packages/context-loom/src/core/LibraryPatterns.js";
import { librarySignals } from "../packages/context-loom/src/core/LibrarySignals.js";
import { workspace } from "./fixtures/CoreSamples.js";
import { extractSignal, signalFiles, signalTimes } from "./fixtures/LibrarySignalsSample.js";

const now = Date.parse("2026-12-31T04:00:00Z");
const group = "海桥集团";
const name = "华东交付中心";
const topic = name + "招聘审批";
const scan = (...docs: LibraryDocument[]) => librarySignals(docs, now);
type Part = LibraryDocument["paragraphs"][number];

function fact(
  quote: string,
  subject: string,
  value: string,
  day: string,
  options: Partial<EvidenceView> = {}
): EvidenceView {
  const id = key(quote, subject, value, day);
  return {
    id,
    origin: key("original", id),
    source: "workspace:one",
    version: hash(quote),
    title: subject + ".md",
    actor: "",
    when: day + "T02:00:00.000Z",
    quote,
    locator: "sheet/" + id,
    start: 0,
    end: quote.length,
    subject,
    attribute: "安排",
    value,
    type: "fact",
    effective: "",
    positions: [],
    ...options,
  };
}

function stored(
  topic: string,
  evidence: EvidenceView[],
  text: string,
  extra: Partial<Part> = {}
): LibraryDocument {
  const id = key(
    "article",
    topic,
    evidence.map((e) => e.id)
  );
  const content = {
    id: key("paragraph", id),
    human: false,
    text,
    refs: evidence.map((e) => e.id).sort(),
    topic,
    ...extra,
  };
  const part: Part = { revision: 1, digest: hash(content), ...content };
  return {
    id,
    topic,
    group,
    title: topic,
    period: "",
    author: "model",
    revision: 1,
    createdAt: new Date(now).toISOString(),
    status: "current",
    domain: "work",
    note: "",
    role: "domain",
    evidence,
    paragraphs: [part],
    body: text,
    links: [],
    proposals: [],
    decisions: [],
    reasons: [],
    unknowns: [],
    matterIds: [],
    contextIds: [],
    conclusion: "",
  };
}

interface Series {
  topic?: string;
  rule?: string;
  stage?: string;
  adverse?: string;
  singleMonth?: boolean;
  gap?: boolean;
  count?: number;
  alter?: (facts: EvidenceView[]) => void;
}

// Build the actual published paragraph and its exact proof, never an assumed percentage.
function rolled(options: Series) {
  const title = options.topic ?? topic;
  const rule = options.rule ?? "V2";
  const field = "处理进度";
  const facts = Array.from({ length: options.count ?? 80 }, (_, i) => {
    const month = options.singleMonth ? 11 : 7 + (i % 6);
    const when =
      "2026-" + String(month).padStart(2, "0") + "-" + String(Math.floor(i / 6) + 1).padStart(2, "0");
    const id = "AP-" + String(i + 1).padStart(4, "0");
    const value = i % 5 < 2 ? (options.adverse ?? "延期") : "正常";
    const quote =
      "审批单号 " +
      id +
      "，环节：" +
      (options.stage ?? "复核") +
      "，" +
      (rule ? "口径：" + rule + "，" : "") +
      field +
      "：" +
      value +
      "。";
    return fact(quote, id, value, when, {
      type: "result",
      attribute: field,
      title: title + "/" + id + ".md",
    });
  });
  options.alter?.(facts);
  const scope = key(group, "workspace:one");
  const [pattern] = libraryPatterns([], {
    owner: "",
    now,
    history: [
      {
        scope,
        record: {
          id: key("source", title),
          domain: "work",
          topic: title,
          period: "",
          group,
          evidence: facts,
        },
      },
    ],
    coverage: [
      {
        scope,
        from: new Date(halfYearStart(now)).toISOString(),
        until: new Date(now).toISOString(),
        complete: !options.gap,
      },
    ],
  });
  return { pattern, facts, title };
}

function series(options: Series = {}) {
  const { pattern, facts, title } = rolled(options);
  assert.ok(pattern);
  const ids = new Set(pattern.part.refs.map((r) => r.ref));
  return stored(
    title,
    facts.filter((e) => ids.has(e.id)),
    pattern.part.text,
    { pattern: true, id: pattern.part.key }
  );
}

function note(
  detail: string,
  value: string,
  day: string,
  heading: string,
  subject = name,
  extra: Partial<EvidenceView> = {}
) {
  const e = fact(subject + detail + "。", subject, value, day, extra);
  return stored(heading, [e], e.quote);
}

const trend = series();
const goal = note("正式确定下一阶段业务扩张目标为增长30%", "30%", "2026-08-20", "发展方向", name, {
  type: "decision",
});
const cost = note("成本压降要求为15%", "15%", "2026-10-01", "财务安排");
const loss = note("核心人员流失3人", "3人", "2026-11-01", "人员动态");
const approved = note("专项招聘预算已获批", "获批", "2026-12-18", "增补经费");
const filled = note("核心岗位已全部补齐", "补齐", "2026-12-23", "人员动态");
const base = [trend, goal, cost, loss];

test("A complete half-year distribution, plan and two pressures nominate one grounded question", () => {
  const saved = structuredClone(base);
  const [q] = scan(...base);
  assert.equal(scan(...base).length, 1);
  assert.deepEqual(base, saved);
  assert.equal(q.focus, name);
  assert.equal(q.topic, topic);
  assert.equal(q.group, group);
  assert.equal(q.domain, "work");
  assert.match(q.question, /是否.*？$/);
  assert.doesNotMatch(q.question, /导致|已有风险|建议|应该|必须|指派|待办|已确认/);
  assert.match(trend.body, /80 个不同编号，正常 48 笔（60%），延期 32 笔（40%）/);
  assert.equal(q.refs[0].refs.length, 80);
  assert.deepEqual(
    q.refs,
    base.map((doc) => {
      const p = doc.paragraphs[0];
      return { id: doc.id, anchor: p.id, revision: p.revision, digest: p.digest, refs: p.refs };
    })
  );
  assert.deepEqual(q.counter, []);
  assert.equal(scan(trend, goal, cost)[0].refs.length, 3);
  assert.equal(scan(trend, goal, loss)[0].refs.length, 3);
  for (const subset of [[goal, cost, loss], [trend, goal], [trend, cost, loss], [trend], []])
    assert.deepEqual(scan(...subset), []);
});

test("Approved funding is counterevidence, actual replacement or resolved delay retires the question", () => {
  const [before] = scan(...base);
  const [after] = scan(...base, approved);
  assert.equal(before.id, after.id);
  assert.deepEqual(before.refs, after.refs);
  assert.deepEqual(
    after.counter.map((v) => v.id),
    [approved.id]
  );
  assert.notEqual(before.question, after.question);
  assert.deepEqual(scan(...base, approved, filled), []);
  const partial = note("核心岗位已部分补齐", "部分补齐", "2026-12-22", "人员动态");
  const resolved = note("审批延期已解除", "解除", "2026-12-24", "最新情况");
  const cancel = note("业务扩张目标已撤回", "撤回", "2026-12-20", "方向变更");
  assert.deepEqual(
    scan(...base, partial, approved)[0].counter.map((v) => v.id),
    [partial.id, approved.id]
  );
  assert.deepEqual(scan(...base, resolved), []);
  assert.deepEqual(scan(...base, cancel), []);
  const revoke = note("专项招聘预算已撤销", "撤销", "2026-12-25", "最新情况");
  assert.deepEqual(scan(...base, approved, revoke), [before]);
});

test("The same checks work for equipment deployment with a deadline and a supply interruption", () => {
  const site = "滨海一期";
  const delayed = series({ topic: site + "设备投运验收", stage: "调试", adverse: "滞后" });
  const milestone = note(
    "必须于2027年1月31日前完成设备投运",
    "2027年1月31日",
    "2026-08-01",
    "合同节点",
    site
  );
  const damage = note("关键设备损坏两台", "两台", "2026-09-01", "设备盘点", site);
  const funding = note("增补维修经费已下达", "下达", "2026-12-23", "维修经费", site);
  const done = note("设备投运滞后已解除", "解除", "2026-12-26", "进度纪要", site);
  const docs = [delayed, milestone, damage];
  const [q] = scan(...docs, funding, ...base, approved).filter((s) => s.focus === site);
  assert.deepEqual(
    q.refs.map((v) => v.id),
    docs.map((d) => d.id)
  );
  assert.deepEqual(
    q.counter.map((v) => v.id),
    [funding.id]
  );
  assert.deepEqual(scan(...docs, funding, done), []);
  assert.deepEqual(scan(...docs, approved, filled), scan(...docs));
  assert.deepEqual(scan(delayed, goal, damage), []);
  assert.deepEqual(scan(trend, milestone, loss), []);
});

test("Incomplete windows, unnamed rules, one-month repeats and normal outcomes supply no seeds", () => {
  assert.equal(rolled({ rule: "不详" }).pattern, undefined);
  for (const bad of [
    series({ gap: true }),
    series({ rule: "" }),
    series({ rule: "无" }),
    series({ rule: "未定义" }),
    series({ singleMonth: true }),
    series({ adverse: "未延期" }),
    series({ adverse: "已解除" }),
    series({ count: 3 }),
    series({
      alter: (facts) => {
        const e = facts[0];
        facts.push({ ...e, id: "conflict", quote: e.quote.replace("延期", "正常"), value: "正常" });
      },
    }),
  ])
    assert.equal(scan(bad, goal, cost).length, 0, bad.body);
  for (const mutate of [
    (d: LibraryDocument) => {
      d.paragraphs[0].pattern = false;
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].human = true;
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].digest = "";
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].refs.pop();
    },
    (d: LibraryDocument) => {
      d.evidence.pop();
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].text = d.body.replace("40%", "45%");
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].text = d.body.replace("32 笔", "30 笔");
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].text = d.body.replace("口径V2", "口径V1");
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "capture:work";
    },
    (d: LibraryDocument) => {
      d.evidence[0].quote = d.evidence[0].quote.replace("延期", "正常");
    },
    (d: LibraryDocument) => {
      d.evidence[0].end--;
    },
  ]) {
    const bad = structuredClone(trend);
    mutate(bad);
    assert.equal(scan(bad, goal, cost).length, 0, String(mutate));
  }
  assert.equal(librarySignals(base, Date.parse("2027-02-01T04:00:00Z")).length, 0);
});

test("Exact work group, subject, account and authorized live paragraphs are indispensable", () => {
  for (const mutate of [
    (d: LibraryDocument) => {
      d.group = "";
    },
    (d: LibraryDocument) => {
      d.domain = "personal";
    },
    (d: LibraryDocument) => {
      d.group = "海桥集团二部";
    },
    (d: LibraryDocument) => {
      d.status = "restricted";
    },
    (d: LibraryDocument) => {
      d.status = "history";
    },
    (d: LibraryDocument) => {
      d.status = "pending";
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].human = true;
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].refs = [];
    },
    (d: LibraryDocument) => {
      d.paragraphs[0].topic = "华南交付中心成本";
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "workspace:two";
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "chat:one";
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "sent:one";
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "capture:one";
    },
    (d: LibraryDocument) => {
      d.evidence[0].source = "calendar:one";
    },
    (d: LibraryDocument) => {
      d.evidence[0].title = "模拟数据.md";
    },
    (d: LibraryDocument) => {
      d.evidence[0].type = "idea";
    },
    (d: LibraryDocument) => {
      d.evidence[0].type = "open";
    },
    (d: LibraryDocument) => {
      d.evidence[0].type = "request";
    },
    (d: LibraryDocument) => {
      d.evidence[0].when = "2026-06-10";
    },
    (d: LibraryDocument) => {
      d.evidence[0].when = "2027-01-01";
    },
    (d: LibraryDocument) => {
      d.evidence[0].version = "";
    },
    (d: LibraryDocument) => {
      d.evidence[0].origin = goal.evidence[0].origin;
    },
    (d: LibraryDocument) => {
      d.evidence[0].subject = "华南交付中心";
    },
    (d: LibraryDocument) => {
      d.evidence[0].value = "16%";
    },
  ]) {
    const other = structuredClone(cost);
    mutate(other);
    assert.equal(scan(trend, goal, other).length, 0, String(mutate));
  }
  const mail = structuredClone(cost);
  mail.evidence[0].source = "mail:one";
  assert.equal(scan(trend, goal, mail).length, 1);
  mail.evidence[0].subject = "";
  assert.equal(scan(trend, goal, mail).length, 1);
  mail.paragraphs[0].topic = "华南交付中心财务安排";
  assert.equal(scan(trend, goal, mail).length, 0);
  const other = note("成本压降15%", "15%", "2026-10-15", "财务安排", "华南交付中心");
  assert.equal(scan(trend, goal, other).length, 0);
  for (const person of ["张三", "欧阳婷婷", "某某经理", "负责人", "部门工作", "经营目标"]) {
    const ambiguous = series({ topic: person });
    const expansion = note("正式确定增长目标20%", "20%", "2026-11-10", person, person);
    const pressure = note("成本压降15%", "15%", "2026-10-15", person, person);
    assert.equal(scan(ambiguous, expansion, pressure).length, 0, person);
  }
});

test("Only original, affirmative and unexpired statements are evidence", () => {
  for (const text of [
    "我猜成本压降15%",
    "据说预算收紧15%",
    "可能存在损失15%",
    "成本没有降低15%",
    "作为演练，去年损失15%",
    "人员流失率降低15%",
    "若延期将损失15%",
    "资金缺口15%？",
    "AI推断成本压降15%",
    "核心人员流失0人",
    "预算削减目标为0%",
    "上期成本下降15%",
    "已完成成本压降15%",
  ]) {
    const claim = note(text, text.match(/\d+[%人]/)![0], "2026-11-12", "资产情况");
    assert.equal(scan(trend, goal, claim).length, 0, text);
  }
  const unrelated = note("召开例会，参会15人", "15人", "2026-11-12", "财务安排");
  unrelated.paragraphs[0].text = cost.body;
  unrelated.body = cost.body;
  assert.equal(scan(trend, goal, unrelated).length, 0);
  for (const text of [
    "初步拟定扩张目标30%",
    "预计下季度增长30%",
    "业务同比增长30%",
    "2026年10月31日前交付30%",
    "正式确定例会出席比例为30%",
  ]) {
    const claim = note(text, "30%", "2026-09-01", "业务规划");
    assert.equal(scan(trend, claim, cost).length, 0, text);
  }
  const expired = note("2026年三季度业务增长目标30%", "30%", "2026-07-09", "三季度目标");
  expired.paragraphs[0].period = "2026年三季度";
  assert.equal(scan(trend, expired, cost).length, 0);
});

test("Late mirrors, tentative or unrelated remedies cannot retire other problems", () => {
  const before = scan(...base);
  for (const item of [
    note("核心岗位已补齐", "补齐", "2026-10-31", "岗位情况"),
    note("专项招聘预算已获批", "获批", "2026-09-12", "财务纪要"),
    note("专项招聘预算尚未获批", "获批", "2026-12-23", "预算"),
    note("是否已获批专项预算", "获批", "2026-12-23", "预算"),
    note("审批延期未解除", "解除", "2026-12-23", "审批"),
    note("预计核心岗位已补齐", "补齐", "2026-12-23", "岗位情况"),
    note("核心岗位已补齐", "补齐", "2026-12-23", "岗位情况", "华南交付中心"),
    note("设备故障已修复", "修复", "2026-12-23", "车间维修"),
    note("会场座位已补齐", "补齐", "2026-12-23", "会务"),
    note("设备投运延期已解除", "解除", "2026-12-23", "设备投运"),
    note("专项宣传预算已获批", "获批", "2026-12-23", "宣传活动"),
  ])
    assert.deepEqual(scan(...base, item), before, item.body);
  const older = note("审批延期已解除", "解除", "2026-11-15", "前次审批");
  assert.equal(scan(...base, older).length, 1);
  assert.equal(scan(...base, filled, note("核心人员再次流失2人", "2人", "2026-12-29", "人员动态")).length, 1);
});

test("Order, duplicate views and unrelated paragraphs cannot change the question or add votes", () => {
  const docs = [...base, approved];
  const expected = scan(...docs);
  const moved = structuredClone(docs);
  for (const d of moved) {
    d.revision++;
    d.title = "新增标题";
    d.paragraphs.unshift({
      id: "new",
      human: true,
      refs: [],
      text: "我认为应当撤销目标",
      digest: "n",
      revision: 1,
    });
    d.evidence.reverse();
    d.paragraphs[1].refs.reverse();
  }
  assert.deepEqual(scan(...moved.reverse(), ...base, approved), expected);
  const changed = structuredClone(loss);
  changed.paragraphs[0].revision++;
  changed.paragraphs[0].digest = hash("changed");
  const [again] = scan(trend, goal, cost, changed, approved);
  assert.equal(again.id, expected[0].id);
  assert.deepEqual(again.refs.slice(0, 3), expected[0].refs.slice(0, 3));
  assert.equal(again.refs[3].revision, 2);
  assert.equal(again.refs[3].digest, changed.paragraphs[0].digest);
  assert.deepEqual(again.counter, expected[0].counter);
});

// Replay the reusable raw-file fixture through the S1 offset check and actual
// editorial pass. The host separately exercises persistence and S2 judgments.
function sample(stage: keyof typeof signalTimes, complete = true) {
  const until = signalTimes[stage];
  const at = Date.parse(until);
  const scope = key(group, workspace.source);
  const sources = signalFiles(stage).map((file, i) => {
    const id = key("original", file.object);
    const o: StoredOriginal = { ...workspace, ...file, id, collected: until };
    const {
      claims: [raw],
    } = extractSignal({ content: file.text, block: i + 1 });
    const start = file.text.indexOf(raw.quote);
    const claim: Claim = { ...raw, kind: raw.kind as Claim["kind"], start, end: start + raw.quote.length };
    assert.ok(
      verifiedBlock(
        { id, evidence: o, content: o.text, offset: 0 },
        { status: "facts", claims: [claim], reason: "", hash: hash(o.text) }
      )
    );
    const e: EvidenceView = {
      ...claim,
      id: key("ref", id),
      type: claim.kind,
      source: o.source,
      origin: o.id,
      title: o.title,
      actor: o.actor,
      locator: o.locator,
      version: o.version,
      when: o.when,
      positions: [o.locator],
    };
    return {
      scope,
      originals: new Map([[id, o]]),
      record: {
        id,
        domain: o.domain,
        group: claim.group,
        topic: claim.topic,
        period: claim.period,
        evidence: [e],
      },
    };
  });
  const drafts = composeLibrary(sources, {
    owner: "",
    now: at,
    coverage: [{ scope, from: new Date(halfYearStart(at)).toISOString(), until, complete }],
  });
  const byId = new Map(sources.map((s) => [s.record.id, s.record.evidence[0]]));
  const documents = drafts.flatMap((d) =>
    d.parts.map((p) => {
      const evidence = p.refs.map((r) => byId.get(r.record)!);
      assert.ok(evidence.every((e, i) => e.id === p.refs[i].ref));
      return stored(p.topic || d.title, evidence, p.text, {
        id: p.key,
        pattern: p.pattern,
        period: p.period,
      });
    })
  );
  return librarySignals(documents, at);
}

test("Reusable monthly raw files survive literal S1 validation and editorial grouping in all three phases", () => {
  const [start] = sample("base");
  assert.equal(start.refs[0].refs.length, 80);
  assert.equal(start.refs.length, 4);
  assert.equal(start.counter.length, 0);
  const [funded] = sample("funded");
  assert.equal(funded.id, start.id);
  assert.equal(funded.counter.length, 1);
  assert.deepEqual(sample("filled"), []);
  assert.deepEqual(sample("base", false), []);
});

test("Q04 human provenance cannot erase confirmed counterevidence or invent positive evidence", () => {
  const human = (doc: LibraryDocument) => ({
    ...doc,
    author: "human" as const,
    paragraphs: doc.paragraphs.map((p) => ({ ...p, human: true })),
  });
  assert.deepEqual(scan(...base, human(filled)), []);
  assert.equal(scan(...base, human(approved))[0].counter[0].id, approved.id);
  assert.deepEqual(scan(trend, human(goal), cost), []);
  assert.deepEqual(scan(trend, goal, human(cost)), []);
  const appended = (text: string, doc = loss) => ({
    ...doc,
    paragraphs: [
      ...doc.paragraphs,
      { id: "new", human: true, refs: [], digest: hash(text), revision: 1, text },
    ],
  });
  assert.deepEqual(scan(trend, goal, cost, appended(filled.body)), []);
  for (const text of [
    name + "核心岗位或许已全部补齐。",
    "如果" + filled.body,
    name + "核心岗位尚未补齐。",
    name + "客服岗位已全部补齐。",
    "外地" + filled.body,
  ]) {
    assert.deepEqual(scan(trend, goal, cost, appended(text)), scan(...base), text);
  }
  assert.deepEqual(
    scan(...base, appended(filled.body, { ...loss, id: "elsewhere", group: "其他团队" })),
    scan(...base)
  );
});

test("Q41 distinct months and matching operations permit a qualitative check without a denominator", () => {
  const early = note("招聘审批多次延期", "延期", "2026-07-18", "审批情况");
  const late = note("招聘审批再次延期", "延期", "2026-11-18", "审批情况");
  const [candidate] = scan(early, late, goal, cost, loss);
  assert.equal(candidate.qualitative, true);
  assert.match(candidate.question, /无统计分母/);
  assert.deepEqual(
    candidate.refs.map((v) => v.id),
    [late.id, goal.id, early.id, cost.id, loss.id]
  );
  assert.deepEqual(scan(early, late, goal, cost, loss, filled), []);
  assert.equal(scan(early, late, goal, cost, loss, approved)[0].counter[0].id, approved.id);
  for (const invalid of [
    note("招聘审批再次延期", "延期", "2026-07-29", "审批情况"),
    note("招聘审批多次延期", "延期", "2026-11-18", "审批情况"),
    note("采购审批再次延期", "延期", "2026-11-18", "审批情况"),
    note("招聘审批可能延期", "延期", "2026-11-18", "审批情况"),
    note("招聘审批没有延期", "延期", "2026-11-18", "审批情况"),
    note("招聘审批再次延期", "延期", "2026-11-18", "审批情况", name, { source: "workspace:other" }),
    note("招聘审批再次延期", "延期", "2026-11-18", "审批情况", name, { origin: early.evidence[0].origin }),
    { ...late, group: "别的部门" },
    { ...late, status: "history" as const },
  ])
    assert.deepEqual(scan(early, invalid, goal, cost, loss), [], invalid.body);
  assert.deepEqual(scan(early, late, goal), []);
  assert.deepEqual(scan(early, late, cost, loss), []);
});

test("Q41 formal rename bridges only a dated, unambiguous change in the same source", () => {
  const target = "华东履约中心";
  const rename = note("已正式更名为" + target, target, "2026-09-20", "组织变更", name, { type: "change" });
  const before = note("招聘审批多次延期", "延期", "2026-07-18", "审批情况");
  const after = note("招聘审批再次延期", "延期", "2026-11-18", "审批情况", target);
  const pressure = note("成本压降要求为15%", "15%", "2026-10-01", "财务安排", target);
  const rest = [before, after, goal, pressure];
  assert.deepEqual(scan(...rest), []);
  assert.ok(scan(...rest, rename)[0]?.refs.some((r) => r.id === rename.id));
  assert.deepEqual(scan(...rest, { ...rename, group: "其他集团" }), []);
  assert.deepEqual(
    scan(...rest, note("拟正式更名为" + target, target, "2026-09-20", "组织变更", name, { type: "change" })),
    []
  );
  assert.deepEqual(
    scan(
      ...rest,
      rename,
      note("已正式更名为华东生产中心", "华东生产中心", "2026-09-21", "变更", name, { type: "change" })
    ),
    []
  );
});

test("Q41 a confirmed cost cancellation removes superseded pressure without inventing a new risk", () => {
  const change = note("成本压降要求已取消", "取消", "2026-12-24", "财务变更", name, { type: "change" });
  assert.deepEqual(scan(trend, goal, cost, change), []);
  const [remaining] = scan(...base, change);
  assert.ok(
    remaining && remaining.refs.some((r) => r.id === loss.id) && !remaining.refs.some((r) => r.id === cost.id)
  );
});
