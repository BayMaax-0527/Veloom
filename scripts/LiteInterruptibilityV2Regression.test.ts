import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LoomLiteDb, type LiteOriginal } from "@veloom/context-loom/lite/LoomLiteDb";
import { actOnCard, chat, learnPreference, stopPreference } from "@veloom/context-loom/lite/LoomConversation";
import {
  activeBusyMeetingDeferUntil,
  nextDigestAnchorMs,
  nextMorningReleaseMs,
  nextQuietEndMs,
  shouldSuppressProactiveBanner,
  type SettlingSteps,
} from "@veloom/context-loom/lite/LoomInterruptibility";
import {
  normalizeFilePreferenceTarget,
  parsePreferenceMeta,
  sanitizePreferenceMetaForBackup,
  shouldDowngradeToDigest,
} from "@veloom/context-loom/lite/LoomPreference";
import { buildProjectOverview } from "@veloom/context-loom/lite/LoomProjectOverview";
import { nextWake, reserveBanner } from "@veloom/context-loom/lite/LoomSchedule";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom, visibleWork, type PublicEvidenceViewItem } from "@veloom/context-loom/lite/LoomView";
import { getWork, steps } from "@veloom/context-loom/lite/LoomWork";
import { calendarBinding, readCalendar } from "../apps/desktop/src/CoreCalendar.js";
import { watchTargets } from "../apps/desktop/src/LiteWatch.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function localTime(year: number, month1: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month1 - 1, day, hour, minute, 0, 0).getTime();
}

function makeModel(now: number, owner: string, ...responses: unknown[]) {
  const calls: Array<{ stage: string; system: string; input: string }> = [];
  const io: LiteIO = {
    now,
    owner,
    role: "研发负责人",
    infer: async (req) => {
      calls.push({ stage: req.stage, system: req.system, input: req.input });
      assert.ok(responses.length > 0, `Unexpected LLM call #${calls.length} at stage=${req.stage}`);
      return JSON.stringify(responses.shift());
    },
  };
  return { io, calls };
}

function createStore(t: TestContext) {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  const syncAt = localTime(2026, 12, 15, 8, 0);
  s.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: syncAt,
  });
  s.source({
    source_id: "cli:feishu",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: syncAt,
  });
  return s;
}

function ingestMsg(
  s: LoomLiteDb,
  id: string,
  at: number,
  rawText: string,
  overrides: Partial<LiteOriginal> = {}
) {
  return s.ingest({
    original_id: id,
    source_id: "mail:work",
    external_object: id,
    version_stamp: "1",
    origin_class: "direct",
    channel_kind: "human",
    actor_id: "peer@corp.example",
    actor_name: "协作同事",
    thread_key: `th-${id}`,
    title: id,
    locator: `loc://${id}`,
    raw_text: rawText,
    occurred_at: at,
    observed_at: at,
    ...overrides,
  });
}

const notifyNowDecision = (reason: string, workIndex = 0) => ({
  workIndex,
  notify: { when: "now" as const, reason },
  prepare: { when: "never" as const },
});

const todoOp = (
  title: string,
  topicKey: string,
  quote: string,
  extra: Record<string, unknown> = {},
  originalId = "O1"
) => ({
  itemKind: "owner_todo" as const,
  progressState: "open" as const,
  title,
  topicKey,
  citations: [{ originalId, quote }],
  ...extra,
});

