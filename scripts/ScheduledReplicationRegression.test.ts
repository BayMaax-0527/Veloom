import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type { ScheduledTaskRunRecord } from "@veloom/shared";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { DESKTOP_MIGRATIONS, runDesktopMigrations } from "../apps/desktop/src/DatabaseMigrations.js";
import { hasNativeFileSandbox } from "../apps/desktop/src/OsSandboxRunner.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import { SessionScratchWorkspace } from "../apps/desktop/src/SessionScratchWorkspace.js";
import { allowsScheduledTool } from "../apps/desktop/src/TaskPermissions.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

// The actual scheduled runner builds both toolsets. Replace the two transports and the native socket only.
const engine =
  "data:text/javascript," +
  encodeURIComponent(`
  export const control = {};
  export const isApiProviderId = id => id.startsWith("api:");
  export const extractApiProfileId = id => id.slice(4);
  export const engineSpawnEnv = () => ({}), extractAcpPromptUsage = () => ({});
  export const resolveSystemProxyActive = async () => false;
  export const computeBudgetStatus = () => ({});
  export let electronFetch, showDesktopNotification, syncNewDraftsFromDisk;
  export const markAppWritten = () => {};
  export async function runApiTurn({systemPrompt, messages, tools, executeTool}) {
    control.tools = tools.map(t=>t.name);
    await control.turn(systemPrompt + messages[0].content, executeTool);
    return {stopReason:"end_turn"};
  }
  export class AcpGatewaySession {
    connect() {}
    createSession({mcpServers,additionalDirectories}) {
      if(additionalDirectories?.length) throw Error("read-only inputs must not become write roots");
      control.host = mcpServers[0].env.find(row=>row.name==="VELOOM_HOST_TOOLS")?.value;
      return {sessionId:"local"};
    }
    applySessionPreferences() { return {}; }
    async prompt(body, signal) {
      await control.turn(body, (name,args)=>control.execute(name,args,signal));
      return {stopReason:"end_turn"};
    }
    close() {}
  }
  export const detectDesktopAcpProviders = () => [{id:"codex", ready:true, launchCommand:"fake"}];
  export const prepareScopedAcpProviderLaunch = () => ({args:[], env:{}});
  export const OFFICE_TOOL_NAMES = [];
  export function openOfficeWriteApproval(_approve,_onWrite,_loom,execute) {
    control.execute=execute;
    control.onWrite=_onWrite;
    return {endpoint:"local",close(){}};
  }
`);
const electron =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const mocked = new Set([
  "./MainRuntime.js",
  "./MainRuntimeSystem.js",
  "./SettingsSystemIpc.js",
  "./MainIpcCliAgents.js",
  "./MainRuntimeEnv.js",
  "@veloom/acp-gateway",
  "@veloom/workspace-mcp/OfficeWriteApproval.js",
  "../../../packages/acp-gateway/src/Index.js",
  "../../../packages/workspace-mcp/src/OfficeWriteApproval.js",
]);
const hook = registerHooks({
  resolve(name, ctx, next) {
    if (name === "electron") return { shortCircuit: true, url: electron };
    if (ctx.parentURL?.endsWith("/MainScheduledRuns.ts") && mocked.has(name))
      return { shortCircuit: true, url: engine };
    return next(name, ctx);
  },
});
const { runScheduledTask } = await import("../apps/desktop/src/MainScheduledRuns.js").finally(() =>
  hook.deregister()
);
type Execute = (name: string, args: Record<string, unknown>) => Promise<ApiToolExecResult>;
const { control } = (await import(engine)) as {
  control: {
    turn: (prompt: string, execute: Execute) => Promise<void>;
    tools: string[];
    host: string;
    onWrite: (path: string) => void;
  };
};

test("v10 schedules and their original manual results survive binding support", () => {
  const raw = new DatabaseSync(":memory:");
  try {
    runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.filter((step) => step.version <= 10) });
    raw.exec(`INSERT INTO projects(id,name,path,created_at,last_opened_at) VALUES ('p','demo','/demo','a','b');
      INSERT INTO scheduled_tasks(id,project_id,name,cron,provider_id,prompt,created_at,updated_at)
      VALUES ('t','p','day','0 9 * * *','api:fixture','summarize','a','b');
      INSERT INTO scheduled_task_runs(id,task_id,project_id,provider_id,status,started_at,output)
      VALUES ('r','t','p','api:fixture','succeeded','a','saved');`);
    runDesktopMigrations(raw);
    assert.equal(raw.prepare("SELECT selected_skill_id FROM scheduled_tasks").get()?.selected_skill_id, null);
    assert.deepEqual(
      { ...raw.prepare("SELECT output,replication_json FROM scheduled_task_runs").get() },
      { output: "saved", replication_json: null }
    );
  } finally {
    raw.close();
  }
});

