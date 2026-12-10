import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { editDocxInPlace, editXlsxInPlace } from "../apps/desktop/src/OfficeInPlaceEditor.js";
import { buildApiChatHistory, restoreChatImageAttachments } from "../apps/desktop/src/ChatImageHistory.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { createAcpLoomPhaseRunner } from "../apps/desktop/src/LoomRunner.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import type { PromptAttachment, UsageInfo } from "../packages/shared/src/Types.js";
import { OFFICE_TOOL_NAMES, openOfficeWriteApproval } from "../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { buildWorkspaceMcp } from "./BuildWorkspaceMcp.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

async function tempDirectory(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-engine-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("生产 MCP 构建在 Node 和 Electron/Node 握手、按会话权限列举并生成 Office", async (t) => {
  const dir = await tempDirectory(t);
  await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction");
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  const script = join(dir, "server.js");
  await buildWorkspaceMcp(root, script);
  const electron: string = createRequire(import.meta.url)("electron");
  const env = {
    ELECTRON_RUN_AS_NODE: "1", VELOOM_PROJECT_ROOT: dir,
    VELOOM_CANVAS_STATE_FILE: join(dir, "canvas.json"),
  };
  async function withServer(command: string, flags: Record<string, string>, run: (client: Client) => Promise<void>) {
    const client = new Client({ name: "veloom-regression", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command, args: [script], env: { ...env, ...flags }, stderr: "pipe" }));
      await run(client);
    } finally {
      await client.close();
    }
  }
  for (const command of [process.execPath, electron]) {
    await withServer(command, { VELOOM_OFFICE_WRITE_MODE: "task" }, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools
          .filter((tool) => tool.name.startsWith("veloom_generate_") || tool.name.startsWith("veloom_edit_"))
          .map((t) => t.name)
          .sort(),
        [...OFFICE_TOOL_NAMES].sort()
      );
      const result = await client.callTool({ name: "veloom_generate_xlsx", arguments: {
        path: "reports/output.xlsx", sheets: [{ name: "样本", rows: [["实际结果", 18]] }],
      } });
      assert.notEqual(result.isError, true);
      const { path } = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      const zip = await JSZip.loadAsync(await readFile(path));
      assert.ok(zip.file("xl/worksheets/sheet1.xml"));

      const [remoteExcel] = await Promise.all([
        client.callTool({ name: "veloom_edit_xlsx", arguments: {
          path, ops: [{ op: "set_cell", sheet: "样本", cell: "A2", value: "MCP" }],
        } }),
        editXlsxInPlace(path, [{ op: "set_cell", sheet: "样本", cell: "B2", value: "Desktop" }]),
      ]);
      assert.notEqual(remoteExcel.isError, true);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(path);
      assert.equal(workbook.worksheets[0].getCell("A2").value, "MCP");
      assert.equal(workbook.worksheets[0].getCell("B2").value, "Desktop");

      const word = await client.callTool({ name: "veloom_generate_docx", arguments: { path: "notes.docx", title: "初稿" } });
      const wordPath = JSON.parse((word.content as Array<{ text: string }>)[0].text).path;
      const [remoteWord] = await Promise.all([
        client.callTool({ name: "veloom_edit_docx", arguments: {
          path: wordPath, ops: [{ op: "append_paragraph", text: "MCP 段落" }],
        } }),
        editDocxInPlace(wordPath, [{ op: "append_paragraph", text: "Desktop 段落" }]),
      ]);
      assert.notEqual(remoteWord.isError, true);
      const updatedWord = await JSZip.loadAsync(await readFile(wordPath));
      const xml = await updatedWord.file("word/document.xml")!.async("string");
      assert.ok(xml.includes("MCP 段落") && xml.includes("Desktop 段落"));
      // Ensure cross-process locks never pollute the user's project directory
      assert.equal((await readdir(dir)).some((n) => n.includes("veloom-write-lock")), false);
      assert.equal((await readdir(join(dir, "reports"))).some((n) => n.includes("veloom-write-lock")), false);
    });
  }
  for (const flags of [
    { VELOOM_OFFICE_WRITE_MODE: "disabled" },
    { VELOOM_OFFICE_WRITE_MODE: "task", VELOOM_LOOM_PHASE: "distill" },
    { VELOOM_OFFICE_WRITE_MODE: "task", VELOOM_LOOM_PHASE: "reason" },
    { VELOOM_OFFICE_WRITE_MODE: "task", VELOOM_LOOM_PHASE: "consolidate" },
  ]) {
    await withServer(process.execPath, flags as Record<string, string>, async (client) => {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      assert.equal(names.some((name) => OFFICE_TOOL_NAMES.includes(name)), false);
      assert.notEqual((await client.callTool({ name: "veloom_get_canvas_selection", arguments: {} })).isError, true);
    });
  }
  const approved: string[] = [];
  const approval = await openOfficeWriteApproval(async (path) => {
    approved.push(path);
    return path === join(dir, "accepted.docx");
  });
  try {
    await withServer(process.execPath, { VELOOM_OFFICE_WRITE_MODE: "interactive", VELOOM_OFFICE_APPROVAL_SOCKET: approval.endpoint }, async (client) => {
      for (const path of ["declined.docx", "accepted.docx"]) {
        const result = await client.callTool({ name: "veloom_generate_docx", arguments: { path, title: "审批样本" } });
        assert.equal(result.isError === true, path === "declined.docx");
      }
    });
    assert.deepEqual(approved, ["declined.docx", "accepted.docx"].map((name) => join(dir, name)));
    assert.ok((await JSZip.loadAsync(await readFile(join(dir, "accepted.docx")))).file("word/document.xml"));
    await assert.rejects(readFile(join(dir, "declined.docx")), { code: "ENOENT" });
  } finally {
    await approval.close();
  }
});