test("P3-01: Attribution gate filters info_only, unbacked owner_commitment, and unmentioned group direct_request while preserving phase-safe twin dedup", async (t) => {
  const t0 = localTime(2026, 12, 15, 9, 30);
  const s = createStore(t);

  // 1) info_only keeps memoryOps and skips owner_todo
  ingestMsg(s, "g-info", t0, "同步一下：下周三灰度网关升级为 v2.4。", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    thread_key: "grp-arch",
  });
  await runLoom(
    s,
    makeModel(t0, "张经理", {
      memoryOps: [
        {
          factKind: "event",
          basisKind: "evidence",
          topicKey: "网关升级",
          narrative: "下周三灰度网关升级为 v2.4",
          citations: [{ originalId: "O1", quote: "灰度网关升级为 v2.4" }],
        },
      ],
      workOps: [todoOp("查看网关升级通知", "网关升级", "灰度网关升级为 v2.4", { attribution: "info_only" })],
      workDecisions: [notifyNowDecision("网关升级")],
    }).io
  );
  assert.equal(
    Number(s.db.prepare("SELECT count(*) n FROM narrative_facts WHERE recorded_until IS NULL").get()?.n),
    1
  );
  assert.equal(Number(s.db.prepare("SELECT count(*) n FROM work_items").get()?.n), 0);

  // 2) owner_commitment without owner original/fact & unmentioned group direct_request are rejected
  ingestMsg(s, "g-unmentioned", t0 + MINUTE, "测试集群磁盘快满了，有空帮忙清理一下日志。", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    thread_key: "grp-ops",
  });
  await runLoom(
    s,
    makeModel(t0 + MINUTE, "张经理", {
      workOps: [
        todoOp("清理测试集群日志", "测试集群", "清理一下日志", { attribution: "owner_commitment" }),
        todoOp("响应群内清理请求", "测试集群", "清理一下日志", { attribution: "direct_request" }),
      ],
    }).io
  );
  assert.equal(Number(s.db.prepare("SELECT count(*) n FROM work_items").get()?.n), 0);

  // 3) Phase-safe twin-work dedup: merges cross-channel nudge for 一期, NEVER merges 一期 with 二期
  ingestMsg(s, "d-p1-mail", t0 + 2 * MINUTE, "请张经理今天审阅一期采购合同审批。", {
    actor_id: "legal@corp.example",
    title: "一期采购合同审批",
  });
  await runLoom(
    s,
    makeModel(t0 + 2 * MINUTE, "张经理", {
      workOps: [
        todoOp("一期采购合同审批", "采购合同", "审阅一期采购合同审批", { attribution: "direct_request" }),
      ],
      workDecisions: [notifyNowDecision("请审阅一期合同")],
    }).io
  );
  assert.equal(visibleWork(s.db, true, t0 + 2 * MINUTE).length, 1);

  ingestMsg(s, "d-p1-im", t0 + 3 * MINUTE, "@张经理 一期采购合同审批麻烦尽快确认。", {
    source_id: "cli:feishu",
    actor_id: "legal@corp.example",
    title: "催办一期合同",
  });
  ingestMsg(s, "d-p2-mail", t0 + 3 * MINUTE, "另外请审阅二期采购合同审批。", {
    actor_id: "legal@corp.example",
    title: "二期采购合同审批",
  });
  await runLoom(
    s,
    makeModel(t0 + 3 * MINUTE, "张经理", {
      workOps: [
        todoOp(
          "一期采购合同审批",
          "采购合同",
          "一期采购合同审批",
          { progressNote: "飞书再次催办一期" },
          "O1"
        ),
        todoOp("二期采购合同审批", "采购合同", "二期采购合同审批", { progressNote: "二期独立立项" }, "O2"),
      ],
    }).io
  );
  const works = visibleWork(s.db, true, t0 + 3 * MINUTE);
  assert.equal(works.length, 2);
  assert.equal(works.find((w) => w.title.includes("一期"))?.revision, 2);
  assert.equal(works.find((w) => w.title.includes("二期"))?.revision, 1);
});

