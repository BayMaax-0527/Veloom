import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigStore } from "@veloom/config-store";
import { DEFAULT_PERMISSION_POLICY } from "@veloom/config-store/StoreHelpers.js";
import { generateXlsxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { parseReplicationCommand } from "@veloom/shared/Replication.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PermissionRequestPayload, PromptAttachment, StreamEvent } from "@veloom/shared/Types.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { hasNativeFileSandbox } from "../apps/desktop/src/OsSandboxRunner.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { currentReplicationInputs } from "../apps/desktop/src/ReplicationPrompt.js";
import { loadSkillContext } from "../apps/desktop/src/SkillContext.js";

const hook = registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier !== "electron") return next(specifier, ctx);
    return {
      shortCircuit: true,
      url:
        "data:text/javascript," +
        encodeURIComponent(
          "export const net={},app={isReady:()=>false,getLocale:()=> 'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};export class Notification{static isSupported(){return false;}}"
        ),
    };
  },
});
const { openDirectWorkspace } = await import("../apps/desktop/src/SharedTurn.js");
const { resolvePendingPersonalSkillReview } = await import("../apps/desktop/src/PersonalSkillTool.js");
const { initAgentRuntimeServices, getOrCreateTurnInbox } = await import(
  "../apps/desktop/src/MainRuntimeAgent.js"
);
const { createPortableRuntimeService } = await import("../apps/desktop/src/PortableRuntimeIpc.js");
hook.deregister();

