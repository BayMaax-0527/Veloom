import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { StreamEvent } from "@veloom/shared/Types.js";
import { ApprovalSuggestionTracker } from "../apps/desktop/src/ApprovalRuleSuggestions.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { listMessagesRows, searchMessagesRows } from "../apps/desktop/src/DatabaseMessages.js";
import { initFtsIndex } from "../apps/desktop/src/DatabaseSchema.js";
import { listSessionsRows } from "../apps/desktop/src/DatabaseSessions.js";
import { assertSafeSearchRegex } from "../apps/desktop/src/DocumentSearch.js";
import { projectLiteDocuments } from "../apps/desktop/src/LiteProjection.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { computeAsyncFileRevision, computeSyncFileRevision } from "../apps/desktop/src/SharedTurnLineage.js";
import {
  externalizeLargeImagePayloadsAsync,
  hydrateImagePayloadsAsync,
} from "../apps/desktop/src/StorageHygiene.js";
import { StreamingDeltaCoalescer } from "../apps/desktop/src/TurnEvents.js";
import { WebSearchSessionGrantRegistry } from "../apps/desktop/src/WebSearchPolicy.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { hydrateLiteViewFromTurnRows, visibleWork } from "../packages/context-loom/src/lite/LoomView.js";
import { createPermittedChecker, permitted } from "../packages/context-loom/src/lite/LoomWork.js";

test("P2-R3-E-P0-1: StreamingDeltaCoalescer coalesces deltas and flushes before non-delta events", async () => {
  const emitted: StreamEvent[] = [];
  const coalescer = new StreamingDeltaCoalescer((ev) => emitted.push(ev), 20);

  coalescer.push({ type: "text_delta", sessionId: "s1", text: "Hello " });
  coalescer.push({ type: "text_delta", sessionId: "s1", text: "world" });
  coalescer.push({ type: "text_delta", sessionId: "s1", text: "!" });
  assert.equal(emitted.length, 0, "consecutive text deltas should stay buffered during window");

  // Switching delta type flushes previous text_delta immediately
  coalescer.push({ type: "thought_delta", sessionId: "s1", text: "Think " });
  coalescer.push({ type: "thought_delta", sessionId: "s1", text: "more" });
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], { type: "text_delta", sessionId: "s1", text: "Hello world!" });

  // Non-delta event flushes buffered thought_delta immediately BEFORE emitting itself
  coalescer.push({ type: "turn_started", sessionId: "s1", providerId: "api:test", startedAt: 1 });
  assert.equal(emitted.length, 3);
  assert.deepEqual(emitted[1], { type: "thought_delta", sessionId: "s1", text: "Think more" });
  assert.equal(emitted[2]!.type, "turn_started");

  // Timer flush delivers remaining deltas after window
  coalescer.push({ type: "text_delta", sessionId: "s2", text: "A" });
  coalescer.push({ type: "text_delta", sessionId: "s2", text: "B" });
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(emitted.length, 4);
  assert.deepEqual(emitted[3], { type: "text_delta", sessionId: "s2", text: "AB" });

  coalescer.dispose();
});

test("P2-R3-E-P1-4: assertSafeSearchRegex blocks catastrophic patterns and allows valid regexes", () => {
  const unsafe = [
    "(a|aa)+",
    "(a|aa)+$",
    "((a+))+",
    "(a{1,50})+",
    "([a-z]|[a-z])+",
    "(foo|foobar)+",
    ".*.*.*.*.*.*X",
  ];
  for (const pattern of unsafe) {
    assert.throws(() => assertSafeSearchRegex(pattern), `expected reject for unsafe regex: ${pattern}`);
  }

  const safe = [
    "foo|bar",
    "\\bword\\b",
    "fn\\s+\\w+\\(",
    "TODO:\\s*.*",
    "https?://[^\\s]+",
    "(foo|bar)+",
    "(?:src|apps)/\\w+\\.ts",
    "\\d{1,4}-\\d{2}-\\d{2}",
  ];
  for (const pattern of safe) {
    assert.doesNotThrow(() => assertSafeSearchRegex(pattern), `expected allow for safe regex: ${pattern}`);
  }
});

