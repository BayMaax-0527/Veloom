import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { actionMaterial } from "@veloom/context-loom/lite/ActionMaterial";
import { emptySelection } from "@veloom/context-loom/core/Contracts";
import { combineHistory } from "@veloom/context-loom/lite/LoomRetention";
import { getWork, steps } from "@veloom/context-loom/lite/LoomWork";
import { nextWake } from "@veloom/context-loom/lite/LoomSchedule";
import { actOnCard, chat, createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
const now = new Date(2026, 11, 10, 8, 0, 0).getTime(),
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
    const clock = model(
      now + hour,
      coverage === "received"
        ? { workOps: [{ ...task, existingWorkId: "W1", progressState: "done" }] }
        : {
            workOps: [{ ...task, existingWorkId: "W1", itemKind: "awaiting_other" }],
            workDecisions: [
              {
                ...asap,
                notify: {
                  when: "now",
                  reason: coverage === "missing" ? "读取不全，无法核实" : "已查完，未见回复",
                },
              },
            ],
          }
    );
    const result = await runLoom(s, { ...clock.io, checkedSources: coverage === "missing" ? [] : [mail] });
    assert.equal(result.published, coverage === "received" ? 0 : 1);
    const v = viewLoom(s.db, true);
    if (coverage === "received") assert.equal(v.work[0].progress, "done");
    else {
      assert.match(v.turns[0].text, coverage === "missing" ? /无法核实/ : /未见/);
      assert.equal(clock.calls.length, 1);
      const input = JSON.parse(clock.calls[0]).context;
      assert.equal(input.conversation.coverage[0].sources[0].checked, coverage === "complete");
      assert.equal(input.works[0].condition, "等待报价确认");
      const idle = model(now + hour + 100);
      assert.equal((await runLoom(s, idle.io)).published, 0);
      assert.equal(idle.calls.length, 0);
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

const day = 24 * hour;
const iso = (n: number) => new Date(n).toISOString();
const cap = {
  factKind: "constraint",
  topicKey: "预算",
  narrative: "采购限额120万",
  supersessionKey: "cap",
  citations: [{ originalId: "O1" }],
};
const activeFacts = (s: LoomLiteDb) =>
  s.db.prepare("SELECT * FROM narrative_facts WHERE recorded_until IS NULL").all();

for (const mode of ["mismatch", "missing", "repaired", "unavailable"]) {
  test("本人纠正需有效新引文，补判只接收失败的记忆，独立工作继续 " + mode, async (t) => {
    const s = seed(t);
    add(s, "base", now, mail, "采购限额120万");
    await runLoom(s, model(now, { memoryOps: [cap] }).io);
    const owner = s.correct(String(activeFacts(s)[0].fact_id), "采购限额125万", now, now + 1);
    await runLoom(s, model(now + 2).io);
    const notice = "采购限额已提高到150万";
    const basis = mode === "repaired" ? "正式批准采购限额150万" : "本周项目茶歇照常举行";
    add(s, "follow", now + 3, mail, basis);
    add(s, "other", now + 4);
    const bad = {
      ...cap,
      narrative: notice,
      previousFactId: "F1",
      changeNotice: notice,
      citations: [{ originalId: "O1", quote: mode === "missing" ? undefined : notice }],
    };
    const corrected = {
      ...bad,
      citations: [{ originalId: "O1", quote: mode === "repaired" ? basis : notice }],
    };
    const independent = { ...task, citations: [{ originalId: "O2", quote: "报价确认" }] };
    const first = { memoryOps: [bad], workOps: [independent] };
    const second = {
      memoryOps: [corrected],
      workOps: [{ ...task, title: "不应执行补判附带工作" }],
      alert: "额外提醒",
    };
    const m = model(now + 4, first, ...(mode === "unavailable" ? [] : [second]));
    const result = await runLoom(s, m.io);
    assert.equal(m.calls.length, 2);
    assert.equal(JSON.parse(m.calls[1]).context.extra.failures.length, 1);
    assert.deepEqual(
      viewLoom(s.db, true).work.map((w) => w.title),
      [task.title]
    );
    const live = activeFacts(s).filter((f) => f.invalid_at == null || Number(f.invalid_at) > now + 4);
    assert.equal(live.length, 1);
    assert.equal(result.published, Number(mode === "repaired"));
    if (mode === "repaired") {
      assert.equal(live[0].narrative, notice);
      assert.equal(activeFacts(s).find((r) => r.narrative === "采购限额125万")?.invalid_at, now + 3);
      assert.equal(JSON.parse(String(live[0].citations_json))[0].quote, basis);
      assert.deepEqual(
        viewLoom(s.db, true).turns.map((t) => t.text),
        [notice]
      );
    } else {
      assert.match(result.issues.join(), /引文/);
      assert.equal(activeFacts(s)[0].fact_id, owner);
      assert.equal(activeFacts(s)[0].narrative, "采购限额125万");
      assert.equal(viewLoom(s.db, true).turns.length, 0);
    }
  });
}

test("有效独立依据可以写当前记忆，失效材料只留历史，不能替换本人决定", async (t) => {
  const s = seed(t);
  add(s, "a", now, mail, "旧账户1");
  await runLoom(s, model(now, {}).io);
  s.retire("a", now + 1, "withdrawn");
  add(s, "b", now + 2, mail, "付款账户2");
  const event = { ...cap, factKind: "event", narrative: "付款账户1" };
  const fresh = { ...event, narrative: "付款账户2", citations: [{ originalId: "O2", quote: "付款账户2" }] };
  await runLoom(s, model(now + 2, { memoryOps: [event, { ...event, factKind: "hypothesis" }, fresh] }).io);
  const hits = (history: boolean) =>
    searchLoom(s.db, "付款账户", { domain: "work", at: now + 2, knownAt: now + 2, history }).filter(
      (x) => x.kind === "fact"
    );
  assert.deepEqual(
    hits(false).map((x) => x.text),
    ["付款账户2"]
  );
  assert.equal(hits(true).find((x) => x.text === "付款账户1")?.recordedUntil, now + 2);
  const decision = "坚持按原决定执行";
  await chat(
    s,
    model(now + 3, {
      answer: "已记下",
      memoryOps: [
        { ...cap, factKind: "decision", basisKind: "owner", supersessionKey: "owner", narrative: decision },
      ],
    }).io,
    { op: "chat", text: decision }
  );
  add(s, "c", now + 4, mail, "改为新方案");
  const attempt = {
    ...cap,
    factKind: "decision",
    supersessionKey: "owner",
    changeNotice: "改为新方案",
    previousFactId: "F1",
    narrative: "改为新方案",
    citations: [{ originalId: "O1", quote: "改为新方案" }],
  };
  const m = model(now + 4, { memoryOps: [attempt] });
  await runLoom(s, m.io);
  assert.equal(JSON.parse(m.calls[0]).context.facts[0].text, decision);
  assert.ok(activeFacts(s).some((f) => f.narrative === decision));
  assert.ok(!activeFacts(s).some((f) => f.narrative === attempt.narrative));
});

test("同文、同引文按对象和维度独立检索，重放不增加版本", async (t) => {
  const s = seed(t);
  add(s, "policy", now, mail, "甲分公司与乙分公司采购限额均为120万");
  const policy = {
    memoryOps: [
      { ...cap, scopeTarget: "甲分公司" },
      { ...cap, scopeTarget: "乙分公司" },
      { ...cap, scopeTarget: "乙分公司", supersessionKey: "annual" },
    ],
  };
  await runLoom(s, model(now, policy).io);
  const replay = model(now + day, policy);
  await runLoom(s, { ...replay.io, review: true });
  assert.equal(replay.calls.length, 1);
  assert.equal(s.db.prepare("SELECT count(*) n FROM narrative_facts").get()!.n, 3);
  for (const company of ["甲分公司", "乙分公司"]) {
    const found = searchLoom(s.db, company, { domain: "work", knownAt: now + day, at: now + day }).filter(
      (h) => h.kind === "fact"
    )[0];
    assert.equal(activeFacts(s).find((r) => r.fact_id === found?.id)?.scope_target, company);
  }
});

test("同文复核能改结果、时钟与有效期，历史查询和假设原始寿命不变", async (t) => {
  const s = seed(t);
  add(s, "risk", now, mail, "文件尚未齐全，可能延期");
  const risk = { ...cap, factKind: "hypothesis", narrative: "交付有延期风险", verifyAt: iso(now + day) };
  await runLoom(s, model(now, { memoryOps: [risk] }).io);
  const old = activeFacts(s)[0];
  const check = {
    ...risk,
    op: "update",
    previousFactId: "F1",
    outcome: "unknown",
    verifyAt: iso(now + 2 * day),
  };
  assert.equal(nextWake(s.db), now + day);
  await runLoom(s, model(now + day, { memoryOps: [check] }).io);
  assert.equal(nextWake(s.db), now + 2 * day);
  assert.equal(activeFacts(s)[0].fact_id, old.fact_id);
  assert.equal(JSON.parse(String(activeFacts(s)[0].review_json)).outcome, "unknown");
  const until = now + 4 * day;
  const due = model(now + 2 * day, {
    memoryOps: [{ ...check, outcome: "supported", verifyAt: null, invalidAt: iso(until) }],
  });
  await runLoom(s, due.io);
  assert.equal(due.calls.length, 1);
  assert.equal(nextWake(s.db), until);
  assert.equal(activeFacts(s).length, 1);
  assert.equal(JSON.parse(String(activeFacts(s)[0].review_json)).since, now);
  assert.equal(activeFacts(s)[0].invalid_at, until);
  const find = (knownAt: number) =>
    searchLoom(s.db, "交付有延期风险", { domain: "work", at: until, knownAt }).filter(
      (h) => h.kind === "fact"
    );
  assert.equal(find(now + day)[0].id, old.fact_id);
  assert.equal(find(until).length, 0);
  s.prune(now + 91 * day);
  assert.equal(activeFacts(s).length, 0);
});

for (const mode of ["update", "regenerate", "editing", "retire", "unpublished"]) {
  test("后台换版保留本人手稿与披露范围，旧稿无法发送 " + mode, async (t) => {
    const s = seed(t);
    add(s);
    const prepare = { when: "now", neededFacets: ["replyDrafts"] };
    const cardOutput = {
      card: { title: "报价确认", facets: { replyDrafts: [{ sourceRef: "O1", bodyText: "初稿" }] } },
    };
    await runLoom(
      s,
      model(
        now,
        {
          workOps: [{ ...task, counterpartyRef: "O1", sensitive: "仅采购组可见" }],
          workDecisions: [
            { ...asap, notify: mode === "unpublished" ? { when: "never" } : asap.notify, prepare },
          ],
        },
        cardOutput
      ).io
    );
    const card = viewLoom(s.db, true).cards[0],
      draft = card.facets.replyDrafts![0];
    const bodyText = "本人手改，先确认税率";
    const edit = () =>
      actOnCard(
        s,
        { op: "edit", cardId: card.id, productId: draft.id, revision: draft.revision, bodyText },
        model(now + 1).io
      );
    if (mode !== "editing") await edit();
    const retire = mode === "retire" || mode === "unpublished";
    if (retire) s.retire("m1", now + 2, "withdrawn");
    else {
      add(s, "m2", now + hour, mail, "进度更新，报价确认仍按原计划");
      const next = model(
        now + hour,
        {
          workOps: [{ ...task, existingWorkId: "W1", progressNote: "按原计划推进" }],
          workDecisions: [
            {
              ...asap,
              notify: { when: "never", reason: "不必再次打扰" },
              ...(mode === "regenerate" ? { prepare } : {}),
            },
          ],
        },
        cardOutput
      );
      const infer = next.io.infer;
      if (mode === "editing")
        next.io.infer = async (req) => {
          await edit();
          return infer(req);
        };
      assert.equal((await runLoom(s, next.io)).published, 0);
      assert.equal(next.calls.length, mode === "regenerate" ? 2 : 1);
    }
    const visible = viewLoom(s.db, true);
    assert.equal(visible.cards.length, 1);
    const current = visible.cards[0];
    assert.equal(current.state, retire ? "superseded" : "open");
    const edited = current.facets.replyDrafts![0];
    assert.equal(edited.bodyText, bodyText);
    assert.equal(edited.deliveryAvailable, false);
    assert.equal(current.facets.sensitive, "仅采购组可见");
    assert.doesNotMatch(visible.turns.map((t) => t.text).join(), /不必再次打扰/);
    assert.throws(
      () =>
        actionMaterial(
          s.db,
          { selection: emptySelection, revision: 1, engine: "test", bindings: [] },
          { id: current.id, proposal: edited.id, revision: edited.revision }
        ),
      retire ? /已变化/ : /最新内容/
    );
    s.remove(mail);
    assert.equal(viewLoom(s.db, true).cards.length, 0);
  });
}

for (const read of [true, false]) {
  test("清退混合消息中的假设仅更新剩余卡片和引文，保持已读状态 " + read, async (t) => {
    const s = seed(t);
    add(s, "risk", now, mail, "可能延期");
    const alert = {
      alert: "可能延期",
      citations: [{ originalId: "O1" }],
      memoryOps: [{ ...cap, factKind: "hypothesis", narrative: "可能延期" }],
    };
    await runLoom(s, { ...model(now, alert).io, quiet: true });
    add(s, "approved", now + 1, mail, "采购已获批准");
    await runLoom(s, {
      ...model(now + 1, { alert: "采购已获批准", citations: [{ originalId: "O1" }] }).io,
      quiet: true,
    });
    await runLoom(s, model(now + hour).io);
    const before = viewLoom(s.db, true);
    assert.equal(before.cards.length, 2);
    assert.equal(before.turns.length, 1);
    if (read) s.db.exec("UPDATE agent_turns SET unread=0");
    s.prune(now + 91 * day);
    const after = viewLoom(s.db, true);
    assert.equal(after.turns.length, 1);
    assert.equal(after.turns[0].id, before.turns[0].id);
    assert.equal(after.turns[0].unread, !read);
    assert.equal(after.turns[0].text, "采购已获批准");
    assert.equal(after.cards.length, 1);
    assert.equal(after.cards[0].title, "采购已获批准");
    assert.equal(
      s.db.prepare("SELECT citations_json FROM agent_turns").get()?.citations_json,
      '[{"originalId":"approved"}]'
    );
    assert.deepEqual(s.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal((await runLoom(s, model(now + 91 * day).io)).published, 0);
  });
}

test("最后一项过期才移除整条主动消息，仍关联长期工作的假设保留", async (t) => {
  for (const linked of [true, false]) {
    const s = seed(t);
    add(s, "risk", now, mail, "采购可能延期");
    const response = {
      memoryOps: [{ ...cap, factKind: "hypothesis", narrative: "采购可能延期" }],
      alert: "采购可能延期",
      citations: cap.citations,
      workOps: linked
        ? [{ ...task, itemKind: "standing_watch", topicKey: cap.topicKey, citations: cap.citations }]
        : [],
    };
    assert.equal((await runLoom(s, model(now, response).io)).published, 1);
    s.prune(now + 91 * day);
    const visible = viewLoom(s.db, true);
    assert.equal(visible.turns.length, Number(linked));
    assert.equal(visible.cards.length, Number(linked));
    assert.equal(activeFacts(s).length, Number(linked));
    assert.deepEqual(s.db.prepare("PRAGMA foreign_key_check").all(), []);
  }
});

for (const mode of ["chat", "combined", "brief"]) {
  test("对话及简报同轮更新记忆与工作，保留用户原文，旧稿不可发送 " + mode, async (t) => {
    const s = seed(t);
    add(s);
    const instruction = { ...task, counterpartyRef: "O1", sensitive: "仅采购组可见" };
    const plan = {
      memoryOps: [cap],
      workOps: [instruction],
      workDecisions: [{ ...asap, prepare: { when: "now", neededFacets: ["replyDrafts"] } }],
    };
    const reply = {
      card: { title: "报价确认", facets: { replyDrafts: [{ sourceRef: "O1", bodyText: "初稿" }] } },
    };
    await runLoom(s, model(now, plan, reply).io);
    const card = viewLoom(s.db, true).cards[0],
      draft = card.facets.replyDrafts![0];
    const bodyText = "本人手改，先确认税率";
    await actOnCard(
      s,
      { op: "edit", cardId: card.id, productId: draft.id, revision: draft.revision, bodyText },
      model(now + 1).io
    );
    const next = {
      answer: "已更新进度",
      memoryOps: mode === "chat" ? [] : [{ ...cap, narrative: "采购限额150万", previousFactId: "F1" }],
      workOps: [
        { ...task, citations: [{ originalId: "O1" }], existingWorkId: "W1", progressNote: "按原计划推进" },
      ],
      workDecisions: [{ ...asap, notify: { when: "never" } }],
    };
    const m = model(now + hour, next);
    if (mode === "brief") {
      const { commitBrief, decisions } = await import("@veloom/context-loom/lite/LoomDecisions");
      const { makeContext } = await import("@veloom/context-loom/lite/LoomUnderstand");
      const { original, currentCard } = await import("@veloom/context-loom/lite/LoomWork");
      add(s, "m2", now + hour);
      const ctx = makeContext(s, m.io, "work", [original(s.db, "m2", "work")!]);
      const result = commitBrief(s, ctx, decisions.parse(next), [currentCard(s.db, card.workId!)!]);
      assert.deepEqual(result.changed, [card.workId]);
      assert.equal(result.notice, undefined);
    } else
      await chat(s, m.io, {
        op: "chat",
        text: "报价确认，更新进度为按原计划推进，采购限额150万",
        workId: card.workId,
      });
    const visible = viewLoom(s.db, true);
    const current = visible.cards.find((c) => c.state === "open")!;
    assert.notEqual(current.id, card.id);
    assert.equal(current.facets.sensitive, "仅采购组可见");
    assert.equal(current.facets.replyDrafts?.[0].bodyText, bodyText);
    assert.equal(current.facets.replyDrafts?.[0].deliveryAvailable, false);
    assert.equal(visible.work[0].note, "按原计划推进");
    assert.equal(
      s.db.prepare("SELECT card_state FROM work_cards WHERE card_id=?").get(card.id)?.card_state,
      "superseded"
    );
    assert.equal(s.db.prepare("SELECT count(*) n FROM work_cards WHERE card_state='open'").get()?.n, 1);
    if (mode !== "chat") assert.ok(activeFacts(s).some((f) => f.narrative === "采购限额150万"));
  });
}

for (const state of ["active", "paused", "removed", "pauseAfter", "clearAfter", "revokeDuring"]) {
  test("口吻参考独立于简报资格，引用仍受撤权与清除约束 " + state, async (t) => {
    const s = seed(t);
    add(s);
    const meta = JSON.stringify({ mail: { account: "me@example.test" } });
    s.db.prepare("update originals set metadata_json=? where original_id='m1'").run(meta);
    s.source({ source_id: "out", category: "sent", collection_state: "active", access_tier: "full" });
    s.ingest({
      source_id: "out",
      original_id: "sent1",
      external_object: "sent1",
      version_stamp: "1",
      locator: "sent1",
      raw_text: "本人历史口吻样本",
      recipient_scope: "lan@example.org",
      origin_class: "owner",
      metadata_json: meta,
      ingest_status: "processed",
      observed_at: now - 1,
      occurred_at: now - 1,
    });
    const setState = (status: string) =>
      s.db.prepare("update sources_cursor set collection_state=? where source_id='out'").run(status);
    if (state === "paused" || state === "removed") setState(state);
    const plan = {
      workOps: [task],
      workDecisions: [{ ...asap, prepare: { when: "now", neededFacets: ["replyDrafts"] } }],
    };
    const reply = {
      card: { title: "报价确认", facets: { replyDrafts: [{ sourceRef: "O1", bodyText: "初稿" }] } },
    };
    const m = model(now, plan, reply);
    const infer = m.io.infer;
    if (state === "revokeDuring")
      m.io.infer = async (request) => {
        if (request.stage === "S3") setState("removed");
        return infer(request);
      };
    await runLoom(s, { ...m.io, digestTime: "10:00" });
    const voice = JSON.parse(m.calls.at(-1)!).context.voice;
    assert.equal(voice.length, Number(state !== "paused" && state !== "removed"));
    const cards = viewLoom(s.db, true).cards;
    assert.ok(cards.every((c) => c.citations.every((r) => r.originalId !== "sent1")));
    if (state === "revokeDuring") {
      assert.ok(!cards.some((c) => c.facets.replyDrafts?.length));
      return;
    }
    if (state === "clearAfter") {
      const backup = s.backup();
      assert.match(JSON.stringify(backup.data.work_cards), /voice/);
      s.restore(backup);
      s.clear("out");
      assert.equal(s.db.prepare("SELECT count(*) n FROM work_cards").get()?.n, 0);
      assert.equal(s.db.prepare("SELECT count(*) n FROM work_items").get()?.n, 1);
      return;
    }
    if (state === "pauseAfter") setState("paused");
    const { publishDigest } = await import("@veloom/context-loom/lite/LoomSchedule");
    assert.equal(publishDigest(s, now + 2 * hour, now + 2 * hour, "10:00"), 1);
  });
}
