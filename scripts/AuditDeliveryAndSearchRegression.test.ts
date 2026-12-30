import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { runApiTurn } from "@veloom/acp-gateway";
import { requestOpenAiResponses } from "../packages/acp-gateway/src/ApiOpenAiResponses.js";
import { editXlsxBuffer } from "@veloom/shared/OfficeInPlaceEditor.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import { createDefaultWebSearchStoredConfig } from "@veloom/shared/WebSearchTypes.js";
import type { McpServerConfig } from "@veloom/shared/Types.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { ReadSession } from "../apps/desktop/src/CoreAccess.js";
import { createPublicResearch } from "../apps/desktop/src/LiteResearch.js";
import { McpCatalogCache, getSharedMcpCatalogCache } from "../apps/desktop/src/McpCatalogCache.js";
import {
  SessionMcpBridgeAdapter,
  disposeAllSessionMcpPools,
  getSessionMcpPoolStats,
} from "../apps/desktop/src/SessionMcpPool.js";
import { formatAcpSidechatTranscript } from "../apps/desktop/src/SidechatHelpers.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("F10 F11 reopened workbook preserves rules, note address, VML anchor and cross-sheet references", async () => {
  const book = new ExcelJS.Workbook();
  const s = book.addWorksheet("Data"),
    other = book.addWorksheet("Other");
  s.getCell("A2").value = 45;
  s.getCell("A3").value = 800;
  s.getCell("A2").note = "额度45";
  s.getCell("B2").value = 44;
  s.getCell("B2").dataValidation = { type: "whole", operator: "lessThanOrEqual", formulae: ["$A$2"] };
  s.addConditionalFormatting({
    ref: "B2",
    rules: [{ type: "expression", priority: 1, formulae: ["B2>$A$2"], style: { font: { bold: true } } }],
  });
  other.getCell("A1").dataValidation = { type: "custom", formulae: ["Data!$A$2>0"] };
  const src = Buffer.from(await book.xlsx.writeBuffer());
  const moved = await editXlsxBuffer(src, [
    { op: "insert_rows", sheet: "Data", beforeRow: 2, count: 1 },
    { op: "insert_cols", sheet: "Data", beforeCol: 1, count: 1 },
  ]);
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(Uint8Array.from(moved.buffer).buffer);
  assert.ok(reopened.getWorksheet("Data")!.getCell("B3").note);
  assert.equal(reopened.getWorksheet("Data")!.getCell("B3").value, 45);
  const zip = await JSZip.loadAsync(moved.buffer);
  const sheet = await zip.file("xl/worksheets/sheet1.xml")!.async("text");
  assert.ok(sheet.includes('sqref="C3"'));
  assert.ok(sheet.includes("<formula>C3&gt;$B$3</formula>"));
  assert.ok(sheet.includes("<formula1>$B$3</formula1>"));
  assert.ok((await zip.file("xl/worksheets/sheet2.xml")!.async("text")).includes("Data!$B$3"));
  const vml = await zip.file(/\.vml$/)[0]!.async("text");
  assert.match(vml, /<x:Row>2<\/x:Row>/);
  assert.match(vml, /<x:Column>1<\/x:Column>/);
  for (const axis of ["row", "col"]) {
    const deleted = await editXlsxBuffer(src, [
      { op: "delete_sheet", sheet: "Other" },
      axis === "row"
        ? { op: "delete_rows", sheet: "Data", startRow: 2, count: 1 }
        : { op: "delete_cols", sheet: "Data", startCol: 1, count: 2 },
    ]);
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(Uint8Array.from(deleted.buffer).buffer);
    assert.ok(!result.worksheets[0]!.getCell("A2").note);
    const parts = await JSZip.loadAsync(deleted.buffer);
    assert.doesNotMatch(await parts.file(/\.vml$/)[0]!.async("text"), /ObjectType="Note"/);
  }
});

