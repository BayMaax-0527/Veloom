import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
} from "@veloom/shared/OfficeDeliverables.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import { writeAcpTurnAccess } from "../apps/desktop/src/AcpTurnAccess.js";
import type { LiveSessionEntry } from "../apps/desktop/src/MainRuntime.js";
import { prepareReplicationTurn } from "../apps/desktop/src/ReplicationTurn.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { PORTABLE_CORE_PACKAGES } from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService } from "../apps/desktop/src/PortableRuntimeService.js";
import type { RehearsalInput } from "../apps/desktop/src/RehearsalTypes.js";
import { createRehearsal } from "../apps/desktop/src/RehearsalContext.js";
import { preparePersonalSkillDraft } from "../apps/desktop/src/PersonalSkillDraft.js";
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
    assert.equal(result.primaryFile, undefined);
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

test("neutral reference parts cannot select an ambiguous answer as a source", async (t) => {
  const { input, old } = await fixture(t);
  const { draft } = input;
  const roles = new Map([...input.sources, old].map((file) => [file, "source" as const]));
  const replica = {
    runId: input.runId,
    roles,
    paths: new Set(roles.keys()),
    explicitTargets: new Set<string>(),
  } as Parameters<typeof createRehearsal>[0]["replica"];
  let calls = 0;
  const trial = createRehearsal({
    ...input,
    replica,
    generate: async ({ dir }) => {
      calls++;
      assert.deepEqual((await readdir(join(dir, "inputs"))).sort(), ["丙", "乙", "甲", "丁"].sort());
      return "read";
    },
  });
  await assert.rejects(trial(draft, { references: input.references }), /rehearse.sources/);
  assert.equal(calls, 0);
  await trial(draft, { sources: input.sources, references: input.references });
  assert.equal(calls, 1);
});

test("a control file and a damaged workbook cannot establish generation. An openable main file in cwd still counts", async (t) => {
  const { input } = await fixture(t);
  let rounds = 0;
  input.generate = async ({ dir }) => {
    rounds++;
    await writeFile(join(dir, "outputs", "control.json"), "{}");
    await writeFile(join(dir, "outputs", "damaged.xlsx"), "not an office package");
    if (rounds >= 3) {
      const wb = new ExcelJS.Workbook();
      wb.addWorksheet("数据").addRow([1, 2, 3]);
      await wb.xlsx.writeFile(join(dir, "交付.xlsx"));
    }
    return "仅核对元数据";
  };
  const task = { mode: "replicate" } as const;
  const context = {
    sessionId: input.sessionId,
    runId: input.runId,
    rehearse: async () => runReplicationRehearsal(input),
  };
  const candidate = {
    name: input.draft.name,
    description: input.draft.description,
    referenceMarkdown: input.draft.body,
    parametersMarkdown: "元",
    targetFormat: "xlsx",
  };
  for (const change of [candidate, {}, {}]) {
    const result = await preparePersonalSkillDraft(input.rt, change, task, context);
    assert.ok("staged" in result && result.rehearsal);
    assert.ok(result.rehearsal.files.some((p) => p.endsWith("control.json")));
    if (rounds === 3) assert.ok(result.rehearsal.primaryFile?.endsWith("交付.xlsx"));
    else assert.equal(result.rehearsal.primaryFile, undefined);
  }
  assert.equal(rounds, 3);
  assert.ok(!("staged" in (await preparePersonalSkillDraft(input.rt, {}, task, context))));
});

