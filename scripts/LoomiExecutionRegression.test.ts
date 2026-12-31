import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import ExcelJS from "exceljs";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import { completion, deferred, findAccess, net, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { selectFiles, inspectLoomiReplication, prepareFiles } = await import(
  "../apps/desktop/src/LoomiFiles.js"
);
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
    const messages = JSON.parse(String(init?.body)).messages as Array<{ role: string; content: string }>;
    const lastUser = messages.findLast((m) => m.role === "user")?.content ?? "";
    const stateMatch = lastUser.match(/<loomi_working_state>\s*([\s\S]*?)\s*<\/loomi_working_state>/);
    assert.ok(stateMatch, "expected <loomi_working_state> in data plane user message");
    const { links } = JSON.parse(stateMatch[1]!);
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

for (const withTool of [true, false])
  test(
    withTool
      ? "Loomi 在工具轮次接收同域重要变化，模型自行修正答复，工具不会重放"
      : "末轮收到更正时无工具复核，修正直接进入答复",
    async (t) => {
      const { agent, access } = await setup(t);
      const { runLoom } = await import("@veloom/context-loom/lite/LoomUnderstand");
      const observed: string[] = [];
      net.fetch = async (_, init) => {
        observed.push(String(init?.body));
        if (observed.length === 1) {
          const s = agent.store;
          s.source({
            source_id: "approval",
            category: "mail",
            collection_state: "active",
            access_tier: "full",
          });
          const now = Date.now();
          s.ingest({
            source_id: "approval",
            external_object: "object",
            version_stamp: "2",
            origin_class: "direct",
            locator: "accounting",
            raw_text: "审定收入增补 4267",
            occurred_at: now,
            observed_at: now,
          });
          const r = await runLoom(s, {
            now,
            owner: "用户",
            role: "财务",
            authRevision: access.auth.revision,
            infer: async (req) => {
              assert.match(req.system, /foregroundRefs/);
              assert.doesNotMatch(req.input, /前台原话/);
              return JSON.stringify({ foregroundRefs: ["O1"] });
            },
          });
          assert.deepEqual(r.issues, []);
          if (!withTool) return completion("本轮收入已初步核实");
          return invoke("veloom_loom_work", { query: "财务" });
        }
        assert.match(observed.at(-1)!, /审定收入增补 4267/);
        if (!withTool) {
          const body = JSON.parse(observed.at(-1)!);
          assert.match(observed.at(-1)!, /本轮收入已初步核实/);
          assert.equal(body.tools, undefined);
          return completion(JSON.stringify({ note: "本轮收入需按审定金额增补 4267。" }), {
            model: profile.defaultModel,
          });
        }
        return completion("已按新口径核对。");
      };
      const result = await agent.command({
        op: "chat",
        text: "前台原话，分析本月收入",
        requestId: "newEvidence",
      });
      const id = reply(result);
      assert.match(result.turns.find((t) => t.id === id)!.text, withTool ? /新口径/ : /审定金额增补 4267/);
      assert.equal(observed.length, 2);
    }
  );

test("同轮后到证据逐批进入工具和结果复核，临时草稿不会凭旧依据继续提交", async (t) => {
  const { agent, access } = await setup(t);
  const { runLoom } = await import("@veloom/context-loom/lite/LoomUnderstand");
  const s = agent.store;
  const push = async (i: number, text: string) => {
    if (i === 1)
      s.source({ source_id: "approval", category: "mail", collection_state: "active", access_tier: "full" });
    const now = Date.now();
    s.ingest({
      source_id: "approval",
      external_object: "approval" + i,
      version_stamp: "1",
      origin_class: "direct",
      locator: "accounting",
      raw_text: text,
      occurred_at: now,
      observed_at: now,
    });
    const r = await runLoom(s, {
      now,
      owner: "用户",
      role: "财务",
      authRevision: access.auth.revision,
      infer: async (req) => {
        assert.match(req.system, /foregroundRefs/);
        return JSON.stringify({ foregroundRefs: ["O1"] });
      },
    });
    assert.deepEqual(r.issues, []);
  };
  const inputs: string[] = [];
  net.fetch = async (_, init) => {
    const body = String(init?.body);
    inputs.push(body);
    if (inputs.length === 1) {
      await push(1, "第一笔已核实 4267");
      return invoke("veloom_loom_work", { query: "财务" });
    }
    if (inputs.length === 2) {
      assert.match(body, /第一笔已核实 4267/);
      await push(2, "第二笔调整到 9981");
      return invoke("veloom_present", {
        title: "回复",
        facets: {
          replyDrafts: [{ subject: "给财务的草稿", bodyText: "第二笔仍为 9111" }],
          sensitive: "限内部",
        },
      });
    }
    if (inputs.length === 3) {
      assert.match(body, /第二笔调整到 9981/);
      await push(3, "第三笔已撤回 4781");
      return completion("草稿已经写好");
    }
    assert.equal(JSON.parse(body).tools, undefined);
    assert.match(body, /第二笔仍为 9111/);
    assert.match(body, /第三笔已撤回 4781/);
    return completion(JSON.stringify({ note: "第二笔金额已变更，第三笔已撤回。", affectedDrafts: [1] }), {
      model: profile.defaultModel,
    });
  };
  const view = await agent.command({ op: "chat", text: "请起草本次金额核对回复", requestId: "twice" });
  const id = reply(view);
  assert.equal(inputs.length, 4, JSON.stringify(view.turns));
  assert.match(view.turns.find((t) => t.id === id)!.text, /第三笔已撤回/);
  const card = view.cards.find((c) => c.turnId === id)!;
  assert.equal(card.facets.replyDrafts?.[0].deliveryAvailable, false);
  assert.equal(card.facets.replyDrafts?.[0].bodyText, "第二笔仍为 9111");
  assert.equal(card.facets.sensitive, "限内部");
});

test("末轮复核仅停用模型明确列出的旧版，保留本人手稿和落盘文件，不暴露路径", async () => {
  const { reviewProducts, applyReview } = await import("../apps/desktop/src/LoomiRecheck.js");
  const facets: LiteFacets = {
    replyDrafts: ["手稿", "无关回复"].map((bodyText, i) => ({
      id: "d" + i,
      revision: 7,
      edited: true,
      subject: "报价",
      bodyText,
      channel: "email",
      sourceRef: "s",
      deliveryAvailable: true,
    })),
    filePlans: [
      {
        id: "f",
        revision: 2,
        fileRef: "f1",
        verified: true,
        seal: "internalSecret",
        intent: { op: "replace_text", before: "甲", after: "乙" },
      },
    ],
    artifacts: [
      {
        kind: "document",
        id: "doc",
        title: "核对.docx",
        summary: "送审版",
        filePath: "/hidden/user/核对.docx",
      },
    ],
  };
  const body = JSON.stringify(reviewProducts(facets));
  assert.match(body, /手稿/);
  assert.match(body, /送审版/);
  assert.doesNotMatch(body, /hidden|internalSecret/);
  const orig = structuredClone(facets);
  assert.throws(() => applyReview(facets, { note: "", affectedPlans: [2], affectedDrafts: [1] }));
  assert.deepEqual(facets, orig);
  applyReview(facets, { note: "已更正", affectedDrafts: [1], affectedPlans: [1] });
  assert.equal(facets.replyDrafts![0].deliveryAvailable, false);
  assert.equal(facets.replyDrafts![0].bodyText, "手稿");
  assert.deepEqual(facets.replyDrafts![1], orig.replyDrafts![1]);
  assert.equal(facets.filePlans![0].verified, false);
  assert.equal(facets.filePlans![0].seal, undefined);
  assert.deepEqual(facets.artifacts, orig.artifacts);
});

test("主窗口可查看与停止临时关注，小窗、旧编号或错域不能触发停止", async (t) => {
  const { agent } = await setup(t);
  const id = "temporary:01234567";
  agent.store.source({
    source_id: id,
    domain: "personal",
    category: "temporary",
    collection_state: "active",
    access_tier: "local_only",
    plan_cache_json: JSON.stringify({
      purpose: "航班时间变更",
      project: "旅行",
      target: "行程.xlsx",
      until: Date.now() + 3600000,
      retain: false,
      instruction: "仅本人可见的完整指令",
    }),
  });
  const main = await agent.command({ op: "view" });
  assert.ok("grants" in main && main.grants?.[0].title === "旅行 / 行程.xlsx");
  assert.doesNotMatch(JSON.stringify(main), /仅本人可见的完整指令/);
  const popup = await agent.command({ op: "view" }, true);
  assert.equal("grants" in popup, false);
  const revoke = { op: "revokeGrant", kind: "temporary", id, domain: "personal" } as const;
  await assert.rejects(agent.command(revoke, true), /主窗口/);
  await assert.rejects(agent.command({ ...revoke, domain: "work" }), /已结束/);
  const stopped = await agent.command(revoke);
  assert.ok("grants" in stopped && stopped.grants?.length === 0);
  await assert.rejects(agent.command(revoke), /已结束/);
});

test("Loomi replication expands a selected folder, preserves labels and keeps the grant in its window", async (t) => {
  const { rt } = await setup(t);
  const project = rt.db.listProjects()[0];
  const selected = join(project.path, "Materials");
  const nested = join(selected, "West", "Region");
  await mkdir(nested, { recursive: true });
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Source").addRows([
    ["Key", "Amount"],
    [1, 52],
  ]);
  const source = await book.xlsx.writeBuffer();
  for (let i = 0; i < 31; i++) await writeFile(join(nested, "Batch" + i + ".xlsx"), Buffer.from(source));
  book.addWorksheet("Summary").getCell("B1").value = { formula: "Source!B2", result: 52 };
  const target = join(selected, "Document.xlsx");
  await book.xlsx.writeFile(target);
  const sender = rt.loomiPopup!.webContents;
  selectFiles(sender, [selected]);
  const denied = await inspectLoomiReplication(rt, rt.mainWindow!.webContents, [selected], project.id);
  assert.equal(denied.attachments.length, 0);
  const { attachments, warnings } = await inspectLoomiReplication(rt, sender, [selected], project.id);
  assert.deepEqual(warnings, []);
  assert.equal(attachments.length, 32);
  const { replicationRoles } = await import("@veloom/shared/Replication.js");
  const roles = replicationRoles(attachments);
  const report = attachments.find((a) => a.name === "Document.xlsx")!;
  assert.equal(roles.get(report.id), "target");
  const { parseCommand } = await import("../packages/context-loom/src/lite/LoomCommandSchema.js");
  const request = parseCommand({
    op: "chat",
    text: "/replicate",
    attachments: attachments.map(({ id, name, path, kind }, index) => ({
      id,
      name,
      path,
      kind,
      replicationRole: id === report.id ? "source" : name === "Batch8.xlsx" ? "target" : undefined,
      replicationSingle: index === 0,
    })),
  });
  assert.equal(request.op, "chat");
  const intake = await prepareFiles(rt, project, request, true, new AbortController().signal);
  assert.equal(intake.sessionAuthorizedPaths.size, 32);
  assert.equal(intake.safeAttachments[0].replicationSingle, true);
  assert.equal(intake.safeAttachments.find((item) => item.id === report.id)?.replicationRole, "source");
  assert.equal(intake.safeAttachments.find((item) => item.name === "Batch8.xlsx")?.replicationRole, "target");
  intake.release();
  const released = await inspectLoomiReplication(rt, sender, [target], project.id);
  assert.equal(released.attachments.length, 0);
});

