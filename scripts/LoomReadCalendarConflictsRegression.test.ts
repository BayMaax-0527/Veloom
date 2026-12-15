import { strict as assert } from "node:assert";
import test, { type TestContext } from "node:test";
import {
  arrangeBrief,
  briefProjection,
  buildBrief,
  claimNotice,
} from "../packages/context-loom/src/core/Brief.js";
import { calendarConflicts } from "../packages/context-loom/src/core/Conflicts.js";
import { iso, type Binding, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreDocument, CoreProposal, LoomDomain } from "../packages/shared/src/LoomCoreTypes.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, original, workspace } from "./fixtures/CoreSamples.js";

const at = (minute: number) => iso(Date.parse(noon) + minute * 60000);
function event(
  id: string,
  start: number,
  end: number,
  domain: LoomDomain = "work",
  flags: { allDay?: boolean; tentative?: boolean; cancelled?: boolean } = {}
) {
  return {
    ...original("日程正文", id, { title: id, origin: id }),
    id,
    domain,
    source: "synced",
    collected: noon,
    category: "calendar" as StoredOriginal["category"],
    account: "fixture",
    calendar: { start: at(start), end: at(end), cancelled: false, ...flags },
  };
}
function task(id: string, due: number | string, extra: Partial<CoreProposal> = {}): CoreProposal {
  return {
    id,
    priority: "high",
    title: id,
    due: typeof due === "string" ? due : at(due),
    kind: "decision",
    request: "req-" + id,
    refs: [],
    why: "",
    options: [],
    target: "",
    risk: "",
    body: "",
    edited: false,
    state: "pending",
    ...extra,
  };
}
function doc(
  proposals: CoreProposal[],
  domain: LoomDomain = "work",
  status: CoreDocument["status"] = "current"
): CoreDocument {
  return {
    id: "m-" + domain,
    revision: 1,
    title: "事项",
    body: "",
    author: "model",
    createdAt: noon,
    note: "",
    domain,
    period: "",
    group: "",
    topic: "",
    status,
    evidence: [],
    links: [],
    conclusion: "",
    unknowns: [],
    reasons: [],
    decisions: [],
    proposals,
  };
}

test("D overlaps use half-open intervals, merge triple-booking, respect cancellations, and disclose only busy for personal time", () => {
  const a = event("评审", 10, 60);
  const copy = { ...a, id: "another", source: "another" };
  const hidden = event("就医_病历", 20, 40, "personal");
  const b = event("谈判", 30, 90);
  const inputs = [
    a,
    copy,
    b,
    hidden,
    event("全天", 0, 1400, "work", { allDay: true }),
    event("未确定", 10, 110, "work", { tentative: true }),
    event("取消", 10, 110, "work", { cancelled: true }),
    event("接续", 90, 110),
    event("过去", -40, -1),
    event("更早", -50, -1),
    event("月底", 30 * 1440, 31 * 1440),
    event("另一天", 30 * 1440, 31 * 1440),
    event("无时段", 20, 20),
    { ...event("未来才知道", 10, 100), when: at(5) },
  ];
  const first = calendarConflicts(inputs, [], noon);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "time");
  assert.equal(first[0].priority, "high");
  assert.equal(first[0].start, at(20));
  assert.equal(first[0].end, at(60));
  assert.deepEqual(first[0].proposalIds, []);
  assert.match(first[0].detail, /忙碌/);
  assert.match(first[0].detail, /评审/);
  assert.doesNotMatch(JSON.stringify(first), /就医|病历|未确定|过去|更早|接续|日程正文|未来才知道/);
  assert.deepEqual(calendarConflicts([...inputs].reverse(), [], noon), first);
  assert.deepEqual(calendarConflicts(inputs, [], at(110)), []);
  assert.deepEqual(calendarConflicts([a, copy], [], noon), []);
  assert.deepEqual(
    calendarConflicts([a, { ...copy, calendar: { ...copy.calendar, cancelled: true } }, hidden], [], noon),
    []
  );
  assert.deepEqual(
    calendarConflicts([a, { ...a, calendar: { ...a.calendar, start: at(15) } }, hidden], [], noon),
    []
  );
  assert.deepEqual(calendarConflicts([a, event("之后", 60, 100)], [], noon), []);
});

