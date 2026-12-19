import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { iso, liteOriginalId } from "@veloom/context-loom/core/Contracts";
import { insertTurn, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import { chat } from "@veloom/context-loom/lite/LoomConversation";
import { decisions } from "@veloom/context-loom/lite/LoomDecisions";
import { publishObservations, publishDigest } from "@veloom/context-loom/lite/LoomSchedule";
import { resolveSetting, setting } from "@veloom/context-loom/lite/LoomSettings";
import { delegationSetting, type FileMandate } from "@veloom/context-loom/lite/ActionDelegation";
import { harness, from, to, weekly, verdict, draft, day } from "./fixtures/ActionDelegation.js";

test("standing mail: owner-only registration and independent semantic verification reject draft-only permission", async (t) => {
  const h = await harness(t);
  const action = { op: "delegation", action: "grant", grant: h.grant } as const;
  assert.match(await h.configure(action, weekly, true), /主窗口/);
  assert.match(await h.configure({ ...action, grant: { ...h.grant, to: "other@example.test" } }), /未登记/);
  assert.match(await h.configure({ ...action, grant: { ...h.grant, scope: "财务分析" } }), /未登记/);
  const io: LiteIO = {
    now: h.now,
    owner: "",
    role: "",
    infer: async () => JSON.stringify({ approved: false }),
  };
  const denied = await resolveSetting(io, "只起草，不要发送。", setting.parse(action), async () =>
    assert.fail("should not accept a draft-only request")
  );
  assert.match(denied, /没能确认/);
  assert.equal(h.desktop.delegations.due(h.now), false);
});

test("standing mail: unreviewed weekly text, advisory risk, regular receipt verification, restart, replay fence and expiry", async (t) => {
  const h = await harness(t);
  await h.register();
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run(draft, { ...verdict, risk: "客户可能反对。" }), []);
  const [receipt] = await h.desktop.deliveryList();
  assert.equal(receipt?.status, "accepted", h.reports());
  assert.equal((await h.desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(h.confirmations, 0);
  assert.match(h.reports(), /客户可能反对/);
  await assert.rejects(h.desktop.deliveryReview(receipt.item));
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.deepEqual(await h.run(), []);
  assert.equal(h.events.payloads.length, 1);
  h.advance(7 * day);
  assert.equal(h.desktop.delegations.due(h.now), true);
  await Promise.all([h.run({ ...draft, body: "二期已完成。" }, verdict), h.run(draft, verdict)]);
  assert.equal(h.events.payloads.length, 2);
  assert.notEqual(h.events.payloads[0], h.events.payloads[1]);
  h.advance(3 * day);
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.match(await h.configure({ op: "delegation", action: "list" }, "查询委托"), /没有/);
});

test("同一委托连续两期汇报内容相同时每期仍只发送一次，重启不重放", async (t) => {
  const h = await harness(t);
  await h.register();
  for (const expected of [1, 2]) {
    assert.deepEqual(await h.run(draft, verdict), []);
    assert.equal(h.events.payloads.length, expected, h.reports());
    const [receipt] = await h.desktop.deliveryList();
    assert.equal((await h.desktop.deliveryVerify(receipt.ticket)).status, "verified");
    await h.reopen();
    assert.deepEqual(await h.run(draft, verdict), []);
    assert.equal(h.events.payloads.length, expected);
    h.advance(7 * day);
  }
});

test("standing mail: no payload when account, target, attachments, actual subject scope, or condition differs", async (t) => {
  for (const [proposal, review] of [
    [{ ...draft, from: "other@example.test" }, verdict],
    [{ ...draft, to: "other@example.test" }, verdict],
    [{ ...draft, attachments: ["1"] }, verdict],
    [{ ...draft, cc: [to] }, verdict],
    [
      { ...draft, subject: "内部报价" },
      { ...verdict, withinScope: false },
    ],
    [draft, { ...verdict, conditionMet: false }],
    [draft, { ...verdict, authorized: false }],
  ] as const) {
    const h = await harness(t);
    await h.register();
    assert.deepEqual(await h.run(proposal, review), []);
    assert.equal(h.events.smtpConnections, 0);
    if (review.conditionMet) assert.match(h.reports(), /核对/);
    assert.equal(h.desktop.delegations.due(h.now), false);
  }
});

test("standing mail: pending model judgment retries without silent execution, withdrawal at DATA blocks payload", async (t) => {
  const h = await harness(t);
  await h.register();
  assert.equal((await h.run(draft)).length, 1);
  assert.equal(h.events.smtpConnections, 0);
  h.advance(60000);
  assert.equal(h.desktop.delegations.due(h.now), true);
  let result = "";
  h.events.onData = async () => {
    result = await h.configure({ op: "delegation", action: "revoke" }, "撤销持续委托");
  };
  await h.run(draft, verdict);
  assert.match(result, /已撤销/);
  assert.equal(h.events.payloads.length, 0);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), false);
});