for (const providerId of ["api:fixture", "codex"] as const) {
  test(
    "scheduled " + providerId + " resumes the original period after restart without republishing",
    async (t) => {
      const root = isolatedRoot(t);
      const workspace = join(root, "project"),
        dataDir = join(root, "data");
      await mkdir(workspace);
      await mkdir(dataDir);
      const dbPath = join(dataDir, "scheduled.sqlite");
      let db = new VeloomDatabase(dbPath);
      t.after(() => db.close());
      const project = db.upsertProject("月度", workspace);
      const skillPath = join(root, "SKILL.md");
      await writeFile(skillPath, "原月报的净额为实收金额扣除退款");
      const detail = join(workspace, "起始明细.csv");
      const supplement = join(root, "增补明细.csv");
      const result = join(workspace, "核对明细.csv");
      const renamed = "华北 部门报表";
      await writeFile(detail, "amount\n62\n");
      await writeFile(join(workspace, "~$锁定.xlsx"), "ignore");
      const task = db.upsertScheduledTask({
        name: "报表",
        projectId: project.id,
        providerId,
        enabled: true,
        cron: "0 9 2 * *",
        prompt: "",
        selectedSkillId: "managed-A",
        permissions: { projectWrites: true, nativeAgent: providerId === "codex" },
      });
      let ready = true;
      let installs = 0;
      const portableRuntimeService = {
        scratch: new SessionScratchWorkspace(dataDir),
        isReady: async () => ready,
        install: async () => {
          installs++;
          return { ok: true };
        },
        installPackages: async () => {
          installs++;
          return { ok: true };
        },
        async runPython(input: {
          requireNetworkIsolation: boolean;
          authorizedLocalPaths: Set<string>;
          runId: string;
        }) {
          assert.equal(input.requireNetworkIsolation, true);
          assert.ok(input.authorizedLocalPaths.has(detail));
          assert.ok(input.authorizedLocalPaths.has(supplement));
          assert.ok(!input.authorizedLocalPaths.has(result));
          assert.equal(input.runId, original.id);
          return { ok: true, stdout: "62" };
        },
      };
      const configStore = {
        getPermissionPolicy: async () => ({}),
        listApiProfiles: async () => [
          { id: "fixture", baseUrl: "https://example.invalid", models: ["fixture"], enabled: true },
        ],
        listSkills: async () => [
          { name: renamed, scope: "project", path: join(root, "unrelated.md") },
          {
            name: renamed,
            scope: "global",
            kind: "replication",
            managedPersonalId: "managed-A",
            path: skillPath,
            shards: [{ name: "group" }],
          },
        ],
        listPlugins: async () => [],
        async readPersonalSkillShard(id: string, name: string) {
          assert.equal(id, "managed-A");
          assert.equal(name, "group");
          return "原报表与明细按部门代码对应";
        },
      };
      let resolve!: (run: ScheduledTaskRunRecord) => void;
      const next = () =>
        new Promise<ScheduledTaskRunRecord>((done) => {
          resolve = done;
        });
      const events: string[] = [];
      function start() {
        const rt = {
          db,
          dataDir,
          workspaceMcpScript: "workspace.cjs",
          configStore,
          portableRuntimeService,
          jobRegistry: { disposeSession: async () => {} },
          extensionConnections: new AbortController(),
          cachedPreferences: {},
        } as unknown as Parameters<typeof runScheduledTask>[0];
        return new TaskScheduler({
          db,
          execute: (ctx) => runScheduledTask(rt, ctx),
          onRunUpdated: (_, run) => {
            events.push(run.status);
            if (run.status !== "running") resolve(run);
          },
        });
      }
      let scheduler = start();
      const year = new Date().getFullYear() + 1;
      const trigger = new Date(year, 0, 2, 9);
      const first = next();
      control.turn = async (prompt, execute) => {
        assert.ok(prompt.includes("原月报的净额为实收金额扣除退款"));
        assert.ok(prompt.includes("参数对照表中的事实"));
        assert.match(prompt, /先按所选工作的核心复刻逻辑.*本期数据和内容.*再参考参数对照表/);
        assert.ok(prompt.includes("以用户当前目标为准"));
        assert.match(prompt, /差异先查证.*缺少依据.*改变业务口径.*集中询问/);
        assert.ok(prompt.includes("起始明细.csv") && !prompt.includes("~$锁定"));
        assert.ok(!prompt.includes("veloom_update_goal"));
        assert.ok(prompt.includes(trigger.toISOString()));
        if (providerId === "codex") {
          assert.match(control.host, /document_render/);
          assert.doesNotMatch(control.host, /goal|skill_save/);
        } else {
          assert.ok(control.tools.includes("veloom_ask_user"));
          assert.ok(control.tools.includes("veloom_document_render"));
          assert.ok(!control.tools.includes("veloom_save_personal_skill"));
        }
        assert.equal(
          (await execute("veloom_read_skill", { name: renamed, shard: "group" })).outputText,
          "原报表与明细按部门代码对应"
        );
        assert.ok(
          (await execute("veloom_run_python", { action: "install_packages", packages: ["extra"] })).isError
        );
        ready = false;
        assert.ok((await execute("veloom_run_python", { code: "print(1)" })).isError);
        assert.equal(installs, 0);
        ready = true;
        await writeFile(result, "amount\n62\n");
        assert.ok((await execute("veloom_present_files", { files: [{ path: skillPath }] })).isError);
        assert.ok(
          !(await execute("veloom_present_files", { files: [{ path: result, description: "待补税额" }] }))
            .isError
        );
        for (let i = 0; i < 2; i++)
          await execute("veloom_ask_user", {
            question: "请补交价税明细",
            options: [{ label: "以含税记账" }],
          });
      };
      scheduler.tick(new Date(year, 0, 2, 9, 1));
      const original = await first;
      assert.equal(original.status, "partial", original.error ?? original.summary);
      assert.equal(original.scheduledAt, trigger.toISOString());
      assert.equal(original.replication?.question, "请补交价税明细\n以含税记账");
      assert.equal(original.replication?.files?.length, 1);
      await scheduler.stop();
      db.close();
      db = new VeloomDatabase(dbPath);
      scheduler = start();
      const following = next();
      control.turn = async (prompt) => {
        assert.ok(!prompt.includes("以含税记账"));
        assert.ok(!prompt.includes("增补明细.csv"));
        assert.ok(prompt.includes("previousDeliveries"));
        assert.ok(!prompt.split('"paths":')[1]?.split("]")[0]?.includes("核对明细.csv"));
      };
      scheduler.tick(new Date(year, 1, 2, 9, 1));
      const feb = await following;
      assert.equal(feb.status, "succeeded", feb.error ?? feb.summary);
      await setImmediate();
      await writeFile(supplement, "tax\n8\n");
      const continued = next();
      control.turn = async (prompt, execute) => {
        assert.ok(prompt.includes(trigger.toISOString()) && prompt.includes("本期按含税记账"));
        assert.ok(!prompt.includes("13812345678"), "scheduled answers must use the active privacy route");
        assert.match(prompt, /\[\[VPII_[0-9a-f]{8}_PHONE_\d+\]\]/);
        assert.ok(prompt.includes("增补明细.csv") && prompt.includes("起始明细.csv"));
        assert.ok(!prompt.split('"paths":')[1]?.split("]")[0]?.includes("核对明细.csv"));
        assert.ok(prompt.includes('"alreadyDelivered":["核对明细.csv"]'));
        if (hasNativeFileSandbox()) {
          const analysis = await execute("veloom_run_python", { code: "print(62)" });
          assert.ok(!analysis.isError, analysis.outputText);
          assert.equal(JSON.parse(analysis.outputText).stdout, "62");
        }
        if (providerId === "codex") {
          const item = () => db.getTaskRun(original.id)?.replication?.files?.[0];
          assert.equal(item()?.description, "待补税额");
          await writeFile(result, "amount,tax\n62,8\n");
          control.onWrite(result);
          assert.equal(item()?.id, original.replication?.files?.[0]?.id);
          assert.equal(item()?.description, undefined);
        }
        await execute("veloom_present_files", { files: [{ path: "核对明细.csv", description: "含税核算" }] });
      };
      const retry = {
        runId: original.id,
        answer: "本期按含税记账，候选人手机号是 13812345678，请安排面试。",
        paths: [supplement],
      };
      assert.equal(scheduler.runTask(task.id, null, retry).runId, original.id);
      assert.equal(scheduler.runTask(task.id, null, retry).ok, false);
      const finished = await continued;
      assert.equal(finished.status, "succeeded", finished.error ?? finished.summary);
      assert.equal(finished.startedAt, original.startedAt);
      assert.equal(finished.scheduledAt, original.scheduledAt);
      assert.equal(finished.replication?.files?.length, 1);
      assert.equal(finished.replication?.files?.[0]?.id, original.replication?.files?.[0]?.id);
      assert.equal(finished.replication?.files?.[0]?.description, "含税核算");
      assert.equal(finished.replication?.answers?.length, 1);
      assert.equal(finished.replication?.question, undefined);
      await scheduler.stop();
      assert.equal(scheduler.runTask(task.id, null, retry).ok, false);
      assert.equal(db.listTaskRuns(task.id).length, 2);
      assert.equal(db.getScheduledTask(task.id)?.lastScheduledAt, feb.scheduledAt);
      assert.deepEqual(db.getScheduledTask(task.id)?.externalPaths, []);
      assert.deepEqual(events, ["running", "partial", "running", "succeeded", "running", "succeeded"]);
      const readOnly = { ...task, permissions: { ...task.permissions, projectWrites: false } };
      assert.ok(!allowsScheduledTool(readOnly, "veloom_run_python"));
      assert.ok(allowsScheduledTool(readOnly, "veloom_document_render"));
      assert.ok(!allowsScheduledTool({ ...task, selectedSkillId: null }, "veloom_document_render"));
      assert.ok(!allowsScheduledTool(task, "veloom_save_personal_skill"));
    }
  );
}