async function fixture(t: TestContext, python?: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "VeloomReplication")));
  t.after(() => moveToSystemTrash(home).catch(() => {}));
  const project = { id: "monthly", name: "Operations", path: join(home, "project") };
  const dataDir = join(home, "data");
  await mkdir(project.path);
  const configStore = new ConfigStore(join(home, "settings"), join(home, "bundled"));
  const policy = {
    ...DEFAULT_PERMISSION_POLICY,
    rememberSessionApprovals: true,
    requireConfirmForShell: true,
  };
  configStore.getPermissionPolicy = async () => policy;
  configStore.listPlugins = async () => [];
  configStore.listMcpServersWithAuth = async () => [];
  const persisted = new Map<string, Record<string, unknown> | null>();
  const goalDriver = new GoalDriver({
    getPersistedGoal: (id) => persisted.get(id),
    setPersistedGoal: (id, g) => void persisted.set(id, g),
  });
  const service = new PortableRuntimeService({
    dataDir,
    fetchImpl: fetch,
    emitInstallProgress: () => {},
    resolvePythonLaunch: (_, args) =>
      python
        ? {
            command: python,
            args: [
              args[0],
              "-c",
              "import sys,runpy;sys.path.insert(0,sys.argv.pop(1));sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')",
              site,
              ...args.slice(1),
            ],
          }
        : {
            command: process.execPath,
            args: [
              "-e",
              "const fs=require('node:fs'); console.log(process.env.VELOOM_SCRATCH_DIR,fs.readFileSync(process.argv[1],'utf8'))",
              args[1],
            ],
          },
  });
  const paths = service.installer.getPaths();
  const lib = process.platform === "win32" ? "Lib" : "lib/python3.12";
  const site = join(paths.venvDir, lib, "site-packages");
  await mkdir(paths.venvBinDir, { recursive: true });
  await mkdir(paths.uvBinDir, { recursive: true });
  await writeFile(paths.venvPythonPath, "use test launcher");
  await writeFile(paths.uvBinaryPath, "unused");
  await writeFile(
    paths.manifestPath,
    JSON.stringify({ version: 1, status: "ready", packages: PORTABLE_CORE_PACKAGES })
  );
  const cards: PermissionRequestPayload[] = [];
  const decision = { choice: "allow_always" };
  const saved: string[] = [];
  const rt = {
    configStore,
    dataDir,
    goalDriver,
    portableRuntimeService: service,
    extensionConnections: new AbortController(),
    canvasRuntimeDir: join(home, "canvas"),
    draftsDir: join(home, "drafts"),
    cachedPreferences: { agent: {}, runtimeEnv: {}, notifications: {} },
    db: { getSession: () => null },
    activeTurns: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    apiSessionApprovedPermissions: new Map(),
    liveSessionRevision: 1,
    sessionRevisions: new Map(),
    mcpLoadedTools: new Map(),
    mainWindow: {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      on: () => {},
      once: () => {},
      off: () => {},
      webContents: {
        isDestroyed: () => false,
        send: (_c: string, event: StreamEvent) => {
          if (event.type === "permission_request") {
            cards.push(event.request);
            const id = event.request.requestId;
            const item = rt.pendingPermissions.get(id);
            assert.ok(item);
            rt.pendingPermissions.delete(id);
            item.resolve(decision.choice);
          }
          if (event.type === "personal_skill_review_request") {
            saved.push(event.draft.name);
            void resolvePendingPersonalSkillReview(rt, event.requestId, {
              approved: true,
              ...event.draft,
            }).then((res) => assert.ok(res.ok, res.error));
          }
        },
      },
    },
  } as unknown as MainRuntime;
  t.after(() => {
    goalDriver.disposeAll();
    service.dispose();
  });
  const messages = new Map<string, { role: string; content: string; attachments: PromptAttachment[] }[]>();
  const open = async (
    sessionId: string,
    trimmed: string,
    files: string[] = [],
    path = project.path,
    options: Pick<Parameters<typeof openDirectWorkspace>[0], "webSearch" | "access" | "managed"> = {}
  ) => {
    const prior = messages.get(sessionId) ?? [];
    const attachments = files.map((path): PromptAttachment => ({ id: path, path, kind: "file", name: path }));
    const authorized = new Set([...files, ...prior.flatMap((m) => m.attachments.map((item) => item.path!))]);
    const signal = AbortSignal.timeout(30000);
    let script = "";
    const ws = await openDirectWorkspace({
      turnModel: { providerId: "api:fixture", modelId: "test", thoughtLevel: null },
      rt,
      sessionId,
      trimmed,
      signal,
      project: { ...project, path },
      providerId: "api:fixture",
      reviewConnection: {
        profile: {
          id: "fixture",
          name: "Fixture",
          protocol: "openai-compatible",
          baseUrl: "https://example.invalid",
          apiKey: "unused",
          enabled: true,
          defaultModel: "test",
          models: ["test"],
        },
        // Replay the model's two API responses, leaving the child session and tool dispatch intact.
        fetchImpl: async () => {
          const fn = { name: "veloom_run_python", arguments: JSON.stringify({ code: script }) };
          const delta = script
            ? { tool_calls: [{ index: 0, id: "trial", type: "function", function: fn }] }
            : { content: "已生成" };
          const frame = { choices: [{ delta, finish_reason: script ? "tool_calls" : "stop" }] };
          script = "";
          return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
        onUsage: () => {},
      },
      sessionAuthorizedPaths: authorized,
      replicationInputs: () => currentReplicationInputs(trimmed, attachments, prior, authorized),
      documentScopes: new Map(),
      turnWrittenFiles: [],
      deferBuiltinToolSuites: true,
      ...options,
    });
    messages.set(sessionId, [...prior, { role: "user", content: trimmed, attachments }]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await ws.toolset.executeTool(name, args, signal);
      assert.ok(!result.isError, result.outputText);
      return JSON.parse(result.outputText);
    };
    return {
      ...ws,
      call,
      async rehearse(data: Record<string, unknown>, code = "export()", sources = [join(path, "source.csv")]) {
        script = code;
        if (!python) {
          await writeFile(sources[0], "10");
          service.runPython = async ({ projectRoot }) => {
            const amount = Number(await readFile(join(projectRoot, "inputs", "source.csv"), "utf8"));
            const book = await generateXlsxBuffer({ sheets: [{ name: "部门", rows: [[amount]] }] });
            await writeFile(join(projectRoot, "outputs", "trial.xlsx"), book);
            return { ok: true, ready: true };
          };
        }
        const result = await call("veloom_save_personal_skill", {
          ...data,
          parametersMarkdown: "金额列保留两位小数",
          rehearse: { sources },
        });
        assert.ok(result.staged && result.rehearsal?.primaryFile, JSON.stringify(result));
        assert.deepEqual(saved, []);
        return result.rehearsal.primaryFile;
      },
      python: async (code: string, args: string[] = []) => call("veloom_run_python", { code, args }),
    };
  };
  return { home, site, project, rt, service, configStore, policy, decision, cards, saved, goalDriver, open };
}

