import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { TurnInbox } from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import { killProcessTree, spawnWorkspaceProcess } from "../apps/desktop/src/OfficeProcessRunner.js";
import { buildBwrapMountSpecs, prepareSandboxedCommand } from "../apps/desktop/src/OsSandboxRunner.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import { executePortablePythonTool } from "../apps/desktop/src/PortableRuntimeTools.js";
import { SessionScratchWorkspace } from "../apps/desktop/src/SessionScratchWorkspace.js";

async function fixture(t: TestContext, python = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomLifecycle")));
  const dataDir = join(root, "Data");
  const projectRoot = join(dataDir, "Projects", "Current");
  const inbox = new TurnInbox();
  const jobs = new JobRegistry({ getInbox: () => inbox });
  const service = new PortableRuntimeService({
    dataDir,
    fetchImpl: fetch,
    emitInstallProgress: () => {},
    resolvePythonLaunch: (executable, args) =>
      python
        ? { command: executable, args: ["-B", ...args] }
        : {
            command: process.execPath,
            args: ["-e", "const fs=require('node:fs');" + readFileSync(args[1], "utf8"), ...args.slice(1)],
          },
  });
  t.after(async () => {
    service.dispose();
    await jobs.disposeAll();
    await moveToSystemTrash(root);
  });
  await mkdir(projectRoot, { recursive: true });
  const paths = service.installer.getPaths();
  if (python) {
    const setup = spawnSync("python3", ["-B", "-I", "-m", "venv", "--without-pip", paths.venvDir], {
      encoding: "utf8",
    });
    assert.equal(setup.status, 0, setup.stderr);
    // A nested venv inherits the base interpreter's packages, not those of
    // the launching venv. Link only the dependencies, never an existing kit.
    const lib = process.platform === "win32" ? "Lib" : join("lib", "python3.12");
    const site = join(paths.venvDir, lib, "site-packages");
    for (const dep of JSON.parse(probe.stdout) as string[]) {
      await symlink(dep, join(site, basename(dep)), dep.endsWith(".py") ? "file" : "junction");
    }
  } else {
    await mkdir(paths.venvBinDir, { recursive: true });
    await writeFile(paths.venvPythonPath, "use test launcher");
  }
  await mkdir(paths.uvBinDir, { recursive: true });
  await writeFile(paths.uvBinaryPath, "unused");
  await writeFile(
    paths.manifestPath,
    JSON.stringify({ version: 1, status: "ready", packages: PORTABLE_CORE_PACKAGES })
  );
  return { root, dataDir, projectRoot, service, paths, jobs, inbox };
}

test("replication: a package request can enable the runtime and still needs its own live approval", async (t) => {
  const { projectRoot, service } = await fixture(t);
  const approvals: string[] = [];
  let ready = false;
  service.isReady = async () => ready;
  service.install = async () => {
    ready = true;
    return { ok: true, status: await service.getStatus() };
  };
  service.installPackages = async (packages) => {
    assert.ok(ready);
    assert.deepEqual(approvals, ["portable-py:enable", "portable-py:pip:pytest"]);
    return { ok: true, installed: [...packages] };
  };
  const result = await executePortablePythonTool(
    { action: "install_packages", packages: ["pytest"] },
    {
      runtimeService: service,
      projectRoot,
      replication: true,
      permit: async (request) => {
        assert.ok(request.onceOnly && request.requireLiveConfirm);
        approvals.push(request.permKey);
        return true;
      },
      denied: () => ({ isError: true, outputText: "denied" }),
    }
  );
  assert.equal(!!result.isError, false);
  assert.deepEqual(JSON.parse(result.outputText), { ok: true, installed: ["pytest"] });
});