test("D capacity considers precise urgent obligations in earliest-deadline order, merges busy time, and never counts withdrawn work twice", () => {
  const a = event("审阅", 0, 20),
    b = event("签约", 15, 30);
  const agenda = [
    task("普通", 45, { priority: "normal" }),
    task("过时", 45, { state: "changed" }),
    task("临期", 45),
    task("拍板", 45, { priority: "critical" }),
    task("同一责任", 45, { request: "req-临期" }),
    task("时间不明", "周五前"),
    task("日期不明", "15:00"),
    task("日期无时刻", "2026-12-08"),
    task("已过期", -10),
    task("不合法", "2026-11-31T04:45:00Z"),
    task("远期", 60 * 25),
  ];
  const docs = [
    doc(agenda),
    doc([task("旧事项", 45)], "work", "history"),
    doc([task("撤权", 45)], "work", "restricted"),
  ];
  const result = calendarConflicts([b, a], docs, noon);
  assert.equal(result.length, 2);
  const issue = result[0];
  assert.equal(issue.kind, "capacity");
  assert.equal(issue.priority, "critical");
  assert.equal(issue.end, at(45));
  assert.match(issue.detail, /15 分钟空闲.*20 分钟/);
  assert.deepEqual(issue.proposalIds, ["拍板", "临期"]);
  assert.doesNotMatch(
    JSON.stringify(result),
    /普通|过时|同一责任|时间不明|日期|过期|不合法|远期|旧事项|撤权/
  );
  assert.deepEqual(calendarConflicts([], docs, noon), []);
  assert.deepEqual(calendarConflicts([a], docs, noon), []);
  assert.deepEqual(
    calendarConflicts([a, b], [doc([task("临期", 45)])], noon).map((x) => x.kind),
    ["time"]
  );
  const changed = calendarConflicts(
    [a, b],
    [doc([task("推迟", 58, { priority: "critical" }), task("临期", 45)])],
    noon
  );
  assert.equal(changed.length, 1);
  assert.equal(changed[0].kind, "time");
  assert.deepEqual(
    calendarConflicts([event("整段占用", 0, 30)], [doc([task("必须尽快", 25)])], noon)[0].proposalIds,
    ["必须尽快"]
  );
});

test("D energy uses a conservative review estimate, prioritizes urgent work, never includes private labels or proposal IDs", () => {
  const personal = doc([task("病假材料", 12, { priority: "critical", kind: "plan" })], "personal");
  const work = doc([task("盖章", 12, { kind: "todo" }), task("看样稿", 60, { kind: "draft" })]);
  const brief = calendarConflicts([], [personal, work], noon);
  assert.equal(brief.length, 1);
  assert.equal(brief[0].kind, "capacity");
  assert.equal(brief[0].end, at(12));
  assert.match(brief[0].detail, /忙碌/);
  assert.deepEqual(brief[0].proposalIds, ["盖章"]);
  assert.doesNotMatch(JSON.stringify(brief), /病假|材料|看样稿|personal/);
  assert.deepEqual(calendarConflicts([], [work], noon), []);
  assert.deepEqual(calendarConflicts([], [personal, work], at(12)), []);
  assert.equal(
    calendarConflicts([], [work, personal], at(1))[0].id,
    brief[0].id,
    "repeated evaluations must not manufacture new reminders"
  );
});

test("D36 three five-minute breaks cannot substitute for one continuous plan review", () => {
  const events = [event("晨会", 5, 10), event("访谈", 15, 20)];
  const urgent = doc([task("方案", 25, { kind: "plan" })]);
  const hits = calendarConflicts(events, [urgent], noon);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "capacity");
  assert.match(hits[0].detail, /连续/);
  assert.match(hits[0].detail, /5 分钟/);
  assert.match(hits[0].detail, /15 分钟/);
  assert.match(hits[0].detail, /估|可能|约/);
  assert.doesNotMatch(hits[0].detail, /疲劳|疲惫|保证|必然/);
  assert.deepEqual(hits[0].proposalIds, ["方案"]);
  assert.equal(
    calendarConflicts(events, [urgent], at(10))[0].id,
    hits[0].id,
    "elapsed slots are not new obligations"
  );
  assert.deepEqual(calendarConflicts([event("会议", 0, 10)], [urgent], noon), []);
  assert.deepEqual(calendarConflicts([event("截止后", 25, 40)], [urgent], noon), []);
  assert.deepEqual(calendarConflicts([], [doc([task("临时赶工", 3, { kind: "plan" })])], noon), []);
});

