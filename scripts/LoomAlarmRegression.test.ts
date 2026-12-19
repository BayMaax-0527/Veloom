import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { getWork, insertTurn, saveSteps, steps } from "@veloom/context-loom/lite/LoomWork";
import {
  nextAlarm,
  nextWake,
  publishAlarms,
  publishDigest,
  publishObservation,
  publishObservations,
  reserveBanner,
  runSchedule,
} from "@veloom/context-loom/lite/LoomSchedule";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const minute = 60000;
const start = +new Date(2026, 11, 8, 8);
const at = start + minute;
const io = (now: number): LiteIO => ({
  now,
  owner: "",
  role: "",
  infer: async () => assert.fail("no inference"),
});
function sample(t: TestContext) {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  s.source({ source_id: "bid", category: "mail", collection_state: "active", access_tier: "full" });
  const ref = s.ingest({
    source_id: "bid",
    external_object: "one",
    version_stamp: "1",
    origin_class: "direct",
    locator: "投标通知",
    raw_text: "九点零五分截标",
    observed_at: start,
    occurred_at: start,
  });
  return { s, refs: [{ originalId: ref }] };
}
test("同一原件到点复核由普通提醒升级为重大预警，已读不代表已处理", async (t) => {
  const { s } = sample(t);
  const later = start + 60 * minute;
  const citations = [{ originalId: "O1", quote: "九点零五分截标" }];
  const first = await runLoom(s, {
    ...io(start),
    infer: async () =>
      JSON.stringify({
        alert: "今天请留意",
        citations,
        workOps: [
          {
            title: "核实投标",
            itemKind: "owner_todo",
            progressState: "open",
            condition: "截标前",
            checkAt: new Date(later).toISOString(),
            citations,
          },
        ],
        workDecisions: [{ workIndex: 0, notify: { when: "never" }, prepare: { when: "never" } }],
      }),
  });
  assert.equal(first.published, 1);
  s.db.exec("UPDATE agent_turns SET unread=0");
  let checks = 0;
  const second = await runLoom(s, {
    ...io(later),
    quiet: true,
    allowQuietOverride: true,
    infer: async () => {
      checks++;
      return JSON.stringify({ alert: "只剩最后五分钟，请立即核实", quietOverride: true, citations });
    },
  });
  assert.equal(checks, 1);
  assert.equal(second.published, 1);
  assert.equal(second.quietOverride, true);
  assert.deepEqual(
    viewLoom(s.db, true).turns.map((r) => [r.text, r.unread]),
    [
      ["今天请留意", false],
      ["只剩最后五分钟，请立即核实", true],
    ]
  );
  assert.equal(s.db.prepare("SELECT count(*) n FROM work_items").get()?.n, 1);
  assert.equal(nextWake(s.db), Infinity);
});

test("同阶段换措辞、同轮重试不重发，紧急冷却后每个新阶段只发布一次", (t) => {
  const { s, refs } = sample(t);
  s.db.exec("UPDATE originals SET ingest_status='processed'");
  const submit = (m: number, window?: number, override = false) => {
    const clock = io(start + m * minute);
    return publishObservation(
      s,
      clock,
      "work",
      "提醒" + m,
      refs,
      override,
      undefined,
      window == null ? undefined : start + window * minute
    );
  };
  const send = (m: number) => publishObservations(s, io(start + m * minute));
  const read = () => s.db.exec("UPDATE agent_turns SET unread=0");
  assert.equal(submit(0), 1);
  assert.equal(send(0), 1);
  read();
  assert.equal(submit(0, 0, true), 0);
  assert.equal(submit(1), 0);
  assert.equal(submit(1, 3), 0);
  assert.equal(submit(1, 1), 1);
  assert.equal(submit(2, 1), 0);
  assert.equal(send(2), 0);
  assert.equal(nextWake(s.db), start + 5 * minute);
  assert.equal(send(5), 1);
  read();
  assert.equal(submit(10, 1), 0);
  assert.equal(submit(10, 10), 1);
  assert.equal(send(10), 1);
  read();
  assert.equal(submit(15, 15), 1);
  assert.equal(send(15), 1);
  read();
  assert.equal(submit(20, 20), 0);
  assert.equal(send(20), 0);
  assert.equal(viewLoom(s.db, true).turns.length, 4);
  assert.equal(s.db.prepare("SELECT count(*) n FROM work_items").get()?.n, 0);
});

test("未读旧预警原地更新，明确处理或关闭后不重开，免打扰期间须有本人授权", (t) => {
  for (const state of ["dismissed", "handled"]) {
    const { s, refs } = sample(t);
    s.db.exec("UPDATE originals SET ingest_status='processed'");
    assert.equal(publishObservation(s, io(start), "work", "留意", refs), 1);
    assert.equal(publishObservations(s, io(start)), 1);
    const first = viewLoom(s.db, true).turns[0];
    assert.equal(publishObservation(s, io(at), "work", "提前核实", refs, false, undefined, at), 0);
    assert.equal(viewLoom(s.db, true).turns[0].id, first.id);
    assert.equal(viewLoom(s.db, true).turns[0].text, "提前核实");
    s.db.exec("UPDATE agent_turns SET unread=0");
    const clock = { ...io(at + 10 * minute), quiet: true, allowQuietOverride: false };
    assert.equal(publishObservation(s, clock, "work", "最后机会", refs, true, undefined, clock.now), 1);
    assert.equal(publishObservations(s, clock), 0);
    s.db.prepare("UPDATE work_cards SET card_state=? WHERE turn_id=?").run(state, first.id);
    const after = io(clock.now + 20 * minute);
    assert.equal(publishObservations(s, after), 0);
    assert.equal(publishObservation(s, after, "work", "又一次", refs, true, undefined, after.now), 0);
    assert.equal(nextWake(s.db), Infinity);
    assert.equal(viewLoom(s.db, true).turns.length, 1);
  }
});