test("standing mail: event-only and combined triggers require current cited original, and pre-submit version checks", async (t) => {
  for (const trigger of ["event", "combined"] as const) {
    const h = await harness(t);
    h.grant.trigger = trigger;
    if (trigger === "event") h.grant.windows = [];
    await h.register();
    if (trigger === "combined") await h.run({ decision: "wait" });
    const original = h.ingest();
    const proposal = { ...draft, evidence: ["O1"] };
    if (trigger === "combined") {
      h.events.onData = async () => {
        h.store.retire(original, h.now);
      };
    }
    assert.deepEqual(await h.run(proposal, verdict), []);
    assert.equal(h.events.smtpConnections, 1, h.reports());
    assert.equal(h.events.payloads.length, trigger === "event" ? 1 : 0);
    assert.deepEqual(await h.run(), []);
  }
});

test("standing mail: changed account authorization, failed owner turn and restore invalidate execution", async (t) => {
  const h = await harness(t);
  await h.register();
  h.db.exec(`UPDATE agent_turns SET execution_json='{"status":"cancelled"}'`);
  assert.equal((await h.run(draft, verdict)).length, 1);
  h.access.auth.revision++;
  assert.equal((await h.run(draft, verdict)).length, 1);
  assert.match(h.reports(), /已失效/);
  assert.ok(!h.reports().includes(to));
  assert.equal(h.published, 1);
  assert.equal(h.events.smtpConnections, 0);
  await h.register();
  await h.desktop.invalidate();
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.deepEqual(await h.run(), []);
  assert.equal(h.events.payloads.length, 0);
});

test("只修改事件额度时持续委托照常履行，变更规则后失效并保留一次无私密内容的通知", async (t) => {
  const h = await harness(t);
  await h.register();
  const previous = structuredClone(h.access.auth);
  h.access.auth.revision++;
  h.access.auth.selection.automation!.eventBatchLimit = 48;
  h.desktop.reconfigure(h.store, previous, h.access.auth);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run(draft, verdict), []);
  assert.equal(h.events.payloads.length, 1);
  assert.equal(h.reports(), "");
  const before = structuredClone(h.access.auth);
  h.access.auth.revision++;
  h.access.auth.selection.rules += "内部信息受限";
  h.access.auth.selection.automation!.eventBatchLimit = 8;
  h.desktop.reconfigure(h.store, before, h.access.auth);
  h.advance(7 * day);
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.equal(
    publishObservations(h.store, { now: h.now, owner: "", role: "", infer: async () => assert.fail() }),
    1
  );
  assert.match(h.reports(), /失效/);
  assert.ok(!h.reports().includes(to));
  assert.equal(h.events.payloads.length, 1);
});

test("持续委托静默时，越界不执行且只请求一次新授权", async (t) => {
  const h = await harness(t);
  h.grant.quiet = true;
  await h.register();
  await h.run({ ...draft, to: "new@example.test" });
  assert.equal(h.events.smtpConnections, 0);
  assert.match(h.reports(), /另行授权/);
  await h.run(draft, verdict);
  assert.equal(h.events.smtpConnections, 0);
  assert.equal(h.published, 1);
});