test("D36 two ten-minute decisions need two windows. A later deadline can use the rest of a continuous gap", () => {
  const separate = [doc([task("核对", 25), task("复核", 25)])];
  const events = [event("中途", 15, 20)];
  assert.equal(calendarConflicts(events, separate, noon).length, 1);
  assert.deepEqual(calendarConflicts([event("中途", 10, 15)], separate, noon), []);
  assert.deepEqual(calendarConflicts(events, [doc([task("核对", 25), task("复核", 30)])], noon), []);
  assert.deepEqual(
    calendarConflicts([], [doc([task("短", 8, { kind: "todo" }), task("长", 20, { kind: "plan" })])], noon),
    []
  );
  assert.deepEqual(
    calendarConflicts(
      [event("空档开始", 0, 10), event("空档结束", 25, 35)],
      [doc([task("长", 25, { kind: "plan" })])],
      noon
    ),
    []
  );
  assert.deepEqual(
    calendarConflicts(
      [event("中途", 15, 20)],
      [doc([task("短", 25, { kind: "todo" }), task("长", 25, { kind: "plan" })])],
      noon
    ),
    []
  );
});

test("D36 mixed reviews at one deadline agree with exhaustive placement across unequal gaps", () => {
  function canPlace(gaps: number[], costs: number[], index = 0): boolean {
    if (index === costs.length) return true;
    return gaps.some((gap, i) => {
      if (gap < costs[index]) return false;
      const next = [...gaps];
      next[i] -= costs[index];
      return canPlace(next, costs, index + 1);
    });
  }
  for (const a of [5, 9, 10, 14, 15, 20, 25, 30, 45])
    for (const b of [5, 10, 15, 20])
      for (const c of [0, 7, 15, 20]) {
        const gaps = [a, b, c];
        const events = [event("占用一", a, a + 1), event("占用二", a + b + 1, a + b + 2)];
        const due = a + b + c + 2;
        for (let plans = 0; plans < 4; plans++)
          for (let decisions = 0; decisions < 4; decisions++)
            for (let todos = 0; todos < 2; todos++) {
              const costs: number[] = [
                ...Array(plans).fill(15),
                ...Array(decisions).fill(10),
                ...Array(todos).fill(5),
              ];
              const proposals = costs.map((cost, i) =>
                task(String(i), due, { kind: cost === 15 ? "plan" : cost === 10 ? "decision" : "todo" })
              );
              const result = calendarConflicts(events, [doc(proposals)], noon);
              assert.equal(result.length, canPlace(gaps, costs) ? 0 : 1, JSON.stringify({ gaps, costs }));
            }
      }
});

test("D36 placing an early short task may consume the only long window. Check alternative orders before warning", () => {
  const events = [event("会议", 15, 20)];
  const review = task("长审阅", 25, { kind: "plan" });
  const early = task("早处理", 10, { kind: "todo" });
  const clash = calendarConflicts(events, [doc([early, review])], noon);
  assert.equal(clash.length, 1);
  assert.equal(clash[0].end, at(25));
  assert.deepEqual(clash[0].proposalIds, ["早处理", "长审阅"]);
  // The review may precede the earlier-deadline short task if both finish in time.
  assert.deepEqual(
    calendarConflicts(
      events,
      [
        doc([
          { ...early, due: at(25) },
          { ...review, due: at(26) },
        ]),
      ],
      noon
    ),
    []
  );
  assert.deepEqual(calendarConflicts([event("会议", 5, 10)], [doc([early, review])], noon), []);
  assert.deepEqual(calendarConflicts([], [doc([task("临时", 2), task("远期", 120)])], noon), []);
});

test("D36 staggered deadlines agree with all six orders of three unequal tasks", () => {
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const costs = [5, 10, 15],
    kinds = ["todo", "decision", "plan"] as const;
  for (const [start, end] of [
    [5, 10],
    [10, 12],
    [15, 20],
    [20, 25],
    [25, 28],
  ]) {
    const events = [event("会议", start, end)];
    for (const a of [5, 12, 25, 30, 40])
      for (const b of [10, 20, 27, 35, 40])
        for (const c of [15, 25, 30, 35, 40]) {
          const due = [a, b, c];
          const fits = orders.some((order) => {
            let time = 0;
            return order.every((i) => {
              if (time < end && time + costs[i] > start) time = end;
              time += costs[i];
              return time <= due[i];
            });
          });
          const proposals = due.map((minute, i) => task(String(i), minute, { kind: kinds[i] }));
          assert.equal(
            calendarConflicts(events, [doc(proposals)], noon).length,
            fits ? 0 : 1,
            JSON.stringify({ start, end, due })
          );
        }
  }
});