test("P3-02: 20-30m adaptive group settling window prevents 90s fast_wake storm, avoids 0ms LiteWatch deadlock, promotes on @direct, and skips LLM when quiet", async (t) => {
  const t0 = localTime(2026, 12, 15, 10, 0);
  const s = createStore(t);

  // Single unassigned post -> 30m settling window
  ingestMsg(s, "grp-single-1", t0, "今晚灰度前还需要有人核对一下回滚脚本。", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    actor_id: "dev-1",
    thread_key: "thread-release",
  });
  const mSingle = makeModel(t0, "张经理", {
    workOps: [
      todoOp("核对灰度回滚脚本", "灰度发版", "核对一下回滚脚本", { attribution: "role_or_project_mandate" }),
    ],
    workDecisions: [
      {
        workIndex: 0,
        notify: { when: "now", reason: "群内待核对回滚脚本" },
        prepare: { when: "now", neededFacets: ["advice"] },
      },
    ],
  });
  assert.equal((await runLoom(s, mSingle.io)).published, 0);
  assert.equal(mSingle.calls.length, 1);

  const rawWork1 = s.db.prepare("SELECT * FROM work_items").get() as unknown as Parameters<typeof steps>[0];
  const st1 = steps(rawWork1) as SettlingSteps;
  assert.equal(st1.settling?.until, t0 + 30 * MINUTE);
  assert.equal(st1.checkAt, t0 + 30 * MINUTE);
  assert.equal(st1.notifyAt, t0 + 30 * MINUTE);
  assert.equal(st1.prepareAt, t0 + 30 * MINUTE);
  assert.equal(st1.watch, undefined);
  assert.equal(st1.condition, undefined);

  assert.equal(visibleWork(s.db, true, t0 + 10 * MINUTE).length, 0);
  assert.equal(
    buildProjectOverview(s.db, {
      domain: "work",
      external: false,
      now: t0 + 10 * MINUTE,
      isVisible: () => true,
    }).activeWorks.length,
    0
  );
  assert.ok(watchTargets(s, t0 + 30 * MINUTE + 250).has("cli:feishu"));

  // Quiet expiry -> 0 review LLM calls, runs ONLY prepareWork + publish
  const mExpireQuiet = makeModel(t0 + 30 * MINUTE + 250, "张经理", {
    card: { title: "核对灰度回滚脚本", facets: { advice: { summary: "群内无人认领，建议确认回滚脚本。" } } },
  });
  assert.equal((await runLoom(s, mExpireQuiet.io)).published, 1);
  assert.equal(mExpireQuiet.calls.length, 1);
  assert.equal(visibleWork(s.db, true, t0 + 31 * MINUTE).length, 1);

  // Multi-speaker thread -> 20m settling + zero fast_wake + @direct immediate promotion
  const t1 = t0 + 2 * HOUR;
  ingestMsg(s, "grp-m-a", t1 - 2 * MINUTE, "导出报表偶发超时，谁帮忙看一下？", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    actor_id: "pm-1",
    thread_key: "thread-bug",
    ingest_status: "processed",
  });
  ingestMsg(s, "grp-m-b", t1, "我复现了，大数据量超过 5 万行时出现。", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    actor_id: "qa-1",
    thread_key: "thread-bug",
  });
  await runLoom(
    s,
    makeModel(t1, "张经理", {
      workOps: [
        todoOp("排查导出报表超时", "报表超时", "超过 5 万行时出现", {
          attribution: "deadline_or_impact_risk",
        }),
      ],
      workDecisions: [notifyNowDecision("报表导出超时待排查")],
    }).io
  );
  const bugWork = s.db
    .prepare("SELECT * FROM work_items WHERE topic_key='报表超时'")
    .get() as unknown as Parameters<typeof steps>[0];
  assert.equal((steps(bugWork) as SettlingSteps).settling?.until, t1 + 20 * MINUTE);

  ingestMsg(s, "grp-m-c", t1 + 4 * MINUTE, "我正在查 SQL 索引。", {
    source_id: "cli:feishu",
    origin_class: "group_or_cc",
    actor_id: "dev-2",
    thread_key: "thread-bug",
  });
  assert.equal(
    (
      s.db.prepare("SELECT fast_wake FROM originals WHERE original_id='grp-m-c'").get() as {
        fast_wake: number;
      }
    ).fast_wake,
    0
  );
  s.db.prepare("UPDATE originals SET ingest_status='processed' WHERE original_id='grp-m-c'").run();

  ingestMsg(s, "grp-at", t1 + 6 * MINUTE, "@张经理 需要你拍板是否临时限流导出接口。", {
    source_id: "cli:feishu",
    origin_class: "direct",
    actor_id: "pm-1",
    thread_key: "thread-bug",
  });
  const rDirect = await runLoom(
    s,
    makeModel(t1 + 6 * MINUTE, "张经理", {
      workOps: [
        todoOp("拍板导出接口临时限流", "报表超时", "拍板是否临时限流导出接口", { existingWorkId: "W1" }),
      ],
      workDecisions: [notifyNowDecision("@点名请求拍板限流")],
    }).io
  );
  assert.equal(rDirect.published, 1);
  assert.equal((steps(getWork(s.db, bugWork.work_id)!) as SettlingSteps).settling, undefined);
});