test("P2-R3-E-P1-2 & P1-5: has_external_media index, FTS sidebar search, 2-char CJK bigram, and tailLimit", () => {
  const vdb = new VeloomDatabase(":memory:");
  try {
    const raw = (vdb as unknown as { db: DatabaseSync }).db;
    const cols = raw.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
    assert.ok(
      cols.some((c) => c.name === "has_external_media"),
      "messages table must include has_external_media column"
    );
    const indexes = raw.prepare("PRAGMA index_list(messages)").all() as Array<{ name: string }>;
    assert.ok(
      indexes.some((idx) => idx.name === "idx_messages_external_media"),
      "messages table must include partial index idx_messages_external_media"
    );

    const project = vdb.upsertProject("TestProj", "/tmp/wave7c-proj");
    const sess1 = vdb.createSession(project.id, "codex", "First Session");
    const sess2 = vdb.createSession(project.id, "codex", "Second Session");

    vdb.addMessage({ sessionId: sess1.id, role: "user", content: "alpha uniqueToken123 message" });
    vdb.addMessage({ sessionId: sess1.id, role: "assistant", content: "请核对合同预算明细" });
    vdb.addMessage({ sessionId: sess1.id, role: "user", content: "third message" });
    vdb.addMessage({ sessionId: sess2.id, role: "user", content: "unrelated chat" });

    // FTS-backed sidebar search (>= 3 chars) + accurate grouped messageCount
    const hitSessions = listSessionsRows(raw, project.id, "uniqueToken123");
    assert.equal(hitSessions.length, 1);
    assert.equal(hitSessions[0]!.id, sess1.id);
    assert.equal(hitSessions[0]!.messageCount, 3);

    const allSessions = listSessionsRows(raw, project.id);
    assert.equal(allSessions.length, 2);
    const byId = new Map(allSessions.map((s) => [s.id, s.messageCount]));
    assert.equal(byId.get(sess1.id), 3);
    assert.equal(byId.get(sess2.id), 1);

    // 2-char CJK bigram FTS search
    const fts = initFtsIndex(raw);
    const cjkHits = searchMessagesRows(raw, fts, "合同", project.id, 10);
    assert.equal(cjkHits.length, 1);
    assert.equal(cjkHits[0]!.sessionId, sess1.id);

    // Bounded tail-first load returns last N messages in chronological order
    const tail = listMessagesRows(raw, sess1.id, 0, { tailLimit: 2 });
    assert.equal(tail.length, 2);
    assert.equal(tail[0]!.content, "请核对合同预算明细");
    assert.equal(tail[1]!.content, "third message");
  } finally {
    vdb.close();
  }
});

test("P2-R3-E-P2-3: SessionWorkflowManager evicts idle sessions and preserves active ones", () => {
  const mgr = new SessionWorkflowManager({
    maxSessions: 16,
    getPlanMode: () => false,
    setPlanMode: () => {},
    isTurnActive: () => false,
    deliverLateAnswer: () => {},
  });

  mgr.onTurnStarted("active-session");
  for (let i = 0; i < 25; i += 1) {
    mgr.getSnapshot(`idle-${i}`);
  }
  const statuses = mgr.listStatuses();
  assert.ok(Object.keys(statuses).length <= 16, "workflow manager must stay bounded to maxSessions");
  assert.ok("active-session" in statuses, "running session must never be evicted");
  mgr.disposeAll();
});

test("P2-R3-E-P2-3: deleteSessionWithTeardown and removeProjectWithTeardown clear cuaKillSwitchTrippedSessions", () => {
  const src = readFileSync(resolve("apps/desktop/src/MainIpcSessionLifecycle.ts"), "utf8");
  const removeFn = src.slice(src.indexOf("export async function removeProjectWithTeardown"));
  const deleteFn = src.slice(src.indexOf("export async function deleteSessionWithTeardown"));
  assert.ok(
    removeFn
      .slice(0, removeFn.indexOf("export async function deleteSessionWithTeardown"))
      .includes("rt.cuaKillSwitchTrippedSessions?.delete(sess.id)"),
    "removeProjectWithTeardown must clear cuaKillSwitchTrippedSessions for each project session"
  );
  assert.ok(
    deleteFn
      .slice(0, deleteFn.indexOf("export async function setSessionArchivedWithTeardown"))
      .includes("rt.cuaKillSwitchTrippedSessions?.delete(sessionId)"),
    "deleteSessionWithTeardown must clear cuaKillSwitchTrippedSessions for the deleted session"
  );
});

test("P2-R3-E-P2-3: ApprovalSuggestionTracker and WebSearchSessionGrantRegistry bound session keys", () => {
  const tracker = new ApprovalSuggestionTracker(3);
  for (let i = 0; i < 250; i += 1) {
    tracker.recordManualApproval(`s-${i}`, {
      kind: "read",
      permKey: "file",
      title: "Read",
      isReadOnly: true,
    });
  }
  const internalCounts = (tracker as unknown as { counts: Map<string, Map<string, number>> }).counts;
  assert.ok(internalCounts.size <= 200, "approval suggestion counts must stay bounded");

  const registry = new WebSearchSessionGrantRegistry();
  for (let i = 0; i < 250; i += 1) {
    registry.grant({
      scope: {
        accountFingerprint: "acct",
        projectId: "proj",
        sessionId: `ws-${i}`,
        modelInstanceKey: "model",
        permissionRevision: 1,
      },
      service: { id: "svc", kind: "host", label: "Host" },
      approvalMode: "session",
    });
  }
  const internalGrants = (registry as unknown as { grants: Map<string, unknown> }).grants;
  assert.ok(internalGrants.size <= 200, "web search grant registry must stay bounded");
});