test("multiple deliverables remain available, and the requested type needs a matching Office package", async (t) => {
  const { input } = await fixture(t);
  const title = "本期核对";
  const xlsx = await generateXlsxBuffer({ sheets: [{ name: title, rows: [[1, 2, 3]] }] });
  const macro = await JSZip.loadAsync(xlsx);
  const types = "[Content_Types].xml";
  macro.file(
    types,
    (await macro.file(types)!.async("string")).replace(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
      "application/vnd.ms-excel.sheet.macroEnabled.main+xml"
    )
  );
  const outputs = {
    docx: await generateDocxBuffer({ title, markdown: "核对明细见附表。" }),
    pptx: await generatePptxBuffer({ title, slides: [{ title }] }),
    xlsm: await macro.generateAsync({ type: "nodebuffer" }),
    xlsx,
  };
  for (const targetFormat of ["xlsx", "docx", "pptx", "xlsm"] as const) {
    input.draft.targetFormat = targetFormat;
    input.generate = async ({ dir }) => {
      for (const [ext, bytes] of Object.entries(outputs))
        await writeFile(join(dir, "outputs", "result." + ext), bytes);
      return "多份交付";
    };
    const { files, primaryFile } = await runReplicationRehearsal(input);
    assert.equal(files.length, 4);
    assert.ok(primaryFile?.endsWith("result." + targetFormat), targetFormat);
  }
  const damaged = await JSZip.loadAsync(xlsx);
  damaged.remove("xl/worksheets/sheet1.xml");
  input.draft.targetFormat = "xlsx";
  input.generate = async ({ dir }) => {
    await writeFile(join(dir, "outputs", "renamed.xlsx"), outputs.docx);
    await writeFile(
      join(dir, "outputs", "missing.xlsx"),
      await damaged.generateAsync({ type: "nodebuffer" })
    );
    await writeFile(join(dir, "outputs", "other.pptx"), outputs.pptx);
    return "工作簿缺少数据页";
  };
  assert.equal((await runReplicationRehearsal(input)).primaryFile, undefined);
});

test("an openable short-table rehearsal can match the first total but fail provenance, offsets and the changed month", async (t) => {
  const { input } = await fixture(t);
  input.references = [];
  input.sources = input.sources.slice(0, 3);
  input.draft.shards = [{ name: "parameters", contentMarkdown: "每部门一行，金额单位为元。" }];
  // Independent monthly controls. Neither target totals nor expected net amounts are passed into generation.
  const periods = [
    {
      rows: [
        ["A", "一部", 300, 10, 290],
        ["B", "二部", 300, 60, 240],
        ["C", "三部", 400, 30, 370],
      ],
      total: 900,
    },
    {
      rows: [
        ["D", "一部", 300, 80, 220],
        ["E", "四部", 400, 60, 340],
        ["F", "三部", 800, 120, 680],
      ],
      total: 1240,
    },
  ] as const;
  for (const period of periods) {
    for (const [i, row] of period.rows.entries())
      await writeFile(input.sources[i], row.slice(0, 4).join(","));
    for (const proportional of [true, false]) {
      // These are two alternative generation behaviours, each capable of producing a readable workbook.
      // The host must not infer a business rule or label an opening package as semantically verified.
      input.draft.body = proportional
        ? "按金额扣除一成。"
        : "逐份按单号、部门认领明细，将实际内部交易额从对应金额扣除。";
      input.generate = async ({ dir }) => {
        const book = new ExcelJS.Workbook();
        const sheet = book.addWorksheet("月结");
        sheet.addRow(["单号", "部门", "金额", "抵销", "净额"]);
        const sources = join(dir, "inputs");
        for (const folder of await readdir(sources)) {
          const [id, department, amount, internal] = (
            await readFile(join(sources, folder, "明细.csv"), "utf8")
          ).split(",");
          const gross = Number(amount),
            offset = proportional ? gross / 10 : Number(internal);
          const n = sheet.rowCount + 1;
          sheet.addRow([
            proportional ? "" : id,
            department,
            gross,
            offset,
            { formula: "C" + n + "-D" + n, result: gross - offset },
          ]);
        }
        await book.xlsx.writeFile(join(dir, "outputs", "月结.xlsx"));
        return "已生成";
      };
      const { primaryFile } = await runReplicationRehearsal(input);
      assert.ok(primaryFile);
      const book = new ExcelJS.Workbook();
      await book.xlsx.readFile(primaryFile);
      const sheet = book.worksheets[0];
      const rows = sheet.getRows(2, sheet.rowCount - 1)!.map((row) => {
        const net = row.getCell(5);
        assert.equal(net.formula, "C" + row.number + "-D" + row.number);
        return [
          row.getCell(1).text,
          row.getCell(2).text,
          row.getCell(3).value,
          row.getCell(4).value,
          net.result,
        ];
      });
      const actual = rows.reduce((sum, row) => sum + Number(row[4]), 0);
      assert.equal(actual === period.total, !proportional || period === periods[0]);
      for (const expected of period.rows) {
        const row = rows.find((r) => r[1] === expected[1]);
        assert.ok(row);
        if (proportional) {
          assert.notEqual(row[0], expected[0]);
          assert.notEqual(row[3], expected[3]);
          assert.notEqual(row[4], expected[4]);
        } else assert.deepEqual(row, expected);
      }
    }
  }
});