test("P3-03: Hypothesis originally with verifyAt extends at most 1x +14d on unknown and retires on 2nd unknown without touching un-timed hypotheses", async (t) => {
  const t0 = localTime(2026, 12, 15, 9, 0);
  const s = createStore(t);
  ingestMsg(s, "h-orig", t0, "芯片批次可能顺延两周，周五确认；另有长期观察无明确核验日。");
  const firstVerify = t0 + 2 * DAY;

  await runLoom(
    s,
    makeModel(t0, "张经理", {
      memoryOps: [
        {
          factKind: "hypothesis",
          basisKind: "inferred",
          topicKey: "芯片交期",
          narrative: "芯片批次可能顺延两周",
          verifyAt: new Date(firstVerify).toISOString(),
          citations: [{ originalId: "O1", quote: "芯片批次可能顺延两周" }],
        },
        {
          factKind: "hypothesis",
          basisKind: "inferred",
          topicKey: "长期趋势",
          narrative: "明年外包单价可能波动",
          citations: [{ originalId: "O1", quote: "长期观察无明确核验日" }],
        },
      ],
    }).io
  );
  assert.equal(
    (
      s.db.prepare("SELECT review_at FROM narrative_facts WHERE topic_key='长期趋势'").get() as {
        review_at: null;
      }
    ).review_at,
    null
  );
  assert.equal(nextWake(s.db), firstVerify);

  const unknownOp = {
    previousFactId: "F1",
    factKind: "hypothesis",
    basisKind: "inferred",
    topicKey: "芯片交期",
    narrative: "芯片批次可能顺延两周",
    outcome: "unknown",
    citations: [{ originalId: "O1", quote: "芯片批次可能顺延两周" }],
  };
  await runLoom(s, makeModel(firstVerify, "张经理", { memoryOps: [unknownOp] }).io);
  const secondVerify = firstVerify + 14 * DAY;
  assert.equal(nextWake(s.db), secondVerify);

  await runLoom(s, makeModel(secondVerify, "张经理", { memoryOps: [unknownOp] }).io);
  assert.equal(
    Number(
      s.db
        .prepare(
          "SELECT count(*) n FROM narrative_facts WHERE topic_key='芯片交期' AND recorded_until IS NULL"
        )
        .get()?.n
    ),
    0
  );
  assert.equal(nextWake(s.db), Infinity);
});