test("replication: nested managed workspaces expose this run, protect original inputs and isolate other sessions", async (t) => {
  const { root, dataDir, projectRoot, service } = await fixture(t);
  const probe = prepareSandboxedCommand({
    command: process.execPath,
    args: [],
    cwd: projectRoot,
    projectRoot,
    dataDir,
    env: process.env,
  });
  probe.cleanup?.();
  if (probe.mode !== "seatbelt" && probe.mode !== "bwrap") return t.skip("No native filesystem sandbox");
  const selected = join(root, "Inputs", "月报.xlsx");
  const projectInput = join(projectRoot, "数据.xlsx");
  const other = join(dirname(selected), "unselected.xlsx");
  const secret = join(dataDir, "settings.json");
  const prior = await service.scratch.acquire("s", "old");
  const old = join(prior.dir, "relay.duckdb");
  await mkdir(dirname(selected));
  for (const file of [selected, projectInput, other, secret, old]) await writeFile(file, "original");
  prior.release();
  const result = await service.runPython({
    sessionId: "s",
    runId: "new",
    projectRoot,
    replication: true,
    authorizedLocalPaths: new Set([selected, projectInput]),
    args: [selected, projectInput, other, secret, old],
    code: `const [selected,local,...hidden]=process.argv.slice(2);
    const accessible=(p,flags)=>{try{fs.closeSync(fs.openSync(p,flags));return true}catch{return false}};
    fs.writeFileSync(process.env.VELOOM_SCRATCH_DIR+"/relay.duckdb","new-period");
    fs.writeFileSync("Output.xlsx","published");
    console.log(JSON.stringify({read:[selected,local].map(p=>accessible(p,"r")),write:[selected,local].map(p=>accessible(p,"r+")),hidden:hidden.map(p=>accessible(p,"r"))}));
    for(const p of hidden)try{fs.writeFileSync(p,"overwritten")}catch{}`,
  });
  assert.ok(result.ok, result.stderr || result.error);
  assert.deepEqual(JSON.parse(result.stdout!), {
    read: [true, true],
    write: [false, false],
    hidden: [false, false, false],
  });
  assert.equal(await readFile(old, "utf8"), "original");
  assert.equal(await readFile(other, "utf8"), "original");
  assert.equal(await readFile(secret, "utf8"), "original");
  assert.deepEqual((await readdir(projectRoot)).sort(), ["Output.xlsx", "数据.xlsx"]);
  const broadMount = await service.runPython({
    sessionId: "s",
    runId: "new",
    projectRoot,
    replication: true,
    readOnlyMountDirs: [root],
    args: [secret, old],
    code: `for (const path of process.argv.slice(2)) {
      try { fs.readFileSync(path); throw Error("app data exposed") } catch (e) { if (!e.code) throw e }
    }`,
  });
  assert.ok(broadMount.ok, broadMount.error);
});

test("replication: past external attachments are not reopened across periods", async (t) => {
  const { root, service, projectRoot } = await fixture(t, probe.status === 0);
  const platform = prepareSandboxedCommand({
    command: process.execPath,
    args: [],
    env: {},
    cwd: projectRoot,
    projectRoot,
  });
  platform.cleanup?.();
  if (platform.mode !== "seatbelt" && platform.mode !== "bwrap")
    return t.skip("No native filesystem sandbox");
  const past = join(root, "January", "Report.xlsx");
  const current = join(root, "February", "Report.xlsx");
  const priorDir = join(root, "Old");
  const source = join(priorDir, "Report.xlsx");
  const project = join(projectRoot, "Project.xlsx");
  const mount = join(root, "Mounted", "Data.xlsx");
  for (const file of [past, current, source, project, mount]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "original");
  }
  const options = {
    projectRoot,
    sessionId: "monthly",
    runId: "February",
    replication: true,
    sessionAttachmentPaths: new Set([past, priorDir, project, mount, current]),
    readOnlyMountDirs: [dirname(mount)],
    args: [past, current, source, project, mount],
    code:
      probe.status === 0
        ? `import sys, json, pathlib
def readable(path):
    try: return pathlib.Path(path).read_bytes() == b"original"
    except OSError: return False
print(json.dumps(list(map(readable, sys.argv[1:]))))`
        : `const files=process.argv.slice(2);
    console.log(JSON.stringify(files.map(path=>{
      try { return fs.readFileSync(path,"utf8") === "original" } catch { return false }
    })))`,
  };
  const read = async (...files: string[]) => {
    const result = await service.runPython({ ...options, authorizedLocalPaths: new Set(files) });
    assert.ok(result.ok, result.error);
    return JSON.parse(result.stdout!);
  };
  assert.deepEqual(await read(current), [false, true, false, true, true]);
  assert.deepEqual(await read(), [false, false, false, true, true]);
  assert.deepEqual(await read(current, past, source), [true, true, true, true, true]);
});