test("replication: startup cleanup waits for Loomi and distinguishes abandoned drafts", async (t) => {
  const { rt, service } = await fixture(t);
  const sessionId = "loomi:replication:scope";
  const older = async (run: string) => {
    const lease = await service.scratch.acquire(sessionId, run);
    lease.release();
    await writeFile(join(lease.dir, "relay.duckdb"), run);
    await utimes(lease.dir, 1, 1);
    return lease.dir;
  };
  const waiting = await older("waiting");
  const abandoned = await older("abandoned");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE agent_turns (role TEXT, execution_json TEXT)");
  const activeGoal = { sessionId, objective: "本月", id: "waiting", status: "waiting_user" };
  db.prepare("INSERT INTO agent_turns VALUES ('user', ?)").run(JSON.stringify({ activeGoal }));
  initAgentRuntimeServices(rt, rt.dataDir);
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const next = createPortableRuntimeService(rt, started);
  t.after(() => next.dispose());
  await delay(50);
  assert.equal(await readFile(join(waiting, "relay.duckdb"), "utf8"), "waiting");
  Object.assign(rt, { loomCore: { loomDb: db } });
  ready();
  for (let i = 0; i < 100 && (await readdir(abandoned).catch(() => null)); i++) await delay(10);
  assert.equal(await readFile(join(waiting, "relay.duckdb"), "utf8"), "waiting");
  await assert.rejects(readdir(abandoned), { code: "ENOENT" });
});

test("replication: a late job cannot steer a different goal or wake a waiting one", async (t) => {
  const { rt, project } = await fixture(t);
  const sessionId = "s";
  Object.assign(rt, {
    turnInboxes: new Map(),
    db: { getSession: () => ({}), setSessionActiveGoal: () => {} },
  });
  initAgentRuntimeServices(rt, rt.dataDir);
  t.after(() => rt.jobRegistry.disposeAll());
  const driver = rt.goalDriver;
  const inbox = getOrCreateTurnInbox(rt, sessionId);
  const start = (title: string) =>
    driver.createGoal(sessionId, title, 30, { replication: { mode: "replicate" } }).goal!;
  const launch = async (runId: string, replication = true) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const job = rt.jobRegistry.attachProcessJob({
      sessionId,
      runId,
      replication,
      cwd: project.path,
      command: "python",
      initialStdout: runId,
      child,
    });
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    return job;
  };
  const a = start("A");
  rt.activeTurns.set(sessionId, new AbortController());
  const late = launch(a.id);
  const b = start("B");
  const old = await late;
  assert.ok(!inbox.hasPending);
  assert.equal((await rt.jobRegistry.readOutput(old.id, { sessionId }))?.text, a.id);
  await launch(b.id);
  assert.ok(inbox.hasNextStep);
  inbox.clear();
  rt.activeTurns.delete(sessionId);
  driver.updateGoal(sessionId, { status: "waiting_user", expectedRevision: b.revision });
  await launch(b.id);
  assert.ok(!inbox.hasPending);
  await launch("ordinary", false);
  assert.ok(inbox.hasNextTurn);
});

