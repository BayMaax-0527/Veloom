import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withToolTimeout } from "@veloom/acp-gateway";
import { ConfigStore } from "@veloom/config-store";
import { DEFAULT_PERMISSION_POLICY } from "@veloom/config-store/StoreHelpers.js";
import { generateXlsxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PermissionRequestPayload, PromptAttachment, StreamEvent } from "@veloom/shared/Types.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { currentReplicationInputs, replicationPythonArgs } from "../apps/desktop/src/ReplicationPrompt.js";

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
const { expandReplicationInputs } = await import("../apps/desktop/src/ChatAttachments.js");
const { openDirectWorkspace } = await import("../apps/desktop/src/SharedTurn.js");
const { resolvePendingPersonalSkillReview } = await import("../apps/desktop/src/PersonalSkillTool.js");
hook.deregister();

const probe = spawnSync(
  "python3",
  ["-B", "-c", "import sys,duckdb,openpyxl,xlrd,lxml;print(sys.executable)"],
  { encoding: "utf8" }
);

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

test("replication: single click enables the runtime, and each extra installation is separately confirmed", async (t) => {
  const { open, service, cards, decision } = await fixture(t);
  let ready = false;
  let installs = 0;
  service.isReady = async () => ready;
  service.install = async () => {
    // A mirror fallback plus package download can outlast the tool's normal deadline.
    t.mock.timers.tick(310_000);
    ready = true;
    installs++;
    return { ok: true, status: await service.getStatus() };
  };
  service.installPackages = async (packages) => ({ ok: true, installed: [...packages] });
  const ordinary = await open("o", "normal");
  assert.equal((await ordinary.python("anything")).actionRequired, "enable_portable_runtime");
  await ordinary.toolset.dispose();
  const declined = await open("m", "/replicate");
  decision.choice = "reject";
  const denied = await declined.toolset.executeTool(
    "veloom_run_python",
    { code: "a" },
    AbortSignal.timeout(5000)
  );
  assert.ok(denied.isError);
  assert.equal(installs, 0);
  await declined.toolset.dispose();
  const ws = await open("m", "继续启用并计算");
  const tool = ws.toolset.tools.find((item) => item.name === "veloom_run_python")!;
  decision.choice = "allow_once";
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = await withToolTimeout(undefined, tool.timeoutMs, (signal) =>
    ws.toolset.executeTool(tool.name, { code: "first script" }, signal)
  );
  t.mock.timers.reset();
  assert.ok(!result.isError, result.outputText);
  assert.match(JSON.parse(result.outputText).stdout, /first script/);
  assert.equal(installs, 1);
  assert.equal(cards.length, 3);
  for (let i = 0; i < 2; i++)
    await ws.call("veloom_run_python", { action: "install_packages", packages: ["pytest"] });
  assert.equal(cards.length, 5);
  for (const i of [0, 1, 3, 4]) assert.ok(!cards[i].options.some((x) => x.optionId === "allow_always"));
  await ws.toolset.dispose();
});

test("replication: folders preserve nested names, role changes and omissions without treating enumeration order as a target", async (t) => {
  const { home, project, rt } = await fixture(t);
  const folder = join(home, "selected");
  const inputs = Array.from({ length: 34 }, (_, i) => join(folder, String(i), "部门.xls"));
  for (const path of [...inputs, join(folder, ".hidden", "hidden.xlsx"), join(folder, "0", "~$lock.xls")]) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "");
  }
  const pick: PromptAttachment = {
    kind: "file",
    id: "folder",
    name: "selected",
    path: folder,
    isDirectory: true,
  };
  const target: PromptAttachment = {
    kind: "file",
    id: "a",
    path: inputs[0],
    name: "部门.xls",
    replicationRole: "target",
  };
  const missing: PromptAttachment = {
    kind: "file",
    id: "b",
    path: join(home, "lost.xlsx"),
    name: "lost.xlsx",
  };
  const authorized = new Set([folder, inputs[0], missing.path!]);
  const selected = currentReplicationInputs(
    "答疑",
    [{ ...target, replicationRole: undefined }, missing],
    [{ role: "user", content: "/replicate", attachments: [pick, target] }],
    authorized
  );
  const expanded = await expandReplicationInputs(
    selected,
    project.path,
    rt.dataDir,
    [],
    AbortSignal.timeout(5000)
  );
  assert.deepEqual(expanded.paths, new Set(inputs));
  const { files, unreadable } = JSON.parse(expanded.prompt);
  assert.deepEqual(
    files.filter((f: { role?: string }) => f.role),
    [{ path: inputs[0], role: "target" }]
  );
  assert.deepEqual(unreadable, ["lost.xlsx"]);
});

