import assert from "node:assert/strict";
import { createHash, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { AppAutoUpdater } from "../apps/desktop/src/AppAutoUpdater.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { searchMessagesRows } from "../apps/desktop/src/DatabaseMessages.js";
import { initFtsIndex } from "../apps/desktop/src/DatabaseSchema.js";
import { listSessionsRows } from "../apps/desktop/src/DatabaseSessions.js";
import { assertSafeSearchRegex } from "../apps/desktop/src/DocumentSearch.js";
import {
  capturePreEditSnapshot,
  getSnapshotBlobsDir,
  pruneSnapshotBlobs,
} from "../apps/desktop/src/FileSnapshotStore.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { assessOfficePdfCjkFidelity } from "../apps/desktop/src/OfficePreview.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

function buildMinimalPdfBuffer(text = "Veloom Worker Test"): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

function runSheetWorker<T>(job: Record<string, unknown>): Promise<T> {
  const workerPath = resolve("dist/desktop/SheetWorker.js");
  return new Promise<T>((resolveResult, rejectResult) => {
    const worker = new Worker(workerPath, { workerData: { job } });
    let settled = false;
    worker.once("message", (msg) => {
      settled = true;
      resolveResult(msg as T);
      void worker.terminate();
    });
    worker.once("error", (err) => {
      if (!settled) {
        settled = true;
        rejectResult(err);
      }
    });
    worker.once("exit", (code) => {
      if (!settled && code !== 0) {
        settled = true;
        rejectResult(new Error(`SheetWorker exited with code ${code}`));
      }
    });
  });
}

test("CA-P0-1: built SheetWorker executes pdfPages and generate jobs without jszip crash", async () => {
  const pdfBuf = buildMinimalPdfBuffer("Veloom SheetWorker PDF OK");
  const pages = await runSheetWorker<Array<{ number: number; text: string; totalPages: number }>>({
    type: "pdfPages",
    bytes: new Uint8Array(pdfBuf.buffer, pdfBuf.byteOffset, pdfBuf.byteLength),
    maxPages: 5,
  });
  assert.equal(pages.length, 1);
  assert.equal(pages[0]?.number, 1);
  assert.equal(pages[0]?.totalPages, 1);
  assert.match(pages[0]?.text ?? "", /Veloom SheetWorker PDF OK/);

  const xlsxBytes = await runSheetWorker<Uint8Array>({
    type: "generate",
    input: {
      kind: "xlsx",
      title: "Pass3Test",
      sheets: [
        {
          name: "Sheet1",
          rows: [
            ["ColA", "ColB"],
            ["v1", "v2"],
          ],
        },
      ],
    },
  });
  assert.ok(xlsxBytes.byteLength > 100);
});

test("CA-P1-9: assessOfficePdfCjkFidelity accepts Node Buffer without throwing", async () => {
  const pdfBuf = buildMinimalPdfBuffer("Latin only PDF");
  assert.equal(Buffer.isBuffer(pdfBuf), true);
  const res = await assessOfficePdfCjkFidelity("合同预算明细审查确认方案内容", pdfBuf);
  assert.equal(res.degraded, true);
  assert.equal(res.retentionRatio, 0);
});

test("CA-P1-10: temp.messages_bi_fts invalidates on same-connection delete+reinsert of max rowid", () => {
  const vdb = new VeloomDatabase(":memory:");
  try {
    const raw = (vdb as unknown as { db: DatabaseSync }).db;
    const fts = initFtsIndex(raw);
    const project = vdb.upsertProject("CjkProj", "/tmp/cjk-proj");
    const sess = vdb.createSession(project.id, "codex", "CJK");
    vdb.addMessage({ sessionId: sess.id, role: "user", content: "普通消息记录" });
    const oldMsg = vdb.addMessage({ sessionId: sess.id, role: "assistant", content: "旧版合同归档" });

    assert.equal(searchMessagesRows(raw, fts, "合同", project.id, 10).length, 1);
    assert.equal(searchMessagesRows(raw, fts, "发票", project.id, 10).length, 0);

    // Delete highest rowid and immediately re-insert a new message (same COUNT & MAX rowid)
    const oldRowid = Number(
      (raw.prepare("SELECT rowid FROM messages WHERE id = ?").get(oldMsg.id) as { rowid: number }).rowid
    );
    raw.prepare("DELETE FROM messages WHERE id = ?").run(oldMsg.id);
    raw
      .prepare(
        "INSERT INTO messages (rowid, id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at) VALUES (?, ?, ?, 'assistant', ?, '', '[]', '[]', '[]', NULL, ?)"
      )
      .run(oldRowid, "new-msg-same-rowid", sess.id, "新版发票审核", new Date().toISOString());

    assert.equal(searchMessagesRows(raw, fts, "合同", project.id, 10).length, 0);
    const freshHits = searchMessagesRows(raw, fts, "发票", project.id, 10);
    assert.equal(freshHits.length, 1);
    assert.equal(freshHits[0]?.messageId, "new-msg-same-rowid");
  } finally {
    vdb.close();
  }
});

test("CA-P1-11: assertSafeSearchRegex blocks nested/case-folded overlaps and allows IPv4/MAC/key=value", () => {
  const rejectInsensitive = ["(?:a|A)+!", "((a|aa)?){20}!", "(?:(?:a|ab))+!", "(?:(?:a|aa)){1,30}!"];
  for (const pattern of rejectInsensitive) {
    assert.throws(() => assertSafeSearchRegex(pattern, false), `should reject: ${pattern}`);
  }
  assert.doesNotThrow(() => assertSafeSearchRegex("(?:a|A)+!", true));

  const allow = ["(\\d{1,3}\\.){3}\\d{1,3}", "([a-f0-9]{2}:){5}[a-f0-9]{2}", "^\\s*\\w+\\s*=\\s*\\w+\\s*$"];
  for (const pattern of allow) {
    assert.doesNotThrow(() => assertSafeSearchRegex(pattern, false), `should allow: ${pattern}`);
  }
});

test("CA-P1-12: listSessionsRows falls back to LIKE when FTS uses unicode61 instead of trigram", () => {
  const vdb = new VeloomDatabase(":memory:");
  try {
    const raw = (vdb as unknown as { db: DatabaseSync }).db;
    const project = vdb.upsertProject("FtsFallback", "/tmp/fts-fallback");
    const sess = vdb.createSession(project.id, "codex", "Fallback Session");
    vdb.addMessage({ sessionId: sess.id, role: "user", content: "prefixUniqueSubstringSuffix" });

    // Force unicode61 FTS table metadata where MATCH would miss inner substring
    raw.exec("DROP TABLE IF EXISTS messages_fts;");
    raw.exec(
      "CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, project_id UNINDEXED, content, tokenize='unicode61');"
    );
    raw
      .prepare("INSERT INTO messages_fts(message_id, session_id, project_id, content) VALUES (?, ?, ?, ?)")
      .run("m1", sess.id, project.id, "prefixUniqueSubstringSuffix");

    const hits = listSessionsRows(raw, project.id, "UniqueSubstring", {
      available: true,
      usesTrigram: false,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, sess.id);
  } finally {
    vdb.close();
  }
});

test("CA-P1-4: AppAutoUpdater fails closed without publicKey, preserves query on .sig, and re-checks DNS before download", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "veloom-p3b-upd-"));
  t.after(() => moveToSystemTrash(dataDir).catch(() => {}));

  const missingKey = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    fetchImpl: async () => {
      throw new Error("should not fetch without publicKey");
    },
  });
  const missingKeyRes = await missingKey.checkForUpdates();
  assert.equal(missingKeyRes.state, "error");
  assert.match(missingKeyRes.error ?? "", /public key/i);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const payload = Buffer.from("update-bin");
  const manifestText = JSON.stringify({
    version: "0.5.0",
    releaseDate: "2027-01-01",
    platforms: {
      "darwin-arm64": {
        url: "https://updates.example.invalid/veloom.bin",
        sha256: createHash("sha256").update(payload).digest("hex"),
        size: payload.byteLength,
      },
    },
  });
  const sigB64 = cryptoSign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64");

  const requestedUrls: string[] = [];
  let rebindToLoopback = false;
  let assetFetched = false;
  const updater = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/feed/latest.json?channel=stable",
    publicKey: pubPem,
    platformKey: "darwin-arm64",
    lookupImpl: async () => [{ address: rebindToLoopback ? "127.0.0.1" : "93.184.216.34" }],
    fetchImpl: async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes(".sig")) return new Response(sigB64, { status: 200 });
      if (u.includes("latest.json")) return new Response(manifestText, { status: 200 });
      assetFetched = true;
      return new Response(payload, { status: 200 });
    },
  });

  const avail = await updater.checkForUpdates();
  assert.equal(avail.state, "available");
  assert.ok(
    requestedUrls.includes("https://updates.example.invalid/feed/latest.json.sig?channel=stable"),
    `expected pathname .sig with query preserved, got: ${requestedUrls.join(", ")}`
  );

  rebindToLoopback = true;
  const dl = await updater.downloadAvailableUpdate();
  assert.equal(dl.state, "error");
  assert.equal(assetFetched, false);
  assert.match(dl.error ?? "", /non-public IP/i);
});