test("replication: a privacy turn keeps its task, local execution and only its own job output", async (t) => {
  const { rt, open, cards, project, service, goalDriver } = await fixture(t);
  const jobs = new JobRegistry();
  Object.assign(rt, { jobRegistry: jobs });
  t.after(() => jobs.disposeAll());
  const webSearch = { localOnly: true, plan: { allowed: false }, config: {} } as NonNullable<
    Parameters<typeof openDirectWorkspace>[0]["webSearch"]
  >;
  const sessionId = "private";
  const ws = await open(sessionId, "/replicate monthly", [], project.path, { webSearch });
  const goal = goalDriver.getGoal(sessionId)!;
  assert.equal(goal?.replication?.mode, "replicate");
  const denied = async (name: string, args: Record<string, unknown> = {}) => {
    assert.ok((await ws.toolset.executeTool(name, args)).isError, name);
  };
  for (const name of [
    "veloom_run_command",
    "veloom_create_goal",
    "veloom_job_list",
    "veloom_job_kill",
    "web_fetch",
  ])
    await denied(name);
  service.installPackages = async () => assert.fail("local-only turns cannot install packages");
  await denied("veloom_run_python", { action: "install_packages", packages: ["pytest"] });
  assert.equal(cards.length, 0);
  const py = ws.toolset.tools.find((tool) => tool.name === "veloom_run_python");
  if (hasNativeFileSandbox()) {
    assert.ok(py);
    assert.doesNotMatch(JSON.stringify(py), /install_packages/);
    assert.match((await ws.python("first")).stdout, /first/);
    assert.equal(cards.length, 1);
  } else {
    assert.equal(py, undefined);
    await denied("veloom_run_python", { code: "first" });
  }
  const addJob = (runId: string) =>
    jobs.attachProcessJob({
      sessionId,
      runId,
      cwd: project.path,
      command: "node",
      initialStdout: runId,
      child: spawn(process.execPath, ["-e", ""], { stdio: "ignore" }),
    }).id;
  const here = addJob(goal.id);
  await denied("veloom_job_output", { jobId: addJob("older") });
  const waiting = await ws.call("veloom_update_goal", {
    expectedRevision: goal.revision,
    status: "waiting_user",
  });
  await ws.toolset.dispose();
  const next = await open(sessionId, "补充口径", [], project.path, { webSearch });
  assert.equal((await next.call("veloom_job_output", { jobId: here })).text, goal.id);
  await next.call("veloom_update_goal", { expectedRevision: waiting.goal.revision, status: "active" });
  await next.toolset.dispose();
  const ready = service.isReady;
  service.isReady = async () => false;
  service.install = async () => assert.fail("local-only turns cannot download Python");
  const missing = await open(sessionId, "继续", [], project.path, { webSearch });
  assert.ok((await missing.toolset.executeTool("veloom_run_python", { code: "new" })).isError);
  await missing.toolset.dispose();
  service.isReady = ready;
  const restricted = await open("task", "/replicate", [], project.path, {
    webSearch,
    access: { providerId: "api:fixture", modelId: "test", preset: "ask", noNetwork: true },
  });
  assert.ok(!goalDriver.getGoal("task"));
  assert.ok((await restricted.toolset.executeTool("veloom_run_python", { code: "new" })).isError);
  await restricted.toolset.dispose();
});

test("replication: five scripts share one explicit scope, one-shot and taint do not change it", async (t) => {
  const { open, home, decision, cards, policy } = await fixture(t);
  const ws = await open("a", "/replicate monthly");
  assert.ok(ws.toolset.tools.some((item) => item.name === "veloom_update_goal"));
  let scratch = "";
  for (let i = 0; i < 5; i++) {
    const { stdout } = await ws.python("step" + i);
    const path = stdout.split(" step")[0];
    assert.ok(path.includes("scratch-sessions"));
    if (i) assert.equal(path, scratch);
    scratch = path;
  }
  assert.equal(cards.length, 1);
  assert.ok(cards[0].options.some((opt) => opt.optionId === "allow_always"));
  decision.choice = "allow_once";
  ws.markExternalTainted("web_fetch");
  await ws.python("tainted");
  assert.equal(cards.length, 2);
  assert.ok(!cards[1].options.some((opt) => opt.optionId === "allow_always"));
  await ws.toolset.dispose();
  const next = await open("a", "/replicate another");
  assert.ok(!(await next.python("new-task")).stdout.startsWith(scratch + " "));
  assert.equal(cards.length, 2);
  await next.toolset.dispose();
  const other = await open("b", "/replicate");
  await other.python("single1");
  await other.python("single2");
  assert.equal(cards.length, 4);
  await other.toolset.dispose();
  const path = join(home, "second");
  await mkdir(path);
  const second = await open("a", "/replicate", [], path);
  await second.python("other-workspace");
  assert.equal(cards.length, 5);
  await second.toolset.dispose();
  policy.rememberSessionApprovals = false;
  const disabled = await open("a", "/replicate");
  await disabled.python("no-memory");
  assert.equal(cards.length, 6);
  assert.ok(!cards[5].options.some((opt) => opt.optionId === "allow_always"));
  await disabled.toolset.dispose();
});