test("replication: long Python output discloses clipped channels without inflating the limit", async (t) => {
  const { projectRoot, service } = await fixture(t);
  const result = await executePortablePythonTool(
    { code: 'process.stdout.write("x".repeat(33000)+"tail");process.stderr.write("ok")' },
    {
      projectRoot,
      runtimeService: service,
      replication: true,
      permit: async () => true,
      denied: () => assert.fail(),
    }
  );
  const json = JSON.parse(result.outputText);
  assert.ok(json.ok);
  assert.equal(json.stdout.length, 32000);
  assert.ok(json.stdout.endsWith("tail"));
  assert.equal(json.stderr, "ok");
  assert.equal(json.stdoutTruncated, true);
  assert.ok(!json.stderrTruncated);
});

test("replication: all 75 selected argument paths survive execution", async (t) => {
  const { projectRoot, service } = await fixture(t);
  const files = Array.from({ length: 75 }, (_, i) => join(projectRoot, "部门" + i + ".xlsx"));
  const result = await service.runPython({
    projectRoot,
    sessionId: "s",
    runId: "run",
    replication: true,
    args: files,
    code: "console.log(JSON.stringify(process.argv.slice(2)))",
  });
  assert.ok(result.ok, result.error);
  assert.deepEqual(JSON.parse(result.stdout!), files);
});

test("a handed-off Python timeout reports failure and wakes the session once after process exit", async (t) => {
  const { projectRoot, service, jobs, inbox } = await fixture(t);
  const sessionId = "weekly";
  let closed = false;
  const result = await service.runPython({
    projectRoot,
    sessionId,
    runId: "slow",
    jobRegistry: jobs,
    timeoutMs: 3000,
    code: `process.once("SIGTERM", () => setTimeout(() => process.exit(0), 100));
      setTimeout(() => {}, 15000)`,
    onComplete: () => {
      closed = true;
    },
  });
  assert.ok(result.backgrounded && result.jobId, result.error);
  const output = await jobs.readOutput(result.jobId, { sessionId, wait: true, timeoutSec: 6 });
  assert.equal(output?.status, "failed");
  assert.match(output.error ?? "", /timed out after 3s/);
  assert.ok(closed);
  const notices = inbox.snapshot().nextTurn;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, "followup");
  assert.equal(notices[0].source, "job-completed");
  assert.match(notices[0].text, /status="failed"/);
  assert.match(notices[0].text, /timed out after 3s/);
});