const profile = {
  id: "test",
  name: "Test",
  protocol: "openai-compatible" as const,
  enabled: true,
  baseUrl: "https://test.example/v1",
  apiKey: "fixture",
  defaultModel: "m",
  models: ["m"],
};
test("F20 F21 a broken SSE payload cannot be repaired by a terminal frame and incomplete tool requests do not execute", async () => {
  const run = (frame: string, executeTool = async () => ({ outputText: "ok" })) =>
    runApiTurn({
      profile,
      modelId: "m",
      thoughtLevel: null,
      systemPrompt: "",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "lookup", description: "query", inputSchema: { type: "object" } }],
      executeTool,
      fetchImpl: async () => new Response(frame, { headers: { "content-type": "text/event-stream" } }),
    });
  const tail = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  assert.equal((await run(": heartbeat\n\n" + tail)).stopReason, "stop");
  await assert.rejects(run("data: [DONE]\n\n"));
  await assert.rejects(run('data: {"choices":\n\n' + tail));
  let executed = 0;
  for (const reason of ["length", "content_filter"]) {
    const partial = {
      choices: [
        {
          delta: { tool_calls: [{ id: "one", index: 0, function: { name: "lookup", arguments: "{}" } }] },
          finish_reason: reason,
        },
      ],
    };
    const result = await run("data: " + JSON.stringify(partial) + "\n\n", async () => {
      executed++;
      return { outputText: "unexpected" };
    });
    assert.throws(() => checkTurnCompletion(result.stopReason));
  }
  assert.equal(executed, 0);
  for (const reason of ["MAX_TOKENS", "max_turn_requests", "refusal"])
    assert.throws(() => checkTurnCompletion(reason));
});

test("F22 ACP sidechat transcript omits failed, cancelled and in-flight partial answers", () => {
  const history = (["error", "cancelled", "streaming", "completed"] as const).map((status, i) => ({
    id: "a" + i,
    createdAt: i,
    role: "assistant" as const,
    status,
    content: i === 3 ? "complete answer" : "partial",
  }));
  const result = formatAcpSidechatTranscript(
    [],
    [...history, { id: "u", createdAt: 5, content: "follow up", role: "user", status: "completed" }]
  );
  assert.ok(!result.includes("partial"));
  assert.ok(result.includes("complete answer"));
  assert.ok(result.includes("follow up"));
});

test("F23 verification only contacts enabled services and requires both permissions for fallback", async () => {
  const session = {
    access: {
      enabled: true,
      auth: {
        revision: 7,
        selection: { automation: { publicResearch: true } },
        bindings: [{ source: "news", localOnly: false }],
      },
    },
    controller: new AbortController(),
    includesSource: () => true,
    handle: async () => {},
  } as unknown as ReadSession;
  for (const mode of ["none", "loadError", "noFallback", "disabled", "both"]) {
    const config = createDefaultWebSearchStoredConfig();
    if (mode !== "none") config.providers.brave = { enabled: true, apiKey: "fixture" };
    config.providers.duckduckgo.enabled = mode === "both" || mode === "noFallback";
    config.allowControlledFallback = mode !== "noFallback";
    const calls: string[] = [];
    const svc = createPublicResearch(session, undefined, {
      getSearchConfig: async () => {
        if (mode === "loadError") throw Error("offline");
        return config;
      },
      searchImpl: async ({ provider }) => {
        calls.push(provider);
        throw Error("offline");
      },
    });
    const out = await svc!.search({ terms: "台风 停航 公告" }, "news", Date.now() + 20000, () => true);
    assert.ok(out.gap);
    assert.deepEqual(
      calls,
      mode === "none" || mode === "loadError" ? [] : mode === "both" ? ["brave", "duckduckgo"] : ["brave"],
      mode
    );
  }
});

const config = (id: string): McpServerConfig => ({
  id,
  name: id,
  source: "user",
  enabled: true,
  transport: "stdio",
  command: process.execPath,
  args: [],
});
test("F24 F25 lazy MCP distinguishes a business error from a closed connection and counts a failed handshake once", async (t) => {
  const root = isolatedRoot(t);
  const script = join(root, "Fixture.mjs");
  writeFileSync(
    script,
    [
      "import {createInterface} from 'node:readline';",
      "createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);",
      "const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));",
      "if(q.method==='initialize')reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'sample',version:'1'}});",
      "if(q.method==='tools/list')reply({tools:process.argv[2]==='empty'?[]:[{name:'lookup',inputSchema:{type:'object'}}]});",
      "if(q.method==='tools/call'){if(q.params.arguments.end)process.exit(0);else reply({isError:true,content:[{type:'text',text:'This issue is closed'}]});}});",
    ].join("\n")
  );
  const failures = t.mock.method(getSharedMcpCatalogCache(root), "recordFailure");
  for (const id of ["live", "empty"]) {
    const srv: McpServerConfig = {
      ...config(id),
      args: [script, id],
      sessionScopedLazy: true,
      lazyToolDefs: [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }],
    };
    const bridge = new SessionMcpBridgeAdapter({ sessionKey: id, dataDir: root });
    try {
      const { tools } = await bridge.connectServers([srv]);
      const result = await bridge.callTool(tools[0]!.name, {});
      assert.equal(result.isError, true);
      if (id === "live") {
        assert.match(result.outputText, /issue is closed/);
        assert.equal(getSessionMcpPoolStats().connected, 1);
        await bridge.callTool(tools[0]!.name, { end: true });
        assert.equal(getSessionMcpPoolStats().connected, 0);
      } else {
        assert.equal(failures.mock.callCount(), 1);
        // Use the adapter's resolved login PATH when checking the effective server identity.
        const next = await bridge.connectServers([srv]);
        assert.equal(next.tools.length, 0);
        assert.match(next.warnings.join(" "), /[1-5]s/);
      }
    } finally {
      await bridge.dispose();
      await disposeAllSessionMcpPools();
    }
  }
});