async function workspace(t: import("node:test").TestContext, initial = "项目阶段：一期\n保留手动备注。") {
  const h = await harness(t);
  const project = { id: "project", name: "采购", path: join(h.root, "project") };
  mkdirSync(project.path);
  const path = join(project.path, "进展.md");
  writeFileSync(path, initial);
  const binding = await projectBinding(project);
  h.access.auth.bindings.push(binding);
  h.access.auth.selection.projectIds = [project.id];
  h.access.options.projects.push(project);
  h.store.source({
    source_id: binding.source,
    category: binding.category,
    access_tier: "full",
    collection_state: "active",
    last_synced_at: h.now,
    cursor_token: JSON.stringify({ fingerprint: binding.fingerprint, at: h.now }),
  });
  for await (const page of readProject(
    binding,
    project,
    iso(Date.now() + 1000),
    new AbortController().signal
  )) {
    for (const o of page.items)
      h.store.ingest({
        original_id: liteOriginalId(binding, o.object, o.version),
        source_id: binding.source,
        external_object: o.object,
        version_stamp: o.version,
        origin_class: "direct",
        title: o.title,
        locator: o.locator,
        raw_text: o.text,
        metadata_json: JSON.stringify({ stamp: o.stamp }),
        ingest_status: "processed",
        observed_at: h.now,
        occurred_at: Date.parse(o.when),
      });
  }
  const grant: FileMandate = {
    operation: "replace_file_text",
    project: project.name,
    path: "进展.md",
    condition: "每周五",
    scope: "项目阶段",
    startsAt: h.grant.startsAt,
    expiresAt: h.grant.expiresAt,
    trigger: "time",
    windows: h.grant.windows,
  };
  const text = "本月每周五自动更新采购项目里的进展.md，仅修改项目阶段。";
  assert.match(await h.configure({ op: "delegation", action: "grant", grant }, text), /已登记/);
  const proposal = {
    decision: "replace",
    project: grant.project,
    path: grant.path,
    before: "项目阶段：一期",
    after: "项目阶段：二期",
    evidence: ["O1"],
  };
  return { h, path, proposal };
}
test("standing workspace: update only the named current file, preserve unrelated text and verify the published bytes", async (t) => {
  const { h, path, proposal } = await workspace(t);
  assert.deepEqual(await h.run(proposal, verdict), []);
  const [receipt] = await h.desktop.deliveryList();
  assert.equal(receipt?.status, "verified", h.reports());
  assert.equal(readFileSync(path, "utf8"), "项目阶段：二期\n保留手动备注。");
  assert.equal(h.confirmations, 0);
  assert.equal(h.events.smtpConnections, 0);
});

test("standing mail: standalone owner chat reaches registration only through verified setting", async (t) => {
  const h = await harness(t);
  const userId = "request:" + randomUUID(),
    replyId = randomUUID();
  insertTurn(h.db, userId, "work", "user", weekly, h.now, []);
  const status = h.db.prepare("UPDATE agent_turns SET execution_json=? WHERE turn_id=?");
  status.run(JSON.stringify({ status: "running" }), userId);
  const request = { op: "delegation", action: "grant", grant: h.grant };
  const io: LiteIO = {
    now: h.now,
    owner: "",
    role: "",
    infer: async (r) => {
      assert.equal(JSON.parse(r.input).context.text, weekly);
      return JSON.stringify({ approved: true });
    },
  };
  await chat(
    h.store,
    io,
    { op: "chat", text: weekly, domain: "work" },
    false,
    async (action) =>
      h.desktop.delegations.configure(
        delegationSetting.parse(action),
        "work",
        weekly,
        false,
        undefined,
        userId
      ),
    {
      auth: h.access.auth,
      userId,
      replyId,
      finish: (id) => {
        status.run(JSON.stringify({ status: "completed", replyId: id }), userId);
      },
      execute: async (ctx) => {
        assert.equal(ctx.standalone, true);
        return { outcome: decisions.parse({ setting: request }) };
      },
    }
  );
  assert.match(
    String(h.db.prepare("SELECT content_md FROM agent_turns WHERE turn_id=?").get(replyId)?.content_md),
    /已登记/
  );
  assert.deepEqual(await h.run(draft, verdict), []);
  assert.equal(h.events.payloads.length, 1);
});

test("standing mail: pending events survive restart and a wait on the first cannot swallow the second", async (t) => {
  const h = await harness(t);
  h.grant.trigger = "event";
  h.grant.windows = [];
  await h.register();
  h.ingest();
  h.events.inbox.push(h.events.inbox[0]);
  h.ingest(2);
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ decision: "wait" }), []);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ ...draft, evidence: ["O1"] }, verdict), []);
  assert.equal(h.events.payloads.length, 1);
  assert.equal(h.desktop.delegations.due(h.now), false);
});