test("CA-P1-6: CoreReadSession budget preserves loomBudgetGap message and ignores unrelated chat receipts", async (t) => {
  const stub =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hooks = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
    },
  });
  let budgetFn: (rt: MainRuntime, automatic?: boolean) => void;
  try {
    const mod = await import("../apps/desktop/src/CoreReadSession.js");
    budgetFn = mod.budget;
  } finally {
    hooks.deregister();
  }

  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const rt = {
    db,
    cachedPreferences: {
      budget: { dailyLimitUsd: 5, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
    },
  } as unknown as MainRuntime;

  // 1. Unpriced ordinary chat turn does NOT contaminate Loom's scoped loomBudgetGap
  db.recordUsageEvent({ source: "chat", providerId: "api:test", tokensReported: true });
  assert.doesNotThrow(() => budgetFn(rt, true));

  // 2. Unpriced Loom turn yields the specific 剩余限额 message on automatic runs, allows manual
  db.recordUsageEvent({ source: "loom_auto", providerId: "api:test", tokensReported: true });
  assert.throws(() => budgetFn(rt, true), /剩余限额/);
  assert.doesNotThrow(() => budgetFn(rt, false));
});

test("CA-P1-13: FileSnapshotStore refreshes mtime on dedup hit and honors minAgeMs on prune", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-p3b-snap-"));
  t.after(() => moveToSystemTrash(dir).catch(() => {}));
  const dataDir = join(dir, "data");
  const file = join(dir, "doc.bin");
  await writeFile(file, Buffer.alloc(2048, 7));

  const first = await capturePreEditSnapshot(dataDir, file);
  assert.ok(first.sha256);
  const blobPath = join(getSnapshotBlobsDir(dataDir), first.sha256.slice(0, 2), `${first.sha256}.blob`);
  const oldTime = new Date(Date.now() - 120_000);
  await utimes(blobPath, oldTime, oldTime);

  const beforeStat = await stat(blobPath);
  await capturePreEditSnapshot(dataDir, file);
  const afterStat = await stat(blobPath);
  assert.ok(afterStat.mtimeMs > beforeStat.mtimeMs + 60_000);

  // Freshly touched blob must be protected when minAgeMs is 60s
  const protectedPrune = await pruneSnapshotBlobs(dataDir, 100, { minAgeMs: 60_000 });
  assert.equal(protectedPrune.removed, 0);
});