test("manual retries keep their own time and question while consulting current grants", async (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const root = isolatedRoot(t);
  const project = db.upsertProject("手动接续", root);
  const input = {
    name: "报表",
    projectId: project.id,
    providerId: "api:fixture" as const,
    cron: "0 9 * * *",
    enabled: true,
    prompt: "原期补充说明",
    selectedSkillId: "skill-A",
    permissions: { projectWrites: true },
  };
  const task = db.upsertScheduledTask(input);
  const run = db.createTaskRun(task, null, null)!;
  db.recoverInterruptedTaskRuns();
  assert.equal(db.getTaskRun(run.id)?.status, "failed");
  const retry = { runId: run.id };
  const changed = db.upsertScheduledTask({ ...input, id: task.id, selectedSkillId: "skill-B" });
  assert.equal(db.createTaskRun(changed, null, null, retry), null);
  db.upsertScheduledTask({
    ...input,
    id: task.id,
    prompt: "下期说明",
    permissions: { projectWrites: false },
  });
  let complete!: (r: ScheduledTaskRunRecord) => void;
  const done = new Promise<ScheduledTaskRunRecord>((resolve) => {
    complete = resolve;
  });
  const scheduler = new TaskScheduler({
    db,
    async execute(ctx) {
      assert.equal(ctx.task.permissions.projectWrites, false);
      assert.equal(ctx.task.prompt, "原期补充说明");
      ctx.onIncompleteData?.("月末台账");
      ctx.onIncompleteData?.("部门口径");
    },
    onRunUpdated(_, r) {
      if (r.status !== "running") complete(r);
    },
  });
  assert.equal(scheduler.runTask(task.id, null, retry).runId, run.id);
  const resumed = await done;
  assert.equal(resumed.status, "partial", resumed.error ?? resumed.summary);
  assert.equal(resumed.startedAt, run.startedAt);
  assert.equal(resumed.scheduledAt, null);
  assert.equal(resumed.replication?.question, "月末台账\n部门口径");
  await scheduler.stop();
});