test("standing mail: delivery proceeds during quiet hours, digest mode and explicit silence; advisories respect the chosen channel", async (t) => {
  for (const mode of ["quiet", "digest", "silent"]) {
    const h = await harness(t);
    if (mode === "quiet") h.deliveryOptions.quiet = true;
    if (mode === "digest") h.deliveryOptions.digestTime = "09:00";
    if (mode === "silent") h.grant.quiet = true;
    await h.register();
    assert.deepEqual(await h.run(draft, { ...verdict, risk: "等待客户反馈有风险。" }), []);
    assert.equal(h.published, 0);
    assert.equal(h.reports(), "");
    assert.equal(h.events.payloads.length, 1);
    h.advance(day);
    if (mode === "digest") publishDigest(h.store, h.now, h.now, "09:00");
    else publishObservations(h.store, { now: h.now, owner: "", role: "", infer: async () => assert.fail() });
    if (mode === "silent") assert.equal(h.reports(), "");
    else assert.match(h.reports(), /风险/);
  }
});

test("持续委托可按需翻页并读长文末尾，独立复核看到同一引文，回环只送达一次", async (t) => {
  const h = await harness(t);
  await h.register();
  const original = h.ingest();
  h.db
    .prepare("UPDATE originals SET title=?,raw_text=? WHERE original_id=?")
    .run("本期进展", "甲".repeat(4500) + "完成交付核验", original);
  for (let i = 2; i <= 50; i++) h.ingest(i);
  type Snapshot = {
    directory: { id: string; title: string }[];
    hasMore: boolean;
    extra?: { id: string; text: string; offset: number }[];
    readingNote?: string;
  };
  const calls: Snapshot[] = [];
  const observe = (decision: unknown) => (ctx: Snapshot) => {
    calls.push(ctx);
    return decision;
  };
  const issues = await h.run(
    observe({ nextPage: true }),
    observe({ readMore: [{ id: "D26", offset: 4500 }], readingNote: "需查本期交付" }),
    observe({ ...draft, body: "本期完成交付核验。", evidence: ["O25"] }),
    observe(verdict)
  );
  assert.deepEqual(issues, []);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].hasMore, true);
  assert.equal(calls[1].directory[1].title, "本期进展");
  assert.equal(calls[1].hasMore, false);
  for (const ctx of calls.slice(2)) {
    assert.equal(ctx.extra?.[0].id, "O25");
    assert.equal(ctx.extra?.[0].text, "完成交付核验");
    assert.equal(ctx.extra?.[0].offset, 4500);
  }
  assert.equal(calls[2].readingNote, "需查本期交付");
  assert.equal(calls[3].readingNote, undefined);
  assert.equal(h.events.payloads.length, 1, h.reports());
  await h.reopen();
  await h.run(draft, verdict);
  assert.equal(h.events.payloads.length, 1);
});

test("持续委托补读不接受猜测的目录编号，撤权、过期或旧依据失效后停止", async (t) => {
  for (const reason of ["unknown", "expired", "retired", "revoked"]) {
    const h = await harness(t);
    await h.register();
    const original = h.ingest();
    for (let i = 2; i <= 25; i++) h.ingest(i);
    let second = false;
    const issues = await h.run(
      async () => {
        if (reason === "expired") h.advance(3600000);
        if (reason === "revoked") await h.configure({ op: "delegation", action: "revoke" }, "撤销委托");
        if (reason === "retired") h.store.retire(original, h.now);
        return { readMore: [{ id: reason === "unknown" ? "D2" : "D1", offset: 0 }] };
      },
      () => {
        second = true;
        return draft;
      },
      verdict
    );
    assert.equal(issues.length, 1, reason);
    assert.equal(second, false, reason);
    assert.equal(h.events.smtpConnections, 0, reason);
  }
});

test("独立复核可自行补读，提交前补读原件失效时不得外发", async (t) => {
  const h = await harness(t);
  await h.register();
  const older = h.ingest();
  h.db
    .prepare("UPDATE originals SET raw_text=? WHERE original_id=?")
    .run("甲".repeat(4500) + "最终核对", older);
  for (let i = 2; i <= 25; i++) h.ingest(i);
  h.events.onData = async () => {
    h.store.retire(older, h.now);
  };
  let verified = false;
  const issues = await h.run(
    { readMore: [{ id: "D1", offset: 0 }] },
    { ...draft, evidence: ["O25"] },
    { readMore: [{ id: "O25", offset: 4500 }] },
    (ctx: { extra: { text: string }[] }) => {
      verified = ctx.extra[0].text === "最终核对";
      return verdict;
    }
  );
  assert.equal(verified, true);
  assert.deepEqual(issues, []);
  assert.equal(h.events.smtpConnections, 1, h.reports());
  assert.equal(h.events.payloads.length, 0);
});

