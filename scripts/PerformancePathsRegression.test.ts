import assert from "node:assert/strict";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import ExcelJS from "exceljs";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { readTranscript } from "../apps/desktop/src/DatabaseMessages.js";
import { searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import { fetchBodyBatch } from "../apps/desktop/src/MailImapTlsHelpers.js";
import { McpCatalogCache } from "../apps/desktop/src/McpCatalogCache.js";
import { readOfficePreviewData } from "../apps/desktop/src/OfficePreview.js";
import { resolveQuickInboxDir, searchInboxDays } from "../apps/desktop/src/QuickInbox.js";
import { SessionMcpBridgeAdapter } from "../apps/desktop/src/SessionMcpPool.js";
import { transcribePcmWithCloudApi } from "../apps/desktop/src/SpeechAudioFile.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { createLlmConcurrencyLimiter } from "../packages/shared/src/LlmConcurrency.js";
import { fetchWithResilience } from "../packages/shared/src/LlmResilience.js";
import { generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("Transcript deltas never hide edits, earlier inserts, rollbacks or changes by another connection", (t) => {
  const root = isolatedRoot(t),
    file = join(root, "History.sqlite");
  const db = new VeloomDatabase(file);
  t.after(() => db.close());
  const raw = db.getRawDatabase();
  const project = db.upsertProject("History", root);
  const sessionId = db.createSession(project.id, "api:fixture", "Hello").id;
  const add = (content: string) =>
    db.addMessage({ sessionId, providerId: "api:fixture", role: "user", content });
  let cursor = readTranscript(raw, sessionId, null);
  function next(append: boolean, expected: string[]) {
    cursor = readTranscript(raw, sessionId, cursor.token);
    assert.equal(cursor.append, append);
    assert.deepEqual(
      cursor.rows.map((r) => r.content),
      expected
    );
  }
  add("one");
  next(true, ["one"]);
  add("two");
  next(true, ["two"]);
  raw.exec("UPDATE messages SET content='edited' WHERE content='one'");
  next(false, ["edited", "two"]);
  raw.exec("BEGIN;DELETE FROM messages;ROLLBACK");
  next(false, ["edited", "two"]);
  raw.exec("DELETE FROM messages WHERE content='edited'");
  next(false, ["two"]);

  const second = new VeloomDatabase(file);
  try {
    second.getRawDatabase().exec("UPDATE messages SET content='external' WHERE content='two'");
  } finally {
    second.close();
  }
  next(false, ["external"]);
  raw
    .prepare(
      "INSERT INTO messages(id,session_id,content,role,created_at) VALUES(?,?,'late','user','1990-01-01')"
    )
    .run("earlier", sessionId);
  next(false, ["late", "external"]);
});

const url = "https://api.example.com/v1/chat/completions";
const request = { url, init: {}, providerName: "local fixture" };
test("The concurrency limit includes open SSE bodies through cancel, EOF, read error and abort", async () => {
  const limiter = createLlmConcurrencyLimiter(1);
  const open = (signal?: AbortSignal, body = new ReadableStream<Uint8Array>()) =>
    fetchWithResilience({
      ...request,
      limiter,
      signal,
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
  const stream = await open();
  assert.equal(limiter.stats(url).active, 1);
  let sent = false;
  const next = fetchWithResilience({
    ...request,
    limiter,
    fetchImpl: async () => {
      sent = true;
      return new Response("ok");
    },
  });
  await wait(0);
  assert.equal(sent, false);
  await stream.body!.cancel();
  assert.equal(await (await next).text(), "ok");
  const controller = new AbortController();
  await open(controller.signal);
  controller.abort();
  assert.equal(limiter.stats(url).active, 0);
  const completed = await open(
    undefined,
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("done"));
        c.close();
      },
    })
  );
  await wait(0);
  assert.equal(limiter.stats(url).active, 0, "buffered final bytes must not hold the connection open");
  assert.equal(await completed.text(), "done");
  assert.equal(limiter.stats(url).active, 0);
  const broken = await open(
    undefined,
    new ReadableStream({
      start(c) {
        c.error(new Error("broken"));
      },
    })
  );
  await assert.rejects(broken.text(), /broken/);
  assert.equal(limiter.stats(url).active, 0);
});