test("runtime removal stops the handed-off Python process and retires its in-use scratch", async (t) => {
  const { projectRoot, service, jobs, inbox } = await fixture(t);
  const result = await service.runPython({
    projectRoot,
    sessionId: "weekly",
    runId: "one",
    jobRegistry: jobs,
    timeoutMs: 20000,
    code: "console.log(process.env.VELOOM_SCRATCH_DIR);setTimeout(()=>{},15000)",
  });
  assert.ok(result.backgrounded && result.jobId, result.error);
  const path = result.stdout!.trim();
  await service.scratch.finish("weekly", "one");
  await readdir(path);
  const uninstall = await service.uninstall();
  assert.equal(uninstall.ok, true);
  assert.equal(jobs.getJob(result.jobId, "weekly")?.status, "killed");
  assert.equal(inbox.snapshot().nextTurn.length, 0);
  for (let i = 0; i < 50; i++) {
    if (!(await readdir(path).catch(() => null))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await assert.rejects(readdir(path), { code: "ENOENT" });
});

const probe = spawnSync(
  "python3",
  [
    "-B",
    "-I",
    "-c",
    `import sys, json, openpyxl, lxml, et_xmlfile, PIL, pptx, xlsxwriter, docx, typing_extensions
assert sys.version_info[:2]==(3,12)
print(json.dumps([dep.__path__[0] for dep in (openpyxl, lxml, et_xmlfile, PIL, pptx, xlsxwriter, docx)] + [typing_extensions.__file__]))`,
  ],
  { encoding: "utf8" }
);
test("existing Python 3.12 venv imports the bundled office kit without custom sys.path", {
  skip: probe.status === 0 ? false : "Python 3.12 and Office dependencies required",
}, async (t) => {
  const { projectRoot, service } = await fixture(t, true);
  const result = await service.runPython({
    projectRoot,
    sessionId: "upgrade",
    runId: "first",
    replication: true,
    code: `from veloom_office_kit import write_dual_formula,finalize_xlsx_dual_cache
import openpyxl,os,tempfile
from decimal import Decimal
assert os.path.samefile(tempfile.gettempdir(),os.environ['VELOOM_SCRATCH_DIR'])
w=openpyxl.Workbook()
s=w.active
s['A1']=0.10
cache=write_dual_formula(s,'A2','=A1*3',Decimal('0.30'),'0.00')
out=os.path.join(os.environ['VELOOM_SCRATCH_DIR'],'Probe.xlsx')
w.save(out)
finalize_xlsx_dual_cache(out,cache)
print(openpyxl.load_workbook(out,data_only=True).active['A2'].value)`,
  });
  assert.ok(result.ok, result.stderr || result.error);
  assert.equal(result.stdout?.trim(), "0.3");
});

test("Bubblewrap hides unselected siblings while preserving the workspace, exact read-only inputs and scratch mounts", () => {
  const project = "/apps/Data/Projects/Current";
  const scratch = "/apps/Data/scratch-sessions/73/31";
  const mounts = buildBwrapMountSpecs({
    selectedInputRoot: project,
    readOnlyFiles: [
      "/home/demo/Finance/Report.xlsx",
      "/home/demo/Finance/Sub/Report.xlsx",
      project + "/Local.xlsx",
    ],
    previousInputs: [
      { path: "/home/demo/January.xlsx", directory: false },
      { path: "/home/demo/Archive", directory: true },
    ],
    baseWriteRoots: [project, "/tmp"],
    extraReadDirs: ["/apps/Data/runtime/portable-py", project, scratch],
    explicitWriteDirs: [project, scratch],
    dataDenyDirs: ["/apps/Data"],
    sensitiveDirs: ["/home/demo/.ssh"],
  });
  const map = new Map(mounts.map((m) => [m.path, m.kind]));
  assert.equal(map.get("/home/demo/January.xlsx"), "mask-file");
  assert.equal(map.get("/home/demo/Archive"), "tmpfs");
  assert.equal(map.get("/home/demo/Finance"), "tmpfs");
  assert.equal(map.get("/home/demo/Finance/Sub"), "tmpfs");
  assert.equal(map.get("/home/demo/Finance/Report.xlsx"), "ro-bind");
  assert.equal(map.get("/home/demo/Finance/Sub/Report.xlsx"), "ro-bind");
  assert.equal(map.get(project), "bind");
  assert.equal(map.get(project + "/Local.xlsx"), "ro-bind");
  assert.equal(map.get("/apps/Data"), "tmpfs");
  assert.equal(map.get(scratch), "bind");
  assert.equal(map.get("/apps/Data/runtime/portable-py"), "ro-bind");
  const order = [...map.keys()];
  assert.ok(order.indexOf("/home/demo/Finance") < order.indexOf("/home/demo/Finance/Report.xlsx"));
  assert.ok(order.indexOf(project) < order.indexOf(project + "/Local.xlsx"));
});

test("replication: stale cleanup protects waiting tasks and releases finished background runs", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomScratch")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const scratch = new SessionScratchWorkspace(root);
  const a = await scratch.acquire("../one", "waiting");
  const b = await scratch.acquire("../one", "expired");
  const c = await scratch.acquire("../one", "job");
  for (const x of [a, b, c]) await utimes(x.dir, 0, 0);
  a.release();
  b.release();
  await scratch.collectExpired((sid, run) => sid === "../one" && run === "waiting");
  await assert.rejects(readdir(b.dir), { code: "ENOENT" });
  await readdir(a.dir);
  await scratch.finish("../one", "job");
  await readdir(c.dir);
  c.release();
  for (let i = 0; i < 50; i++) {
    if (!(await readdir(c.dir).catch(() => null))) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await assert.rejects(readdir(c.dir), { code: "ENOENT" });
});

test("no-filesystem-sandbox fallback keeps separate same-name copies, refreshes corrections and retires copies with the task", async (t) => {
  const { root, dataDir } = await fixture(t);
  const material = ["East", "West"].map((unit) => join(root, "Month", unit, "Report.xlsx"));
  for (const file of material) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, dirname(file));
  }
  const signal = AbortSignal.timeout(5000);
  const selected = new Set(material);
  const native = new SessionScratchWorkspace(dataDir, () => true);
  assert.deepEqual(await native.prepareInputCopies("s", "new", selected, signal), []);
  await assert.rejects(readdir(join(dataDir, "scratch-sessions")), { code: "ENOENT" });
  const scratch = new SessionScratchWorkspace(dataDir, () => false);
  const files = await scratch.prepareInputCopies("s", "new", selected, signal);
  assert.equal(files.length, 2);
  assert.notEqual(files[0].path, files[1].path);
  for (const { source, path } of files) {
    assert.notEqual(source, path);
    assert.ok(path.endsWith(join("Month", dirname(source).split(/[\\/]/).at(-1)!, "Report.xlsx")));
    assert.equal(await readFile(path, "utf8"), dirname(source));
  }
  assert.deepEqual(scratch.inputArguments("s", "new", ["--source", ...material]), [
    "--source",
    ...files.map((f) => f.path),
  ]);
  assert.deepEqual(scratch.inputArguments("s", "old", material), material);
  await writeFile(material[0], "corrected");
  const refreshed = await scratch.prepareInputCopies("s", "new", selected, signal);
  assert.equal(await readFile(refreshed[0].path, "utf8"), "corrected");
  assert.equal(files[1].path, refreshed[1].path);
  await scratch.finish("s", "new");
  assert.deepEqual(scratch.inputArguments("s", "new", material), material);
  await assert.rejects(readFile(files[0].path), { code: "ENOENT" });
  assert.equal(await readFile(material[0], "utf8"), "corrected");
});

