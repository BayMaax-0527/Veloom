import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { listSearchFiles } from "../apps/desktop/src/DocumentSearch.js";
import { searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import { getGitDiff, getGitStatus, searchProjectContent } from "../apps/desktop/src/ProjectDevtools.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const run = promisify(execFile);

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-audit-search-")));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  return root;
}

test("Git uses paths relative to the open workspace and reads NUL-delimited Unicode stats", async (t) => {
  const root = await workspace(t);
  const sub = join(root, "项目");
  await mkdir(sub);
  const git = (...args: string[]) => run("git", args, { cwd: root });
  await git("init", "--quiet");
  for (const path of ["outside.txt", "项目/中文.txt", "项目/ascii.txt", "项目/旧名.txt"]) {
    await writeFile(join(root, path), "base\n");
  }
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture"
  );
  await git("mv", "项目/旧名.txt", "项目/新名.txt");
  await appendFile(join(sub, "中文.txt"), "index\n");
  await git("add", "项目/中文.txt");
  await appendFile(join(sub, "中文.txt"), "working\n");
  await appendFile(join(sub, "ascii.txt"), "working\n");
  await appendFile(join(root, "outside.txt"), "outside\n");

  const result = await getGitStatus(sub);
  assert.equal(result.isRepo, true);
  assert.equal(result.files.length, 3);
  assert.ok(result.files.every((f) => f.path === join(sub, f.relativePath)));
  assert.equal(result.files.find((f) => f.relativePath === "ascii.txt")?.additions, 1);
  assert.equal(result.files.find((f) => f.relativePath === "中文.txt")?.additions, 2);
  assert.equal(result.files.find((f) => f.relativePath === "新名.txt")?.oldPath, "旧名.txt");
  const working = await getGitDiff(sub, "中文.txt");
  assert.equal(working.oldContent, "base\nindex\n");
  assert.equal(working.newContent, "base\nindex\nworking\n");
  assert.match(working.patch, /\+working/);
  const staged = await getGitDiff(sub, "中文.txt", true);
  assert.equal(staged.oldContent, "base\n");
  assert.equal(staged.newContent, "base\nindex\n");
  const atRoot = await getGitStatus(root);
  assert.ok(atRoot.files.some((f) => f.relativePath === "项目/中文.txt" && f.additions === 2));
});

test("both text engines return each occurrence, preserve UTF-16 positions and handle empty regex matches", async (t) => {
  const root = await workspace(t);
  const line = "甲🎵".repeat(130) + "标✨标";
  await writeFile(join(root, "记录.txt"), line + "\n标\n");
  const plain = await searchProjectContent(root, "标");
  assert.equal(plain.totalMatches, 3);
  const hits = plain.files[0].matches;
  assert.deepEqual(
    hits.map((h) => h.column),
    [391, 393, 1]
  );
  assert.ok(hits.every((h) => h.text.slice(h.matchStart, h.matchEnd) === "标"));
  const fallback = await searchProjectContent(root, "(?=标)", { regex: true, glob: "*.txt" });
  assert.equal(fallback.totalMatches, 3);
  assert.ok(fallback.files[0].matches.every((h) => h.matchStart === h.matchEnd));
  assert.deepEqual(
    fallback.files[0].matches.map((h) => h.column),
    [391, 393, 1]
  );
});

test("Office literal, regex, filename filters and project budgets share occurrence counts", async (t) => {
  const root = await workspace(t);
  const paragraphs = ["TOKEN token", ...Array<string>(8).fill("token"), "a".repeat(163000) + "TAILMARK"];
  const document = new Document({ sections: [{ children: paragraphs.map((text) => new Paragraph(text)) }] });
  await writeFile(join(root, "报告.docx"), await Packer.toBuffer(document));
  for (const options of [{}, { regex: true, glob: "*.docx" }, { glob: "报告.docx" }]) {
    const result = await searchProjectContent(root, "token", { ...options, maxMatches: 10 });
    assert.equal(result.totalMatches, 10);
    assert.equal(result.truncated, false);
  }
  assert.equal(
    (await searchProjectContent(root, "t.ke[n]", { regex: true, glob: "**/*.docx" })).totalMatches,
    10
  );
  assert.equal((await searchProjectContent(root, "token", { caseSensitive: true })).totalMatches, 9);
  assert.equal((await searchProjectContent(root, "token", { glob: "*.md" })).totalMatches, 0);
  assert.ok((await searchProjectContent(root, "TAILMARK")).files[0].matches[0].location?.kind === "word");
  await writeFile(join(root, "plain.md"), "token ".repeat(9));
  const mixed = await searchProjectContent(root, "token", { maxMatches: 10 });
  assert.equal(mixed.totalMatches, 10);
  assert.equal(mixed.truncated, true);
  assert.equal(mixed.files.find((f) => f.relativePath === "报告.docx")?.matches.length, 1);
  assert.equal((await searchProjectContent(root, "token", { maxMatches: 1 })).totalMatches, 1);
});