test("replication: parent direct and ACP can read their rehearsal workbook without granting workspace access", async (t) => {
  const { input, parent, service } = await fixture(t);
  const { rt, sessionId, projectRoot, signal } = input;
  const replica = await prepareReplicationTurn(
    rt,
    sessionId,
    projectRoot,
    "/replicate",
    { mode: "replicate" },
    () => new Map(),
    undefined,
    signal
  );
  const authorizationFile = join(rt.dataDir, "Grant.json");
  const entry = { authorizationFile, activeReplication: replica } as LiveSessionEntry;
  await writeAcpTurnAccess(entry);
  const direct = await buildApiWorkspaceToolset({
    projectRoot,
    projectName: "演练",
    dataDir: rt.dataDir,
    draftsDir: join(rt.dataDir, "Drafts"),
    listMcpServers: async () => [],
    authorize: async () => true,
    capabilities: {
      sessionId,
      replication: "replicate",
      pythonRunId: replica.runId,
      portableRuntime: service,
    },
    onDraft: async () => {},
    onWrite: () => assert.fail("read-only rehearsal"),
  });
  t.after(() => direct.dispose());
  const client = new Client({ name: "RehearsalRead", version: "1" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        "--import",
        "tsx",
        fileURLToPath(new URL("../packages/workspace-mcp/src/Server.ts", import.meta.url)),
      ],
      env: {
        PATH: process.env.PATH ?? "",
        VELOOM_PROJECT_ROOT: projectRoot,
        VELOOM_DATA_DIR: rt.dataDir,
        VELOOM_AUTHORIZED_PATHS_FILE: authorizationFile,
      },
    })
  );
  const { primaryFile } = await runReplicationRehearsal({
    ...input,
    runId: replica.runId,
    references: [],
    generate: async ({ dir }) => {
      const folder = join(dir, "outputs", "核算");
      await mkdir(folder);
      await writeFile(
        join(folder, "月结.xlsx"),
        await generateXlsxBuffer({ sheets: [{ name: "汇总", rows: [["本月交接", 8432]] }] })
      );
      return "已生成";
    },
  });
  assert.ok(primaryFile);
  const name = "veloom_read_document";
  const acp = (path: string) => client.callTool({ name, arguments: { path } });
  const local = (path: string) => direct.executeTool(name, { path });
  const a = await local(primaryFile);
  const b = await acp(primaryFile);
  assert.deepEqual(
    [a.isError === true, b.isError === true],
    [false, false],
    JSON.stringify([a.outputText, b.content]).slice(0, 500)
  );
  assert.match(a.outputText, /本月交接/);
  assert.match(a.outputText, /8432/);
  assert.equal((b.content as { text: string }[])[0].text, a.outputText);
  assert.deepEqual(JSON.parse(await readFile(authorizationFile, "utf8")).paths, []);
  const folder = dirname(primaryFile);
  const protectedFile = join(folder, ".env");
  await writeFile(protectedFile, "protected");
  const outside = input.sources[2];
  const denied = [join(parent, "parts", "theme.json"), outside, authorizationFile, protectedFile];
  if (process.platform !== "win32") {
    const link = join(folder, "linked.txt");
    await symlink(outside, link);
    denied.push(link);
  }
  for (const path of denied) {
    assert.equal((await local(path)).isError, true, path);
    assert.equal((await acp(path)).isError, true, path);
  }
  const text = join(folder, "check.txt");
  await writeFile(text, "unchanged");
  assert.equal(
    (await direct.executeTool("write_project_file", { path: text, content: "edited" })).isError,
    true
  );
  assert.equal(await readFile(text, "utf8"), "unchanged");
  entry.activeReplication = undefined;
  await writeAcpTurnAccess(entry);
  assert.equal((await acp(primaryFile)).isError, true);
});