test("续问、重试和分支恢复持久化图片，旧附件仅回读可访问路径", async (t) => {
  const dir = await tempDirectory(t);
  const dbFile = join(dir, "store.db");
  let db = new VeloomDatabase(dbFile);
  t.after(() => db.close());
  const project = db.upsertProject("图片", dir);
  const session = db.createSession(project.id, "api:test", "会话");
  const data = Buffer.alloc(196_992, 21).toString("base64");
  const small = Buffer.from("tiny").toString("base64");
  const attachments: PromptAttachment[] = [
    { kind: "image", id: "a", name: "small.png", dataBase64: small, mimeType: "image/png" },
    { kind: "image", id: "b", name: "pasted.png", dataBase64: data, mimeType: "image/png" },
  ];
  const saved = db.addMessage({ sessionId: session.id, role: "user", content: "看图", attachments });
  assert.equal(saved.attachments![1].dataBase64, undefined);
  const fork = db.forkSessionFromMessage(session.id, saved.id);
  db.close();
  db = new VeloomDatabase(dbFile);
  const access = { projectRoot: dir, authorizedLocalPaths: new Set<string>(),
    assertInsideProject: (target: string, projectRoot: string) => resolveProjectPath(projectRoot, target) };
  for (const id of [session.id, fork.id]) {
    const messages = db.listMessages(id);
    if (id === fork.id) assert.equal(messages[0].originMessageId, saved.id);
    assert.deepEqual(db.getMessageAttachmentsForPrompt(messages[0]).map((a) => a.dataBase64), [small, data]);
    const history = await buildApiChatHistory(messages, (m) => db.getMessageAttachmentsForPrompt(m), access);
    assert.deepEqual(history[0].images?.map((i) => i.dataBase64), [small, data]);
  }
  const outside = join(await tempDirectory(t), "external.png");
  const local = join(dir, "local.png");
  await Promise.all([writeFile(local, "local"), writeFile(outside, "external")]);
  const old = [local, outside].map((path) => ({ id: path, path, name: "image.png", kind: "image" as const }));
  const restored = await restoreChatImageAttachments(old, access);
  assert.equal(restored[0].dataBase64, Buffer.from("local").toString("base64"));
  assert.equal(restored[1].dataBase64, undefined);
  access.authorizedLocalPaths.add(outside);
  assert.equal((await restoreChatImageAttachments(old, access))[1].dataBase64, Buffer.from("external").toString("base64"));
});