test("replication: one waiting goal, CAS resume, reviewed save and independent replay by managed identity", async (t) => {
  const { open, goalDriver, configStore, saved } = await fixture(t);
  const start = await open("one", "/replicate");
  assert.match(start.systemParts.join("\n"), /<veloom_replication>/);
  const goal = goalDriver.getGoal("one")!;
  assert.equal(goal.maxRounds, 30);
  const waiting = await start.call("veloom_update_goal", {
    status: "waiting_user",
    expectedRevision: goal.revision,
    progressSummary: "抵销规则和期别？",
  });
  assert.equal(waiting.goal.activation, "disarmed");
  assert.equal(goalDriver.onTurnSettled("one", "completed"), false);
  await start.toolset.dispose();
  const interlude = await open("one", "先给我看差异");
  assert.equal(goalDriver.getGoal("one")?.status, "waiting_user");
  await interlude.toolset.dispose();
  const answer = await open("one", "按明细逐笔抵销，当月入账");
  const active = await answer.call("veloom_update_goal", {
    status: "active",
    expectedRevision: waiting.goal.revision,
  });
  assert.equal(active.goal.id, goal.id);
  assert.equal(
    goalDriver.updateGoal("one", { status: "active", expectedRevision: waiting.goal.revision }).ok,
    false
  );
  await answer.rehearse({
    name: "集团 经营表",
    description: "每月净额",
    targetFormat: "xlsx",
    referenceMarkdown: "按部门认领明细。按当月内部交易标记逐笔抵销，按分部和总表双向核对。",
  });
  const stored = await answer.call("veloom_save_personal_skill", {});
  assert.deepEqual(saved, ["集团 经营表"]);
  await answer.call("veloom_update_goal", { status: "complete", expectedRevision: active.goal.revision });
  await answer.toolset.dispose();
  const afterSave = await open("one", "帮我读一下另一张表");
  assert.doesNotMatch(afterSave.systemParts.join(""), /<veloom_replication>/);
  await afterSave.toolset.dispose();
  const skill = await configStore.readPersonalSkill(stored.id);
  assert.equal(skill.skill.kind, "replication");
  assert.equal(skill.skill.targetFormat, "xlsx");
  const fresh = await open("two", "/replay 集团 经营表 本月金额为万元");
  assert.match(fresh.systemParts.join("\n"), /按当月内部交易标记逐笔抵销/);
  assert.equal(goalDriver.getGoal("two")?.replication?.skillId, stored.id);
  await fresh.toolset.dispose();
  const ordinary = await open("three", "复刻一下");
  assert.doesNotMatch(ordinary.systemParts.join("\n"), /<veloom_replication>/);
  assert.equal(goalDriver.getGoal("three"), null);
  await ordinary.toolset.dispose();
  await configStore.togglePersonalSkill(stored.id, false);
  await assert.rejects(
    loadSkillContext(configStore, "", "/replay 集团 经营表", { allowCommands: true }),
    /未找到/
  );
});