test("same book, separate source and target ranges stay distinct through resumption and rehearsal", async (t) => {
  const { input, old } = await fixture(t);
  const { currentReplicationInputs } = await import("../apps/desktop/src/ReplicationPrompt.js");
  const { collectRunInputs } = await import("../apps/desktop/src/ReplicationFiles.js");
  const book = new ExcelJS.Workbook();
  book.addWorksheet("明细").addRow([15, 20, null, 60, 6]);
  await book.xlsx.writeFile(old);
  const source = {
    kind: "file",
    id: "input",
    name: "答案.xlsx",
    path: old,
    replicationRole: "source",
    docScope: { kind: "spreadsheet", sheet: "明细", range: "A1:B1", label: "A1:B1" },
  } as const;
  const target = {
    ...source,
    id: "answer",
    replicationRole: "target",
    docScope: { ...source.docScope, range: "D1:E1", label: "D1:E1" },
  } as const;
  for (const selection of [
    [source, target],
    [target, source],
  ]) {
    const batch = currentReplicationInputs("/replicate", selection, [], new Set([old]));
    const collect = (items: typeof batch, prior: Parameters<typeof collectRunInputs>[1]) =>
      collectRunInputs(items, prior, input.projectRoot, input.rt.dataDir, [], input.signal, true);
    const first = await collect(batch, []);
    const resumed = await collect(new Map(), first.records);
    assert.equal(JSON.parse(resumed.prompt).files.length, 2);
    const replica = { ...resumed, runId: input.runId } as Parameters<typeof createRehearsal>[0]["replica"];
    let generated = false;
    const trial = createRehearsal({
      ...input,
      replica,
      generate: async ({ dir }) => {
        const projected = new ExcelJS.Workbook();
        await projected.xlsx.readFile(join(dir, "inputs", "答案.xlsx"));
        const sheet = projected.getWorksheet("明细")!;
        assert.equal(sheet.getCell("A1").value, 15);
        assert.equal(sheet.getCell("B1").value, 20);
        assert.equal(sheet.getCell("D1").value, null);
        assert.equal(sheet.getCell("E1").value, null);
        generated = true;
        return "ok";
      },
    });
    await trial(input.draft, {});
    assert.ok(generated);
  }
});

test("a revised source at the same path invalidates only the trial that used it", async (t) => {
  const { input } = await fixture(t);
  const path = input.sources[0];
  const replica = {
    runId: input.runId,
    roles: new Map([[path, "source"]]),
    paths: new Set(input.sources),
    explicitTargets: new Set<string>(),
  } as Parameters<typeof createRehearsal>[0]["replica"];
  let calls = 0;
  const rehearse = createRehearsal({
    ...input,
    replica,
    generate: async ({ dir }) => {
      calls++;
      const amount = Number(await readFile(join(dir, "inputs", "甲", "明细.csv"), "utf8"));
      await writeFile(
        join(dir, "outputs", "trial.xlsx"),
        await generateXlsxBuffer({ sheets: [{ name: "部门", rows: [[amount]] }] })
      );
      return "ok";
    },
  });
  const prepare = (args: Record<string, unknown>) =>
    preparePersonalSkillDraft(
      input.rt,
      args,
      { mode: "replicate" },
      { sessionId: input.sessionId, runId: input.runId, rehearse }
    );
  await prepare({
    name: "经营表",
    description: "金额核对",
    targetFormat: "xlsx",
    referenceMarkdown: "按部门合计并勾稽原始金额",
    parametersMarkdown: "金额显示到分",
    rehearse: { sources: [path] },
  });
  await writeFile(input.sources[1], "80");
  assert.ok(!("staged" in (await prepare({}))));
  assert.equal(calls, 1);
  await writeFile(path, "30");
  assert.ok("staged" in (await prepare({})));
  assert.equal(calls, 2);
});