test("workbook search indexes actual cells on all sheets with stable one-based coordinates", async (t) => {
  const root = await workspace(t);
  const file = join(root, "数据.xlsx");
  const workbook = new ExcelJS.Workbook();
  const first = workbook.addWorksheet("首页");
  first.getCell("A1").value = "FIRST";
  first.getCell("A26").value = "LATESTROW";
  first.getCell("O2").value = "LATESTCOL";
  workbook.addWorksheet("交付表").getCell("B3").value = "LOCATE_ME";
  workbook.addWorksheet("空表");
  const fourth = workbook.addWorksheet("末表");
  fourth.getCell("A1").value = "FOURTH";
  fourth.getCell("BA402").value = "FAR_CELL";
  await workbook.xlsx.writeFile(file);
  for (const [query, sheet, row, column] of [
    ["FIRST", "首页", 1, 1],
    ["LATESTROW", "首页", 26, 1],
    ["LATESTCOL", "首页", 2, 15],
    ["LOCATE_ME", "交付表", 3, 2],
    ["FOURTH", "末表", 1, 1],
    ["FAR_CELL", "末表", 402, 53],
  ] as const) {
    const target = { kind: "spreadsheet" as const, sheet, row, column };
    const global = await searchWorkspaceRichDocs(root, query);
    const right = await searchProjectContent(root, query);
    assert.deepEqual(global[0]?.location, target);
    assert.deepEqual(right.files[0]?.matches[0]?.location, target);
    const focused = (await readSpreadsheetPreview(file, target)).sheets.find((s) => s.name === sheet)!;
    assert.equal(
      focused.rows[row - 1 - (focused.rowOffset ?? 0)]?.[column - 1 - (focused.columnOffset ?? 0)],
      query
    );
    assert.ok(focused.rows.length <= 200 && focused.rows[0].length <= 40);
  }
  assert.equal((await searchWorkspaceRichDocs(root, "行省略")).length, 0);
  assert.equal((await searchProjectContent(root, "行省略")).totalMatches, 0);
});

test("both searches find an Office document beyond six directories and 600 entries", async (t) => {
  const root = await workspace(t);
  const nested = join(root, "zz", "b", "c", "d", "e", "f");
  await mkdir(nested, { recursive: true });
  for (let i = 0; i < 600; i++) await writeFile(join(root, "a" + i + ".bin"), "");
  const document = new Document({ sections: [{ children: [new Paragraph("DEEP_NEEDLE")] }] });
  await writeFile(join(nested, "深层.docx"), await Packer.toBuffer(document));
  const files = await listSearchFiles(root);
  assert.equal(files.length, 601);
  assert.equal((await searchWorkspaceRichDocs(root, "DEEP_NEEDLE", { files }))[0]?.name, "深层.docx");
  assert.equal((await searchProjectContent(root, "DEEP_NEEDLE")).totalMatches, 1);
});

test("PDF text search retains the actual page number after page 20", async (t) => {
  const root = await workspace(t);
  const pageCount = 21;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 21 /Kids [" +
      Array.from({ length: pageCount }, (_, i) => 4 + 2 * i + " 0 R").join(" ") +
      "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < pageCount; i++) {
    const body = "BT /F1 11 Tf 30 80 Td (auditpage" + (i + 1) + "token) Tj ET";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        (5 + 2 * i) +
        " 0 R >>"
    );
    objects.push("<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream");
  }
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  objects.forEach((object, i) => {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  });
  const xref = pdf.length;
  pdf +=
    "xref\n0 " +
    offsets.length +
    "\n" +
    offsets.join("\n") +
    "\ntrailer\n<< /Size " +
    offsets.length +
    " /Root 1 0 R >>\nstartxref\n" +
    xref +
    "\n%%EOF";
  await writeFile(join(root, "pages.pdf"), pdf, "ascii");
  for (const page of [1, 21]) {
    const query = "auditpage" + page + "token";
    assert.deepEqual((await searchWorkspaceRichDocs(root, query))[0]?.location, { kind: "pdf", page });
    assert.deepEqual((await searchProjectContent(root, query)).files[0]?.matches[0]?.location, {
      kind: "pdf",
      page,
    });
  }
});