test("F26 F28 search matches two Unicode scalars in all projects and supplements distinct titles only", () => {
  const db = new VeloomDatabase(":memory:");
  try {
    const ids = ["A", "B"].map((p) => db.upsertProject(p, "/example/" + p).id);
    for (const id of ids) {
      const session = db.createSession(id, "codex", "话题");
      db.addMessage({ sessionId: session.id, role: "user", content: "📅会期 𠮷野家 🚀🚀 里程碑" });
    }
    for (const q of ["📅会", "𠮷野", "🚀🚀", "里程", "📅会期"]) {
      const hits = db.searchMessages(q, ids[0]!, 10);
      assert.deepEqual(
        hits.map((m) => m.projectId),
        ids
      );
      assert.ok(hits.every((h) => h.snippet.includes(q)));
    }
    assert.deepEqual(db.searchSessionTitles(ids[0]!, "里程碑"), []);
    const only = db.createSession(ids[0]!, "codex", "100%里程碑");
    assert.deepEqual(
      db.searchSessionTitles(ids[0]!, "%").map((s) => s.id),
      [only.id]
    );
    assert.deepEqual(db.searchSessionTitles(ids[0]!, "里程碑", [only.id]), []);
  } finally {
    db.close();
  }
});

test("F30 one cold catalog batch survives a new cache reader without losing any server", (t) => {
  const root = isolatedRoot(t);
  const cache = new McpCatalogCache(root);
  const entries = Array.from({ length: 32 }, (_, i) => ({
    server: config("s" + i),
    tools: [{ name: "find" + i, description: "find", inputSchema: { type: "object" } }],
  }));
  cache.setCachedToolsBatch(entries);
  const reader = new McpCatalogCache(root);
  for (const entry of entries)
    assert.equal(reader.getCachedTools(entry.server)?.[0]?.name, entry.tools[0]!.name);
});

test("audit follow-up: OpenAI Responses incomplete_details maps content_filter accurately and malformed VML note rows stay intact", async () => {
  const sseFilter =
    'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"},"output":[]}}\n\n';
  const filtered = await requestOpenAiResponses({
    profile,
    modelId: "gpt-5",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hello" }],
    wireMessages: [{ role: "user", content: "hello" }],
    nativeWebSearch: false,
    fetchImpl: async () => new Response(sseFilter, { headers: { "content-type": "text/event-stream" } }),
  });
  assert.equal(filtered.stopReason, "content_filter");

  const jsonFilter = JSON.stringify({
    status: "incomplete",
    incomplete_details: { reason: "content_filter" },
    output: [],
  });
  const filteredNonStream = await requestOpenAiResponses({
    profile,
    modelId: "gpt-5",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hello" }],
    wireMessages: [{ role: "user", content: "hello" }],
    nativeWebSearch: false,
    fetchImpl: async () => new Response(jsonFilter, { headers: { "content-type": "application/json" } }),
  });
  assert.equal(filteredNonStream.stopReason, "content_filter");

  const book = new ExcelJS.Workbook();
  const s = book.addWorksheet("Data");
  s.getCell("A2").value = 45;
  s.getCell("A2").note = "正常批注";
  const baseZip = await JSZip.loadAsync(Buffer.from(await book.xlsx.writeBuffer()));
  const vmlName = baseZip.file(/\.vml$/)[0]!.name;
  const vmlRaw = await baseZip.file(vmlName)!.async("text");
  baseZip.file(
    vmlName,
    vmlRaw.replace(
      "</xml>",
      '<v:shape><x:ClientData ObjectType="Note"><x:Row>bad</x:Row><x:Column>0</x:Column></x:ClientData></v:shape></xml>'
    )
  );
  const moved = await editXlsxBuffer(await baseZip.generateAsync({ type: "nodebuffer" }), [
    { op: "insert_rows", sheet: "Data", beforeRow: 2, count: 1 },
  ]);
  const outVml = await (await JSZip.loadAsync(moved.buffer)).file(vmlName)!.async("text");
  assert.doesNotMatch(outVml, /<x:Row>NaN<\/x:Row>/);
  assert.match(outVml, /<x:Row>2<\/x:Row>/);
});
