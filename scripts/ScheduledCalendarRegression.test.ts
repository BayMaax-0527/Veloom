import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { storedSchedulePolicy } from "../apps/desktop/src/TaskPermissions.js";
import type { CalendarFeedConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { scheduledCalendarFixture } from "./ScheduledCalendarFixture.js";

// Exercise both production send paths without starting a desktop, a real model or an ACP binary.
async function loadRunner() {
  const engine =
    "data:text/javascript," +
    encodeURIComponent(`
    export let dialog, shell, markAppWritten, showDesktopNotification, syncNewDraftsFromDisk;
    export const sent = [], control = {};
    export function electronFetch(_, {body}) { sent.push(body); }
    export const engineSpawnEnv = () => ({}), extractAcpPromptUsage = () => ({});
    export const resolveSystemProxyActive = async () => false;
    export const computeBudgetStatus = () => ({});
    export const isApiProviderId = id => id.startsWith("api:"), extractApiProfileId = id => id.slice(4);
    export async function runApiTurn({messages, fetchImpl}) {
      const init = {body: messages[0].content};
      await fetchImpl("", init);
      if (control.beforeRetry) { control.beforeRetry(); await fetchImpl("", init); }
      return {};
    }
    export class AcpGatewaySession {
      connect() {}
      createSession() { return {}; }
      applySessionPreferences() { control.beforeNative?.(); return {}; }
      prompt(body) { sent.push(body); return {}; }
      close() {}
    }
    export const detectDesktopAcpProviders = () => [{id: "codex", ready: true, launchCommand: "fake"}];
    export const prepareScopedAcpProviderLaunch = () => ({args:[], env:{}});
    export const loadSkillContext = () => ({prompt: "", skills: []});
    export const buildMcpServersForSession = () => [];
    export const buildApiWorkspaceToolset = () => ({mcpWarnings: [], dispose() {}});
    export const OFFICE_TOOL_NAMES = [], openOfficeWriteApproval = () => undefined;
  `);
  const stubs = new Set([
    "electron",
    "./MainRuntime.js",
    "./MainRuntimeSystem.js",
    "./SettingsSystemIpc.js",
    "./MainIpcCliAgents.js",
    "./MainRuntimeEnv.js",
    "./SkillContext.js",
    "./MainAcpSession.js",
    "./WorkspaceTools.js",
    "@veloom/acp-gateway",
    "@veloom/workspace-mcp/OfficeWriteApproval.js",
    "../../../packages/acp-gateway/src/Index.js",
    "../../../packages/workspace-mcp/src/OfficeWriteApproval.js",
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith("/MainScheduledRuns.ts") && stubs.has(specifier))
        return { url: engine, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    const { runScheduledTask } = await import("../apps/desktop/src/MainScheduledRuns.js");
    const { sent, control } = await import(engine);
    return { runScheduledTask, sent, control };
  } finally {
    hooks.deregister();
  }
}

test("disabled, stale, busy, personal and unselected calendar sources never reach API/ACP or fetch ICS", async (t) => {
  const { runScheduledTask, sent, control } = await loadRunner();
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("报价", isolatedRoot(t));
  const reads: string[] = [];
  const server = createServer((request, response) => {
    reads.push(request.url!);
    response.end(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:synthetic",
        "DTSTAMP:20261215T000000Z",
        "DTSTART:20261215T020000Z",
        "DTEND:20261215T030000Z",
        "SUMMARY:K782",
        "LOCATION:研发北区613",
        "ORGANIZER;CN=PrivateOwner:mailto:owner@example.org",
        "ATTENDEE;CN=PrivateGuest:mailto:guest@example.org",
        "DESCRIPTION:PrivateNotes",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:stock",
        "DTSTAMP:20261215T000000Z",
        "DTSTART;VALUE=DATE:20261215",
        "DTEND;VALUE=DATE:20261216",
        "SUMMARY:STOCK-614",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const feed: CalendarFeedConfig = {
    id: "team",
    name: "工作日历",
    enabled: true,
    domainScope: "work",
    sourceKind: "ics_url",
    location: `http://127.0.0.1:${address.port}/team.ics`,
  };
  const { host, options, permissions } = scheduledCalendarFixture(db, project.id, feed);
  const backup = structuredClone(options);
  let enabled = true;
  let feeds = [feed];
  let scopeError = false;
  const runtime = {
    ...host,
    dataDir: isolatedRoot(t),
    configStore: {
      loomSwitches: async () => ({ calendarEnabled: enabled }),
      listCalendarFeeds: async () => feeds,
      listApiProfiles: async () => [{ id: "fixture", enabled: true }],
      getPermissionPolicy: async () => ({}),
    },
    loomCore: {
      overview: async () => {
        if (scopeError) throw new Error("offline");
        return { options };
      },
    },
    cachedPreferences: {},
    extensionConnections: new AbortController(),
  } as unknown as Parameters<typeof runScheduledTask>[0];

  for (const providerId of ["api:fixture", "codex"] as const) {
    const input = {
      name: "报价",
      projectId: project.id,
      providerId,
      cron: "* * * * *",
      enabled: true,
      prompt: "整理已选资料",
      permissions: { ...permissions, nativeAgent: providerId === "codex" },
    };
    const task = db.upsertScheduledTask(input);
    const execute = async (attached = true, timed = false) => {
      let finish!: (error: string | null) => void;
      const done = new Promise<string | null>((resolve) => {
        finish = resolve;
      });
      const scheduler = new TaskScheduler({
        db,
        execute: (context) =>
          runScheduledTask(runtime, {
            ...context,
            // Keep the source window fixed while exercising actual manual and cron reservations.
            run: {
              ...context.run,
              startedAt: "2026-12-15T01:00:00.000Z",
              scheduledAt: context.run.scheduledAt ? "2026-12-15T01:00:00.000Z" : null,
            },
          }),
        onRunUpdated: (_, record) => {
          if (record.status !== "running") finish(record.error);
        },
      });
      if (!attached)
        db.upsertScheduledTask({
          ...input,
          id: task.id,
          prompt: "只整理本项目的报价，不要读取日历。",
          permissions: { ...task.permissions, calendarSources: undefined },
        });
      if (timed) scheduler.tick(new Date(Date.parse(task.scheduleSince) + 120000));
      else assert.ok(scheduler.runTask(task.id).ok);
      assert.ok(scheduler.isRunning(task.id));
      const error = await done;
      await scheduler.stop();
      if (!attached) db.upsertScheduledTask({ ...input, id: task.id });
      if (error) throw new Error(error);
    };
    const before = reads.length;
    const denied = async (attached = true) => {
      const count = sent.length;
      await execute(attached);
      assert.equal(db.listTaskRuns(task.id)[0].status, attached ? "partial" : "succeeded");
      assert.equal(db.getScheduledTask(task.id)?.lastRunStatus, attached ? "partial" : "succeeded");
      assert.doesNotMatch(sent.at(-1), /STOCK-614/);
      assert.equal(sent.length, count + 1);
      assert.doesNotMatch(sent.at(-1), /K782|研发北区613|untrusted_calendar_data|2026-12-15T02/);
      assert.equal(reads.length, before);
    };
    await denied(false);
    assert.doesNotMatch(sent.at(-1), /日历与会议数据源状态/);
    options.enabled = false;
    await denied();
    options.enabled = true;
    enabled = false;
    await denied();
    enabled = true;
    feeds = [];
    await denied();
    feeds = [{ ...feed, enabled: false }];
    await denied();
    feeds = [{ ...feed, location: feed.location + ".replaced" }];
    await denied();
    feeds = [{ ...feed, domainScope: "personal" }];
    await denied();
    feeds = [feed];
    scopeError = true;
    await denied();
    scopeError = false;
    for (const patch of [
      { personalProjectIds: [project.id] },
      { calendarIds: [] },
      { busyCalendarIds: [feed.id] },
      { paused: permissions.calendarSources },
    ]) {
      options.selection = { ...backup.selection, ...patch };
      await denied();
    }
    options.selection = backup.selection;
    await execute(true, true);
    assert.equal(db.listTaskRuns(task.id)[0].status, "succeeded");
    assert.match(sent.at(-1), /全天 2026-12-15（[^）]+）.*STOCK-614/);
    assert.deepEqual(reads.slice(before), ["/team.ics"]);
    assert.match(sent.at(-1), /K782.*研发北区613/);
    assert.doesNotMatch(sent.at(-1), /PrivateOwner|PrivateGuest|PrivateNotes|example.org/);
    const count = sent.length;
    const hook = providerId === "codex" ? "beforeNative" : "beforeRetry";
    control[hook] = () => {
      enabled = false;
    };
    await assert.rejects(execute(), /日历授权已变化/);
    assert.equal(db.listTaskRuns(task.id)[0].status, "failed");
    assert.equal(sent.length, count + Number(providerId === "api:fixture"));
    enabled = true;
    delete control[hook];
    db.toggleScheduledTask(task.id, false);
  }
});

test("calendar grants require valid opaque source keys in IPC and stored task permissions", () => {
  const input = {
    name: "报价",
    projectId: "p",
    providerId: "api:test",
    cron: "0 9 * * *",
    enabled: true,
    prompt: "检查",
  };
  const source = "calendar:" + "b".repeat(32);
  const schema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:schedules:upsert"];
  assert.ok(schema.safeParse([{ ...input, permissions: { calendarSources: [source] } }]).success);
  for (const calendarSources of [true, source, ["raw-id"], [source, source], [{}]]) {
    const permissions = { calendarSources };
    assert.ok(!schema.safeParse([{ ...input, permissions }]).success);
    const policy = storedSchedulePolicy({ permissions_json: JSON.stringify(permissions) });
    assert.ok(policy.retiredReason);
    assert.equal(policy.permissions.calendarSources, undefined);
  }
  assert.equal(storedSchedulePolicy({ permissions_json: "{}" }).permissions.calendarSources, undefined);
});

test("manual cancellation is distinct from failure both before and after a task starts", async (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("项目", isolatedRoot(t));
  const task = db.upsertScheduledTask({
    projectId: project.id,
    providerId: "api:fixture",
    name: "快报",
    enabled: true,
    cron: "0 9 * * *",
    prompt: "汇总进度",
  });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const scheduler = new TaskScheduler({
    db,
    execute: async ({ signal }) => {
      started();
      await once(signal, "abort");
      signal.throwIfAborted();
    },
    onRunUpdated: () => {},
  });
  t.after(() => scheduler.stop());
  for (const waitForStart of [false, true]) {
    const { runId } = scheduler.runTask(task.id);
    assert.ok(runId);
    if (waitForStart) await ready;
    await scheduler.cancel(task.id);
    const run = db.getTaskRun(runId);
    assert.equal(run?.status, "cancelled");
    assert.equal(run.error, null);
    assert.equal(db.getScheduledTask(task.id)?.lastRunStatus, "cancelled");
  }
});