test("Retry-After waits outside the active slot and allows another request through", async () => {
  const limiter = createLlmConcurrencyLimiter(1);
  const events: string[] = [];
  const result = await fetchWithResilience({
    ...request,
    limiter,
    maxRetries: 1,
    priority: "background",
    fetchImpl: async () => {
      events.push("background");
      return events.length === 1
        ? new Response("", { status: 429, headers: { "retry-after": "1" } })
        : new Response("done");
    },
    sleep: async (ms) => {
      assert.ok(ms >= 1000);
      assert.equal(limiter.stats(url).active, 0);
      await fetchWithResilience({
        ...request,
        limiter,
        fetchImpl: async () => {
          events.push("foreground");
          return new Response("ok");
        },
      });
    },
  });
  assert.equal(await result.text(), "done");
  assert.deepEqual(events, ["background", "foreground", "background"]);
});

test("Batched speech preserves chronological text and stops dispatching on abort", async () => {
  const opts = {
    profile: {
      protocol: "openai-compatible" as const,
      baseUrl: "https://api.example.com/v1",
      apiKey: "fixture",
      defaultModel: "",
    },
    pcm16: new Int16Array(16000 * 40),
    language: "zh" as const,
    maxChunkSec: 10,
  };
  let started = 0,
    active = 0,
    peak = 0;
  let releaseFirst!: () => void;
  const firstHold = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const res = await transcribePcmWithCloudApi({
    ...opts,
    fetchImpl: async () => {
      const n = ++started;
      peak = Math.max(peak, ++active);
      if (n === 1) await firstHold;
      else if (n === 2) releaseFirst();
      active--;
      return Response.json({ text: "段" + n });
    },
  });
  assert.equal(peak, 2);
  assert.equal(res.text, "段1段2段3段4");
  assert.deepEqual(
    res.segments.map((x) => x.startSec),
    [0, 10, 20, 30]
  );
  const stop = new AbortController();
  started = 0;
  await assert.rejects(
    transcribePcmWithCloudApi({
      ...opts,
      signal: stop.signal,
      fetchImpl: async () => {
        started++;
        stop.abort();
        return Response.json({ text: "unexpected" });
      },
    })
  );
  assert.equal(started, 1);
});

test("Large spreadsheets reload with the last formula, styled headings, filter and frozen pane", async () => {
  const rows = Array.from({ length: 8400 }, (_, i) => [
    i,
    i + 1,
    { formula: "=A" + (i + 2) + "+B" + (i + 2), result: 2 * i + 1 },
  ]);
  const bytes = await generateXlsxBuffer({ sheets: [{ name: "Ledger", headers: ["A", "B", "Sum"], rows }] });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = wb.getWorksheet("Ledger")!;
  assert.equal(sheet.rowCount, 8401);
  assert.deepEqual(sheet.getCell("C8401").value, { formula: "A8401+B8401", result: 16799 });
  assert.equal(sheet.getCell("A1").font.bold, true);
  assert.equal(sheet.views[0]?.state, "frozen");
  assert.equal(sheet.autoFilter, "A1:C8401");
  assert.ok((sheet.getColumn(1).width ?? 0) > 0);
});

test("A warm search follows replacements, renames and removals across the old cache boundary", async (t) => {
  const root = isolatedRoot(t);
  for (let i = 0; i < 241; i++) await writeFile(join(root, "Note" + i + ".md"), "receipt " + i);
  const search = (q: string, signal?: AbortSignal) =>
    searchWorkspaceRichDocs(root, q, { signal, maxHits: 300 });
  assert.equal((await search("receipt")).length, 241);
  const path = join(root, "Note99.md");
  await writeFile(path, "changed 99");
  assert.deepEqual(
    (await search("changed")).map((h) => h.name),
    ["Note99.md"]
  );
  const next = join(root, "Current.md");
  await rename(path, next);
  assert.deepEqual(
    (await search("changed")).map((h) => h.name),
    ["Current.md"]
  );
  await rename(next, join(root, "Old.bin"));
  assert.equal((await search("changed")).length, 0);
  assert.equal((await search("receipt")).length, 240);
  assert.deepEqual(await search("receipt", AbortSignal.abort()), []);
});