type CoverageContext = {
  coverage?: { account: string; senders: string[]; from: string; through: string; gaps: string[] };
  evidence: { text: string; id: string }[];
  actual?: unknown;
};
for (const phase of ["server", "afterDraft", "afterReview", "beforeData", "reopen", "noChange"])
  test("持续委托在" + phase + "核对客户最新来信，变化必须交回模型", async (t) => {
    const h = await harness(t);
    h.grant.trigger = "combined";
    h.grant.condition = "每周五收到进展且客户未取消时";
    const registered = await h.configure(
      { op: "delegation", action: "grant", grant: h.grant },
      weekly.replace("每周五", h.grant.condition)
    );
    assert.match(registered, /已登记/);
    h.advance(10000);
    h.ingest();
    const cancel = () =>
      h.events.inbox.push(
        [
          "Message-ID: <stop@example.test>",
          "Subject: 改期",
          "From: " + to,
          "To: " + from,
          "Date: " + new Date(h.now).toUTCString(),
          "Content-Type: text/plain; charset=utf-8",
          "",
          "本期暂停发送",
        ].join("\r\n")
      );
    if (phase === "server" || phase === "reopen") cancel();
    if (phase === "reopen") await h.reopen();
    if (phase === "beforeData")
      h.events.onData = async () => {
        cancel();
      };
    const snapshots: CoverageContext[] = [];
    const decide = (ctx: CoverageContext) => {
      snapshots.push(ctx);
      if (ctx.evidence.some((o) => o.text.includes("暂停发送")))
        return { decision: "wait", reason: "condition" };
      if (ctx.actual) {
        if (phase === "afterReview") cancel();
        return verdict;
      }
      if (phase === "afterDraft") cancel();
      return { ...draft, evidence: [ctx.evidence.find((o) => o.text === "进展原件")!.id] };
    };
    assert.deepEqual(await h.run(decide, decide, decide, decide), []);
    assert.ok(snapshots.length);
    assert.ok(
      snapshots.every(
        (s) =>
          s.coverage?.account === from &&
          s.coverage.senders.join() === to &&
          !s.coverage.gaps.length &&
          Date.parse(s.coverage.through) === h.now
      )
    );
    assert.equal(
      snapshots.some((s) => s.evidence.some((o) => o.text.includes("暂停发送"))),
      phase !== "noChange"
    );
    assert.equal(h.events.payloads.length, phase === "noChange" ? 1 : 0);
    if (phase === "beforeData") assert.equal(h.events.smtpConnections, 1);
    await h.reopen();
    await h.run(decide, decide);
    assert.equal(h.events.payloads.length, phase === "noChange" ? 1 : 0);
  });

test("定时发送也要核实客户条件，无法读取时保留进度；明确无来信条件时无需扫描", async (t) => {
  for (const unconditional of [true, false]) {
    const h = await harness(t);
    if (unconditional) h.grant.checkSenders = [];
    await h.register();
    h.advance(10000);
    h.events.inbox.push(
      [
        "Message-ID: <bad@example.test>",
        "Subject: 状态",
        "From: " + to,
        "To: " + from,
        "Date: " + new Date(h.now).toUTCString(),
        "",
        "正文",
      ].join("\r\n")
    );
    h.events.wrongUid = true;
    const result = await h.run(draft, verdict);
    assert.equal(h.events.payloads.length, Number(unconditional));
    assert.equal(result.length, Number(!unconditional));
    assert.equal(
      h.events.imap.some((c) => c.includes("UID SEARCH SINCE")),
      !unconditional
    );
    if (!unconditional) {
      h.advance(60000);
      h.events.wrongUid = false;
      assert.deepEqual(await h.run({ decision: "wait", reason: "evidence" }), []);
      assert.equal(h.events.payloads.length, 0);
    }
  }
});