test("本人闹钟不受每日汇总、普通消息日限额或横幅冷却推迟，重启不补发", async (t) => {
  const file = join(isolatedRoot(t), "Alarm.sqlite");
  const s = new LoomLiteDb(file);
  t.after(() => s.close());
  for (let i = 0; i < 4; i++)
    insertTurn(s.db, "prior" + i, "work", "assistant_proactive", "普通汇报", start + i, []);
  assert.ok(reserveBanner(s, start, start));
  createManual(s, { op: "create", requestId: "clock", title: "提醒出门", dueAt: at }, start, { local: true });
  assert.equal(nextAlarm(s.db), at);
  assert.equal(nextWake(s.db, "18:00"), at);
  assert.equal(nextWake(s.db, "18:00", true), Infinity);
  assert.equal(publishAlarms(s, at - 1), 0);
  assert.equal((await runLoom(s, { ...io(at), digestTime: "18:00" })).published, 1);
  assert.equal(viewLoom(s.db, true).turns.at(-1)?.text, "提醒出门");
  assert.ok(reserveBanner(s, at, at));
  assert.equal(reserveBanner(s, at, at), undefined);
  s.close();
  const reopened = new LoomLiteDb(file);
  t.after(() => reopened.close());
  assert.equal(nextAlarm(reopened.db), Infinity);
  assert.equal(publishAlarms(reopened, at), 0);
  assert.equal(publishDigest(reopened, at + 600 * minute, at + 600 * minute, "18:00"), 0);
  assert.equal(viewLoom(reopened.db, true).turns.length, 5);
});

test("已结束、静音、证据失效、条件复核和恢复后的来源不进入本人时钟", (t) => {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  for (const mode of ["cancelled", "done", "muted", "invalidated", "conditional", "legacy"]) {
    const id = createManual(s, { op: "create", requestId: mode, title: mode, dueAt: at }, start);
    if (mode === "cancelled" || mode === "done" || mode === "muted") {
      updateWork(
        s,
        {
          op: "update",
          workId: id,
          revision: 1,
          ...(mode === "muted" ? { muted: true } : { progress: mode }),
        },
        start,
        true
      );
      continue;
    }
    const w = getWork(s.db, id)!;
    const plan = steps(w);
    if (mode === "invalidated") plan.invalidated = true;
    if (mode === "conditional") {
      plan.condition = "若对方没回信";
      plan.checkAt = at;
    }
    if (mode === "legacy") {
      plan.checkAt = at;
      delete plan.notifyAt;
      delete plan.userSchedule;
    }
    saveSteps(s.db, w, plan);
  }
  s.db.exec("UPDATE sources_cursor SET collection_state='restored'");
  assert.equal(nextAlarm(s.db), Infinity);
  assert.equal(publishAlarms(s, at), 0);
  s.db.exec("UPDATE sources_cursor SET collection_state='active'");
  assert.equal(nextAlarm(s.db), at);
  assert.equal(publishAlarms(s, at), 1);
  assert.equal(nextAlarm(s.db), Infinity);
  assert.equal(nextWake(s.db, "18:00"), at);
  assert.deepEqual(
    viewLoom(s.db, true).turns.map((x) => x.text),
    ["legacy"]
  );
});

test("本人闹钟可在准备失败前独立完成，准备重试不能重新登记已送达的闹钟", async (t) => {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  const id = createManual(s, { op: "create", requestId: "pending", title: "提醒我", dueAt: at }, start);
  const w = getWork(s.db, id)!;
  saveSteps(s.db, w, { ...steps(w), prepareAt: start, facets: ["advice"] });
  const issues: string[] = [];
  let rang = 0;
  await runSchedule(
    s,
    {
      ...io(start),
      infer: async () => {
        rang += publishAlarms(s, at);
        throw new Error("模型中断");
      },
    },
    issues
  );
  assert.equal(rang, 1);
  assert.ok(issues.includes("模型中断"));
  assert.equal(nextAlarm(s.db), Infinity);
  assert.equal(publishAlarms(s, at + minute), 0);
  assert.equal(nextWake(s.db), start + 30 * minute);
  assert.equal(viewLoom(s.db, true).turns.length, 1);
});

test("只有已登记的本人定时决定走独立时钟，普通预备通知仍随汇总投递", async (t) => {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  for (const title of ["本人指定", "普通通知"]) {
    const id = createManual(s, { op: "create", requestId: title, title, dueAt: at }, start);
    const w = getWork(s.db, id)!;
    s.db.prepare("UPDATE work_items SET origin='inferred' WHERE work_id=?").run(id);
    if (title === "本人指定") saveSteps(s.db, w, Object.assign(steps(w), { alarmAt: at, checkAt: at }));
  }
  assert.equal(nextWake(s.db, "18:00", true), Infinity);
  const modelClock = { ...io(at), localAlarmClock: true, digestTime: "18:00" };
  assert.equal((await runLoom(s, modelClock)).published, 0);
  assert.equal(publishAlarms(s, at), 1);
  assert.equal(nextWake(s.db, "18:00"), Infinity);
  assert.equal(viewLoom(s.db, true).turns[0].text, "本人指定");
  const at18 = start + 600 * minute;
  assert.equal(publishDigest(s, at18, at18, "18:00"), 1);
  assert.match(viewLoom(s.db, true).turns.at(-1)!.text, /每日汇总.*普通通知/s);
});
