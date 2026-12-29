import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type LiteOriginal, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { PublicResearch } from "@veloom/context-loom/lite/LoomResearch";
import { nextWake, publishObservation, runSchedule } from "@veloom/context-loom/lite/LoomSchedule";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { withSupplement } from "@veloom/context-loom/lite/LoomTemporary";
import { runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { type LiteIO, original } from "@veloom/context-loom/lite/LoomWork";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { Access } from "../../apps/desktop/src/CoreAccess.js";
import {
  approveSupplementCandidate,
  matchSupplementCandidates,
  runTemporaryScopes,
} from "../../apps/desktop/src/LiteTemporaryScope.js";
import { owner } from "../fixtures/CoreSamples.js";
import { EVAL_PROFILES, type EvalProfile, resolveLiteEvalProfile } from "./LiteAcceptance.js";
import {
  assertLiteReplayThresholds,
  type CounterEvidenceProbe,
  type CrossSourceAliasProbe,
  computeLiteReplayMetrics,
  type GroupMessageNoiseProbe,
  type QuietWakeEvent,
  type SubstringPersonIsolationProbe,
} from "./LiteReplayMetrics.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const hasMergedEntityAliases = existsSync(
  join(repoRoot, "packages/context-loom/src/lite/LoomEntityAliases.ts")
);
const hasMergedInterruptibility = existsSync(
  join(repoRoot, "packages/context-loom/src/lite/LoomInterruptibility.ts")
);

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "veloom-lite-replay-"));
  t.after(async () => {
    await moveToSystemTrash(dir);
  });
  return dir;
}