test("错过时段、模型中断、条件未满足和证据不足均可追溯，过期不补发，静默不通知", async (t) => {
  for (const [mode, label] of [
    ["offline", "错过"],
    ["down", "核验中断"],
    ["condition", "条件未成立"],
    ["evidence", "证据未齐"],
  ] as const) {
    const h = await harness(t);
    h.grant.quiet = true;
    await h.register();
    if (mode === "down") assert.equal((await h.run()).length, 1);
    else if (mode !== "offline")
      assert.deepEqual(
        await h.run({ decision: "wait", reason: mode, nextCheckAt: iso(h.now + 61 * 60000) }),
        []
      );
    h.advance(11 * day);
    await h.reopen();
    assert.equal(h.desktop.delegations.due(h.now), false);
    assert.deepEqual(await h.run(draft, verdict), []);
    const report = await h.configure({ op: "delegation", action: "list" }, "查看持续委托");
    assert.ok(report.includes(label), report);
    assert.ok(!report.includes(to));
    assert.equal(h.reports(), "");
    assert.equal(h.events.payloads.length, 0);
  }
});
test("未处理的无关资料不阻塞，前期引用不能充当下一期的新触发", async (t) => {
  const h = await harness(t);
  h.grant.trigger = "combined";
  await h.register();
  h.ingest(1);
  const pending = h.ingest(2);
  h.db
    .prepare("UPDATE originals SET ingest_status='pending',raw_text='团建' WHERE original_id=?")
    .run(pending);
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ ...draft, evidence: ["O2"] }, verdict), []);
  assert.equal(h.events.payloads.length, 1);
  h.advance(7 * day);
  assert.deepEqual(await h.run({ ...draft, evidence: ["O2"] }, verdict), []);
  assert.equal(h.events.payloads.length, 1);
});
test("不补发离线错过的窗口，由模型判断一次合并提示，重启后不重复", async (t) => {
  const h = await harness(t);
  await h.register();
  h.advance(3600001);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ notice: "本期离线错过执行窗口。" }), []);
  assert.match(h.reports(), /本期离线/);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.equal(h.events.payloads.length, 0);
});
test("只有本人明确允许沿用依据时，组合委托才能跨期引用相同批准", async (t) => {
  const h = await harness(t);
  h.grant.trigger = "combined";
  h.grant.standingEvidence = "本月批准一直沿用";
  const request = { op: "delegation", action: "grant", grant: h.grant } as const;
  assert.match(await h.configure(request), /未登记/);
  assert.match(await h.configure(request, weekly + h.grant.standingEvidence), /已登记/);
  h.ingest();
  const proposal = { ...draft, evidence: ["O1"] };
  assert.deepEqual(await h.run(proposal, verdict), []);
  h.advance(day * 7);
  assert.deepEqual(await h.run(proposal, verdict), []);
  assert.equal(h.events.payloads.length, 2);
});

test("定向核对的来信即使在常规第一页之外，也要交给两轮模型", async (t) => {
  const h = await harness(t);
  await h.register();
  h.advance(60000);
  h.events.inbox.push(
    [
      "Message-ID: <info@example.test>",
      "Subject: 确认进度",
      "From: " + to,
      "To: " + from,
      "Date: " + new Date(h.now).toUTCString(),
      "Content-Type: text/plain; charset=utf-8",
      "",
      "按原计划发送",
    ].join("\r\n")
  );
  assert.deepEqual(
    await h.run({ decision: "wait", reason: "evidence", nextCheckAt: iso(h.now + 60000) }),
    []
  );
  h.advance(60000);
  for (let i = 3; i <= 36; i++) h.ingest(i);
  const seen: CoverageContext[] = [];
  const decide = (ctx: CoverageContext) => {
    seen.push(ctx);
    return ctx.actual ? verdict : draft;
  };
  assert.deepEqual(await h.run(decide, decide), []);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((r) => r.evidence.some((o) => o.text.includes("按原计划发送"))));
  assert.equal(h.events.payloads.length, 1);
});

test("委托缺失时段的提醒判断中断会退避，恢复不补发", async (t) => {
  const h = await harness(t);
  await h.register();
  h.advance(3600001);
  assert.equal((await h.run()).length, 1);
  assert.equal(h.desktop.delegations.due(h.now), false);
  await h.reopen();
  h.advance(30 * 60000);
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ notice: null }), []);
  assert.equal(h.desktop.delegations.due(h.now), false);
  assert.equal(h.events.payloads.length, 0);
  assert.match(await h.configure({ op: "delegation", action: "list" }, "查询持续委托"), /错过/);
});