test("Loomi replication retains a large folder across native batches, then releases its files", async (t) => {
  const { rt } = await setup(t);
  const project = rt.db.listProjects()[0];
  const sender = rt.loomiPopup!.webContents;
  const selected = join(project.path, "LargeFolder");
  await mkdir(selected);
  for (let i = 0; i < 260; i++) await writeFile(join(selected, "Source" + i + ".csv"), "amount\n" + i);
  selectFiles(sender, [selected]);
  const { attachments, warnings } = await inspectLoomiReplication(
    rt,
    sender,
    [selected],
    project.id,
    "replay"
  );
  assert.deepEqual(warnings, []);
  assert.equal(attachments.length, 260);
  const request = { op: "chat" as const, text: "补充材料", attachments };
  const controller = new AbortController();
  const prepared = await prepareFiles(rt, project, request, true, controller.signal);
  assert.equal(prepared.sessionAuthorizedPaths.size, 260);
  prepared.release();
  const check = await inspectLoomiReplication(
    rt,
    sender,
    [attachments[0].path!, attachments.at(-1)!.path!],
    project.id
  );
  assert.equal(check.attachments.length, 0);
  assert.equal(check.warnings.length, 2);
});

test("busy file references cross batch boundaries without raising the inline payload allowance", async () => {
  const { AGENT_IPC_SCHEMAS } = await import("../apps/desktop/src/IpcAgentSchemas.js");
  const batch = Array.from({ length: 130 }, (_, i) => ({
    kind: "file",
    id: String(i),
    name: i + ".csv",
    path: "/source/" + i + ".csv",
  }));
  for (const channel of ["veloom:agent:steer", "veloom:agent:queueFollowup"]) {
    const schema = AGENT_IPC_SCHEMAS[channel];
    assert.ok(schema.safeParse(["session", "补件", batch]).success);
    const inline = batch
      .slice(0, 65)
      .map(({ id, name }) => ({ kind: "pasted_text", id, name, previewText: "row" }));
    assert.ok(schema.safeParse(["session", "补件", inline.slice(0, 64)]).success);
    assert.equal(schema.safeParse(["session", "补件", inline]).success, false);
    const binary = batch.slice(0, 65).map((item) => ({ ...item, dataBase64: "QQ==" }));
    assert.equal(schema.safeParse(["session", "补件", binary]).success, false);
  }
});