test("replication: independent three-department reference and next month replay retain formula, period values and chart", {
  skip: probe.status === 0 ? false : "Python Office packages unavailable",
}, async (t) => {
  const py = probe.stdout.trim();
  const { open, home, project, site } = await fixture(t, py);
  const files = (period: string) => ["A", "B", "C"].map((unit) => join(home, period, unit, "明细.xlsx"));
  const reference = join(home, "reference.xlsx");
  const setup = spawnSync(
    py,
    [
      "-B",
      "-c",
      `from pathlib import Path
import sys,openpyxl
from openpyxl.chart import BarChart,Reference
for path,values in zip(sys.argv[1:7],[(300,60),(200,40),(500,0),(450,100),(550,60),(500,100)]):
    p=Path(path)
    p.parent.mkdir(parents=True)
    book=openpyxl.Workbook()
    book.active.append(["金额","内部交易"])
    book.active.append(values)
    book.save(path)
w=openpyxl.Workbook()
s=w.active
s.title="部门"
for i,net in enumerate([240,160,500],1): s.append([i,net])
total=w.create_sheet("汇总")
total["A1"]="=SUM('部门'!B1:B3)"
chart=BarChart()
chart.add_data(Reference(s,min_col=2,min_row=1,max_row=3))
total.add_chart(chart,"B2")
w.save(sys.argv[7])`,
      ...files("one"),
      ...files("two"),
      reference,
    ],
    { encoding: "utf8" }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const initial = await open("jan", "/replicate", [...files("one"), reference]);
  assert.ok(initial.dynamicTurnParts.join("").includes('"role":"target"'));
  await initial.call("veloom_update_goal", {
    status: "waiting_user",
    expectedRevision: 1,
    progressSummary: "抵销依据是什么？",
  });
  await initial.toolset.dispose();
  const confirm = await open("jan", "按内部交易实际金额抵销");
  assert.ok([...files("one"), reference].every((file) => confirm.dynamicTurnParts.join("").includes(file)));
  await confirm.call("veloom_update_goal", { status: "active", expectedRevision: 2 });
  // Simulate the model's tool calls. The generator sees only its input rows, never the target or expected totals.
  const generate = `import openpyxl,sys,os
from decimal import Decimal
from openpyxl.chart import BarChart,Reference
from veloom_office_kit import write_dual_formula,finalize_xlsx_dual_cache
w=openpyxl.Workbook()
s=w.active
s.title="部门"
tot=Decimal(0)
for i,path in enumerate(sys.argv[2:],1):
    source=openpyxl.load_workbook(path,read_only=True).active
    gross,internal=next(source.iter_rows(min_row=2,values_only=True))
    net=Decimal(str(gross))-Decimal(str(internal))
    tot+=net
    s.append([i,net])
total=w.create_sheet("汇总")
cache=write_dual_formula(total,"A1",f"=SUM('部门'!B1:B{i})",tot,"#,##0.00")
cache.update(write_dual_formula(total,"A2","=A1>0",tot>0))
cache.update(write_dual_formula(total,"A3",'="核对"',"核对"))
chart=BarChart()
chart.add_data(Reference(s,min_col=2,min_row=1,max_row=i))
total.add_chart(chart,"B2")
w.save(sys.argv[1])
finalize_xlsx_dual_cache(sys.argv[1],cache)`;
  const rehearsalDir = (await confirm.python("import os; print(os.getcwd())")).stdout.trim();
  assert.match(rehearsalDir, /scratch-sessions/);
  const feb = join(project.path, "Feb.xlsx");
  const verify = (path: string, expected: number[], overall: number) => {
    const check = spawnSync(
      py,
      [
        "-B",
        "-c",
        `import sys,openpyxl,json
def read(path):
    w=openpyxl.load_workbook(path)
    s=w["汇总"]
    return [s["A1"].value,s._charts[0].series[0].val.numRef.f]
assert read(sys.argv[1])==read(sys.argv[2])
w=openpyxl.load_workbook(sys.argv[1],data_only=True)
print(json.dumps([list(row[1] for row in w["部门"].values),[row[0] for row in w["汇总"].values]]))`,
        path,
        reference,
      ],
      { encoding: "utf8" }
    );
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), [expected, [overall, true, "核对"]]);
  };
  const jan = await confirm.rehearse(
    {
      name: "合并净额",
      description: "按月汇总",
      targetFormat: "xlsx",
      referenceMarkdown: "对每个部门逐笔抵销实际内部交易，合计净额，保留跨表求和与柱状图。",
    },
    "import sys,glob\nsys.argv=['trial','outputs/Jan.xlsx',*sorted(glob.glob('inputs/*/*.xlsx'))]\n" +
      generate,
    files("one")
  );
  assert.ok(!(await readdir(project.path)).includes("Jan.xlsx"));
  verify(jan, [240, 160, 500], 900);
  await confirm.call("veloom_save_personal_skill", {});
  await confirm.call("veloom_update_goal", { status: "complete", expectedRevision: 3 });
  await confirm.toolset.dispose();
  await writeFile(join(site, "veloom_office_kit.py"), "raise RuntimeError('obsolete kit')");
  const replay = await open("feb", "/replay 合并净额", files("two"));
  assert.match(replay.systemParts.join(""), /逐笔抵销实际内部交易/);
  assert.ok(!replay.dynamicTurnParts.join("").includes(reference));
  await replay.python(generate, ["Feb.xlsx", ...files("two")]);
  verify(feb, [350, 490, 400], 1240);
  await replay.call("veloom_update_goal", { status: "complete", expectedRevision: 1 });
  await replay.toolset.dispose();
});