test("regex search handles escaped literals in Office docs and preserves ripgrep hits for Rust-only flags", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "notes.txt"), "alpha-beta\nAlphaBeta\n");
  const document = new Document({ sections: [{ children: [new Paragraph("alpha-beta in docx")] }] });
  await writeFile(join(root, "spec.docx"), await Packer.toBuffer(document));
  const escaped = await searchProjectContent(root, "alpha\\-beta", { regex: true });
  assert.equal(escaped.totalMatches, 2);
  assert.ok(escaped.files.some((f) => f.relativePath === "spec.docx"));
  if (escaped.engine === "rg") {
    const rustFlag = await searchProjectContent(root, "(?i)alphabeta", { regex: true, caseSensitive: true });
    assert.equal(rustFlag.engine, "rg");
    assert.equal(rustFlag.totalMatches, 1);
    assert.equal(rustFlag.files[0]?.relativePath, "notes.txt");
  }
});

test("B4-01: 500 cross-month records locate #10 and 5,200+ cross-year records reach identical targets via global & timeline search", async (t) => {
  const { LoomLiteDb } = await import("../packages/context-loom/src/lite/LoomLiteDb.js");
  const {
    extractSearchableCardFields,
    initTurnCardSearchIndex,
    searchLoomHistory,
    syncTurnCardSearchIndex,
    viewLoomAroundTurn,
  } = await import("../packages/context-loom/src/lite/LoomTurnSearch.js");
  const { searchLiteRecords } = await import("../apps/desktop/src/LiteProjection.js");
  const { insertTurn } = await import("../packages/context-loom/src/lite/LoomWork.js");

  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  store.source({
    source_id: "src:work",
    category: "workspace",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "src:personal",
    category: "capture",
    domain: "personal",
    collection_state: "active",
    access_tier: "local_only",
  });
  const workOrig = store.ingest({
    original_id: "orig:work:1",
    source_id: "src:work",
    domain: "work",
    external_object: "procurement.xlsx",
    version_stamp: "v1",
    origin_class: "direct",
    title: "采购预算",
    locator: "procurement.xlsx",
    raw_text: "采购总预算 158 万元，当期执行 120 万元，余下 38 万元顺延至二期。",
    occurred_at: 1700000000000,
    observed_at: 1700000000000,
    ingest_status: "processed",
  });
  const personalOrig = store.ingest({
    original_id: "orig:personal:1",
    source_id: "src:personal",
    domain: "personal",
    external_object: "note-personal",
    version_stamp: "v1",
    origin_class: "owner",
    title: "个人装修采购",
    locator: "note-personal",
    raw_text: "个人账户留存 38 万元备用金",
    occurred_at: 1700000001000,
    observed_at: 1700000001000,
    ingest_status: "processed",
  });

  // 1. Seed 500 cross-month turns where turn #10 holds a procurement table card with "38万元" ONLY inside the table,
  // plus hidden auth/seal/initial_snap_json fields that MUST NOT be indexed.
  const baseTs = new Date(2025, 0, 1, 9, 0, 0).getTime();
  const dayMs = 86400000;
  store.tx(() => {
    for (let i = 1; i <= 500; i += 1) {
      const ts = baseTs + i * Math.floor(dayMs / 6);
      const id = `turn-m-${String(i).padStart(4, "0")}`;
      const body = i === 10 ? "采购工作卡已整理完毕，请林岚复核 Q4 计划。" : `常规工作简报第 ${i} 期进展更新`;
      insertTurn(store.db, id, "work", "assistant_proactive", body, ts, [{ originalId: workOrig }]);
    }
    store.db
      .prepare(
        `INSERT INTO work_cards(
          card_id, turn_id, work_id, work_revision, domain, dedupe_key, title, status_badge, due_label,
          prepared_summary, facets_json, initial_snap_json, citations_json, card_state, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        "card-proc-10",
        "turn-m-0010",
        null,
        null,
        "work",
        "dedupe-proc-10",
        "星海采购对比",
        "待决定",
        "",
        "当期执行方案与顺延说明",
        JSON.stringify({
          execution: { workspace: "/secret/internal/workspace", scope: "SECRET_SCOPE_TOKEN" },
          sensitive: "SENSITIVE_INTERNAL_FLAG",
          tables: [
            {
              id: "tbl-budget",
              title: "预算拆分表",
              columns: [
                { key: "item", label: "项目" },
                { key: "amount", label: "金额" },
                { key: "note", label: "说明" },
              ],
              rows: [
                { item: "一期执行", amount: "120万元", note: "当期付款" },
                { item: "二期顺延", amount: "38万元", note: "顺延至二期审批" },
              ],
            },
          ],
          filePlans: [
            {
              id: "plan-1",
              revision: 1,
              fileRef: "/private/internal/path.xlsx",
              title: "调整采购表",
              intent: { op: "replace_text", before: "a", after: "b" },
              seal: "TOP_SECRET_SEAL_XYZ",
            },
          ],
        }),
        JSON.stringify({ hiddenDraft: "HIDDEN_INITIAL_SNAP_ONLY" }),
        JSON.stringify([{ originalId: workOrig }]),
        "open",
        baseTs + 10 * Math.floor(dayMs / 6),
        baseTs + 10 * Math.floor(dayMs / 6)
      );
  });

  // Verify hidden/auth fields are excluded from searchable card fields
  const extracted = extractSearchableCardFields(
    store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get("card-proc-10") as {
      title: string;
      prepared_summary: string;
      due_label: string;
      status_badge: string;
      facets_json: string;
    }
  );
  assert.ok(extracted.displayText.includes("38万元"));
  assert.ok(!extracted.displayText.includes("TOP_SECRET_SEAL_XYZ"));
  assert.ok(!extracted.displayText.includes("SECRET_SCOPE_TOKEN"));
  assert.ok(!extracted.displayText.includes("/private/internal/path.xlsx"));

  // Verify hidden fields are NOT searchable
  assert.equal(searchLoomHistory(store.db, { query: "TOP_SECRET_SEAL_XYZ" }).hits.length, 0);
  assert.equal(searchLoomHistory(store.db, { query: "HIDDEN_INITIAL_SNAP_ONLY" }).hits.length, 0);
  assert.equal(searchLoomHistory(store.db, { query: "SECRET_SCOPE_TOKEN" }).hits.length, 0);

  // Locate #10 by table-only keyword "38 万" (with space matching "38万元"), 2-char CJK "林岚", and acronym "Q4"
  const hit38Global = searchLiteRecords(store.db, true, "38 万");
  const hit38Timeline = searchLoomHistory(store.db, { query: "38 万", deliverablesOnly: true });
  assert.equal(hit38Global[0]?.id, "loom2:turn:turn-m-0010");
  assert.equal(hit38Timeline.hits[0]?.id, "loom2:turn:turn-m-0010");
  assert.equal(hit38Global[0]?.productId, "tbl-budget");
  assert.equal(hit38Timeline.hits[0]?.productId, "tbl-budget");
  assert.equal(hit38Global[0]?.cardId, "card-proc-10");

  assert.equal(searchLoomHistory(store.db, { query: "林岚" }).hits[0]?.turnId, "turn-m-0010");
  assert.equal(searchLoomHistory(store.db, { query: "Q4" }).hits[0]?.turnId, "turn-m-0010");

  // 2. Scale to 5,200+ cross-year turns, add identical-timestamp records, personal same-name record, and > 250 facts
  const sameTs = new Date(2024, 5, 15, 14, 30, 0).getTime();
  store.tx(() => {
    const stmt = store.db.prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,focused_card_id,citations_json,unread,created_at) VALUES (?,?,?,?,NULL,?,1,?)"
    );
    for (let i = 1; i <= 4700; i += 1) {
      stmt.run(
        `turn-y-${String(i).padStart(5, "0")}`,
        "work",
        "assistant_proactive",
        `跨年历史轮次 ${i} 归档内容`,
        "[]",
        baseTs - i * 3600000
      );
    }
    // Identical timestamps
    stmt.run("turn-same-a", "work", "assistant_proactive", "同刻记录甲：二期复核", "[]", sameTs);
    stmt.run("turn-same-b", "work", "assistant_proactive", "同刻记录乙：二期复核", "[]", sameTs);
    stmt.run("turn-same-c", "work", "assistant_proactive", "同刻记录丙：二期复核", "[]", sameTs);
    // Personal same-name record
    stmt.run(
      "turn-personal-38",
      "personal",
      "assistant_proactive",
      "个人装修备用金 38 万元记录",
      JSON.stringify([{ originalId: personalOrig }]),
      sameTs + 1000
    );
  });

  // Insert 240 facts so the oldest fact is well beyond the legacy LIMIT 200 cap
  store.tx(() => {
    const fStmt = store.db.prepare(
      "INSERT INTO narrative_facts(fact_id,domain,fact_kind,basis_kind,topic_key,narrative,tags_text,valid_from,citations_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    );
    fStmt.run(
      "fact-deep-needle",
      "work",
      "decision",
      "evidence",
      "远古采购决议",
      "两年前采购追加审批底线为 38 万元",
      "审批 38万",
      1000,
      JSON.stringify([{ originalId: workOrig }]),
      1000
    );
    for (let i = 1; i <= 239; i += 1) {
      fStmt.run(
        `fact-pad-${i}`,
        "work",
        "event",
        "evidence",
        `日常主题${i}`,
        `常规事实记录 ${i}`,
        "",
        2000 + i,
        JSON.stringify([{ originalId: workOrig }]),
        2000 + i
      );
    }
  });

  // Drain search index in batches and verify incomplete status reporting
  const partialRes = searchLoomHistory(store.db, { query: "二期复核", migrationBatchSize: 100 });
  assert.equal(partialRes.indexing.complete, false);
  // Finish indexing
  const status = syncTurnCardSearchIndex(store.db, { batchSize: 10000 });
  assert.equal(status.complete, true);

  // Both global & timeline search locate #10 and deep fact across 5,200+ turns
  const deepGlobal = searchLiteRecords(store.db, true, "38 万");
  assert.ok(deepGlobal.some((item) => item.id === "loom2:turn:turn-m-0010"));
  assert.ok(deepGlobal.some((item) => item.id === "loom2:fact:fact-deep-needle"));

  // Domain isolation: personal vs work same-name query
  const workOnly = searchLoomHistory(store.db, { query: "38 万", domain: "work" });
  const personalOnly = searchLoomHistory(store.db, { query: "38 万", domain: "personal" });
  assert.ok(workOnly.hits.every((h) => h.domain === "work"));
  assert.ok(personalOnly.hits.every((h) => h.domain === "personal"));
  assert.ok(personalOnly.hits.some((h) => h.turnId === "turn-personal-38"));
  assert.ok(!workOnly.hits.some((h) => h.turnId === "turn-personal-38"));

  // Identical timestamp stable pagination (no duplicates, no drops)
  const page1 = searchLoomHistory(store.db, { query: "二期复核", date: "2024-06-15", limit: 2 });
  assert.equal(page1.hits.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = searchLoomHistory(store.db, {
    query: "二期复核",
    date: "2024-06-15",
    limit: 2,
    cursor: page1.nextCursor,
  });
  assert.equal(page2.hits.length, 1);
  const combinedSameIds = [...page1.hits, ...page2.hits].map((h) => h.turnId).sort();
  assert.deepEqual(combinedSameIds, ["turn-same-a", "turn-same-b", "turn-same-c"]);

  // viewLoomAroundTurn opens target window without mutating unread on surrounding turns
  const beforeUnread = Number(
    store.db.prepare("SELECT count(*) AS n FROM agent_turns WHERE unread = 1").get()?.n ?? 0
  );
  const win = viewLoomAroundTurn(store.db, true, "turn-m-0010", { before: 5, after: 5 });
  assert.equal(win.window?.anchorFound, true);
  assert.equal(win.window?.anchorTurnId, "turn-m-0010");
  assert.ok(win.turns.some((turn) => turn.id === "turn-m-0010"));
  assert.ok(win.cards.some((c) => c.id === "card-proc-10"));
  assert.equal(win.window?.hasNewer, true);
  assert.ok((win.window?.newerCount ?? 0) > 400);
  const afterUnread = Number(
    store.db.prepare("SELECT count(*) AS n FROM agent_turns WHERE unread = 1").get()?.n ?? 0
  );
  assert.equal(afterUnread, beforeUnread, "jumping to history must not batch-mark turns as read");

  // Backup & restore rebuilds FTS indexes cleanly
  const snap = store.backup();
  const restored = new LoomLiteDb(":memory:");
  t.after(() => restored.close());
  restored.restore(snap);
  assert.ok(searchLoomHistory(restored.db, { query: "38 万" }).hits.some((h) => h.turnId === "turn-m-0010"));

  // Permission revocation removes hits from BOTH search and aroundTurnId open
  store.remove("src:work");
  assert.ok(
    !searchLoomHistory(store.db, { query: "38 万", domain: "work" }).hits.some(
      (h) => h.turnId === "turn-m-0010"
    )
  );
  const revokedWin = viewLoomAroundTurn(store.db, true, "turn-m-0010");
  assert.equal(revokedWin.window?.anchorFound, false);
  assert.equal(revokedWin.turns.length, 0);

  // Verify batched migration reset reports incomplete before finishing
  initTurnCardSearchIndex(restored.db, false, 50);
  const midStatus = searchLoomHistory(restored.db, { query: "38 万", migrationBatchSize: 50 });
  assert.equal(midStatus.indexing.complete, false);
  assert.ok(midStatus.indexing.indexedTurns < midStatus.indexing.totalTurns);
});