async function busyDay(t: TestContext) {
  const calendar: Binding = {
    ...workspace,
    category: "calendar",
    source: "calendar:fixture",
    localOnly: true,
    domain: "personal",
  };
  const h = setUp(t, [calendar]);
  const auth = h.db.auth;
  h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: false, independent: false, notifications: true },
      },
    },
    auth.revision
  );
  h.set(
    calendar,
    original("不可披露的日程正文", "原件编号", {
      title: "私人日程",
      calendar: { start: noon, end: at(1440), cancelled: false },
    })
  );
  const seen = await h.run();
  assert.equal(seen.status, "completed");
  assert.equal(seen.calls.length, 0);
  const view = () => buildBrief(h.journal, [], iso(h.journal.now()));
  const add = (dueAt: string | null) =>
    changeTask(h.journal, {
      op: "create",
      domainScope: "personal",
      title: "私事就诊",
      notes: "不会外泄的病历说明",
      dueAt,
    }).actionId;
  return { ...h, calendar, view, add };
}

test("D36 a pending owner deadline blocked by a calendar is anonymous and local. Snooze, close and removal apply immediately", async (t) => {
  const h = await busyDay(t);
  const id = h.add(at(25));
  const before = listTasks(h.journal, []);
  const first = h.view();
  assert.equal(first.conflicts.length, 1);
  assert.equal(first.conflicts[0].kind, "capacity");
  assert.equal(first.conflicts[0].end, at(25));
  assert.equal(first.notify, false, "a manual estimate alone cannot interrupt the user");
  assert.deepEqual(first.items, []);
  assert.deepEqual(first.later, []);
  assert.deepEqual(first.changes, []);
  assert.deepEqual(h.view(), first);
  assert.deepEqual(listTasks(h.journal, []), before);
  assert.deepEqual(h.docs.list(), []);
  assert.doesNotMatch(
    JSON.stringify(first),
    /就诊|私事|私人|病历|手工|manual|personal|原件编号|日程正文|calendar:fixture/
  );
  arrangeBrief(h.journal, [], { op: "seen", id: first.readId });
  assert.ok(!JSON.stringify(h.db.meta("brief:v1")).includes(id));
  changeTask(h.journal, {
    op: "update",
    actionId: id,
    domainScope: "work",
    title: "只改标题",
    notes: "只改说明",
  });
  assert.equal(h.view().conflicts[0].id, first.conflicts[0].id);
  assert.equal(h.view().conflicts[0].unread, false);
  changeTask(h.journal, { op: "snooze", actionId: id, until: at(2) });
  assert.deepEqual(h.view().conflicts, []);
  h.advance(2 * 60000);
  assert.equal(h.view().conflicts[0].unread, false);
  for (const op of ["complete", "dismiss", "delete"] as const) {
    changeTask(h.journal, { op, actionId: id });
    assert.deepEqual(h.view().conflicts, []);
    if (op !== "delete") changeTask(h.journal, { op: "reopen", actionId: id });
  }
  assert.equal(h.service.calls.length, 0);
});