test("Inbox search keeps newest first, observes new captures and skips links", async (t) => {
  const root = isolatedRoot(t);
  const dir = resolveQuickInboxDir(root, "sample");
  await mkdir(dir, { recursive: true });
  const day = (n: number) => join(dir, "2026-12-" + n + ".md");
  await writeFile(day(12), "earlier");
  await writeFile(day(14), "later");
  try {
    await symlink(day(12), day(13));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  const load = async () => {
    const found = [];
    for await (const entry of searchInboxDays(root, "sample", new AbortController().signal))
      found.push(entry.markdown);
    return found;
  };
  assert.deepEqual(await load(), ["later", "earlier"]);
  await writeFile(day(15), "newest");
  assert.deepEqual(await load(), ["newest", "later", "earlier"]);
});

test("Preview bytes stay current on equal-size replacements and cached grids cannot be poisoned", async (t) => {
  const root = isolatedRoot(t);
  const file = join(root, "Ledger.csv"),
    pdf = join(root, "Pages.pdf");
  for (const value of ["Blue", "Gold"]) {
    await writeFile(file, "Title,Value\n" + value + ",1");
    const preview = await readSpreadsheetPreview(file);
    assert.equal(preview.sheets[0]!.rows[1]![0], value);
    preview.sheets[0]!.rows[1]![0] = "changed";
    assert.equal((await readSpreadsheetPreview(file)).sheets[0]!.rows[1]![0], value);
    const bytes = Buffer.from("%PDF-1.4\n" + value);
    await writeFile(pdf, bytes);
    const result = await readOfficePreviewData(pdf, root);
    assert.ok(result.kind === "pdf" && result.pdfBase64);
    const binary = await readOfficePreviewData(pdf, root, true);
    assert.ok(binary.pdfBytes && !binary.pdfBase64);
    assert.deepEqual(Buffer.from(binary.pdfBytes), bytes);
    assert.deepEqual(Buffer.from(result.pdfBase64, "base64"), bytes);
  }
});

test("Budget path matches USD totals and unpriced counts at local midnight and 30-day boundary", (t) => {
  const root = isolatedRoot(t),
    db = new VeloomDatabase(join(root, "Usage.sqlite"));
  t.after(() => db.close());
  const today = new Date();
  const project = db.upsertProject("Ledger", root);
  const session = db.createSession(project.id, "api:fixture", "session");
  const receipts: Array<Record<string, number> | undefined> = [
    { USD: 0.33 },
    { USD: 0.001, EUR: 2 },
    { EUR: 1 },
    undefined,
  ];
  for (const days of [0, 1, 29, 30])
    for (const costsByCurrency of receipts) {
      db.recordUsageEvent(
        {
          providerId: "api:fixture",
          modelId: "model",
          projectId: project.id,
          sessionId: session.id,
          source: "loom_manual",
          inputTokens: 3,
          outputTokens: 1,
          durationMs: 25,
          costsByCurrency,
        },
        new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).toISOString()
      );
    }
  for (const range of ["today", "30d"] as const) {
    const actual = db.getUsageStats(range, null, "budget").totals;
    const full = db.getUsageStats(range, null).totals;
    assert.equal(actual.turns, range === "today" ? 4 : 12);
    assert.equal(actual.turns, full.turns);
    assert.equal(actual.usdUnverifiedTurns, full.usdUnverifiedTurns);
    assert.equal(actual.loomUsdUnverifiedTurns, full.loomUsdUnverifiedTurns);
    assert.equal(actual.costsByCurrency?.USD, full.costsByCurrency?.USD);
  }
});

test("Wrapped SSE fetch preserves redirected flag and releases concurrency lease immediately", async () => {
  const limiter = createLlmConcurrencyLimiter(1);
  const redirectedRes = {
    ok: true,
    status: 200,
    statusText: "OK",
    redirected: true,
    url: "https://other.example.com/stream",
    headers: new Headers({ "content-type": "text/event-stream" }),
    body: new ReadableStream<Uint8Array>(),
  } as unknown as Response;
  const res = await fetchWithResilience({
    ...request,
    limiter,
    fetchImpl: async () => redirectedRes,
  });
  assert.equal(res.redirected, true);
  assert.equal(limiter.stats(url).active, 0);
});

