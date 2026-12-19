import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import { runtime, profile, net, findAccess, completion, deferred } from "./LoomCoreWorkerTestHarness.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";

const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { selectFiles } = await import("../apps/desktop/src/LoomiFiles.js");
async function setup(t: TestContext) {
  const { rt, selection, usage, settings } = await runtime(t);
  Object.assign(rt, {
    activeTurns: new Map(),
    loomiStreams: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set(),
    apiSessionApprovedPermissions: new Map(),
    extensionConnections: new AbortController(),
    canvasRuntimeDir: join(rt.dataDir, "canvas"),
    draftsDir: join(rt.dataDir, "drafts"),
    liveSessionRevision: 0,
    mainWindow: { webContents: { send() {} }, isDestroyed: () => false },
    loomiPopup: { webContents: { send() {} }, isDestroyed: () => false },
    activeProjectId: "demo",
  });
  Object.assign(rt.cachedPreferences, {
    defaultProviderId: "api:" + profile.id,
    defaultModelId: profile.defaultModel,
    notifications: {},
  });
  Object.assign(rt.configStore, {
    listSkills: async () => [],
    listPlugins: async () => [],
    listMcpServersWithAuth: async () => [],
    getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
  });
  Object.assign(rt.db, { getProject: (id: string) => rt.db.listProjects().find((p) => p.id === id) });
  const access = await findAccess(rt, selection, 1, true);
  const open = () =>
    new LiteAssistant(
      rt,
      async () => access,
      () => {}
    );
  const agent = open();
  t.after(() => {
    if (agent.store.db.isOpen) agent.close();
  });
  return { rt, agent, open, usage, settings, access };
}
function invoke(name: string, args: unknown) {
  return Response.json({
    choices: [
      {
        message: {
          role: "assistant",
          tool_calls: [{ id: "tc_" + name, function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}
function reply(result: Awaited<ReturnType<InstanceType<typeof LiteAssistant>["command"]>>) {
  assert.ok("replyId" in result && result.replyId);
  return result.replyId;
}
const table = { title: "报价", columns: [{ key: "price", label: "金额" }], rows: [{ price: 42 }] };
test("foreground chat reads the actual user selection, writes a usable workbook and versions one card without inventing work", async (t) => {
  const { rt, agent, open, usage } = await setup(t);
  const path = join(rt.db.listProjects()[0].path, "quote.md");
  await writeFile(path, "甲".repeat(18000) + "TAIL-42");
  selectFiles(rt.mainWindow!.webContents, [path]);
  const r = {
    op: "chat" as const,
    text: "核对报价并出表",
    requestId: "order",
    attachments: [{ id: "q", kind: "file" as const, name: "quote.md", path }],
  };
  const sent: string[] = [];
  net.fetch = async (_, init) => {
    sent.push(String(init!.body));
    if (sent.length === 1)
      return invoke("veloom_generate_xlsx", {
        path: "result.xlsx",
        sheets: [{ name: "报价", headers: ["金额"], rows: [[42]] }],
      });
    if (sent.length === 2)
      return invoke("veloom_present", {
        title: "报价",
        facets: { tables: [table], replyDrafts: [{ subject: "报价", bodyText: "报价 42" }] },
      });
    return completion("核对完成");
  };
  const result = await agent.command(r);
  assert.equal(sent.length, 3);
  assert.ok(sent[0].includes("TAIL-42"));
  const xlsx = JSON.parse(sent[0]).tools.find(
    (t: { function: { name: string } }) => t.function.name === "veloom_generate_xlsx"
  );
  assert.ok(
    xlsx.function.parameters.properties.sheets.items.properties.rows.items.items.anyOf.some(
      (item: { type: string }) => item.type === "number"
    )
  );
  assert.equal(usage.at(-1)?.source, "loom_manual");
  const db = agent.store.db;
  const card = db.prepare("SELECT * FROM work_cards WHERE turn_id=?").get(reply(result))!;
  assert.ok(card);
  const f = JSON.parse(String(card.facets_json)) as LiteFacets;
  assert.equal(f.tables?.length, 1);
  assert.ok(f.artifacts?.[0].filePath, JSON.stringify(JSON.parse(sent[1]).messages.at(-1)));
  const previewRequest = {
    op: "previewProduct" as const,
    cardId: String(card.card_id),
    productId: f.artifacts[0].id,
    revision: 1,
  };
  const preview = await agent.command(previewRequest);
  assert.ok("preview" in preview && preview.preview?.kind === "sheet");
  assert.ok(JSON.stringify(preview.preview.data.sheets).includes("42"));
  await assert.rejects(agent.command(previewRequest, true), /主窗口/);
  await assert.rejects(agent.command({ ...previewRequest, revision: 2 }), /当前成果/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(f.artifacts[0].filePath);
  assert.ok(book.worksheets[0].getSheetValues().flat().includes(42));
  assert.equal(db.prepare("SELECT count(*) n FROM work_items").get()?.n, 0);
  assert.equal(reply(await agent.command(r)), reply(result));
  await assert.rejects(agent.command({ ...r, requestId: "reused-selection" }), /本窗口选择/);
  assert.equal(sent.length, 3);
  const productId = f.tables[0].id,
    cardId = String(card.card_id);
  const edit = { op: "edit" as const, cardId, productId, revision: 1, bodyText: '[{"price":85}]' };
  await agent.command(edit);
  await assert.rejects(agent.command(edit), /表格已更新/);
  net.fetch = async (_, init) => {
    sent.push(String(init!.body));
    return sent.length === 4
      ? invoke("veloom_present", { facets: { tables: [{ ...table, id: productId, rows: [{ price: 85 }] }] } })
      : completion("已重排");
  };
  const again = await agent.command({
    op: "chat",
    text: "按我修改后的金额重排",
    focusedCardId: cardId,
    productId,
    productRevision: 2,
    requestId: "revise",
  });
  assert.ok(sent[3].includes("85"));
  const next = JSON.parse(
    String(db.prepare("SELECT facets_json FROM work_cards WHERE turn_id=?").get(reply(again))?.facets_json)
  ) as LiteFacets;
  assert.equal(next.tables?.[0].revision, 3);
  assert.equal(next.artifacts?.[0].digest, f.artifacts[0].digest);
  assert.equal(
    db.prepare("SELECT card_state FROM work_cards WHERE card_id=?").get(cardId)?.card_state,
    "superseded"
  );
  agent.close();
  const second = open();
  try {
    assert.equal(reply(await second.command(r)), reply(result));
    assert.equal(sent.length, 5);
  } finally {
    second.close();
  }
});
test("stopping one window cannot abort the other and unselected paths never reach the provider", async (t) => {
  const { rt, agent } = await setup(t);
  const path = join(rt.db.listProjects()[0].path, "project.md");
  const started = deferred();
  let sent = 0;
  net.fetch = async (_, init) => {
    sent++;
    if (sent === 1) {
      started.done();
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      );
    }
    return completion("另一个窗口已完成");
  };
  await assert.rejects(
    agent.command({
      op: "chat",
      requestId: "bad",
      text: "看看",
      attachments: [{ id: "p", kind: "file", path, name: "project.md" }],
    }),
    /本窗口选择/
  );
  assert.equal(sent, 0);
  const slow = agent.command({ op: "chat", text: "慢速", requestId: "slow" }, true);
  const stopped = assert.rejects(slow);
  await started.ready;
  await agent.command({ op: "chat", text: "快速", requestId: "fast" });
  await agent.command({ op: "stop", requestId: "slow" }, true);
  await stopped;
  assert.equal(sent, 2);
  assert.equal(rt.activeTurns.size, 0);
  assert.equal(agent.state().executions.length, 0);
});

test("history is scoped to the foreground account, domain and project and interrupted requests never replay", async (t) => {
  const { agent, open, settings } = await setup(t);
  const sent: string[] = [];
  net.fetch = async (_, init) => {
    sent.push(String(init?.body));
    return completion("SYNTHETIC_HIDDEN_548");
  };
  const r = { op: "chat" as const, requestId: "original", text: "测试上下文", projectId: "demo" };
  await agent.command(r);
  await agent.command({ ...r, requestId: "same" });
  assert.ok(sent[1].includes("SYNTHETIC_HIDDEN_548"));
  await agent.command({ ...r, domain: "personal", requestId: "personal" });
  assert.ok(!sent[2].includes("SYNTHETIC_HIDDEN_548"));
  settings.apiKey = "changed";
  await agent.command({ ...r, requestId: "changed" });
  assert.ok(!sent[3].includes("SYNTHETIC_HIDDEN_548"));
  const db = agent.store.db;
  db.prepare(
    "UPDATE agent_turns SET execution_json=json_set(execution_json,'$.replyId',NULL,'$.status','running','$.receipts',json('[\"已写入 test.xlsx\"]')) WHERE json_extract(execution_json,'$.requestId')='original'"
  ).run();
  agent.close();
  const next = open();
  try {
    const recovered = await next.command(r);
    const text = recovered.turns.find((turn) => turn.id === reply(recovered))?.text ?? "";
    assert.match(text, /未自动重试/);
    assert.match(text, /test.xlsx/);
    assert.equal(sent.length, 4);
  } finally {
    next.close();
  }
});
test("ACP negotiates rejected pasted material and never retries after side effects", async (t) => {
  const { rt } = await setup(t);
  const { promptNative } = await import("../apps/desktop/src/NativeMaterials.js");
  const { materialBlock } = await import("../apps/desktop/src/DocumentPromptBlocks.js");
  const blocks = [materialBlock({ sourceId: "s", revision: "v", label: "l", text: "有效尾部" })];
  const signal = new AbortController().signal;
  let calls = 0;
  const entry = {
    turnWrittenFiles: new Set<string>(),
    currentBlocks: [],
    client: {
      prompt: async (input: typeof blocks) => {
        calls++;
        if (calls === 1) throw Error("context length exceeded");
        if (calls === 2) {
          assert.ok(JSON.stringify(input).includes("veloomRead"));
          entry.materialReply = '{"veloomRead":{"ref":1,"offset":2,"end":4}}';
        } else {
          assert.ok(JSON.stringify(input).includes("尾部"));
          assert.ok(!JSON.stringify(input).includes("有效尾部"));
          entry.materialReply = "核对完成";
        }
        return { stopReason: "end_turn" };
      },
    },
  } as unknown as import("../apps/desktop/src/MainRuntime.js").LiveSessionEntry;
  await promptNative(rt, "loomi:probe", entry, blocks, signal, async () => {});
  assert.equal(calls, 3);
  assert.match(JSON.stringify(entry.currentBlocks), /核对完成/);
  assert.doesNotMatch(JSON.stringify(entry.currentBlocks), /veloomRead/);
  calls = 0;
  entry.currentBlocks = [];
  entry.turnWrittenFiles.add("result.xlsx");
  await assert.rejects(
    promptNative(rt, "loomi:probe", entry, blocks, signal, async () => {}),
    /context length/
  );
  assert.equal(calls, 1);
});

test("a brief skips only a concurrently revised item and replays neither updates nor reordered instructions", async (t) => {
  const { agent } = await setup(t);
  const { insertTurn, getWork } = await import("../packages/context-loom/src/lite/LoomWork.js");
  const { store } = agent,
    db = store.db;
  const items = ["核对报价", "签收合同"];
  const ids: string[] = [];
  for (const title of items) {
    const result = await agent.command({ op: "create", requestId: title, title });
    assert.ok("workId" in result);
    ids.push(String(result.workId));
  }
  const brief = (id: string, works: string[]) => {
    insertTurn(
      db,
      id,
      "work",
      "assistant_proactive",
      "简报",
      Date.now(),
      works.flatMap((w) => JSON.parse(getWork(db, w)!.citations_json))
    );
    return works.map((work_id) => {
      const work = getWork(db, work_id)!;
      return store.card({
        domain: "work",
        turn_id: id,
        work_id,
        work_revision: work.revision,
        dedupe_key: id + work_id,
        title: work.title,
        prepared_summary: work.title,
        card_state: "open",
      });
    });
  };
  const cards = brief("b1", ids);
  const r = {
    op: "chat" as const,
    requestId: "arrange",
    text: "都已完成",
    focusedTurnId: "b1",
    focusedCardIds: cards,
  };
  let calls = 0;
  net.fetch = async (_, init) => {
    calls++;
    const messages = JSON.parse(String(init?.body)).messages;
    const instructions = messages.find((m: { role: string }) => m.role === "system").content;
    const { links } = JSON.parse(instructions.split("\n").find((s: string) => s.startsWith('{"now":')));
    if (calls === 1)
      await agent.command({
        op: "update",
        workId: ids[1],
        revision: getWork(db, ids[1])!.revision,
        title: "合同已修订",
      });
    const workOps = links.map((l: { work: string; title: string }) => ({
      existingWorkId: l.work,
      title: l.title,
      itemKind: "owner_todo",
      progressState: "done",
      citations: [{ originalId: "O1" }],
    }));
    return completion("已经全部完成。<veloom_result>" + JSON.stringify({ workOps }) + "</veloom_result>");
  };
  await assert.rejects(
    agent.command({ ...r, requestId: "reordered", focusedCardIds: cards.toReversed() }),
    /顺序/
  );
  const result = await agent.command(r);
  const response = result.turns.find((t) => t.id === reply(result))!;
  assert.match(response.text, /签收合同.*未更新/);
  assert.doesNotMatch(response.text, /全部完成/);
  assert.equal(getWork(db, ids[0])?.progress_state, "done");
  const revision = getWork(db, ids[0])?.revision;
  assert.equal(getWork(db, ids[1])?.title, "合同已修订");
  assert.equal(getWork(db, ids[1])?.progress_state, "open");
  assert.equal(reply(await agent.command(r)), reply(result));
  assert.equal(calls, 1);
  await agent.command({
    ...r,
    requestId: "retry",
    focusedTurnId: "b2",
    focusedCardIds: brief("b2", [ids[1]]),
  });
  assert.equal(getWork(db, ids[1])?.progress_state, "done");
  assert.equal(getWork(db, ids[0])?.revision, revision);
  assert.equal(calls, 2);
});

test("Office edits recheck both content and file identity after approval", async (t) => {
  const { rt } = await setup(t);
  const { executeExtraWorkspaceTool } = await import("../apps/desktop/src/WorkspaceToolsExtra.js");
  const projectRoot = rt.db.listProjects()[0].path;
  for (const ext of ["docx", "xlsx", "pptx"]) {
    const path = join(projectRoot, "quote." + ext);
    await writeFile(path, "initial");
    const replacement = ext === "docx" ? "new content" : "initial";
    await assert.rejects(
      executeExtraWorkspaceTool(
        "veloom_edit_" + ext,
        { path, ops: [{ op: "replace_text" }] },
        {
          projectRoot,
          async permit(request) {
            assert.equal(request.onceOnly, true);
            if (ext !== "docx") await rename(path, path + ".prior");
            await writeFile(path, replacement);
            return true;
          },
          denied: () => assert.fail("unexpected denial"),
          onWrite: () => assert.fail("must not write"),
        }
      ),
      /确认期间已变化/
    );
    assert.equal(await readFile(path, "utf8"), replacement);
  }
});

test("stopping after generation keeps a locally verifiable file without replay or a new task", async (t) => {
  const { agent, rt } = await setup(t);
  net.fetch = async () => completion("好");
  for (const requestId of ["hello", "hello2"]) await agent.command({ op: "chat", text: "你好", requestId });
  assert.equal((await readdir(join(rt.dataDir, "loomi-products"))).length, 1);
  const started = deferred();
  let calls = 0;
  net.fetch = async (_, init) => {
    if (++calls === 1)
      return invoke("veloom_generate_xlsx", {
        path: "saved.xlsx",
        sheets: [{ name: "核对", headers: ["金额"], rows: [[736]] }],
      });
    started.done();
    return new Promise<Response>((_, reject) =>
      init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
    );
  };
  const r = { op: "chat" as const, text: "做一份表", requestId: "interrupted" };
  const stopped = assert.rejects(agent.command(r));
  await started.ready;
  await agent.command({ op: "stop", requestId: r.requestId });
  await stopped;
  const view = await agent.command(r);
  assert.equal(calls, 2);
  assert.equal(view.work.length, 0);
  const card = view.cards.find((c) => c.turnId === reply(view));
  const item = card?.facets.artifacts?.[0];
  assert.ok(card && item?.filePath && item.revision);
  const preview = {
    op: "previewProduct" as const,
    cardId: card.id,
    productId: item.id,
    revision: item.revision,
  };
  const result = await agent.command(preview);
  assert.ok("preview" in result && result.preview?.kind === "sheet");
  assert.ok(JSON.stringify(result.preview.data.sheets).includes("736"));
  await writeFile(item.filePath, "other version");
  await assert.rejects(agent.command(preview), /已变化/);
});

test("switching the model account while awaiting a tool call prevents even a managed write", async (t) => {
  const { agent, rt, settings } = await setup(t);
  net.fetch = async () => {
    settings.apiKey = "rotated";
    return invoke("veloom_generate_xlsx", {
      path: "not-written.xlsx",
      sheets: [{ name: "报价", headers: ["金额"], rows: [[1]] }],
    });
  };
  await assert.rejects(agent.command({ op: "chat", requestId: "rotated", text: "制作报价表" }), /账户已变化/);
  const root = join(rt.dataDir, "loomi-products");
  for (const id of await readdir(root)) assert.deepEqual(await readdir(join(root, id)), []);
});