test("P3-04: QuietEnd direct jump, 2+2 tiered slots, digest anchors, busy meeting deferral, CoreCalendar free flag & self-discovery banner suppression", async (t) => {
  const night = localTime(2026, 12, 15, 23, 20);
  const expectedQuietEnd = localTime(2026, 12, 16, 8, 30);
  assert.equal(nextQuietEndMs(night, "08:30"), expectedQuietEnd);
  assert.equal(nextQuietEndMs(night, undefined), undefined);
  assert.equal(nextDigestAnchorMs(localTime(2026, 12, 15, 8, 0)), localTime(2026, 12, 15, 9, 0));
  assert.equal(nextDigestAnchorMs(localTime(2026, 12, 15, 8, 40)), localTime(2026, 12, 15, 14, 0));
  assert.equal(nextDigestAnchorMs(localTime(2026, 12, 15, 13, 45)), localTime(2026, 12, 15, 17, 30));
  assert.equal(nextDigestAnchorMs(localTime(2026, 12, 15, 17, 10)), localTime(2026, 12, 16, 9, 0));
  assert.equal(nextMorningReleaseMs(localTime(2026, 12, 15, 16, 0)), localTime(2026, 12, 16, 9, 0));
  assert.equal(nextMorningReleaseMs(localTime(2026, 12, 15, 16, 0), "08:30"), expectedQuietEnd);

  // QuietEnd jumps directly without 15m wake churn
  const s = createStore(t);
  ingestMsg(s, "q-mail", night, "请抽空看下下月排期草案。");
  const mQuiet = makeModel(night, "张经理", {
    workOps: [todoOp("审阅下月排期草案", "排期", "下月排期草案")],
    workDecisions: [notifyNowDecision("下月排期草案")],
  });
  assert.equal((await runLoom(s, { ...mQuiet.io, quiet: true, quietEnd: "08:30" })).published, 0);
  assert.equal(nextWake(s.db), expectedQuietEnd);

  // 2 general slots + 2 today-priority reserve slots
  const sSlots = createStore(t);
  const morning = localTime(2026, 12, 15, 10, 0);
  for (let idx = 1; idx <= 3; idx += 1) {
    const at = morning + idx * MINUTE;
    ingestMsg(sSlots, `gen-${idx}`, at, `下周常规事项 ${idx}`);
    const res = await runLoom(
      sSlots,
      makeModel(at, "张经理", {
        workOps: [
          todoOp(`处理下周常规事项 ${idx}`, `常规-${idx}`, `常规事项 ${idx}`, {
            dueAt: new Date(morning + 5 * DAY).toISOString(),
          }),
        ],
        workDecisions: [notifyNowDecision(`常规事项 ${idx}`)],
      }).io
    );
    assert.equal(res.published, idx <= 2 ? 1 : 0);
  }
  const w3 = sSlots.db
    .prepare("SELECT * FROM work_items WHERE topic_key='常规-3'")
    .get() as unknown as Parameters<typeof steps>[0];
  assert.equal(steps(w3).notifyAt, localTime(2026, 12, 16, 9, 0));

  const tPrio = morning + 10 * MINUTE;
  ingestMsg(sSlots, "prio-today", tPrio, "请今天18点前提交今日截止报告。");
  assert.equal(
    (
      await runLoom(
        sSlots,
        makeModel(tPrio, "张经理", {
          workOps: [
            todoOp("提交今日截止报告", "今日报告", "提交今日截止报告", {
              dueAt: new Date(localTime(2026, 12, 15, 18, 0)).toISOString(),
            }),
          ],
          workDecisions: [notifyNowDecision("今日截止")],
        }).io
      )
    ).published,
    1
  );

  // CoreCalendar conditional `{ free: true }` & active busy meeting deferral
  const root = isolatedRoot(t);
  const icsPath = join(root, "schedule.ics");
  const meetStart = localTime(2026, 12, 15, 14, 0);
  const meetEnd = localTime(2026, 12, 15, 15, 0);
  const toIcsUtc = (ms: number) =>
    new Date(ms)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    icsPath,
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Veloom//Test//CN",
      "BEGIN:VEVENT",
      "UID:busy-evt-1",
      "SEQUENCE:1",
      `DTSTAMP:${toIcsUtc(meetStart - HOUR)}`,
      `DTSTART:${toIcsUtc(meetStart)}`,
      `DTEND:${toIcsUtc(meetEnd)}`,
      "SUMMARY:经营评审会",
      "TRANSP:OPAQUE",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:free-evt-2",
      "SEQUENCE:1",
      `DTSTAMP:${toIcsUtc(meetStart - HOUR)}`,
      `DTSTART:${toIcsUtc(meetStart)}`,
      `DTEND:${toIcsUtc(meetEnd)}`,
      "SUMMARY:午间弹性提醒",
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n")
  );
  const feed = {
    id: "cal-1",
    name: "工作日历",
    enabled: true,
    sourceKind: "ics_file" as const,
    location: icsPath,
    domainScope: "work" as const,
  };
  const calItems: Array<{ object: string; calendar?: Record<string, unknown> }> = [];
  for await (const page of readCalendar(
    feed,
    calendarBinding(feed, "busy"),
    new Date(meetStart + 10 * MINUTE).toISOString(),
    new AbortController().signal
  )) {
    calItems.push(...(page.items as typeof calItems));
  }
  const busyItem = calItems.find((i) => i.calendar?.tentative === false);
  const freeItem = calItems.find((i) => i.calendar?.free === true);
  assert.ok(busyItem && !("free" in (busyItem.calendar ?? {})));
  assert.ok(freeItem?.calendar?.free === true);

  const sMeet = createStore(t);
  sMeet.source({
    source_id: "cal:local",
    category: "calendar",
    domain: "personal",
    collection_state: "active",
    access_tier: "local_only",
  });
  sMeet.ingest({
    original_id: "cal-busy-1",
    source_id: "cal:local",
    domain: "personal",
    external_object: "cal-busy-1",
    version_stamp: "1",
    origin_class: "direct",
    channel_kind: "system_notice",
    title: "忙碌",
    locator: "cal://1",
    raw_text: "忙碌",
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(meetStart).toISOString(),
        end: new Date(meetEnd).toISOString(),
        cancelled: false,
        allDay: false,
        tentative: false,
      },
    }),
    occurred_at: meetStart,
    observed_at: meetStart,
    ingest_status: "processed",
  });
  assert.equal(activeBusyMeetingDeferUntil(sMeet.db, meetStart + 20 * MINUTE), meetEnd + 5 * MINUTE);

  // Self-discovery workspace file edit banner suppression vs user-saved file conflict alert
  sMeet.source({
    source_id: "ws:proj",
    category: "workspace",
    domain: "work",
    project_scope_id: "proj-1",
    collection_state: "active",
    access_tier: "full",
  });
  const afterMeet = meetEnd + 10 * MINUTE;
  ingestMsg(sMeet, "ws-budget", afterMeet - 30 * MINUTE, "预算总额 100 万", {
    source_id: "ws:proj",
    external_object: "budget.md",
    origin_class: "group_or_cc",
    locator: "budget.md",
    title: "budget.md",
    ingest_status: "processed",
  });
  ingestMsg(sMeet, "mail-edit-req", afterMeet, "请把 budget.md 的预算总额调整一下。");
  assert.equal(
    (
      await runLoom(
        sMeet,
        makeModel(afterMeet, "张经理", {
          workOps: [
            todoOp("更新 budget.md 预算", "预算更新", "把 budget.md 的预算总额调整一下", { fileRef: "O2" }),
          ],
          workDecisions: [notifyNowDecision("请更新 budget.md")],
        }).io
      )
    ).published,
    1
  );
  const rel1 = reserveBanner(sMeet, afterMeet, afterMeet);
  assert.ok(rel1);
  assert.deepEqual(
    shouldSuppressProactiveBanner(sMeet.db, {
      now: afterMeet + 1000,
      getWorkspaceFileMtimeMs: (q) => (q.locator === "budget.md" ? afterMeet + 500 : undefined),
    }),
    { suppress: true, reason: "workspace_file_edited" }
  );
  rel1();

  const saveConflictAt = afterMeet + 10 * MINUTE;
  ingestMsg(sMeet, "ws-budget-v2", saveConflictAt, "预算总额 250 万（超标）", {
    source_id: "ws:proj",
    external_object: "budget.md",
    version_stamp: "v2",
    origin_class: "group_or_cc",
    locator: "budget.md",
    title: "budget.md",
  });
  const conflictRes = await runLoom(
    sMeet,
    makeModel(
      saveConflictAt,
      "张经理",
      {
        workOps: [
          {
            itemKind: "owner_todo",
            progressState: "open",
            title: "核对 budget.md 预算超标冲突",
            topicKey: "预算超标",
            fileRef: "O2",
            citations: [{ originalId: "O2", quote: "预算总额 250 万" }],
          },
        ],
        workDecisions: [notifyNowDecision("刚保存的预算超标")],
      },
      { workOps: [] }
    ).io
  );
  assert.deepEqual(conflictRes.issues, []);
  assert.equal(conflictRes.published, 1);
  const turnConflict = (
    sMeet.db
      .prepare("SELECT turn_id FROM agent_turns WHERE created_at=? AND role='assistant_proactive'")
      .get(saveConflictAt) as { turn_id: string }
  ).turn_id;
  assert.equal(
    shouldSuppressProactiveBanner(sMeet.db, {
      now: saveConflictAt + 1000,
      turnIds: [turnConflict],
      getWorkspaceFileMtimeMs: () => saveConflictAt + 500,
    }).suppress,
    false
  );
});