test("only task-selected paths in complete Python arguments can resolve masked references", () => {
  const shield = { unmask: (s: string) => s.replaceAll("{{PHONE_1}}", "+12025550123") };
  const pick = new Set(["/work/+12025550123/input.xlsx"]);
  const args = {
    code: "print('{{PHONE_1}}')",
    args: ["/work/{{PHONE_1}}/input.xlsx", "/work/{{PHONE_1}}/other.xlsx", "{{PHONE_1}}"],
  };
  const resolved = replicationPythonArgs(args, pick, shield);
  assert.deepEqual(resolved, {
    code: args.code,
    args: ["/work/+12025550123/input.xlsx", args.args[1], args.args[2]],
  });
  assert.deepEqual(replicationPythonArgs(args, undefined, shield), args);
  assert.deepEqual(replicationPythonArgs(args, pick), args);
});

test("managed Loomi starts a replication with goals, but ordinary turns keep their original tools", async (t) => {
  const { open, project, goalDriver } = await fixture(t);
  const id = "loomi:replication:managed";
  const normal = await open("loomi:ordinary", "hello", [], project.path, { managed: true });
  assert.ok(!normal.toolset.tools.some((tool) => tool.name === "veloom_update_goal"));
  await normal.toolset.dispose();
  const ws = await open(id, "/replicate", [], project.path, { managed: true });
  assert.equal(goalDriver.getGoal(id)?.replication?.mode, "replicate");
  assert.ok(ws.toolset.tools.some((tool) => tool.name === "veloom_update_goal"));
  assert.ok(!ws.toolset.tools.some((tool) => tool.name === "veloom_send_session_message"));
  await ws.toolset.dispose();
});

test("active progress reports preserve the elapsed time of the current run", async (t) => {
  const { goalDriver } = await fixture(t);
  const time = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => time + elapsed);
  const start = goalDriver.createGoal("continuous", "monthly", 30, { replication: { mode: "replicate" } })
    .goal!;
  elapsed = 3 * 3600000;
  const running = goalDriver.updateGoal("continuous", {
    expectedRevision: start.revision,
    status: "active",
    progressSummary: "1/2",
  });
  assert.ok(running.ok);
  elapsed += 2 * 3600000;
  assert.equal(goalDriver.takeForegroundRound("continuous"), undefined);
  assert.equal(goalDriver.getGoal("continuous")?.status, "paused");
});