test("aborting a foreground call waits for child exit before reuse, including the termination handler", async (t) => {
  if (process.platform === "win32") return t.skip("SIGTERM handler is POSIX-only");
  const { projectRoot, service } = await fixture(t);
  const controller = new AbortController();
  const args = { projectRoot, sessionId: "s", runId: "x", replication: true };
  const inflight = service.runPython({
    ...args,
    signal: controller.signal,
    code: `
    const dir=process.env.VELOOM_SCRATCH_DIR;
    process.once("SIGTERM",()=>setTimeout(()=>{fs.writeFileSync(dir+"/closed","closed");process.exit(0)},100));
    fs.writeFileSync("running","ready");
    setTimeout(()=>process.exit(23),10000)`,
  });
  for (let i = 0; i < 150; i++) {
    if (await readFile(join(projectRoot, "running")).catch(() => null)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  controller.abort();
  const result = await inflight;
  assert.equal(result.ok, false);
  assert.match(result.error!, /aborted/);
  const next = await service.runPython({
    ...args,
    code: 'console.log(fs.readFileSync(process.env.VELOOM_SCRATCH_DIR+"/closed","utf8"))',
  });
  assert.equal(next.stdout?.trim(), "closed", next.error);
});

test("a sandboxed process in its own session handles termination before its monitor exits", async (t) => {
  if (process.platform === "win32") return t.skip("requires POSIX process groups");
  const { projectRoot } = await fixture(t);
  const monitor = join(projectRoot, "Monitor.cjs");
  // Model the documented bwrap --info-fd handshake and a separate process group even on macOS.
  await writeFile(
    monitor,
    [
      "#!/usr/bin/env node",
      "const fs=require('node:fs');",
      "const {spawn}=require('node:child_process');",
      "if(process.argv[2]!=='--info-fd')process.exit(24);",
      "const fd=Number(process.argv[3]);",
      "const app=spawn(process.execPath,['-e',process.argv[4]],{detached:true,stdio:'inherit'});",
      "fs.writeSync(fd, JSON.stringify({'child-pid':app.pid}));fs.closeSync(fd);",
      "app.on('exit', code=>process.exit(code??25));",
    ].join("\n"),
    { mode: 0o700 }
  );
  const code = [
    "process.once('SIGTERM',()=>{console.log('cleanup');process.exit(0)});",
    "console.log('running');",
    "setTimeout(()=>process.exit(23),10000);",
  ].join("\n");
  const child = spawnWorkspaceProcess(
    { command: monitor, args: [code], env: process.env, mode: "bwrap" },
    projectRoot
  );
  const closed = once(child, "close");
  const chunks: string[] = [];
  for await (const chunk of child.stdout!) {
    chunks.push(chunk.toString());
    if (chunks.length === 1) killProcessTree(child);
  }
  const [exit, signal] = await closed;
  assert.deepEqual(
    { exit, signal, output: chunks.join("").trim() },
    { exit: 0, signal: null, output: "running\ncleanup" }
  );
});