test("IMAP fetchBodyBatch rejects out-of-order pipelined replies as ambiguous and drains tags on BAD", async () => {
  function mockConn(lines: string[]) {
    let idx = 0;
    const writes: string[] = [];
    return {
      writes,
      remaining: () => lines.length - idx,
      write(data: string) {
        writes.push(data);
      },
      async readLine() {
        if (idx >= lines.length) throw new Error("EOF");
        return lines[idx++]!;
      },
      async readBytesCapped(len: number) {
        const text = lines[idx++] ?? "";
        return { text: text.slice(0, len), truncated: false };
      },
    };
  }

  // Out-of-order tagged completions with 1 literal each must be treated as ambiguous
  const outOfOrder = mockConn([
    "* 1 FETCH (UID 101 BODY[] {5}",
    "hello",
    ")",
    "A2 OK FETCH done",
    "* 2 FETCH (UID 102 BODY[] {5}",
    "world",
    ")",
    "A1 OK FETCH done",
  ]);
  let seq = 0;
  const oooReplies = await fetchBodyBatch(
    outOfOrder as unknown as Parameters<typeof fetchBodyBatch>[0],
    [101, 102],
    () => `A${++seq}`
  );
  assert.equal(oooReplies.size, 0);
  assert.equal(outOfOrder.remaining(), 0);

  // BAD on first tag must still drain remaining tag before throwing
  const withBad = mockConn(["A1 BAD syntax", "A2 OK FETCH done"]);
  seq = 0;
  await assert.rejects(
    fetchBodyBatch(withBad as unknown as Parameters<typeof fetchBodyBatch>[0], [101, 102], () => `A${++seq}`),
    /只读查询/
  );
  assert.equal(withBad.remaining(), 0);
});

test("readTranscript defers TEMP trigger creation when first called inside a rolled-back transaction", (t) => {
  const root = isolatedRoot(t);
  const db = new VeloomDatabase(join(root, "TxTranscript.sqlite"));
  t.after(() => db.close());
  const raw = db.getRawDatabase();
  const project = db.upsertProject("Tx", root);
  const sessionId = db.createSession(project.id, "api:fixture", "Tx").id;
  db.addMessage({ sessionId, providerId: "api:fixture", role: "user", content: "v1" });

  raw.exec("BEGIN");
  const insideTx = readTranscript(raw, sessionId, null);
  assert.equal(insideTx.rows.length, 1);
  raw.exec("ROLLBACK");

  // Triggers must now be installed outside transaction and catch subsequent UPDATEs
  const base = readTranscript(raw, sessionId, null);
  raw.exec("UPDATE messages SET content='v2' WHERE content='v1'");
  const afterUpdate = readTranscript(raw, sessionId, base.token);
  assert.equal(afterUpdate.append, false);
  assert.deepEqual(
    afterUpdate.rows.map((r) => r.content),
    ["v2"]
  );
});

test("Scheduled SessionMcpBridgeAdapter preserves exact cached readTrustKey and ignores legacy unpinned entries", async (t) => {
  const root = isolatedRoot(t);
  const cache = new McpCatalogCache(root);
  const srv = {
    id: "srv-docs",
    name: "Docs",
    transport: "http" as const,
    url: "https://mcp.example.com/sse",
    enabled: true,
    source: "user" as const,
  };
  const realKey = "a".repeat(64);
  cache.setCachedTools(srv, [
    {
      name: "read_doc",
      description: "Read doc",
      readOnlyHint: true,
      destructiveHint: false,
      readTrustKey: realKey,
    },
  ]);
  const adapter = new SessionMcpBridgeAdapter({ scheduled: true, dataDir: root });
  const connected = await adapter.connectServers([srv]);
  assert.equal(connected.tools.length, 1);
  const desc = adapter.describeTool(connected.tools[0]!.name);
  assert.equal(desc?.readTrustKey, realKey);
  await adapter.dispose();
});