test("replication: a review decision ends learning even if the model omits its last goal update", async (t) => {
  const { open, goalDriver, saved } = await fixture(t);
  const task = await open("save", "/replicate monthly");
  await task.rehearse({
    name: "月度汇总",
    description: "按月按部门核对",
    targetFormat: "xlsx",
    referenceMarkdown: "标记每条收入所归属的部门，逐笔核实当期金额后再分部门汇总，复核部门和集团的勾稽关系。",
  });
  await task.call("veloom_save_personal_skill", {});
  await task.toolset.dispose();
  assert.deepEqual(saved, ["月度汇总"]);
  assert.equal(goalDriver.getGoal("save")?.status, "complete");
  assert.equal(goalDriver.onTurnSettled("save", "completed"), false);
});

test("replication: attachment scope starts at the latest explicit command and includes authorized supplements", () => {
  const file = (path: string): PromptAttachment => ({ id: path, kind: "file", name: path, path });
  const history = [
    { role: "user", content: "/replicate", attachments: [file("/old")] },
    { role: "user", content: "/replay report", attachments: [file("/current")] },
  ];
  const allowed = new Set(["/old", "/current", "/supplement"]);
  assert.deepEqual(
    [
      ...currentReplicationInputs("补件", [file("/supplement"), file("/removed")], history, allowed).keys(),
    ].sort(),
    ["/current", "/supplement"]
  );
  assert.deepEqual(
    [...currentReplicationInputs("/replicate", [file("/supplement")], history, allowed).keys()],
    ["/supplement"]
  );
  const stacked = history.map((m, i) => ({ ...m, id: String(i) }));
  assert.deepEqual(
    [...currentReplicationInputs("补件", [file("/supplement")], stacked, allowed, "0").keys()],
    ["/old", "/supplement"]
  );
  assert.deepEqual([...currentReplicationInputs("继续", [], stacked, allowed, "missing").keys()], []);
  const paused = [
    stacked[0],
    { id: "chat", role: "user", content: "unrelated", attachments: [file("/current")] },
  ];
  assert.deepEqual([...currentReplicationInputs("继续", [], paused, allowed, "0").keys()], ["/old"]);
  const resumed = [
    ...stacked,
    { id: "2", role: "user", content: "/replicate", attachments: [file("/supplement")] },
  ];
  assert.deepEqual(
    [...currentReplicationInputs("继续", [], resumed, allowed, "0", ["/supplement"]).keys()],
    ["/old", "/supplement"]
  );
  assert.deepEqual(
    [...currentReplicationInputs("继续", [], resumed, new Set(["/old"]), "0", ["/supplement"]).keys()],
    ["/old"]
  );
  assert.equal(parseReplicationCommand("/replayx"), null);
});