test("D36 a private owner task competes with urgent work, but creates no new action, source, model traffic or reminder on retry", async (t) => {
  const h = setUp(t);
  const auth = h.db.auth;
  h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: false, independent: false, notifications: true },
      },
    },
    auth.revision
  );
  h.seed();
  await h.run();
  const docs = h.docs.list();
  const proposal = docs[0].proposals[0];
  proposal.kind = "decision";
  proposal.priority = "critical";
  proposal.due = at(12);
  const view = () => briefProjection(h.journal, docs, iso(h.journal.now()));
  const before = view();
  const calls = h.service.calls.length;
  assert.deepEqual(before.brief.conflicts, []);
  const owner = changeTask(h.journal, {
    op: "create",
    title: "陪同家人",
    notes: "受限材料",
    domainScope: "personal",
    dueAt: at(12),
  });
  const first = view();
  assert.equal(first.brief.conflicts.length, 1);
  assert.equal(first.brief.conflicts[0].priority, "critical");
  assert.match(first.brief.conflicts[0].detail, /估|可能|约/);
  assert.deepEqual(first.brief.items, before.brief.items);
  assert.deepEqual(first.alerts, before.alerts, "owner constraints add no separate desktop alerts");
  assert.deepEqual(first.withheld, before.withheld);
  assert.doesNotMatch(JSON.stringify(first), /陪同家人|受限材料|manual:|personal/);
  assert.equal(listTasks(h.journal, docs).filter((a) => a.origin === "ai").length, 1);
  assert.equal(claimNotice(h.journal, docs, before.brief.readId), 0);
  assert.ok(claimNotice(h.journal, docs, first.brief.readId) > 0);
  assert.equal(claimNotice(h.journal, docs, first.brief.readId), 0);
  h.advance(60000);
  assert.equal(view().brief.conflicts[0].id, first.brief.conflicts[0].id);
  assert.deepEqual(view().alerts, []);
  const { id, scope, items } = first.brief;
  const refs = items.map(({ id, matter, revision }) => ({ id, matter, revision }));
  arrangeBrief(h.journal, docs, {
    op: "arrange",
    snapshot: { id, scope, items: refs },
    instruction: "全部忽略",
  });
  assert.deepEqual(view().brief.conflicts, []);
  arrangeBrief(h.journal, docs, { op: "restore", item: refs[0] });
  assert.equal(view().brief.conflicts.length, 1);
  assert.deepEqual(view().alerts, []);
  changeTask(h.journal, { op: "complete", actionId: owner.actionId });
  assert.deepEqual(view().brief.conflicts, []);
  assert.equal(h.service.calls.length, calls);
});

test("D36 two owner tasks with one deadline stay distinct in the estimate and produce a single silent cue", (t) => {
  const h = setUp(t, []);
  const add = () =>
    changeTask(h.journal, { op: "create", title: "未公开标题", domainScope: "work", dueAt: at(8) }).actionId;
  const view = () => briefProjection(h.journal, [], iso(h.journal.now()));
  const first = add();
  assert.deepEqual(view().brief.conflicts, []);
  const second = add(),
    hit = view();
  assert.equal(hit.brief.conflicts.length, 1);
  assert.equal(hit.brief.conflicts[0].priority, "normal");
  assert.deepEqual(hit.alerts, []);
  assert.ok(!JSON.stringify(hit).includes(first) && !JSON.stringify(hit).includes(second));
  assert.doesNotMatch(JSON.stringify(hit), /未公开标题|manual|quiet/);
  changeTask(h.journal, { op: "snooze", actionId: first, until: at(2) });
  assert.deepEqual(view().brief.conflicts, []);
  h.advance(2 * 60000);
  assert.equal(view().brief.conflicts[0].id, hit.brief.conflicts[0].id);
  h.advance(6 * 60000);
  assert.deepEqual(view().brief.conflicts, []);
});

test("D36 date-only controls and default wall times do not prove deadlines. Explicit zones including midnight do", async (t) => {
  const h = await busyDay(t);
  const wall = (time: string) => {
    const day = new Date(noon);
    const [hr, min, s] = time.split(":").map(Number);
    day.setHours(hr, min, s, 0);
    if (day.getTime() <= Date.parse(noon)) day.setDate(day.getDate() + 1);
    return (
      day.getFullYear() +
      "-" +
      String(day.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(day.getDate()).padStart(2, "0") +
      "T" +
      time
    );
  };
  for (const due of [
    null,
    "2026-12-09",
    wall("00:00:00"),
    wall("18:00:00"),
    wall("23:59:59"),
    at(0),
    at(-1),
    at(1441),
  ])
    h.add(due);
  assert.deepEqual(h.view().conflicts, []);
  for (const due of ["2026-12-08T18:00:00+08:00", "2026-12-09T00:00:00+08:00", "2026-12-09T00:00:00.000Z"]) {
    const id = h.add(due);
    assert.equal(h.view().conflicts[0].end, iso(Date.parse(due)));
    changeTask(h.journal, { op: "delete", actionId: id });
    assert.deepEqual(h.view().conflicts, []);
  }
  h.add(at(35));
  assert.equal(h.view().conflicts.length, 1);
  const auth = h.db.auth;
  h.journal.configure(
    { ...auth, selection: { ...auth.selection, paused: [h.calendar.source] } },
    auth.revision
  );
  assert.deepEqual(h.view().conflicts, []);
  h.configure([]);
  assert.deepEqual(h.view().conflicts, []);
  assert.equal(h.service.calls.length, 0);
});
