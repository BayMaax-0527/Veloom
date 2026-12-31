import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import type { RehearsalInput } from "../apps/desktop/src/RehearsalTypes.js";
import { runReplicationRehearsal } from "../apps/desktop/src/ReplicationRehearsal.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomRehearsal")));
  const dataDir = join(root, "Data"),
    projectRoot = join(dataDir, "Projects", "Current");
  const service = new PortableRuntimeService({
    dataDir,
    fetchImpl: fetch,
    emitInstallProgress: () => {},
    // Exercise the same launch, scratch and sandbox paths without requiring a Python installation in CI.
    resolvePythonLaunch: (_, args) => ({
      command: process.execPath,
      args: ["-e", "const fs=require('node:fs');" + readFileSync(args[1], "utf8")],
    }),
  });
  t.after(async () => {
    service.dispose();
    await moveToSystemTrash(root);
  });
  const paths = service.installer.getPaths();
  await mkdir(paths.venvBinDir, { recursive: true });
  await writeFile(paths.venvPythonPath, "test launcher");
  await mkdir(paths.uvBinDir, { recursive: true });
  await writeFile(paths.uvBinaryPath, "unused");
  await writeFile(
    paths.manifestPath,
    JSON.stringify({ version: 1, status: "ready", packages: PORTABLE_CORE_PACKAGES })
  );
  const sessionId = "parent",
    runId = "first";
  const parent = await service.scratch.acquire(sessionId, runId);
  const ref = join(parent.dir, "parts", "theme.json");
  await mkdir(join(parent.dir, "parts"));
  await writeFile(ref, '{"title":"总额"}');
  await writeFile(join(parent.dir, "old.py"), "prior program");
  await writeFile(join(parent.dir, "relay.duckdb"), "prior database");
  parent.release();
  const sources = [];
  for (const [i, dir] of [
    join(projectRoot, "甲"),
    join(projectRoot, "乙"),
    join(root, "丙"),
    join(root, "丁"),
  ].entries()) {
    await mkdir(dir, { recursive: true });
    const src = join(dir, "明细.csv");
    await writeFile(src, String((i + 1) * 10));
    sources.push(src);
  }
  const old = join(projectRoot, "答案.xlsx");
  await writeFile(old, "private answer");
  const controller = new AbortController();
  const input: RehearsalInput = {
    rt: { dataDir, portableRuntimeService: service } as RehearsalInput["rt"],
    model: {} as RehearsalInput["model"],
    sessionId,
    runId,
    projectRoot,
    sources,
    references: [ref],
    signal: controller.signal,
    draft: {
      name: "business",
      description: "金额汇总",
      body: "按部门汇总，见 calc",
      risks: [],
      kind: "replication",
      targetFormat: "xlsx",
      shards: [{ name: "calc", title: "计算", contentMarkdown: "求各部门金额总和。" }],
    },
    permit: async () => true,
    generate: async () => assert.fail("unexpected model invocation"),
  };
  return { input, parent: parent.dir, old, service, controller };
}

test("replication: only selected tree, candidate and reference enter a new rehearsal. Parent approval and final files survive it", async (t) => {
  const { input, parent, old, service } = await fixture(t);
  const dirs = new Set<string>(),
    sessions = new Set<string>();
  const approvals: string[] = [];
  input.permit = async (p) => {
    approvals.push(p.permKey);
    return true;
  };
  input.generate = async (task) => {
    dirs.add(task.dir);
    sessions.add(task.sessionId);
    assert.notEqual(task.sessionId, input.sessionId);
    assert.notEqual(task.dir, parent);
    assert.deepEqual((await readdir(task.dir)).sort(), [
      "REFERENCE.md",
      "SKILL.md",
      "inputs",
      "outputs",
      "references",
      "shards",
    ]);
    for (const hidden of ["答案", "private answer", "old.py", "relay.duckdb", parent, input.projectRoot])
      assert.ok(!task.prompt.includes(hidden));
    const skill = await readFile(join(task.dir, "SKILL.md"), "utf8");
    const reference = await readFile(join(task.dir, "REFERENCE.md"), "utf8");
    assert.ok(!skill.includes(input.draft.body) && task.prompt.includes(skill));
    assert.ok(reference.includes(input.draft.body) && task.prompt.includes(reference));
    assert.ok(skill.includes("自行纠正或适配"));
    assert.equal(await readFile(join(task.dir, "shards", "calc.md"), "utf8"), "求各部门金额总和。");
    assert.deepEqual(task.tools.map((tool) => tool.name).sort(), [
      "veloom_document_render",
      "veloom_job_output",
      "veloom_run_python",
    ]);
    assert.ok((await task.execute("veloom_document_render", { path: old })).isError);
    assert.ok((await task.execute("veloom_run_python", { scriptPath: join(parent, "old.py") })).isError);
    assert.ok((await task.execute("veloom_job_output", { jobId: "parent-job" })).isError);
    assert.ok((await task.execute("veloom_job_kill", { jobId: "parent-job" })).isError);
    const result = await task.execute("veloom_run_python", {
      code: `
  const inputs=fs.readdirSync('inputs').map(d=>Number(fs.readFileSync('inputs/'+d+'/明细.csv','utf8')));
  const title=JSON.parse(fs.readFileSync('references/parts/theme.json','utf8')).title;
  fs.mkdirSync('outputs/team');
  fs.writeFileSync('outputs/team/统计.csv',title+','+inputs.reduce((a,b)=>a+b,0));
  fs.copyFileSync('inputs/乙/明细.csv','outputs/伪成品.xlsx');
  fs.copyFileSync('SKILL.md','outputs/伪成品.md');
  fs.writeFileSync('outputs/empty.xlsx','');
  fs.writeFileSync('outputs/temp.py','pass');
  fs.writeFileSync('relay.duckdb','temporary');
  `,
    });
    assert.ok(!result.isError, result.outputText);
    if (process.platform !== "win32") await symlink(old, join(task.dir, "outputs", "link.xlsx"));
    return "已生成部门汇总";
  };
  const a = await runReplicationRehearsal(input),
    b = await runReplicationRehearsal(input);
  assert.equal(dirs.size, 2);
  assert.equal(sessions.size, 2);
  for (const dir of dirs) assert.ok(!existsSync(dir));
  const key = `portable-py:session-run:${JSON.stringify([input.sessionId, normalizePathForCompare(input.projectRoot)])}`;
  assert.deepEqual(approvals, [key, key]);
  assert.notEqual(a.files[0], b.files[0]);
  for (const result of [a, b]) {
    assert.equal(result.outputText, "已生成部门汇总");
    assert.equal(result.files.length, 1);
    assert.match(relative(parent, result.files[0]), /^rehearsal-[^/\\]+[/\\]team[/\\]统计\.csv$/);
    assert.equal(await readFile(result.files[0], "utf8"), "总额,100");
  }
  assert.equal(await readFile(old, "utf8"), "private answer");
  const resumed = await service.scratch.existingFiles(input.sessionId, input.runId);
  for (const file of [...a.files, ...b.files])
    assert.ok(resumed.includes(relative(parent, file).split(/[\\/]/)[0] + "/"));
  assert.equal(await readFile(join(parent, "relay.duckdb"), "utf8"), "prior database");
  await service.scratch.finish(input.sessionId, input.runId);
  assert.ok(!existsSync(a.files[0]) && !existsSync(b.files[0]));
});