test("scheduled replay separates old link deliveries from concurrent inputs across the UI history limit", async (t) => {
  const { prepareScheduledReplay } = await import("../apps/desktop/src/ScheduledReplication.js");
  const root = isolatedRoot(t),
    dataDir = join(root, "data"),
    path = join(root, "project");
  await mkdir(dataDir);
  await mkdir(path);
  const db = new VeloomDatabase(join(dataDir, "history.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Ledger", path);
  const task = db.upsertScheduledTask({
    name: "Month",
    projectId: project.id,
    providerId: "api:fixture",
    enabled: true,
    cron: "0 9 2 * *",
    prompt: "",
    selectedSkillId: "monthly",
    permissions: { projectWrites: true },
  });
  const rt = { db, dataDir } as Parameters<typeof prepareScheduledReplay>[0];
  const material = join(path, "input.csv"),
    last = join(path, "last month.xlsx"),
    next = join(path, "new.csv");
  const nested = "a/b/c/d/e/report.xlsx";
  await mkdir(join(path, "a/b/c/d/e"), { recursive: true });
  const inputs = new Map([
    [path, { id: path, kind: "file" as const, name: "project", path, isDirectory: true }],
  ]);
  const start = async (run: ScheduledTaskRunRecord, output = "") =>
    prepareScheduledReplay(
      rt,
      {
        task,
        run,
        project,
        signal: new AbortController().signal,
        emit: () => {},
        currentOutput: () => output,
      },
      inputs,
      [],
      {
        autoApproveProjectReads: true,
        autoApproveProjectWrites: false,
        requireConfirmForShell: true,
        rememberSessionApprovals: true,
      }
    );
  const finalize = (run: ScheduledTaskRunRecord, output = "") =>
    db.finishTaskRun(run.id, task.id, { status: "succeeded", summary: "done", output });
  await writeFile(material, "amount\n3");
  const first = db.createTaskRun(task, null, null)!;
  const text = `[report](last%20month.xlsx) [deep](sandbox:${join(path, nested)}) [ref](input.csv) [other](../outside.xlsx)`;
  const initial = await start(first, text);
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const file of [last, next, join(path, nested), join(root, "outside.xlsx")])
    await writeFile(file, "value");
  initial.written(last);
  initial.written(next);
  await initial.finish(true);
  assert.ok(first.replication?.generated?.includes(join(path, nested)));
  assert.ok(!first.replication?.generated?.includes(join(root, "outside.xlsx")));
  finalize(first, text);
  for (let i = 0; i < 21; i++) finalize(db.createTaskRun(task, null, null)!);
  assert.equal(db.listTaskRuns(task.id).length, 20);
  const current = db.createTaskRun(task, null, null)!;
  const replay = await start(current);
  assert.deepEqual([...replay.workspace.capabilities.pythonInputPaths].sort(), [material, next].sort());
  assert.ok(replay.prompt.includes("last month.xlsx"));
  assert.ok(replay.prompt.includes(nested));
  await replay.finish(true);
  finalize(current);

  // A delayed January answer arrives after the February report was delivered.
  const year = new Date().getFullYear() + 1;
  const slot = (month: number) =>
    db.createTaskRun(task, new Date(year, month - 1, 2, 9).toISOString(), null)!;
  const jan = slot(1);
  const detail = join(path, "January.csv");
  const janText = "[attachment](January.csv) [report](January.csv)";
  const waiting = await start(jan, janText);
  await writeFile(detail, "qty\n1");
  waiting.written(detail);
  await waiting.workspace.scheduledWorkflow("veloom_ask_user", { question: "确认期初？" });
  await waiting.finish(true);
  db.finishTaskRun(jan.id, task.id, { status: "partial", summary: "pending", output: janText });
  const feb = slot(2);
  const future = join(path, "February.csv");
  await writeFile(future, "qty\n2");
  const later = await start(feb);
  await later.workspace.scheduledWorkflow("veloom_present_files", { files: [{ path: future }] });
  await later.finish(true);
  finalize(feb);

  const resumed = db.createTaskRun(task, null, null, { runId: jan.id, answer: "确认" })!;
  const continuation = await start(resumed, "原位补齐，沿用原附件。");
  assert.ok(!continuation.prompt.includes("February.csv"));
  assert.deepEqual([...continuation.workspace.capabilities.pythonInputPaths].sort(), [material, next].sort());
  await continuation.finish(true);
  finalize(resumed, "原位补齐，沿用原附件。");
  const march = await start(slot(3));
  assert.deepEqual([...march.workspace.capabilities.pythonInputPaths].sort(), [material, next].sort());
  assert.ok(march.prompt.includes("January.csv") && march.prompt.includes("February.csv"));
  assert.deepEqual(
    db.getTaskRun(jan.id)?.replication?.files?.map((file) => file.path),
    [detail]
  );
  await march.finish(true);
});