const probe = spawnSync(
  "python3",
  ["-B", "-c", "import sys,duckdb,openpyxl,xlrd,lxml;print(sys.executable)"],
  { encoding: "utf8" }
);
test("replication: real Python reads two same-name attachments and reopens DuckDB across an answer", {
  skip: probe.status === 0 ? false : "Python with openpyxl, xlrd, lxml and duckdb not installed",
}, async (t) => {
  const py = probe.stdout.trim();
  const { home, project, open, cards } = await fixture(t, py);
  const files = ["east", "west"].map((d) => join(home, d, "input.xlsx"));
  const setup = spawnSync(
    py,
    [
      "-B",
      "-c",
      `from pathlib import Path
import sys,openpyxl
for path,values in zip(sys.argv[1:],[[1000,100],[1500,260]]):
    p=Path(path)
    p.parent.mkdir()
    w=openpyxl.Workbook()
    w.active.append(values)
    w.save(path)`,
      ...files,
    ],
    { encoding: "utf8" }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const before = await Promise.all(files.map((f) => readFile(f)));
  const first = await open("s", "/replicate", files);
  if (process.platform === "darwin" && process.env.VELOOM_DISABLE_OS_SANDBOX !== "1") {
    const other = join(home, "east", "not-selected.xlsx");
    await writeFile(other, "sibling");
    const check = await first.python(
      `import sys
for path,mode in [(sys.argv[1],"r+b"),(sys.argv[2],"rb")]:
    try:
        with open(path,mode): pass
    except PermissionError: continue
    raise RuntimeError("unexpected access")
print("protected")`,
      [files[0], other]
    );
    assert.equal(check.stdout.trim(), "protected");
  }
  const supplement = join(home, "supplement.csv");
  await writeFile(supplement, "name,value\ncredit,3");
  const manifest = await first.supplement?.([
    { kind: "file", path: supplement, id: "extra", name: "supplement.csv" },
  ]);
  assert.ok(manifest?.includes(supplement));
  assert.equal(
    (await first.python("import sys;print(open(sys.argv[1]).read())", [supplement])).stdout.trim(),
    "name,value\ncredit,3"
  );
  const load = await first.python(
    `import os,sys,duckdb,openpyxl
db=duckdb.connect(os.path.join(os.environ['VELOOM_SCRATCH_DIR'],'relay.duckdb'))
db.execute('create table source(gross integer, internal integer)')
for p in sys.argv[1:]:
    db.execute('insert into source values(?,?)',next(openpyxl.load_workbook(p,read_only=True).active.values))
db.close()
print("ready")`,
    files
  );
  assert.equal(load.stdout.trim(), "ready");
  await first.call("veloom_update_goal", {
    expectedRevision: 1,
    status: "waiting_user",
    progressSummary: "抵销？",
  });
  await first.toolset.dispose();
  const next = await open("s", "逐笔抵销");
  assert.ok(files.every((file) => next.dynamicTurnParts.join("").includes(file)));
  await next.call("veloom_update_goal", { expectedRevision: 2, status: "active" });
  const data = await next.python(
    `import sys,os,duckdb,openpyxl
from veloom_office_kit import write_dual_formula,finalize_xlsx_dual_cache
db=duckdb.connect(os.path.join(os.environ['VELOOM_SCRATCH_DIR'],'relay.duckdb'))
w=openpyxl.Workbook()
s=w.active
values={}
for i,(g,t,n) in enumerate(db.execute('select gross,internal,gross-internal from source order by gross').fetchall(),1):
    s.append([g,t])
    values.update(write_dual_formula(s,f'C{i}',f'=A{i}-B{i}',n))
w.save(sys.argv[1])
finalize_xlsx_dual_cache(sys.argv[1],values)
db.close()`,
    [join(project.path, "Net.xlsx")]
  );
  assert.equal(data.ok, true);
  const check = spawnSync(
    py,
    [
      "-B",
      "-c",
      `import openpyxl,sys
for cached in [True,False]:
    ws=openpyxl.load_workbook(sys.argv[1],data_only=cached).active
    print(ws['C1'].value,ws['C2'].value)`,
      join(project.path, "Net.xlsx"),
    ],
    { encoding: "utf8" }
  );
  assert.equal(check.stdout.trim(), "900 1240\n=A1-B1 =A2-B2");
  assert.deepEqual(await readdir(project.path), ["Net.xlsx"]);
  assert.deepEqual(await Promise.all(files.map((f) => readFile(f))), before);
  assert.equal(cards.length, 1);
  await next.call("veloom_update_goal", { expectedRevision: 3, status: "complete" });
  await next.toolset.dispose();
  const later = await open("s", "/replicate", [files[0]]);
  const denied = await later.toolset.executeTool("veloom_document_render", { path: files[1] });
  assert.ok(denied.isError);
  assert.match(denied.outputText, /escapes the authorized project workspace/);
  if (hasNativeFileSandbox()) {
    const check =
      "import sys\ntry: data = open(sys.argv[1], 'rb').read()\nexcept OSError: pass\nelse: assert not data";
    await later.python(check, [files[1]]);
  }
  assert.equal(
    (await later.python("import os; print(os.listdir(os.environ['VELOOM_SCRATCH_DIR']))")).stdout.trim(),
    "[]"
  );
  await later.toolset.dispose();
});