test("P2-R3-E-P0-2: Loom shared visibility checker preserves parity across visibleWork, view, and projection", () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const db = store.db;
    const now = Date.now();
    db.prepare(
      `INSERT INTO sources_cursor(source_id, domain, category, access_tier, collection_state, last_synced_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run("src-work", "work", "mail", "full", "active", now);
    db.prepare(
      `INSERT INTO sources_cursor(source_id, domain, category, access_tier, collection_state, last_synced_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run("src-removed", "work", "mail", "full", "removed", now);

    db.prepare(
      `INSERT INTO originals(original_id, source_id, domain, external_object, version_stamp, origin_class, observed_at, occurred_at, title, actor_name, locator, raw_text, metadata_json, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    ).run(
      "orig-ok",
      "src-work",
      "work",
      "obj-1",
      "v1",
      "direct",
      now,
      now,
      "Allowed Mail",
      "Alice",
      "loc-1",
      "hello",
      "{}"
    );
    db.prepare(
      `INSERT INTO originals(original_id, source_id, domain, external_object, version_stamp, origin_class, observed_at, occurred_at, title, actor_name, locator, raw_text, metadata_json, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    ).run(
      "orig-rem",
      "src-removed",
      "work",
      "obj-2",
      "v1",
      "direct",
      now,
      now,
      "Removed Mail",
      "Bob",
      "loc-2",
      "secret",
      "{}"
    );

    const okCitations = JSON.stringify([{ originalId: "orig-ok", quote: "hello" }]);
    const remCitations = JSON.stringify([{ originalId: "orig-rem", quote: "secret" }]);

    db.prepare(
      `INSERT INTO work_items(work_id, domain, item_kind, origin, revision, progress_state, muted, title, topic_key, counterparty_id, counterparty_name, thread_key, target_file_path, due_text, next_steps_json, progress_note, citations_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "w-ok",
      "work",
      "owner_todo",
      "inferred",
      1,
      "open",
      0,
      "Allowed Work",
      "topic-a",
      "",
      "Alice",
      "",
      "",
      "",
      "{}",
      "note ok",
      okCitations,
      now,
      now
    );
    db.prepare(
      `INSERT INTO work_items(work_id, domain, item_kind, origin, revision, progress_state, muted, title, topic_key, counterparty_id, counterparty_name, thread_key, target_file_path, due_text, next_steps_json, progress_note, citations_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "w-rem",
      "work",
      "owner_todo",
      "inferred",
      1,
      "open",
      0,
      "Removed Work",
      "topic-b",
      "",
      "Bob",
      "",
      "",
      "",
      "{}",
      "note hidden",
      remCitations,
      now,
      now
    );

    const checker = createPermittedChecker(db, false);
    assert.equal(
      permitted(db, { domain: "work", citations_json: okCitations }, false, checker),
      permitted(db, { domain: "work", citations_json: okCitations }, false)
    );
    assert.equal(
      permitted(db, { domain: "work", citations_json: remCitations }, false, checker),
      permitted(db, { domain: "work", citations_json: remCitations }, false)
    );
    assert.equal(permitted(db, { domain: "work", citations_json: okCitations }, false, checker), true);
    assert.equal(permitted(db, { domain: "work", citations_json: remCitations }, false, checker), false);

    const works = visibleWork(db, true, now, checker);
    assert.deepEqual(
      works.map((w) => w.work_id),
      ["w-ok"]
    );

    const docs = projectLiteDocuments(db, true, works);
    assert.equal(docs.length, 1);
    assert.equal(docs[0]!.id, "w-ok");
    assert.equal(docs[0]!.evidence.length, 1);
    assert.equal(docs[0]!.evidence[0]!.id, "orig-ok");

    const view = hydrateLiteViewFromTurnRows(db, true, [], false, now);
    assert.deepEqual(
      view.work.map((w) => w.id),
      ["w-ok"]
    );
  } finally {
    store.close();
  }
});

test("P2-R3-E-P1-3: async image externalization/hydration and file revision match sync behavior", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave7c-"));
  try {
    const bigB64 = Buffer.alloc(4096, 0x42).toString("base64");
    const rawJson = JSON.stringify({ "0": bigB64 });
    const externalized = await externalizeLargeImagePayloadsAsync(dir, rawJson, 512);
    assert.ok(externalized && externalized.includes("externalMediaPath"));
    const hydrated = await hydrateImagePayloadsAsync(dir, externalized);
    assert.equal(hydrated, rawJson);

    const sampleFile = join(dir, "sample.txt");
    writeFileSync(sampleFile, "hello wave 7c async revision", "utf8");
    const syncRev = computeSyncFileRevision(sampleFile);
    const asyncRev = await computeAsyncFileRevision(sampleFile);
    assert.equal(asyncRev, syncRev);
    assert.ok(asyncRev && asyncRev.length === 64);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