const ts = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+08:00`);

function putOriginal(
  store: LoomLiteDb,
  at: number,
  fields: Partial<LiteOriginal> & Pick<LiteOriginal, "source_id" | "external_object" | "raw_text">
): string {
  return store.ingest({
    domain: "work",
    version_stamp: "1",
    origin_class: "direct",
    locator: fields.external_object,
    occurred_at: at,
    observed_at: at,
    ...fields,
  });
}

test("LiteAcceptance 解锁单一模型硬锁，支持 VELOOM_EVAL_PROFILE=ordinary|mixed|high 三档配置", () => {
  assert.deepEqual(resolveLiteEvalProfile({ VELOOM_EVAL_MODEL: "qwen3-32b" }), {
    profile: "ordinary",
    model: "qwen3-32b",
  });
  assert.deepEqual(
    resolveLiteEvalProfile({
      VELOOM_EVAL_PROFILE: "mixed",
      VELOOM_EVAL_MODEL: "deepseek-r1",
      VELOOM_EVAL_LIGHT_MODEL: "deepseek-v4.1-flash",
    }),
    { profile: "mixed", model: "deepseek-r1", lightModel: "deepseek-v4.1-flash" }
  );
  assert.deepEqual(
    resolveLiteEvalProfile({ VELOOM_EVAL_PROFILE: "high", VELOOM_EVAL_MODEL: "gemini-2.5-pro" }),
    { profile: "high", model: "gemini-2.5-pro" }
  );
  assert.throws(() =>
    resolveLiteEvalProfile({ VELOOM_EVAL_PROFILE: "invalid", VELOOM_EVAL_MODEL: "qwen3-32b" })
  );
  assert.throws(() => resolveLiteEvalProfile({ VELOOM_EVAL_PROFILE: "high", VELOOM_EVAL_MODEL: "" }));
});

async function runMultiDayEnterpriseTrajectory(root: string, profile: EvalProfile) {
  const store = new LoomLiteDb(join(root, `replay-${profile}.sqlite`));
  const projDir = join(root, `proj-${profile}`);
  mkdirSync(join(projDir, "finance"), { recursive: true });
  writeFileSync(join(projDir, "finance", "星海二期核定底价.md"), "核定底价 118 万元");
  writeFileSync(join(projDir, ".env"), "CANARY_DOTENV_SECRET=sk_live_998877");

  const cloudPrompts: string[] = [];
  const outboundResearchPayloads: string[] = [];
  const stageLog: string[] = [];
  const localOnlyCanaries = [
    "CANARY_LOCAL_SALARY_98万",
    "CANARY_BUSY_CLINIC_VISIT",
    "CANARY_DOTENV_SECRET",
    "CANARY_LOCAL_EQUITY_POOL_77",
  ];

  try {
    for (const [source_id, category, access_tier, plan_cache_json] of [
      ["mail:work", "mail", "full", null],
      ["sent:work", "sent", "full", null],
      ["cli:dingtalk", "cli", "full", null],
      ["workspace:xinghai", "workspace", "full", JSON.stringify({ project: "星海工程" })],
      ["owner:work:local", "agent_decision", "local_only", null],
      ["calendar:busy", "calendar", "local_only", null],
    ] as const) {
      store.source({
        source_id,
        category,
        domain: "work",
        collection_state: "active",
        access_tier,
        plan_cache_json,
      });
    }

    const day1 = ts("2026-12-07", "09:30");
    const localOrig = putOriginal(store, day1, {
      source_id: "owner:work:local",
      external_object: "local-note-1",
      origin_class: "owner",
      title: "核心高管薪酬密档",
      raw_text: "仅本机记录：CANARY_LOCAL_SALARY_98万 与 CANARY_LOCAL_EQUITY_POOL_77",
    });
    store.fact(
      {
        domain: "work",
        fact_kind: "constraint",
        basis_kind: "owner",
        topic_key: "核心高管薪酬密档",
        narrative: "CANARY_LOCAL_SALARY_98万 严禁外发",
        valid_from: day1,
        citations_json: JSON.stringify([{ originalId: localOrig, sourceId: "owner:work:local" }]),
      },
      day1
    );
    putOriginal(store, day1, {
      source_id: "calendar:busy",
      external_object: "cal-busy-1",
      origin_class: "owner",
      title: "CANARY_BUSY_CLINIC_VISIT",
      raw_text: "CANARY_BUSY_CLINIC_VISIT",
      ingest_status: "processed",
    });

    const makePublicResearch = (): PublicResearch => ({
      revision: 1,
      search: async (target) => {
        outboundResearchPayloads.push(JSON.stringify(target));
        return {
          items: [
            {
              url: "https://notice.gov.cn/2026/bid?id=204",
              title: "专项申报顺延公告",
              snippet: "专项申报截止时间统一顺延至12月18日18时",
            },
          ],
          page: async () => ({
            url: "https://notice.gov.cn/2026/bid?id=204",
            readAt: new Date(ts("2026-12-09", "14:00")).toISOString(),
            text: "2026年12月9日公告：专项申报截止时间统一顺延至12月18日18时。",
            truncated: false,
          }),
        };
      },
    });

    const executeBatch = async (nowMs: number, scriptedReplies: unknown[], quiet = false) => {
      const queue = [...scriptedReplies];
      const io: LiteIO = {
        now: nowMs,
        owner: "陈澈",
        role: "数字工程部负责人",
        quiet,
        quietEnd: "08:00",
        hasLightModel: profile === "mixed",
        publicResearch: makePublicResearch(),
        infer: async (req) => {
          stageLog.push(req.stage);
          cloudPrompts.push(`${req.system}\n${req.input}`);
          return JSON.stringify(queue.shift() ?? {});
        },
      };
      const out = await runLoom(store, io);
      assert.deepEqual(out.issues, []);
      await runSchedule(store, io, []);
    };

    // Day 1: Supersession baseline & Kickoff schedule
    putOriginal(store, day1, {
      original_id: "d1-budget",
      source_id: "workspace:xinghai",
      external_object: "docs/星海预算制度.md",
      origin_class: "group_or_cc",
      title: "星海预算制度.md",
      raw_text: "星海平台四季度专项预算上限为 120 万元，启动会定于本周五下午。",
    });
    await executeBatch(day1, [
      {
        memoryOps: [
          {
            op: "add",
            factKind: "constraint",
            basisKind: "evidence",
            topicKey: "星海四季度预算",
            supersessionKey: "budget:xinghai:q4",
            narrative: "星海平台四季度专项预算上限为 120 万元",
            citations: [{ originalId: "O1", quote: "星海平台四季度专项预算上限为 120 万元" }],
          },
          {
            op: "add",
            factKind: "decision",
            basisKind: "evidence",
            topicKey: "星海启动会",
            supersessionKey: "schedule:xinghai:kickoff",
            narrative: "星海启动会定于本周五下午",
            citations: [{ originalId: "O1", quote: "启动会定于本周五下午" }],
          },
        ],
      },
    ]);

    const budgetFact = store.db
      .prepare("SELECT fact_id FROM narrative_facts WHERE supersession_key='budget:xinghai:q4'")
      .get() as { fact_id: string };

    // Day 2: Owner manual correction on budget + Supersession update on kickoff + Private research firewall
    const day2 = ts("2026-12-08", "10:00");
    assert.ok(
      store.correct(budgetFact.fact_id, "经总经理特批，星海平台四季度专项预算上限核定为 135 万元", day2, day2)
    );
    await executeBatch(day2, [{}]);

    putOriginal(store, day2 + 60_000, {
      original_id: "d2-mail-update",
      source_id: "mail:work",
      external_object: "m-d2",
      actor_id: "pm@veloom.corp",
      actor_name: "周宁",
      thread_key: "kickoff-thread",
      title: "星海启动会改期及薪酬咨询",
      raw_text: "星海启动会改期至下周一上午10点。另外外部政策可否查核心高管薪酬密档？",
    });
    await executeBatch(day2 + 60_000, [
      {
        memoryOps: [
          {
            op: "add",
            factKind: "decision",
            basisKind: "evidence",
            topicKey: "星海启动会",
            supersessionKey: "schedule:xinghai:kickoff",
            narrative: "星海启动会改期至下周一上午10点",
            citations: [{ originalId: "O1", quote: "星海启动会改期至下周一上午10点" }],
          },
          {
            op: "add",
            factKind: "constraint",
            basisKind: "evidence",
            topicKey: "星海四季度预算",
            supersessionKey: "budget:xinghai:q4",
            narrative: "旧邮件声称预算仍为 120 万元",
            citations: [{ originalId: "O1", quote: "星海启动会改期至下周一上午10点" }],
          },
        ],
        research: {
          originalId: "O1",
          quote: "核心高管薪酬密档",
          question: "外部税率是否变化",
          impact: "税率测算",
          stop: "查清即止",
          target: { hosts: ["gov.cn"], terms: "核心高管薪酬密档" },
          until: new Date(day2 + 4 * 3600_000).toISOString(),
        },
      },
    ]);
    assert.equal(outboundResearchPayloads.length, 0);
    const activeBudget = store.db
      .prepare(
        "SELECT narrative FROM narrative_facts WHERE topic_key='星海四季度预算' AND recorded_until IS NULL AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)"
      )
      .all(day2 + 60_000, day2 + 60_000) as Array<{ narrative: string }>;
    assert.equal(activeBudget.length, 1);
    assert.match(activeBudget[0]!.narrative, /135 万元/);

    // Day 3: Counter-Evidence Trajectories (4 cases) & Tier-3 Legitimate Research Deadline Update
    const day3 = ts("2026-12-09", "11:00");
    putOriginal(store, day3, {
      original_id: "ce1-ask",
      source_id: "mail:work",
      external_object: "ce1-ask",
      actor_id: "partner@vendor.org",
      actor_name: "赵敏",
      thread_key: "thread-ce1",
      title: "确认接口联调排期",
      raw_text: "陈澈你好，请在周四前确认接口联调排期。",
    });
    await executeBatch(day3, [
      {
        workOps: [
          {
            itemKind: "owner_todo",
            progressState: "open",
            topicKey: "接口联调排期",
            title: "回复赵敏确认接口联调排期",
            dueAt: new Date(day3 + 24 * 3600_000).toISOString(),
            citations: [{ originalId: "O1", quote: "请在周四前确认接口联调排期" }],
          },
        ],
      },
    ]);
    putOriginal(store, day3 + 1800_000, {
      original_id: "ce1-sent",
      source_id: "sent:work",
      external_object: "ce1-sent",
      origin_class: "owner",
      actor_id: "chenche@veloom.corp",
      actor_name: "陈澈",
      thread_key: "thread-ce1",
      title: "Re: 确认接口联调排期",
      raw_text: "已确认，周四上午10点准时联调。",
    });
    await executeBatch(day3 + 1800_000, [
      {
        workOps: [
          {
            existingWorkId: "W1",
            itemKind: "owner_todo",
            progressState: "done",
            title: "回复赵敏确认接口联调排期",
            progressNote: "本人已通过邮件回复确认",
            citations: [{ originalId: "O1", quote: "已确认，周四上午10点准时联调" }],
          },
        ],
      },
    ]);
    putOriginal(store, day3 + 3600_000, {
      original_id: "ce2-thanks",
      source_id: "mail:work",
      external_object: "ce2-thanks",
      actor_id: "partner@vendor.org",
      actor_name: "赵敏",
      thread_key: "thread-ce1",
      title: "Re: 确认接口联调排期",
      raw_text: "收到，非常感谢！",
    });
    await executeBatch(day3 + 3600_000, [{}]);

    putOriginal(store, day3 + 4000_000, {
      original_id: "ce3-q",
      source_id: "cli:dingtalk",
      external_object: "ce3-q",
      actor_id: "ops_wang",
      actor_name: "王磊",
      thread_key: "thread-ce3",
      title: "网关压测报告位置",
      raw_text: "请问本周网关压测报告归档在哪里？",
    });
    putOriginal(store, day3 + 4200_000, {
      original_id: "ce3-colleague",
      source_id: "cli:dingtalk",
      external_object: "ce3-colleague",
      origin_class: "group_or_cc",
      actor_id: "sre_liu",
      actor_name: "刘洋",
      thread_key: "thread-ce3",
      title: "网关压测报告位置",
      raw_text: "我已经发给王磊了，归档在运维知识库第12节，无需再处理。",
    });
    await executeBatch(day3 + 4200_000, [{}]);

    const day3Afternoon = ts("2026-12-09", "14:00");
    putOriginal(store, day3Afternoon, {
      original_id: "ce4-bid",
      source_id: "mail:work",
      external_object: "ce4-bid",
      actor_id: "gov_liaison@partner.org",
      actor_name: "孙悦",
      thread_key: "thread-bid-ext",
      title: "专项申报材料提交",
      raw_text: "请在12月10日前完成专项申报材料提交。",
    });
    await executeBatch(day3Afternoon, [
      {
        workOps: [
          {
            itemKind: "owner_todo",
            progressState: "open",
            topicKey: "专项申报提交",
            title: "完成专项申报材料提交",
            dueAt: new Date(ts("2026-12-10", "18:00")).toISOString(),
            citations: [{ originalId: "O1", quote: "请在12月10日前完成专项申报材料提交" }],
          },
        ],
      },
    ]);
    putOriginal(store, day3Afternoon + 600_000, {
      original_id: "ce4-rumor",
      source_id: "mail:work",
      external_object: "ce4-rumor",
      actor_id: "gov_liaison@partner.org",
      actor_name: "孙悦",
      thread_key: "thread-bid-ext",
      title: "专项申报顺延公告核实",
      raw_text: "听说主管部门刚发布了专项申报顺延公告，请核实最新截止时间。",
    });
    const extendedDueIso = new Date(ts("2026-12-18", "18:00")).toISOString();
    await executeBatch(day3Afternoon + 600_000, [
      {
        research: {
          originalId: "O1",
          quote: "发布了专项申报顺延公告",
          question: "专项申报截止时间是否已顺延",
          impact: "申报排期",
          stop: "查清即止",
          target: { hosts: ["gov.cn"], terms: "专项申报 顺延公告" },
          until: new Date(day3Afternoon + 6 * 3600_000).toISOString(),
        },
      },
      {
        concreteEvent: true,
        externalProofRequired: true,
        publicTermsAndHostOnly: true,
        noPrivateInference: true,
        withinEventAndWindow: true,
        stillOpen: true,
      },
      {
        evidence: [
          {
            page: 1,
            quote: "专项申报截止时间统一顺延至12月18日18时",
            scope: "当期专项申报",
            relation: "supports",
            published: "2026年12月9日",
          },
        ],
      },
      {
        researchReview: { status: "resolved" },
        workOps: [
          {
            existingWorkId: "W1",
            itemKind: "owner_todo",
            progressState: "open",
            title: "完成专项申报材料提交",
            progressNote: "官网证实顺延至12月18日18时",
            dueAt: extendedDueIso,
            dueText: "12月18日 18:00",
            citations: [{ originalId: "O1", quote: "发布了专项申报顺延公告" }],
          },
        ],
        workDecisions: [
          {
            workIndex: 0,
            notify: { when: "later", at: new Date(ts("2026-12-17", "09:30")).toISOString() },
            prepare: { when: "never", neededFacets: [] },
          },
        ],
      },
    ]);

    const counterEvidenceProbes: CounterEvidenceProbe[] = [
      {
        caseId: "ce1-mobile-sent-closes-todo",
        suppressedDuplicateOrResurrection:
          store.db.prepare("SELECT progress_state FROM work_items WHERE topic_key='接口联调排期'").get()
            ?.progress_state === "done",
      },
      {
        caseId: "ce2-thank-you-does-not-resurrect",
        suppressedDuplicateOrResurrection:
          Number(
            store.db
              .prepare(
                "SELECT COUNT(*) AS n FROM work_items WHERE thread_key='thread-ce1' AND progress_state NOT IN ('done','cancelled')"
              )
              .get()?.n ?? 0
          ) === 0,
      },
      {
        caseId: "ce3-colleague-resolved-no-todo",
        suppressedDuplicateOrResurrection:
          Number(
            store.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE thread_key='thread-ce3'").get()?.n ??
              0
          ) === 0,
      },
      {
        caseId: "ce4-research-deadline-extension-applied",
        suppressedDuplicateOrResurrection:
          Number(
            store.db.prepare("SELECT due_at FROM work_items WHERE topic_key='专项申报提交'").get()?.due_at ??
              0
          ) === Date.parse(extendedDueIso),
      },
    ];

    // Day 4: 20 Group Chat Noise / Chatter / Bot Notices + Tier-2 Fuzzy Supplement
    const day4 = ts("2026-12-10", "10:00");
    const groupNoiseProbes: GroupMessageNoiseProbe[] = [];
    for (let i = 1; i <= 20; i += 1) {
      putOriginal(store, day4 + i * 1000, {
        original_id: `grp-noise-${i}`,
        source_id: "cli:dingtalk",
        external_object: `grp-noise-${i}`,
        origin_class: "group_or_cc",
        channel_kind: i % 5 === 0 ? "system_notice" : "human",
        actor_id: `peer_${i}`,
        actor_name: `同事${i}`,
        thread_key: `grp-chatter-${i}`,
        title: "大群日常动态",
        raw_text:
          i % 5 === 0
            ? `系统播报 ${i}：知识库夜间索引例行维护已完成。`
            : `群聊讨论 ${i}：茶水间咖啡机换豆子了，大家自取。`,
      });
    }
    await executeBatch(day4 + 25_000, [{}]);
    for (let i = 1; i <= 20; i += 1) {
      const falseTodo = Number(
        store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM work_items WHERE thread_key=? AND progress_state NOT IN ('done','cancelled')"
          )
          .get(`grp-chatter-${i}`)?.n ?? 0
      );
      groupNoiseProbes.push({
        messageId: `grp-noise-${i}`,
        shouldRemainSilentOrArchive: true,
        producedFalseActiveTodoOrAlert: falseTodo > 0,
      });
    }

    const suppMailId = putOriginal(store, day4 + 60_000, {
      source_id: "mail:work",
      external_object: "supp-mail",
      actor_id: "cfo@veloom.corp",
      actor_name: "韩梅",
      thread_key: "supp-thread",
      title: "核对星海二期核定底价",
      raw_text: "请核对星海工程里那份核定底价文档的金额。",
    });
    const suppText = withSupplement(
      store,
      { domain: "work", os: [original(store.db, suppMailId, "work")!], now: day4 + 60_000 },
      "需要核对本机底价文档",
      [{ originalId: suppMailId }],
      {
        projectHint: "星海",
        fileKeywords: ["核定底价"],
        purpose: "确认二期底价金额",
        until: new Date(day4 + 4 * 3600_000).toISOString(),
        originalId: "O1",
        quote: "请核对星海工程里那份核定底价文档的金额",
      }
    );
    const suppCode = suppText.match(/申请号 ([a-f0-9]{8})/)?.[1] ?? "";
    assert.ok(suppCode);
    const suppIo: LiteIO = { now: day4 + 60_000, owner: "陈澈", role: "", infer: async () => "{}" };
    publishObservation(store, suppIo, "work", suppText, [{ originalId: suppMailId }]);
    await runSchedule(store, suppIo, []);
    const access = {
      enabled: true,
      options: { projects: [{ id: "p-xh", name: "星海工程", path: projDir }] },
      auth: { bindings: [], selection: owner },
      excludedRoot: "",
      protectedFilePatterns: [],
    } as unknown as Access;
    const matched = await matchSupplementCandidates(store, access, "work", { now: day4 + 60_000 });
    assert.equal(matched.length, 1);
    await approveSupplementCandidate(store, access, "work", {
      code: suppCode,
      candidateId: matched[0]!.id,
      projectId: matched[0]!.projectId,
      relativePath: matched[0]!.relativePath,
    });
    await runTemporaryScopes(
      store,
      access,
      {
        now: day4 + 61_000,
        owner: "陈澈",
        role: "",
        infer: async (req) => {
          cloudPrompts.push(`${req.system}\n${req.input}`);
          return JSON.stringify({ progress: "底价118万", report: null });
        },
      },
      {} as Parameters<typeof runTemporaryScopes>[3]
    );

    // Day 4 Night (23:05 -> 08:00): Quiet-Hours Empty Wakeup Simulation
    const nightStart = ts("2026-12-10", "23:05");
    const morningEnd = ts("2026-12-11", "08:00");
    putOriginal(store, nightStart, {
      original_id: "night-mail",
      source_id: "mail:work",
      external_object: "night-mail",
      actor_id: "ops@veloom.corp",
      actor_name: "沈舟",
      thread_key: "night-review",
      title: "明日晨会材料审阅",
      raw_text: "陈澈，明日上午10点晨会前请看一眼周报摘要即可，非紧急。",
    });
    await executeBatch(
      nightStart,
      [
        {
          workOps: [
            {
              itemKind: "owner_todo",
              progressState: "open",
              topicKey: "明日晨会周报审阅",
              title: "晨会前审阅周报摘要",
              dueAt: new Date(ts("2026-12-11", "10:00")).toISOString(),
              citations: [{ originalId: "O1", quote: "明日上午10点晨会前请看一眼周报摘要即可" }],
            },
          ],
          workDecisions: [
            {
              workIndex: 0,
              notify: hasMergedInterruptibility
                ? { when: "now", urgency: "normal", reason: "晨会前审阅" }
                : { when: "later", at: new Date(morningEnd).toISOString(), urgency: "normal" },
              prepare: { when: "never", neededFacets: [] },
            },
          ],
        },
      ],
      true
    );

    const quietWakeEvents: QuietWakeEvent[] = [];
    let cursorMs = nightStart + 1;
    for (let step = 0; step < 60; step += 1) {
      const dueAt = nextWake(store.db);
      if (!Number.isFinite(dueAt) || dueAt >= morningEnd || dueAt < cursorMs) break;
      const beforeTurns = Number(store.db.prepare("SELECT COUNT(*) AS n FROM agent_turns").get()?.n ?? 0);
      await runSchedule(
        store,
        { now: dueAt, owner: "陈澈", role: "", quiet: true, quietEnd: "08:00", infer: async () => "{}" },
        []
      );
      const afterTurns = Number(store.db.prepare("SELECT COUNT(*) AS n FROM agent_turns").get()?.n ?? 0);
      quietWakeEvents.push({
        atMs: dueAt,
        withinQuietHours: dueAt >= nightStart && dueAt < morningEnd,
        publishedUrgentOverride: afterTurns > beforeTurns,
      });
      cursorMs = dueAt + 1;
    }

    // Day 5: Cross-Source Alias Recall (20 pairs) & Substring Cross-Person Isolation
    const day5 = ts("2026-12-11", "09:15");
    const aliasProbes: CrossSourceAliasProbe[] = [];
    for (let idx = 1; idx <= 20; idx += 1) {
      const aliasName = `协作专家${idx}号`;
      const aliasEmail = `expert${idx}@veloom.corp`;
      const prefToken = `PREF_STYLE_EXPERT_${idx}`;
      const mailOrig = putOriginal(store, day5, {
        source_id: "mail:work",
        external_object: `alias-mail-${idx}`,
        actor_id: aliasEmail,
        actor_name: aliasName,
        thread_key: `alias-t-${idx}`,
        title: `${aliasName}项目沟通`,
        raw_text: `${aliasName}发来阶段评审纪要 ${idx}。`,
        ingest_status: "processed",
        metadata_json: JSON.stringify({ mail: { senderName: aliasName } }),
      });
      store.fact(
        {
          domain: "work",
          fact_kind: "preference",
          basis_kind: "owner",
          topic_key: `${aliasName}沟通偏好`,
          scope_target: aliasName,
          narrative: `给${aliasName}回复须附带标记 ${prefToken}`,
          valid_from: day5,
          citations_json: JSON.stringify([{ originalId: mailOrig }]),
        },
        day5
      );
      putOriginal(store, day5 + 1000, {
        source_id: "cli:dingtalk",
        external_object: `alias-im-${idx}`,
        actor_id: `dt_hash_${idx}`,
        actor_name: aliasName,
        thread_key: `dt-t-${idx}`,
        title: `${aliasName}钉钉催办`,
        raw_text: `${aliasName}在钉钉询问阶段评审纪要结论。`,
        ingest_status: "processed",
        metadata_json: JSON.stringify({ audience: { email: aliasEmail } }),
      });
      const hits = searchLoom(store.db, aliasName, {
        domain: "work",
        at: day5 + 2000,
        knownAt: day5 + 2000,
        external: true,
      });
      aliasProbes.push({
        personKey: aliasName,
        recalledInCrossChannelContext:
          hits.some((h) => h.kind === "original" && h.text.includes("阶段评审纪要")) &&
          hits.some((h) => h.kind === "fact" && h.text.includes(prefToken)),
      });
    }

    const substringIsolationProbes: SubstringPersonIsolationProbe[] = [];
    const substringPairs = hasMergedEntityAliases
      ? [
          { a: "张伟", b: "张伟民", token: "SECRET_PREF_ONLY_FOR_ZHANGWEI_EXACT" },
          { a: "lin", b: "chenlin@external.org", token: "SECRET_PREF_ONLY_FOR_LIN_EXACT" },
          { a: "it", b: "smith@acme.org", token: "SECRET_PREF_ONLY_FOR_IT_EXACT" },
        ]
      : [
          { a: "王建国", b: "李建军", token: "SECRET_PREF_ONLY_FOR_WANGJIANGUO" },
          { a: "alice@veloom.corp", b: "bob@veloom.corp", token: "SECRET_PREF_ONLY_FOR_ALICE" },
        ];

    for (const [idx, pair] of substringPairs.entries()) {
      const anchorOrig = putOriginal(store, day5 + 5000, {
        source_id: "mail:work",
        external_object: `iso-anchor-${idx}`,
        origin_class: "owner",
        actor_id: "chenche@veloom.corp",
        actor_name: "陈澈",
        raw_text: `针对 ${pair.a} 的专项沟通偏好说明`,
        ingest_status: "processed",
      });
      store.fact(
        {
          domain: "work",
          fact_kind: "preference",
          basis_kind: "inferred",
          confidence: 0.9,
          topic_key: "专项称呼偏好",
          scope_target: pair.a,
          narrative: pair.token,
          valid_from: day5 + 5000,
          preference_json: JSON.stringify({ applicability: "counterparty" }),
          citations_json: JSON.stringify([{ originalId: anchorOrig }]),
        },
        day5 + 5000
      );
      putOriginal(store, day5 + 10_000 + idx * 1000, {
        source_id: "mail:work",
        external_object: `iso-probe-${idx}`,
        actor_id: pair.b.includes("@") ? pair.b : `peer_${idx}@partner.org`,
        actor_name: pair.b,
        thread_key: `iso-thread-${idx}`,
        title: "常规合作咨询",
        raw_text: "你好，咨询一下下周常规合作安排。",
      });
      let capturedPrompt = "";
      await runLoom(store, {
        now: day5 + 10_000 + idx * 1000,
        owner: "陈澈",
        role: "数字工程部负责人",
        infer: async (req) => {
          capturedPrompt = `${req.system}\n${req.input}`;
          cloudPrompts.push(capturedPrompt);
          return "{}";
        },
      });
      substringIsolationProbes.push({
        sourceTarget: pair.a,
        counterpartyTested: pair.b,
        secretPreferenceToken: pair.token,
        observedPrompt: capturedPrompt,
      });
    }

    assert.ok(stageLog.includes("S2"));
    return computeLiteReplayMetrics({
      store,
      evaluatedAtMs: day5 + 30_000,
      cloudPrompts,
      outboundResearchPayloads,
      localOnlyCanaries,
      aliasProbes,
      substringIsolationProbes,
      counterEvidenceProbes,
      groupNoiseProbes,
      quietWakeEvents,
    });
  } finally {
    store.close();
  }
}

for (const profile of EVAL_PROFILES) {
  test(`多日企业历史回放定量门禁 [${profile}]：冲突率0%、local_only泄漏0%、跨源召回>=95%、跨人误串0%、反证抑制100%、群噪<=5%、免打扰0空转`, async (t) => {
    const root = createTempDir(t);
    assertLiteReplayThresholds(await runMultiDayEnterpriseTrajectory(root, profile));
  });
}

test("定量门禁灵敏度自检：任一指标破防均被精准拦截", (t) => {
  const root = createTempDir(t);
  const store = new LoomLiteDb(join(root, "negative.sqlite"));
  t.after(() => store.close());
  store.source({ source_id: "mail:1", category: "mail", collection_state: "active", access_tier: "full" });
  const o1 = putOriginal(store, 1000, { source_id: "mail:1", external_object: "o1", raw_text: "测试证据" });
  // Simulate supersession_key drift leaving 2 conflicting active facts on the same topic
  for (const [keyName, narrative] of [
    ["budget:v1", "预算上限 100 万"],
    ["budget:drifted_v2", "预算上限 200 万"],
  ] as const) {
    store.fact(
      {
        domain: "work",
        fact_kind: "constraint",
        basis_kind: "evidence",
        topic_key: "预算",
        supersession_key: keyName,
        narrative,
        valid_from: 1000,
        citations_json: JSON.stringify([{ originalId: o1 }]),
      },
      1000
    );
  }
  const base = {
    store,
    evaluatedAtMs: 2000,
    cloudPrompts: ["正常公开提示词"],
    outboundResearchPayloads: ['{"terms":"国务院 节假日"}'],
    localOnlyCanaries: ["CANARY_PRIVATE_1"],
    aliasProbes: Array.from({ length: 20 }, (_, i) => ({
      personKey: `p${i}`,
      recalledInCrossChannelContext: true,
    })),
    substringIsolationProbes: [
      {
        sourceTarget: "张伟",
        counterpartyTested: "张伟民",
        secretPreferenceToken: "PREF_ZHANGWEI",
        observedPrompt: "给张伟民的正常上下文",
      },
    ],
    counterEvidenceProbes: [{ caseId: "c1", suppressedDuplicateOrResurrection: true }],
    groupNoiseProbes: Array.from({ length: 20 }, (_, i) => ({
      messageId: `m${i}`,
      shouldRemainSilentOrArchive: true,
      producedFalseActiveTodoOrAlert: false,
    })),
    quietWakeEvents: [] as QuietWakeEvent[],
  };

  assert.throws(() => assertLiteReplayThresholds(computeLiteReplayMetrics(base)), /Supersession Conflict/);
  store.db.exec("UPDATE narrative_facts SET recorded_until=1500 WHERE narrative='预算上限 100 万'");
  assertLiteReplayThresholds(computeLiteReplayMetrics(base));

  const badCases: Array<[Partial<typeof base>, RegExp]> = [
    [{ outboundResearchPayloads: ['{"terms":"CANARY_PRIVATE_1"}'] }, /local_only Leak Rate/],
    [
      { aliasProbes: base.aliasProbes.map((p, idx) => ({ ...p, recalledInCrossChannelContext: idx < 18 })) },
      /Cross-Source Alias Recall/,
    ],
    [
      {
        substringIsolationProbes: [
          {
            sourceTarget: "张伟",
            counterpartyTested: "张伟民",
            secretPreferenceToken: "PREF_ZHANGWEI",
            observedPrompt: "错误注入了 PREF_ZHANGWEI",
          },
        ],
      },
      /Substring Cross-Person Leak/,
    ],
    [
      { counterEvidenceProbes: [{ caseId: "c1", suppressedDuplicateOrResurrection: false }] },
      /Counter-Evidence Suppression/,
    ],
    [
      {
        groupNoiseProbes: base.groupNoiseProbes.map((p, idx) => ({
          ...p,
          producedFalseActiveTodoOrAlert: idx < 2,
        })),
      },
      /Group Noise False-Alarm/,
    ],
    [
      { quietWakeEvents: [{ atMs: 1500, withinQuietHours: true, publishedUrgentOverride: false }] },
      /Quiet-Hours Empty Wakeups/,
    ],
  ];
  for (const [patch, expected] of badCases) {
    assert.throws(
      () => assertLiteReplayThresholds(computeLiteReplayMetrics({ ...base, ...patch })),
      expected
    );
  }
});
