import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { combineHistory } from "@veloom/context-loom/lite/LoomRetention";
import { getWork, steps } from "@veloom/context-loom/lite/LoomWork";
import { nextWake } from "@veloom/context-loom/lite/LoomSchedule";
import { actOnCard, chat, createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
const now = Date.parse("2026-12-10T08:00:00+08:00"),
  hour = 3600000;
const mail = "mail:in";
const cited = [{ originalId: "O1", quote: "报价确认" }];
const task = {
  itemKind: "owner_todo",
  progressState: "open",
  title: "报价确认",
  topicKey: "采购",
  citations: cited,
};
const asap = { workIndex: 0, notify: { when: "now", reason: "需要报价确认" }, prepare: { when: "never" } };
function model(at: number, ...results: unknown[]) {
  const calls: string[] = [];
  const io: LiteIO = {
    owner: "张经理",
    role: "采购负责人",
    now: at,
    infer: async (request) => {
      calls.push(request.input);
      assert.ok(results.length, "没有新材料或未到点时不应调用模型");
      return JSON.stringify(results.shift());
    },
  };
  return { io, calls };
}
function seed(t: TestContext, path = ":memory:") {
  const s = new LoomLiteDb(path);
  t.after(() => s.close());
  s.source({ source_id: mail, category: "mail", collection_state: "active", access_tier: "full" });
  return s;
}
function add(s: LoomLiteDb, id = "m1", when = now, source = mail, text = "请于周五完成报价确认") {
  return s.ingest({
    original_id: id,
    source_id: source,
    external_object: id,
    version_stamp: "1",
    origin_class: "direct",
    title: id,
    locator: id,
    actor_name: "林岚",
    actor_id: "lan@example.org",
    thread_key: "contract",
    raw_text: text,
    observed_at: when,
    occurred_at: when,
  });
}
test("静默备好后，重启按时发布同一卡，不重复推理或提醒", async (t) => {
  const file = join(isolatedRoot(t), "loom-lite.sqlite");
  const s = seed(t, file);
  add(s);
  const first = model(
    now,
    {
      workOps: [task],
      workDecisions: [
        { ...asap, notify: { when: "next_digest" }, prepare: { when: "now", neededFacets: ["advice"] } },
      ],
    },
    { card: { title: "报价确认", facets: { advice: { summary: "请核对报价单" } } } }
  );
  assert.deepEqual(await runLoom(s, first.io), { issues: [], published: 0 });
  const silent = viewLoom(s.db, true);
  assert.equal(silent.work.length, 1);
  assert.equal(silent.cards[0].state, "prepared");
  assert.equal(silent.turns.length, 0);
  assert.equal(nextWake(s.db), now + hour);
  s.close();
  const reopened = seed(t, file);
  const { io, calls } = model(now + hour);
  assert.equal((await runLoom(reopened, { ...io, quiet: true })).published, 0);
  io.now += hour;
  assert.equal((await runLoom(reopened, io)).published, 1);
  assert.equal((await runLoom(reopened, io)).published, 0);
  assert.equal(calls.length, 0);
  const visible = viewLoom(reopened.db, true);
  assert.equal(visible.cards[0].id, silent.cards[0].id);
  assert.equal(visible.turns[0].unread, true);
  assert.equal(visible.cards[0].turnId, visible.turns[0].id);
});
test("错误引用回滚整批。权限变更后迟到的回答不得写回", async (t) => {
  const s = seed(t);
  add(s);
  const m = { factKind: "event", topicKey: "报价", narrative: "本周确认", citations: cited };
  const bad = model(now, { memoryOps: [m], workOps: [{ ...task, citations: [{ originalId: "O9" }] }] });
  assert.ok((await runLoom(s, bad.io)).issues.length);
  assert.equal(s.db.prepare("SELECT count(*) n FROM narrative_facts").get()!.n, 0);
  assert.equal(s.db.prepare("SELECT ingest_status FROM originals").get()!.ingest_status, "pending");
  const bogus = model(now, { workOps: [{ ...task, factRefs: ["F99"] }] });
  assert.ok((await runLoom(s, bogus.io)).issues.length);
  assert.equal(viewLoom(s.db, true).work.length, 0);
  const delayed = model(now).io;
  delayed.infer = async () => {
    s.remove(mail);
    return JSON.stringify({ memoryOps: [m], workOps: [task] });
  };
  assert.ok((await runLoom(s, delayed)).issues.length);
  assert.equal(viewLoom(s.db, true).work.length, 0);
});
test("审批进度只更新主卡。通过记忆间接引用相同证据不会额外创建观察", async (t) => {
  const s = seed(t);
  add(s, "approval", now - 1);
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();
  s.fact(
    {
      fact_id: "limit",
      fact_kind: "decision",
      topic_key: "预算",
      basis_kind: "evidence",
      narrative: "金额待审",
      valid_from: now - 1,
      citations_json: '[{"originalId":"approval"}]',
    },
    now - 1
  );
  add(s);
  const first = model(now, {
    workOps: [{ ...task, factRefs: ["F1"] }],
    workDecisions: [asap],
    alert: "需要核实报价",
    citations: [...cited, { originalId: "O2" }],
  });
  assert.deepEqual(await runLoom(s, first.io), { issues: [], published: 1 });
  const v = viewLoom(s.db, true);
  assert.equal(v.cards.length, 1);
  add(s, "reply", now + hour);
  const second = model(now + hour, {
    workOps: [{ ...task, existingWorkId: "W1", progressNote: "材料已补齐" }],
    workDecisions: [asap],
  });
  assert.deepEqual(await runLoom(s, second.io), { issues: [], published: 0 });
  const latest = viewLoom(s.db, true);
  assert.equal(latest.cards.length, 1);
  assert.equal(latest.cards[0].state, "open");
  assert.equal(latest.cards[0].preparedSummary, "材料已补齐");
  assert.equal(latest.turns.length, 1);
  await assert.rejects(actOnCard(s, { op: "dismiss", cardId: v.cards[0].id }, second.io), /历史版本/);
});
for (const coverage of ["complete", "missing", "received"]) {
  test("到点核实收件状态 " + coverage, async (t) => {
    const s = seed(t);
    add(s);
    const start = model(now, {
      workOps: [
        {
          ...task,
          itemKind: "awaiting_other",
          condition: "等待报价确认",
          checkAt: new Date(now + hour).toISOString(),
        },
      ],
    });
    assert.deepEqual(await runLoom(s, start.io), { issues: [], published: 0 });
    if (coverage === "received") add(s, "confirmation", now + hour, mail, "报价已由对方确认");
    const clock = model(now + hour, { workOps: [{ ...task, existingWorkId: "W1", progressState: "done" }] });
    const result = await runLoom(s, { ...clock.io, checkedSources: coverage === "missing" ? [] : [mail] });
    assert.equal(result.published, coverage === "received" ? 0 : 1);
    const v = viewLoom(s.db, true);
    if (coverage === "received") assert.equal(v.work[0].progress, "done");
    else {
      assert.match(v.turns[0].text, coverage === "missing" ? /无法核实/ : /未见/);
      assert.equal(clock.calls.length, 0);
    }
  });
}
test("同一简报按原顺序处理多项，过期编号和普通问句不能新增任务", async (t) => {
  const s = seed(t);
  add(s);
  const start = model(now, {
    workOps: [task, { ...task, title: "回交签字单" }],
    workDecisions: [asap, { ...asap, workIndex: 1 }],
  });
  await runLoom(s, start.io);
  const v = viewLoom(s.db, true);
  assert.equal(v.turns.length, 1);
  assert.equal(v.cards.length, 2);
  const request = {
    op: "chat" as const,
    text: "第一项完成，第二项继续",
    focusedTurnId: v.turns[0].id,
    focusedCardIds: v.cards.map((c) => c.id),
  };
  const io = model(now + hour).io;
  await assert.rejects(
    chat(s, io, { ...request, focusedCardIds: request.focusedCardIds.toReversed() }),
    /顺序/
  );
  io.infer = async (req) => {
    const {
      context: {
        conversation: { links },
      },
    } = JSON.parse(req.input);
    assert.equal(links.length, 2);
    return JSON.stringify({
      answer: "第一项已记录完成。",
      workOps: [{ ...task, existingWorkId: links[0].work, progressState: "done" }],
    });
  };
  await chat(s, io, request);
  assert.equal(getWork(s.db, v.cards[0].workId!)?.progress_state, "done");
  assert.equal(getWork(s.db, v.cards[1].workId!)?.progress_state, "open");
  await chat(s, model(now + hour + 1, { answer: "待交回签字单" }).io, { op: "chat", text: "我还欠什么？" });
  assert.equal(viewLoom(s.db, true).work.length, 2);
  assert.equal(searchLoom(s.db, "还欠什么", { domain: "work" }).length, 0);
});
test("无效文件意图不影响独立建议。回信绑定真实工作簿，切换方案重新拟稿且保留手改", async (t) => {
  const s = seed(t);
  add(s);
  s.source({ source_id: "docs", category: "workspace", collection_state: "active", access_tier: "full" });
  add(s, "quote.xlsx", now, "docs", "报价明细");
  add(s, "背景.md", now, "docs", "预算制度");
  const result = (bodyText: string) => ({
    card: {
      title: "采购报价",
      facets: {
        advice: {
          summary: "分期",
          options: [
            { id: "split", title: "分期" },
            { id: "keep", title: "不分期" },
          ],
        },
        filePlans: [{ fileRef: "O1", intent: { op: "replace_text", before: "", after: "" } }],
        replyDrafts: [{ sourceRef: "O2", bodyText }],
      },
    },
  });
  const first = model(
    now,
    {
      workOps: [
        { ...task, counterpartyRef: "O1", fileRef: "O2", citations: [...cited, { originalId: "O3" }] },
      ],
      workDecisions: [
        { ...asap, prepare: { when: "now", neededFacets: ["advice", "filePlans", "replyDrafts"] } },
      ],
    },
    result("报价待确认")
  );
  const opened: string[] = [];
  first.io.readFile = async (id) => {
    opened.push(id);
    return { sheets: [] };
  };
  const r = await runLoom(s, first.io);
  assert.match(r.issues.join(), /文件操作/);
  assert.deepEqual(opened, ["quote.xlsx"]);
  const card = viewLoom(s.db, true).cards[0];
  assert.equal(card.facets.filePlans?.length, 0);
  const draft = card.facets.replyDrafts![0];
  assert.ok(draft.dependencies?.some((ref) => ref.originalId === "quote.xlsx"));
  assert.ok(card.facets.sensitive);
  await actOnCard(
    s,
    { op: "choose", cardId: card.id, optionId: "split" },
    model(now + 2, result("请提供分期计划")).io
  );
  const next = viewLoom(s.db, true).cards[0].facets.replyDrafts![0];
  assert.equal(next.bodyText, "请提供分期计划");
  await actOnCard(
    s,
    { op: "edit", cardId: card.id, productId: next.id, revision: next.revision, bodyText: "本人改过的回信" },
    model(now + 3).io
  );
  await actOnCard(s, { op: "choose", cardId: card.id, optionId: "keep" }, model(now + 4).io);
  assert.equal(viewLoom(s.db, true).cards[0].facets.replyDrafts![0].bodyText, "本人改过的回信");
});
test("本地记忆及备份恢复可查询，重放无许可、无自动行为，保留原有手记", async (t) => {
  const s = seed(t);
  add(s);
  createManual(s, { op: "create", title: "确认预算", requestId: "mine", dueAt: now }, now);
  const saved = s.backup();
  const target = seed(t);
  createManual(target, { op: "create", title: "本机记录", requestId: "local" }, now);
  for (let i = 0; i < 2; i++) target.restore(combineHistory(target.backup(), structuredClone(saved)));
  const { io, calls } = model(now + hour);
  await chat(target, io, { op: "chat", text: "报价确认" });
  assert.equal(calls.length, 0);
  assert.equal(viewLoom(target.db, true).work.length, 2);
  assert.ok(viewLoom(target.db, true).cards.some((c) => c.citations.some((r) => r.originalId === "m1")));
  assert.equal(nextWake(target.db), Infinity);
  assert.equal(searchLoom(target.db, "确认预算", { domain: "work", external: true }).length, 0);
  const w = viewLoom(target.db, true).work[0];
  updateWork(target, { op: "update", workId: w.id, revision: w.revision, progress: "done" }, io.now, true);
  assert.equal(steps(getWork(target.db, w.id)!).checkAt, undefined);
});
test("增量攒批后只对变更回顾一次，静止时零调用", async (t) => {
  const s = seed(t);
  add(s);
  const { io, calls } = model(
    now,
    { memoryOps: [{ factKind: "event", topicKey: "采购", narrative: "待报价", citations: cited }] },
    { memoryOps: [] }
  );
  await runLoom(s, { ...io, batched: true });
  assert.equal(calls.length, 0);
  await runLoom(s, { ...io, now: now + hour });
  for (let i = 2; i < 4; i++) await runLoom(s, { ...io, now: now + i * hour, review: true });
  assert.equal(calls.length, 2);
});

test("更正与撤销只复核关联工作，撤销后不再将错误说法作为有效原件发给模型", async (t) => {
  const s = seed(t);
  add(s, "policy", now - hour, mail, "年度报价上限120万元");
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();
  s.fact(
    {
      fact_id: "policy",
      fact_kind: "constraint",
      basis_kind: "evidence",
      topic_key: "采购",
      narrative: "年度报价上限120万元",
      valid_from: now - hour,
      citations_json: '[{"originalId":"policy"}]',
    },
    now - hour
  );
  add(s);
  const first = model(now, { workOps: [{ ...task, factRefs: ["F1"] }], workDecisions: [asap] });
  assert.equal((await runLoom(s, first.io)).published, 1);
  createManual(s, { op: "create", requestId: "other", title: "另一个独立的任务" }, now);
  const changed = s.correct("policy", "报价改为90万元", now, now + 1);
  const review = async (time: number, expected: string) => {
    const m = model(time, { workOps: [{ ...task, existingWorkId: "W1", factRefs: ["F1"] }] });
    assert.deepEqual(await runLoom(s, { ...m.io, quiet: true }), { issues: [], published: 0 });
    assert.equal(m.calls.length, 1);
    const ctx = JSON.parse(m.calls[0]).context;
    assert.deepEqual(
      ctx.works.map((row: { title: string }) => row.title),
      ["报价确认"]
    );
    assert.equal(ctx.facts[0].text, expected);
    return ctx;
  };
  await review(now + 2, "报价改为90万元");
  s.undoCorrection(changed, now + 3);
  const ctx = await review(now + 4, "年度报价上限120万元");
  assert.doesNotMatch(JSON.stringify(ctx.materials), /报价改为90万元/);
  assert.equal(viewLoom(s.db, true).cards.filter((c) => c.state === "open").length, 0);
  const idle = model(now + 5);
  await runLoom(s, idle.io);
  assert.equal(idle.calls.length, 0);
});

test("仅本机忙闲日历命中时不阻断外部问答与对话配置，且严守零外泄边界", async (t) => {
  const s = seed(t);
  s.source({
    source_id: "cal:busy",
    category: "calendar",
    collection_state: "active",
    access_tier: "local_only",
  });
  add(s, "m1", now, mail, "周五下午与林岚确认星海采购合同条款");
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();
  s.ingest({
    original_id: "cal1",
    source_id: "cal:busy",
    external_object: "cal1",
    version_stamp: "1",
    origin_class: "direct",
    title: "系统日历忙闲",
    locator: "系统日历 · 周五 15:00",
    actor_name: "系统日历",
    raw_text: "周五下午私密就诊占用时段 SECRET_LOCAL_BUSY",
    observed_at: now,
    occurred_at: now,
    ingest_status: "processed",
  });

  // 1) Mixed full + local_only Q&A: external model IS called, zero local_only text leaks, both answer & local card appear
  const mixed = model(now + 10, {
    answer: "周五下午需与林岚确认星海采购合同条款。",
    citations: [{ originalId: "O2", quote: "确认星海采购合同条款" }],
  });
  await chat(s, mixed.io, { op: "chat", text: "周五下午有什么安排？" });
  assert.equal(mixed.calls.length, 1);
  assert.doesNotMatch(mixed.calls[0]!, /SECRET_LOCAL_BUSY|私密就诊|系统日历忙闲/);
  const viewAfterMixed = viewLoom(s.db, true);
  assert.match(viewAfterMixed.turns.at(-1)?.text ?? "", /确认星海采购合同条款/);
  assert.ok(viewAfterMixed.cards.some((c) => c.title === "本机记忆" && c.statusBadge === "仅本机"));

  // 2) Pure local_only source active (no active full sources) + conversational setting mentioning "系统日历"
  const onlyLocal = new LoomLiteDb(":memory:");
  t.after(() => onlyLocal.close());
  onlyLocal.source({
    source_id: "cal:sys",
    category: "calendar",
    collection_state: "active",
    access_tier: "local_only",
  });
  onlyLocal.ingest({
    original_id: "c_only",
    source_id: "cal:sys",
    external_object: "c_only",
    version_stamp: "1",
    origin_class: "direct",
    title: "系统日历",
    locator: "系统日历",
    actor_name: "系统日历",
    raw_text: "仅本机忙闲时段 PRIVATE_SLOT_99",
    observed_at: now,
    occurred_at: now,
    ingest_status: "processed",
  });
  const configured: unknown[] = [];
  const cfgModel = model(
    now + 20,
    { setting: { op: "source", kind: "calendar", label: "系统日历", action: "pause" } },
    { approved: true }
  );
  await chat(onlyLocal, cfgModel.io, { op: "chat", text: "把系统日历停掉" }, false, async (act) => {
    configured.push(act);
    return "已暂停读取。系统日历";
  });
  assert.equal(configured.length, 1);
  assert.ok(cfgModel.calls.every((payload) => !payload.includes("PRIVATE_SLOT_99")));
  assert.match(viewLoom(onlyLocal.db, true).turns.at(-1)?.text ?? "", /已暂停读取/);
});