test("ACP 每阶段应用模型偏好、记录请求用量，并在引擎忽略取消时关闭会话", async (t) => {
  const dir = await tempDirectory(t);
  const trace = join(dir, "events.jsonl");
  const script = join(dir, "agent.cjs");
  await writeFile(script, `
    const { createInterface } = require("node:readline");
    const { appendFileSync } = require("node:fs");
    const [file, slow] = process.argv.slice(2);
    const log = (e) => appendFileSync(file, JSON.stringify(e) + "\\n");
    let model = "default", effort = "low", phase;
    const config = () => [["model", model], ["thought_level", effort]].map(([id, value]) => ({
      id, category: id, name: id, type: "select", currentValue: value,
      options: [value, id === "model" ? "chosen" : "high"].map((v) => ({ value: v, name: v }))
    }));
    createInterface({ input: process.stdin }).on("line", (line) => {
      const m = JSON.parse(line);
      const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
      if (m.method === "initialize") return send({ protocolVersion: m.params.protocolVersion, agentCapabilities: {}, authMethods: [] });
      if (m.method === "session/new") {
        phase = m.params.mcpServers[0].env.find((e) => e.name === "VELOOM_LOOM_PHASE").value;
        return send({ sessionId: "fixture", configOptions: config() });
      }
      if (m.method === "session/set_config_option") {
        if (m.params.configId === "model") model = m.params.value;
        else effort = m.params.value;
        return send({ configOptions: config() });
      }
      if (m.method === "session/cancel") return log({ cancel: true });
      if (m.method === "session/prompt") {
        log({ phase, model, effort, slow });
        const done = () => { log({ finished: slow }); send({ stopReason: "end_turn", usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } }); };
        if (slow === "yes") setTimeout(done, 15_000); else done();
      }
    });
  `);
  const controller = new AbortController();
  const receipts: UsageInfo[] = [];
  const settings = { command: process.execPath, projectRoot: dir, dataRoot: dir, projectName: "项目", projectId: "fixture",
    providerId: "codex" as const, modelId: "chosen", thoughtLevel: "high", workspaceMcpScript: "", signal: controller.signal,
    onUsage: (usage: UsageInfo) => receipts.push(usage) };
  const run = createAcpLoomPhaseRunner({ ...settings, args: [script, trace, "no"] });
  const input = { cycleRunId: "fixture", systemPrompt: "", workingMemoryPrompt: "请核对", allowedTools: [], executeTool: () => null };
  await run({ ...input, phase: "distill" });
  await run({ ...input, phase: "reason" });
  const events = async () => (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual((await events()).filter((e) => e.phase).map((e) => [e.phase, e.model, e.effort]),
    [["distill", "chosen", "high"], ["reason", "chosen", "high"]]);
  assert.deepEqual(receipts.map((u) => u.totalTokens), [11, 11]);
  const slow = createAcpLoomPhaseRunner({ ...settings, args: [script, trace, "yes"] });
  const pending = assert.rejects(slow({ ...input, phase: "reason" }), { name: "AbortError" });
  try {
    const start = Date.now();
    while (!(await events()).some((e) => e.slow === "yes") && Date.now() - start < 5000) await delay(10);
    assert.ok((await events()).some((e) => e.slow === "yes"));
  } finally {
    controller.abort();
    await pending;
  }
  const finished = await events();
  assert.ok(finished.some((e) => e.cancel));
  assert.equal(finished.some((e) => e.finished === "yes"), false);
});