test("服务已收正文但回执中断时，记录未知，重启与再次轮询均不补发", async (t) => {
  const h = await harness(t);
  await h.register();
  h.events.response = "";
  await h.run(draft, verdict);
  assert.equal(h.events.payloads.length, 1);
  assert.equal((await h.desktop.deliveryList())[0].status, "unknown");
  await h.reopen();
  await h.run(draft, verdict);
  assert.equal(h.events.payloads.length, 1);
  assert.match(await h.configure({ op: "delegation", action: "list" }, "查询持续委托"), /执行结果未知/);
});
test("纯事件委托判断中断，到期保留已开始的核验结果", async (t) => {
  const h = await harness(t);
  h.grant.trigger = "event";
  h.grant.windows = [];
  await h.register();
  h.ingest();
  assert.equal((await h.run()).length, 1);
  h.advance(11 * day);
  await h.reopen();
  assert.match(await h.configure({ op: "delegation", action: "list" }, "查询持续委托"), /核验中断/);
  assert.equal(h.events.payloads.length, 0);
});

for (const edited of [false, true])
  test("持续文件委托重开后直接执行下一期，用户手动编辑 " + edited, async (t) => {
    const { h, path, proposal } = await workspace(t);
    assert.deepEqual(await h.run(proposal, verdict), []);
    const active = () =>
      h.db
        .prepare("SELECT raw_text FROM originals WHERE active=1 AND external_object='进展.md'")
        .all()
        .map((r) => r.raw_text);
    assert.deepEqual(active(), ["项目阶段：二期\n保留手动备注。"]);
    await h.reopen();
    h.advance(7 * day);
    const extra = edited ? "\n本人期间追加内容" : "";
    if (edited) writeFileSync(path, readFileSync(path, "utf8") + extra);
    const seen: string[] = [];
    const judge = (ctx: { file: { text: string }; actual?: unknown }) => {
      seen.push(ctx.file.text);
      return ctx.actual ? verdict : { ...proposal, before: proposal.after, after: "项目阶段：三期" };
    };
    assert.deepEqual(await h.run(judge, judge), []);
    assert.deepEqual(seen, Array(2).fill("项目阶段：二期\n保留手动备注。" + extra));
    const result = "项目阶段：三期\n保留手动备注。" + extra;
    assert.equal(readFileSync(path, "utf8"), result);
    assert.deepEqual(active(), [result]);
    assert.deepEqual(
      (await h.desktop.deliveryList()).map((r) => r.status),
      ["verified", "verified"]
    );
    assert.equal(h.confirmations, 0);
  });

test("指定长文件起草与独立核验均可按需定位文末，保留预览截点处的完整字符", async (t) => {
  const lead = "甲".repeat(23999) + "🐾" + "乙".repeat(27000);
  const tail = "项目阶段：一期";
  const { h, path, proposal } = await workspace(t, lead + tail);
  type Context = {
    file: { offset: number; length: number; next?: number; text: string };
    actual?: unknown;
    readingNote?: string;
  };
  const seen: Context[] = [];
  const judge = (ctx: Context) => {
    seen.push(ctx);
    const { file } = ctx;
    if (!file.offset)
      return { fileOffset: file.length - tail.length, readingNote: ctx.actual ? "复核" : "起草" };
    return ctx.actual ? verdict : proposal;
  };
  assert.deepEqual(await h.run(judge, judge, judge, judge), []);
  assert.deepEqual(
    seen.map((s) => s.file.offset),
    [0, lead.length, 0, lead.length]
  );
  assert.deepEqual(
    seen.map((s) => s.readingNote),
    [undefined, "起草", undefined, "复核"]
  );
  assert.equal(seen[0].file.next, 23999);
  assert.equal(seen[0].file.text, "甲".repeat(23999));
  assert.equal(seen[1].file.text, tail);
  assert.equal(seen[3].file.text, tail);
  assert.equal(readFileSync(path, "utf8"), lead + proposal.after);
});

test("补读长文件前磁盘版本改变时保留本人修改，不提交旧方案", async (t) => {
  const lead = "a".repeat(30000);
  const { h, path, proposal } = await workspace(t, lead + "项目阶段：一期");
  const changed = lead + "本人手动更新";
  const issues = await h.run(
    () => {
      writeFileSync(path, changed);
      return { fileOffset: 30000 };
    },
    proposal,
    verdict
  );
  assert.equal(issues.length, 1);
  assert.equal(readFileSync(path, "utf8"), changed);
  assert.equal((await h.desktop.deliveryList()).length, 0);
});