test("replication: missing rule feedback, offline and denied permissions never claim a workbook", async (t) => {
  const { input } = await fixture(t);
  input.localOnly = true;
  let approvals = 0;
  input.permit = async () => {
    approvals++;
    return false;
  };
  const feedback = "缺少部门分摊的依据，请补充。";
  input.generate = async (task) => {
    assert.ok(
      (await task.execute("veloom_run_python", { action: "install_packages", packages: ["example"] })).isError
    );
    assert.ok((await task.execute("veloom_run_python", { code: "print('n/a')" })).isError);
    await writeFile(join(task.dir, "working.py"), "pass");
    return feedback;
  };
  assert.deepEqual(await runReplicationRehearsal(input), { outputText: feedback, files: [] });
  assert.equal(approvals, 1);
});

test("replication: model completion waits for the same session's background writer before collecting files", async (t) => {
  const { input, service } = await fixture(t);
  let child = "";
  service.runPython = async (params) => {
    assert.equal(params.sessionId, child);
    assert.equal(params.requireNetworkIsolation, true);
    assert.ok(params.jobRegistry);
    const job = params.jobRegistry.registerTaskJob({
      sessionId: child,
      label: "finish export",
      run: async ({ appendOutput }) => {
        appendOutput("正在保存", "stdout");
        await delay(50);
        await writeFile(join(params.projectRoot, "outputs", "回执.txt"), "已保存");
      },
    });
    return { ok: true, ready: true, backgrounded: true, jobId: job.id };
  };
  input.localOnly = true;
  input.generate = async (task) => {
    child = task.sessionId;
    const launched = await task.execute("veloom_run_python", { code: "export()" });
    const { jobId } = JSON.parse(launched.outputText);
    const progress = await task.execute("veloom_job_output", { jobId, wait: true });
    assert.match(progress.outputText, /正在保存/);
    return "已交后台。";
  };
  const { files } = await runReplicationRehearsal(input);
  assert.equal(files.length, 1);
  assert.equal(await readFile(files[0], "utf8"), "已保存");
});

test("replication: cancellation and invalid references cannot publish or retain a partial rehearsal", async (t) => {
  const { input, parent, old, controller } = await fixture(t);
  await assert.rejects(runReplicationRehearsal({ ...input, references: [old] }), /彩排材料/);
  let child = "";
  input.generate = async (task) => {
    child = task.dir;
    await writeFile(join(task.dir, "outputs", "partial.csv"), "partial");
    controller.abort(new Error("cancel rehearsal"));
    return "interrupted";
  };
  await assert.rejects(runReplicationRehearsal(input), /cancel rehearsal/);
  assert.ok(child && !existsSync(child));
  assert.ok(!(await readdir(parent)).some((path) => path.startsWith("rehearsal-")));
});

test("replication: matching external folder names remain distinct and a spreadsheet in cwd can be recovered", async (t) => {
  const { input } = await fixture(t);
  input.sources = [];
  for (const [name, amount] of [
    ["总部", "75"],
    ["分部", "10"],
  ]) {
    const dir = join(input.projectRoot, "..", "..", "Imports", name, "本期");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "明细.csv");
    await writeFile(path, amount);
    input.sources.push(path);
  }
  input.generate = async (task) => {
    const amounts = await Promise.all(
      ["总部", "分部"].map(async (name) =>
        Number(await readFile(join(task.dir, "inputs", name, "本期", "明细.csv"), "utf8"))
      )
    );
    assert.deepEqual(amounts, [75, 10]);
    await writeFile(join(task.dir, "合计.csv"), "合计," + amounts.reduce((a, b) => a + b, 0));
    return "已生成合计。";
  };
  const result = await runReplicationRehearsal(input);
  assert.equal(result.files.length, 1);
  assert.equal(await readFile(result.files[0], "utf8"), "合计,85");
});
