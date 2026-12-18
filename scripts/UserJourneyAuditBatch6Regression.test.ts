import { scheduledCalendarFixture } from "./ScheduledCalendarFixture.js";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { extractSafeGlossaryTerms } from "../apps/desktop/src/LoomGlossaryTerms.js";
import {
  assertApiProfileCredentialsAvailable,
  formatRuntimePrerequisiteGuidance,
} from "../apps/desktop/src/PluginRuntimePrerequisites.js";
import { buildScheduledPrompt } from "../apps/desktop/src/ScheduledContext.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { SpeechService } from "../apps/desktop/src/SpeechService.js";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import { CoreDeliveryReview } from "../packages/ui/src/components/CoreDeliveryReview.js";
import { readReviews, ReviewContent } from "../packages/ui/src/components/CoreDeliveryReviewParts.js";
import { OfficeConnectorsPanel } from "../packages/ui/src/components/OfficeConnectorsPanel.js";
import { ScheduleTaskHistory } from "../packages/ui/src/components/ScheduleRunDetails.js";
import { ScheduleTaskEditor } from "../packages/ui/src/components/ScheduleTaskEditor.js";

test("P0-10 & P2-10: Backup restore preserves locally paused scheduled tasks, advances schedule_since to prevent missed-slot burst runs, and reconciles local run summaries", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b6-backup-")));
  try {
    const srcDir = join(dir, "src");
    const dstDir = join(dir, "dst");
    const freshDir = join(dir, "fresh");
    const projectRoot = join(dir, "workspace");
    await writeFile(join(dir, "keep"), "");

    // 1. Export backup where task1 and task2 were enabled 14 days ago
    const srcDb = new VeloomDatabase(join(srcDir, "veloom.sqlite"));
    const proj = srcDb.upsertProject("项目A", projectRoot);
    const t1 = srcDb.upsertScheduledTask({
      projectId: proj.id,
      name: "每小时简报",
      cron: "0 * * * *",
      enabled: true,
      providerId: "api:prof1",
      prompt: "汇总进展",
    });
    const t2 = srcDb.upsertScheduledTask({
      projectId: proj.id,
      name: "每日巡检",
      cron: "0 * * * *",
      enabled: true,
      providerId: "api:prof1",
      prompt: "巡检状态",
    });
    srcDb["db"]
      .prepare(
        "UPDATE scheduled_tasks SET schedule_since = '2026-12-01T00:00:00.000Z', updated_at = '2026-12-01T00:00:00.000Z'"
      )
      .run();
    srcDb.close();

    const { buffer } = await exportSanitizedBackupBuffer({ dataDir: srcDir });

    // 2. Restore into a brand-new machine (freshDir): enabled tasks advance schedule_since >= beforeFreshIso (zero burst)
    const beforeFreshIso = new Date().toISOString();
    const restoredFresh = await restoreSanitizedBackupBuffer({ dataDir: freshDir, zipBuffer: buffer });
    assert.equal(restoredFresh.ok, true, restoredFresh.error);
    const checkFreshDb = new VeloomDatabase(join(freshDir, "veloom.sqlite"));
    try {
      const freshT1 = checkFreshDb.getScheduledTask(t1.id);
      assert.equal(freshT1?.enabled, true);
      assert.ok((freshT1?.scheduleSince ?? "") >= beforeFreshIso);
      let freshTriggered = 0;
      const freshScheduler = new TaskScheduler({
        db: checkFreshDb,
        execute: async () => {
          freshTriggered += 1;
        },
        onRunUpdated: () => {},
        now: () => new Date(),
      });
      freshScheduler.tick();
      assert.equal(
        freshTriggered,
        0,
        "Freshly restored schedules must not burst-run missed historical slots"
      );
    } finally {
      checkFreshDb.close();
    }

    // 3. Same-machine re-restore: seed dstDir from backup, locally pause t1 & run t2, then restore the older backup again
    const initialSeed = await restoreSanitizedBackupBuffer({ dataDir: dstDir, zipBuffer: buffer });
    assert.equal(initialSeed.ok, true, initialSeed.error);
    const dstDb = new VeloomDatabase(join(dstDir, "veloom.sqlite"));
    dstDb.toggleScheduledTask(t1.id, false);
    const localT2 = dstDb.getScheduledTask(t2.id)!;
    const localRun = dstDb.createTaskRun(localT2, null, null);
    assert.ok(localRun);
    dstDb.finishTaskRun(localRun!.id, localT2.id, {
      status: "succeeded",
      summary: "本机最新运行成功",
      output: "完成",
    });
    dstDb.close();

    const beforeReRestoreIso = new Date().toISOString();
    const restoredSameMachine = await restoreSanitizedBackupBuffer({ dataDir: dstDir, zipBuffer: buffer });
    assert.equal(restoredSameMachine.ok, true, restoredSameMachine.error);

    const checkDstDb = new VeloomDatabase(join(dstDir, "veloom.sqlite"));
    try {
      const afterT1 = checkDstDb.getScheduledTask(t1.id);
      assert.equal(afterT1?.enabled, false, "Locally paused task MUST remain paused after backup restore");

      const afterT2 = checkDstDb.getScheduledTask(t2.id);
      assert.equal(afterT2?.enabled, true);
      assert.ok(
        (afterT2?.scheduleSince ?? "") >= beforeReRestoreIso,
        `Enabled restored task scheduleSince (${afterT2?.scheduleSince}) must advance to restore instant (>= ${beforeReRestoreIso})`
      );
      // P2-10: Local newer run summary must be preserved instead of rolled back to null
      assert.equal(afterT2?.lastRunStatus, "succeeded");
      assert.ok(afterT2?.lastRunAt);
    } finally {
      checkDstDb.close();
    }

    // P2-10 UI: ScheduleTaskHistory explains backup-restored summary when local run log table is empty
    const historyHtml = renderToStaticMarkup(
      createElement(ScheduleTaskHistory, {
        task: {
          ...t2,
          lastRunAt: "2026-12-14T10:00:00.000Z",
          lastRunStatus: "succeeded",
        },
        providers: new Map([["api:prof1", "DeepSeek"]]),
        onSaveOutput: () => {},
      })
    );
    assert.match(historyHtml, /加载运行记录/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-21, P2-13 & P1-9: credentialsUnavailable blocks scheduled run clearly, missing ref paths give friendly Chinese guidance, ScheduleTaskEditor honors backgroundProviderId, and calendar brief injects read-only events", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b6-sched-")));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    try {
      const proj = db.upsertProject("工作空间", dir);
      const icsPath = join(dir, "work.ics");
      const { host, permissions } = scheduledCalendarFixture(db, proj.id, {
        id: "cal-1",
        name: "研发日历",
        sourceKind: "ics_file",
        location: icsPath,
        enabled: true,
        domainScope: "work",
      });
      const task = db.upsertScheduledTask({
        projectId: proj.id,
        name: "工作日晨间简报",
        permissions,
        cron: "50 8 * * 1-5",
        enabled: true,
        providerId: "api:restored-prof",
        prompt: "生成今日日历会议与晨间简报",
      });
      const run = db.createTaskRun(task, null, null)!;

      // 1. P1-21: credentialsUnavailable API profile fails fast before LLM call with clear Chinese prompt
      assert.throws(
        () =>
          assertApiProfileCredentialsAvailable(
            { name: "DeepSeek 生产", credentialsUnavailable: true },
            "schedule"
          ),
        /凭据不可用.*模型与用量.*直连 API.*补齐后再运行/
      );
      assert.throws(
        () =>
          assertApiProfileCredentialsAvailable(
            { name: "DeepSeek 生产", credentialsUnavailable: true },
            "chat"
          ),
        /凭据不可用.*模型与用量.*直连 API.*补齐后再发送/
      );
      assert.doesNotThrow(() =>
        assertApiProfileCredentialsAvailable(
          { name: "Ollama 本地", credentialsUnavailable: false },
          "schedule"
        )
      );

      // 2. P2-13: Missing docPaths / mindmapPath / externalPaths report friendly Chinese message (zero raw ENOENT)
      const taskMissingDoc = { ...task, docPaths: ["已被删除的周报.md"] };
      await assert.rejects(
        () =>
          buildScheduledPrompt({
            task: taskMissingDoc,
            project: proj,
            run,
            signal: new AbortController().signal,
            emit: () => {},
          }),
        (err: Error) => {
          assert.match(err.message, /找不到定时任务引用的项目参考文档「已被删除的周报.md」/);
          assert.doesNotMatch(err.message, /ENOENT/);
          return true;
        }
      );

      const taskMissingExt = { ...task, externalPaths: [join(dir, "missing-external.md")] };
      await assert.rejects(
        () =>
          buildScheduledPrompt({
            task: taskMissingExt,
            project: proj,
            run,
            signal: new AbortController().signal,
            emit: () => {},
          }),
        (err: Error) => {
          assert.match(err.message, /找不到定时任务引用的外部参考资料「missing-external.md」/);
          assert.doesNotMatch(err.message, /ENOENT/);
          return true;
        }
      );

      // 3. P1-9: Morning briefing prompt receives real read-only ICS calendar snapshot (or honest unconfigured notice)
      const noCalBuilt = await buildScheduledPrompt(
        {
          task,
          project: proj,
          run: { ...run, startedAt: "2026-12-15T01:00:00.000Z", scheduledAt: "2026-12-15T01:00:00.000Z" },
          signal: new AbortController().signal,
          emit: () => {},
        },
        { ...host, configStore: { ...host.configStore, listCalendarFeeds: async () => [] } }
      );
      assert.match(noCalBuilt.prompt, /尚未在「插件与连接 → 日历与会议上下文」配置已启用的工作日程源/);

      await writeFile(
        icsPath,
        [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Veloom//Test//CN",
          "BEGIN:VEVENT",
          "UID:b6-ev-1@veloom.test",
          "DTSTAMP:20261215T000000Z",
          "DTSTART:20261215T020000Z",
          "DTEND:20261215T030000Z",
          "SUMMARY:架构评审周会",
          "LOCATION:A座302会议室",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n")
      );
      const withCalBuilt = await buildScheduledPrompt(
        {
          task,
          project: proj,
          run: { ...run, startedAt: "2026-12-15T01:00:00.000Z", scheduledAt: "2026-12-15T01:00:00.000Z" },
          signal: new AbortController().signal,
          emit: () => {},
        },
        host
      );
      assert.match(withCalBuilt.prompt, /已接入只读日历快照/);
      assert.match(withCalBuilt.prompt, /架构评审周会/);
      assert.match(withCalBuilt.prompt, /A座302会议室/);

      // 4. P1-9 UI: ScheduleTaskEditor prefers backgroundProviderId + backgroundModelId over chat defaultProviderId
      const editorHtml = renderToStaticMarkup(
        createElement(ScheduleTaskEditor, {
          project: proj,
          providers: [
            { id: "api:chat", label: "主对话模型", kind: "api", ready: true, installed: true },
            { id: "api:bg", label: "后台轻量模型", kind: "api", ready: true, installed: true },
          ] as never,
          defaultProviderId: "api:chat",
          defaultModelId: "gpt-5",
          backgroundProviderId: "api:bg",
          backgroundModelId: "deepseek-chat",
          onCancel: () => {},
          onSaved: () => {},
          hidden: false,
        })
      );
      assert.ok(editorHtml.includes('value="api:bg" selected=""'), editorHtml);
      assert.match(editorHtml, /deepseek-chat/);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-1, P1-11 & P1-12: bare-metal runtime guidance, calendar connector IPC/UI parity, and multi-channel CLI/MCP delivery review UI", async () => {
  // 1. P2-1: Actionable Chinese runtime prerequisite messages on bare-metal macOS
  const npxHint = formatRuntimePrerequisiteGuidance("npx", "spawn npx ENOENT");
  assert.ok(npxHint?.includes("Node.js"));
  const uvxHint = formatRuntimePrerequisiteGuidance("/usr/local/bin/uvx", "uvx: command not found");
  assert.ok(uvxHint?.includes("uv"));
  const pyHint = formatRuntimePrerequisiteGuidance("python3", "未找到 python3");
  assert.ok(pyHint?.includes("Python 3"));
  assert.equal(formatRuntimePrerequisiteGuidance("npx", "HTTP 401 Unauthorized"), null);

  // 2. P1-11: IpcSchemas registers testCalendarFeed & pickCalendarIcsFile, and OfficeConnectorsPanel updated caption
  assert.ok(DEFAULT_IPC_ARGS_SCHEMAS["veloom:ext:testCalendarFeed"]);
  assert.ok(DEFAULT_IPC_ARGS_SCHEMAS["veloom:ext:pickCalendarIcsFile"]);
  assert.equal(
    DEFAULT_IPC_ARGS_SCHEMAS["veloom:ext:testCalendarFeed"].safeParse([
      {
        name: "研发日历",
        sourceKind: "ics_url",
        location: "https://calendar.example.com/team.ics",
        enabled: true,
        domainScope: "work",
      },
    ]).success,
    true
  );
  const connectorsHtml = renderToStaticMarkup(createElement(OfficeConnectorsPanel, { mode: "all" }));
  assert.match(connectorsHtml, /向经原件核实的单一对象发送独立邮件/);

  // 3. P1-12: Multi-channel CLI/MCP plugin dispatch passes readReviews without mail thread & renders channel labels
  const cliProposal: CoreProposal = {
    id: "prop-cli-1",
    request: "req-1",
    kind: "draft",
    state: "preview",
    title: "同步排期至钉钉群",
    why: "群内询问排期",
    target: "研发协同群 · 排期确认 · dingtalk://chat/1",
    targetRef: "ev-cli-1",
    refs: ["ev-cli-1"],
    body: "本周五下午三点完成灰度发布。",
    due: "",
    priority: "high",
    options: [],
    risk: "",
    edited: false,
  };
  const cliDoc: CoreDocument = {
    id: "doc-cli-1",
    revision: 2,
    author: "model",
    createdAt: "2026-12-15T01:00:00.000Z",
    note: "",
    domain: "work",
    status: "current",
    title: "灰度排期",
    body: "排期已定",
    conclusion: "需同步至群",
    proposals: [cliProposal],
    period: "2026Q4",
    group: "平台组",
    topic: "灰度发布",
    unknowns: [],
    reasons: [],
    decisions: [],
    links: [],
    evidence: [
      {
        id: "ev-cli-1",
        source: "cli:dingtalk",
        origin: "orig-1",
        version: "v1",
        locator: "dingtalk://chat/1",
        title: "排期确认",
        when: "2026-12-15T00:30:00.000Z",
        actor: "张三",
        quote: "请问灰度发布定在什么时候？",
        start: 0,
        end: 14,
        positions: ["dingtalk://chat/1"],
        type: "request",
        subject: "陈澈",
        attribute: "灰度时间",
        value: "确认时间",
        effective: "",
      },
    ],
  };

  const choiceHtml = renderToStaticMarkup(
    createElement(CoreDeliveryReview, {
      doc: cliDoc,
      disabled: false,
      onRefresh: async () => {},
    })
  );
  assert.match(choiceHtml, /发送至通道/);
  assert.match(choiceHtml, /审阅发送/);

  const pluginReviewView: DeliveryReview = {
    reviewId: "rev-cli-1",
    channel: "plugin_cli",
    item: { id: cliDoc.id, revision: cliDoc.revision, proposal: cliProposal.id },
    kind: "draft",
    title: cliProposal.title,
    target: "研发协同群",
    from: "钉钉 CLI 连接器",
    subject: "排期确认",
    body: cliProposal.body,
    risk: "",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const checked = await readReviews(
    {
      async deliveryReview() {
        return pluginReviewView;
      },
    },
    cliDoc,
    [cliProposal]
  );
  assert.equal(checked.errors.length, 0, checked.errors.join("; "));
  assert.equal(checked.ready.length, 1);

  const reviewContentHtml = renderToStaticMarkup(createElement(ReviewContent, { entry: checked.ready[0]! }));
  assert.match(reviewContentHtml, /接收对象/);
  assert.match(reviewContentHtml, /发送通道/);
  assert.match(reviewContentHtml, /关联事项/);
  assert.doesNotMatch(reviewContentHtml, /原线程/);
});

test("P2-5: extractSafeGlossaryTerms keeps only non-sensitive work proper nouns and SpeechService excludes credentialsUnavailable cloud profiles", async () => {
  const mkDoc = (partial: Partial<CoreDocument>): CoreDocument => ({
    id: "d1",
    revision: 1,
    author: "model",
    createdAt: "2026-12-15T01:00:00.000Z",
    note: "",
    domain: "work",
    status: "current",
    title: "标题",
    body: "机密正文 980 万元 user@secret.test",
    conclusion: "",
    proposals: [],
    period: "2026Q4",
    group: "星云架构组",
    topic: "Veloom引擎",
    unknowns: [],
    reasons: [],
    decisions: [],
    links: [],
    evidence: [],
    ...partial,
  });

  const terms = extractSafeGlossaryTerms([
    mkDoc({ group: "星云架构组", topic: "Veloom引擎", risk: "" }),
    mkDoc({ id: "d2", group: "涉密并购组", topic: "蓝杉底价", risk: "含未公开底价" }),
    mkDoc({ id: "d3", domain: "personal", group: "家庭账单", topic: "体检预约" }),
    mkDoc({ id: "d4", group: "带数字2026", topic: "alice@example.com" }),
  ]);
  assert.deepEqual(terms, ["星云架构组", "Veloom引擎"]);

  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b6-speech-")));
  try {
    const svc = new SpeechService({
      appRoot: dir,
      dataDir: dir,
      fetchImpl: fetch,
      glossary: () => terms,
      getPreferences: () => ({
        engine: "cloud_api",
        downloadSource: "auto",
        language: "auto",
        inputDeviceId: null,
        cloudProfileId: null,
        cloudModel: "",
        injectLoomGlossary: true,
      }),
      listApiProfiles: async () => [
        {
          id: "unrestored-openai",
          name: "OpenAI (待补密钥)",
          protocol: "openai-compatible",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "placeholder",
          models: ["gpt-4o-mini"],
          defaultModel: "gpt-4o-mini",
          enabled: true,
          credentialsUnavailable: true,
        },
      ],
      emitInstallProgress: () => {},
      emitSessionEvent: () => {},
    });
    const status = await svc.getStatus();
    assert.equal(
      status.cloudProfiles.length,
      0,
      "credentialsUnavailable profile must not appear as usable cloud speech profile"
    );
    const started = await svc.startSession({ engine: "cloud_api" });
    assert.equal(started.ok, false);
    assert.match(started.error ?? "", /未找到可用的 OpenAI 或 Gemini/);
    svc.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