test("P3-05: 3-strike dismiss learning, muteTopic immediate downgrade, stopPreference reversal, file:<ext>:<basename> target, compacted quote & publicEvidence view", async (t) => {
  const s = createStore(t);
  const t0 = localTime(2026, 12, 15, 8, 0);

  // 1) File preference target normalization
  assert.equal(normalizeFilePreferenceTarget("docs/contracts/Q4采购合同_V2.DOCX"), "file:docx:q4采购合同_v2");
  s.source({
    source_id: "ws:docs",
    category: "workspace",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const docOrig = ingestMsg(s, "doc-1", t0, "# 周报\n初始内容", {
    source_id: "ws:docs",
    external_object: "reports/WeeklySummary.md",
    origin_class: "group_or_cc",
    locator: "reports/WeeklySummary.md",
    title: "WeeklySummary.md",
    ingest_status: "processed",
  });
  const fileCardId = s.card(
    {
      domain: "work",
      dedupe_key: "file-pref-card",
      title: "一次性计划标题：修改本周周报",
      prepared_summary: "修改周报",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: docOrig }]),
      initial_snap_json: JSON.stringify({
        filePlans: [
          {
            id: "fp-1",
            revision: 1,
            fileRef: docOrig,
            title: "一次性计划标题",
            intent: { op: "replace_text", before: "初始内容", after: "第一版草稿正文内容。" },
          },
        ],
      }),
      facets_json: JSON.stringify({
        filePlans: [
          {
            id: "fp-1",
            revision: 2,
            fileRef: docOrig,
            title: "一次性计划标题",
            edited: true,
            intent: {
              op: "replace_text",
              before: "初始内容",
              after: "修订后的结构化周报要点：1. 结论先行；2. 附量化指标与下周风险。",
            },
          },
        ],
      }),
    },
    t0
  );
  await learnPreference(
    s,
    makeModel(t0 + 1000, "张经理", { action: "new", preference: "周报采用结论先行并附量化指标" }).io,
    { cardId: fileCardId, productId: "fp-1", revision: 2 }
  );
  const savedFilePref = s.db
    .prepare("SELECT scope_target, preference_json FROM narrative_facts WHERE fact_kind='preference'")
    .get() as { scope_target: string; preference_json: string };
  assert.equal(savedFilePref.scope_target, "file:md:weeklysummary");
  assert.equal(parsePreferenceMeta(savedFilePref.preference_json)?.kind, "style");

  // 2) 3 consecutive daily dismisses -> downgrade 4th non-urgent item to next_digest -> stopPreference -> muteTopic 1-click
  const ciTuple = {
    domain: "work" as const,
    sourceId: "mail:work",
    threadOrCounterparty: "ci-bot@corp.example",
    topicKey: "构建播报",
  };
  for (let strike = 1; strike <= 3; strike += 1) {
    const at = t0 + strike * DAY;
    ingestMsg(s, `ci-msg-${strike}`, at, `构建流水线 #${strike} 状态提醒，请查看详情。`, {
      actor_id: "ci-bot@corp.example",
      thread_key: "ci-nightly",
    });
    const mStrike = makeModel(at, "张经理", {
      workOps: [todoOp(`查看构建播报 #${strike}`, "构建播报", `构建流水线 #${strike}`)],
      workDecisions: [notifyNowDecision(`构建播报 #${strike}`)],
    });
    await runLoom(s, mStrike.io);
    const card = viewLoom(s.db, true, 100, at).cards.find(
      (c) => c.state === "open" && c.title.includes(`#${strike}`)
    )!;
    await actOnCard(s, { op: "dismiss", cardId: card.id }, { ...mStrike.io, now: at + 500 });
    assert.equal(shouldDowngradeToDigest(s.db, ciTuple).downgrade, strike === 3);
  }

  const notifPrefRow = s.db
    .prepare(
      "SELECT fact_id, preference_json FROM narrative_facts WHERE fact_kind='preference' AND recorded_until IS NULL AND scope_target LIKE 'notify:%'"
    )
    .get() as { fact_id: string; preference_json: string };
  assert.equal(
    parsePreferenceMeta(sanitizePreferenceMetaForBackup(notifPrefRow.preference_json))?.kind,
    "notification"
  );

  const day4Base = t0 + 4 * DAY; // 08:00 on Day 4
  const t4 = day4Base + 10 * MINUTE; // 08:10 on Day 4 -> snaps to 09:00 on Day 4
  ingestMsg(s, "ci-msg-4", t4, "构建流水线 #4 状态提醒，请查看详情。", {
    actor_id: "ci-bot@corp.example",
    thread_key: "ci-nightly",
  });
  assert.equal(
    (
      await runLoom(
        s,
        makeModel(t4, "张经理", {
          workOps: [todoOp("查看构建播报 #4", "构建播报", "构建流水线 #4")],
          workDecisions: [notifyNowDecision("构建播报 #4")],
        }).io
      )
    ).published,
    0
  );
  const w4 = s.db
    .prepare("SELECT * FROM work_items WHERE title='查看构建播报 #4'")
    .get() as unknown as Parameters<typeof steps>[0];
  assert.equal(steps(w4).notifyAt, day4Base + HOUR);

  const tUrgent = day4Base + 12 * MINUTE;
  ingestMsg(s, "ci-urgent", tUrgent, "生产发布流水线熔断失败，请立即介入！", {
    actor_id: "ci-bot@corp.example",
    thread_key: "ci-nightly",
  });
  const mUrgent = makeModel(tUrgent, "张经理", {
    workOps: [todoOp("处理生产流水线熔断", "构建播报", "生产发布流水线熔断失败")],
    workDecisions: [
      {
        workIndex: 0,
        notify: { when: "now", urgency: "urgent", reason: "生产流水线熔断" },
        prepare: { when: "never" },
      },
    ],
  });
  assert.equal((await runLoom(s, mUrgent.io)).published, 1);

  stopPreference(s, notifPrefRow.fact_id, tUrgent + 1000);
  assert.equal(shouldDowngradeToDigest(s.db, ciTuple).downgrade, false);

  const urgentCard = viewLoom(s.db, true, 100, tUrgent).cards.find((c) => c.title === "处理生产流水线熔断")!;
  await actOnCard(s, { op: "dismiss", cardId: urgentCard.id }, { ...mUrgent.io, now: tUrgent + 2000 });
  await actOnCard(
    s,
    { op: "dismiss", cardId: urgentCard.id, muteTopic: true },
    { ...mUrgent.io, now: tUrgent + 3000 }
  );
  assert.equal(shouldDowngradeToDigest(s.db, ciTuple).downgrade, true);

  // 3) Compacted quote + publicEvidence view + 1-hop chat association
  const compactedOrig = ingestMsg(
    s,
    "cold-orig-1",
    t0 - 200 * DAY,
    "前导摘要片段（冷原件已压缩至 420 字以内，尾部原文已归档）。",
    {
      actor_id: "gov@example.org",
      thread_key: "th-policy-hop",
      title: "专项补贴申报通知",
      ingest_status: "processed",
      metadata_json: JSON.stringify({
        compacted: 1,
        publicEvidence: [
          {
            url: "https://www.gov.example.org/notices/2026-subsidy",
            readAt: new Date(t0).toISOString(),
            published: "2026-12-14",
            quote: "申报截止日期顺延至 12 月 31 日 17:00",
            scope: "官方网站顺延公告",
            relation: "supports",
            question: "补贴申报截止日是否顺延",
            eventQuote: "专项补贴申报",
          },
        ],
      }),
    }
  );
  ingestMsg(s, "hop-companion-2", t0 - 10 * DAY, "附件纸质件须加盖公章骑缝章并附营业执照副本。", {
    actor_id: "gov@example.org",
    thread_key: "th-policy-hop",
    title: "材料盖章骑缝要求",
    ingest_status: "processed",
  });

  const evCardId = s.card(
    {
      domain: "work",
      dedupe_key: "cold-ev-card",
      title: "专项补贴申报核对",
      prepared_summary: "已核实官网延期公告",
      card_state: "open",
      citations_json: JSON.stringify([
        { originalId: compactedOrig, quote: "尾部已归档的核实原句：第三批企业须提交审计报告" },
      ]),
      facets_json: JSON.stringify({ advice: { summary: "截止日已顺延" } }),
    },
    tUrgent + 4000
  );
  const hydratedCard = viewLoom(s.db, true, 100, tUrgent + 4000).cards.find((c) => c.id === evCardId)! as {
    citations: Array<{ text?: string }>;
    publicEvidence?: PublicEvidenceViewItem[];
  };
  assert.match(hydratedCard.citations[0]?.text ?? "", /第三批企业须提交审计报告/);
  assert.equal(hydratedCard.publicEvidence?.[0]?.url, "https://www.gov.example.org/notices/2026-subsidy");

  const mChat = makeModel(tUrgent + 5000, "张经理", {
    answer: "申报需注意截止日及加盖骑缝章。",
    citations: [{ originalId: "O2", quote: "前导摘要片段" }],
  });
  await chat(s, mChat.io, { op: "chat", domain: "work", text: "专项补贴申报通知" });
  assert.match(mChat.calls[0]!.input, /骑缝章/);
});
