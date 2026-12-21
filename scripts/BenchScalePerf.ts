import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

export interface ScalePerfConfig {
  messageCount?: number;
  sessionCount?: number;
  loomRecordCount?: number;
  searchIterations?: number;
  listIterations?: number;
}

export interface ScalePerfReport {
  messageCount: number;
  loomRecordCount: number;
  seedMessagesMs: number;
  seedLoomMs: number;
  seedLoomLiteMs: number;
  searchMessagesP50Ms: number;
  searchMessagesP95Ms: number;
  listSessionMessagesP95Ms: number;
  loomLookupP95Ms: number;
  loomLiteLookupP95Ms: number;
  heapDeltaMiB: number;
  violations: string[];
}

const MAX_SEARCH_P95_MS = 180;
const MAX_LIST_SESSION_P95_MS = 90;
const MAX_LOOM_LOOKUP_P95_MS = 80;
const MAX_HEAP_DELTA_MIB = 256;

function percentile(sortedSamples: number[], p: number): number {
  if (sortedSamples.length === 0) return 0;
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedSamples.length) - 1)
  );
  return Math.round(sortedSamples[idx]! * 100) / 100;
}

export async function runScalePerfBenchmark(config: ScalePerfConfig = {}): Promise<ScalePerfReport> {
  const messageCount = config.messageCount ?? 10_000;
  const sessionCount = config.sessionCount ?? 40;
  const loomRecordCount = config.loomRecordCount ?? 2_000;
  const searchIterations = config.searchIterations ?? 30;
  const listIterations = config.listIterations ?? 20;

  const scratchRoot = await mkdtemp(join(tmpdir(), "veloom-scale-bench-"));
  const heapBefore = process.memoryUsage().heapUsed;

  try {
    // 1. Desktop VeloomDatabase scale benchmark (10,000 messages + FTS5/LIKE search + 250-msg session load)
    const desktopDb = new VeloomDatabase(join(scratchRoot, "veloom.sqlite"));
    let seedMessagesMs = 0;
    const searchSamples: number[] = [];
    const listSamples: number[] = [];

    try {
      const project = desktopDb.upsertProject("ScaleBenchProject", join(scratchRoot, "workspace"));
      const sessionIds: string[] = [];
      for (let s = 0; s < sessionCount; s++) {
        const session = desktopDb.createSession(project.id, "codex", `Perf Session ${s}`);
        sessionIds.push(session.id);
      }

      const rawSql = (desktopDb as unknown as { db: import("node:sqlite").DatabaseSync }).db;
      const ftsState = (desktopDb as unknown as { fts: { available: boolean } }).fts;
      const seedStart = performance.now();
      rawSql.exec("BEGIN IMMEDIATE");
      try {
        const insertMsg = rawSql.prepare(
          "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, provider_id, created_at) VALUES (?, ?, ?, ?, '', '[]', '[]', '[]', NULL, 'codex', ?)"
        );
        const insertFts = ftsState.available
          ? rawSql.prepare("INSERT INTO messages_fts (message_id, session_id, content) VALUES (?, ?, ?)")
          : null;
        const baseEpoch = Date.UTC(2026, 11, 1, 0, 0, 0);
        for (let i = 0; i < messageCount; i++) {
          const msgId = `msg-bench-${i}`;
          const sid = sessionIds[i % sessionIds.length]!;
          const role = i % 2 === 0 ? "user" : "assistant";
          const keyword =
            i % 97 === 0
              ? "milestone_release_gate"
              : i % 31 === 0
                ? "architecture_audit"
                : "routine_progress";
          const body = `Message #${i} [${keyword}] verifying local-first SQLite WAL throughput and search stability across multi-session timelines.`;
          const ts = new Date(baseEpoch + i * 1000).toISOString();
          insertMsg.run(msgId, sid, role, body, ts);
          insertFts?.run(msgId, sid, body);
        }
        rawSql.exec("COMMIT");
      } catch (err) {
        rawSql.exec("ROLLBACK");
        throw err;
      }
      seedMessagesMs = Math.round((performance.now() - seedStart) * 100) / 100;

      const queries = [
        "milestone_release_gate",
        "architecture_audit",
        "SQLite WAL",
        `Message #${Math.max(0, Math.floor(messageCount / 2))}`,
      ];
      for (let q = 0; q < searchIterations; q++) {
        const term = queries[q % queries.length]!;
        const t0 = performance.now();
        const hits = desktopDb.searchMessages(term, project.id, 12);
        searchSamples.push(performance.now() - t0);
        if (hits.length === 0) {
          throw new Error(`Expected non-empty search hits for "${term}"`);
        }
      }

      const targetSession = sessionIds[0]!;
      for (let l = 0; l < listIterations; l++) {
        const t0 = performance.now();
        const rows = desktopDb.listMessages(targetSession);
        listSamples.push(performance.now() - t0);
        if (rows.length < Math.floor(messageCount / sessionCount)) {
          throw new Error(`Unexpected session message count: ${rows.length}`);
        }
      }
    } finally {
      desktopDb.close();
    }

    // 2. Context-Loom CoreDatabase scale benchmark (2,000 Loom records + indexed retrieval)
    const loomRoot = join(scratchRoot, "loom-host");
    const coreDb = new CoreDatabase(loomRoot);
    let seedLoomMs = 0;
    const loomSamples: number[] = [];

    try {
      const loomSeedStart = performance.now();
      const half = Math.max(1, Math.floor(loomRecordCount / 2));
      coreDb.tx(() => {
        const insertOrig = coreDb.sql.prepare(
          "INSERT INTO originals (id, source, object, version, active, seen, occurred, identity, data) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)"
        );
        const insertMatter = coreDb.sql.prepare(
          "INSERT INTO matters (id, revision, state, basis, data) VALUES (?, 1, 'current', 'basis-v1', ?)"
        );
        for (let i = 0; i < half; i++) {
          const source = `project:bench-${i % 8}`;
          insertOrig.run(
            `orig-${i}`,
            source,
            `docs/Spec${i}.md`,
            `v1-${i}`,
            1_765_000_000 + i,
            1_765_000_000 + i,
            `ident-${i % 120}`,
            JSON.stringify({ id: `orig-${i}`, title: `Evidence ${i}`, summary: `Paragraph evidence ${i}` })
          );
          insertMatter.run(
            `matter-${i}`,
            JSON.stringify({ id: `matter-${i}`, title: `Matter ${i}`, priority: i % 3 })
          );
        }
      });
      seedLoomMs = Math.round((performance.now() - loomSeedStart) * 100) / 100;

      for (let k = 0; k < listIterations; k++) {
        const source = `project:bench-${k % 8}`;
        const t0 = performance.now();
        const recent = coreDb.items<{ id: string }>(
          "SELECT data FROM originals WHERE source=? AND active=1 ORDER BY seen DESC LIMIT 40",
          source
        );
        loomSamples.push(performance.now() - t0);
        if (recent.length === 0) {
          throw new Error(`Expected Loom originals for ${source}`);
        }
      }
    } finally {
      coreDb.close();
    }

    // 3. Active LoomLiteDb v2 scale benchmark (originals + narrative_facts + FTS5 trigram lookup)
    const liteDb = new LoomLiteDb(join(scratchRoot, "loom-lite.sqlite"));
    let seedLoomLiteMs = 0;
    const loomLiteSamples: number[] = [];

    try {
      const liteSeedStart = performance.now();
      const half = Math.max(1, Math.floor(loomRecordCount / 2));
      liteDb.tx(() => {
        const insertSource = liteDb.db.prepare(
          "INSERT OR IGNORE INTO sources_cursor (source_id, category, domain, collection_state) VALUES (?, 'project', 'work', 'active')"
        );
        for (let s = 0; s < 8; s++) insertSource.run(`project:bench-${s}`);
        const insertOrig = liteDb.db.prepare(
          "INSERT INTO originals (original_id, source_id, domain, external_object, version_stamp, origin_class, title, locator, raw_text, occurred_at, observed_at, active) VALUES (?, ?, 'work', ?, ?, 'direct', ?, ?, ?, ?, ?, 1)"
        );
        const insertFact = liteDb.db.prepare(
          "INSERT INTO narrative_facts (fact_id, domain, fact_kind, basis_kind, topic_key, narrative, tags_text, valid_from, created_at) VALUES (?, 'work', 'decision', 'evidence', ?, ?, ?, ?, ?)"
        );
        for (let i = 0; i < half; i++) {
          const source = `project:bench-${i % 8}`;
          const ts = 1_765_000_000 + i;
          const marker = i % 29 === 0 ? "quarterly_release_milestone" : "weekly_sync_note";
          insertOrig.run(
            `lite-orig-${i}`,
            source,
            `docs/LiteSpec${i}.md`,
            `v1-${i}`,
            `Lite Spec ${i}`,
            `${source}/docs/LiteSpec${i}.md`,
            `Original record #${i} [${marker}] verifying Loom Lite v2 FTS5 trigram throughput.`,
            ts,
            ts
          );
          insertFact.run(
            `lite-fact-${i}`,
            `topic-${i % 40}`,
            `Decision #${i} [${marker}] captured from ${source} for active work tracking.`,
            marker,
            ts,
            ts
          );
        }
      });
      seedLoomLiteMs = Math.round((performance.now() - liteSeedStart) * 100) / 100;

      const ftsStmt = liteDb.db.prepare(
        "SELECT f.fact_id FROM facts_fts JOIN narrative_facts f ON f.rowid = facts_fts.rowid WHERE facts_fts MATCH ? AND f.invalid_at IS NULL LIMIT 25"
      );
      const origStmt = liteDb.db.prepare(
        "SELECT original_id FROM originals WHERE source_id=? AND active=1 ORDER BY occurred_at DESC LIMIT 40"
      );
      for (let k = 0; k < listIterations; k++) {
        const source = `project:bench-${k % 8}`;
        const t0 = performance.now();
        const facts = ftsStmt.all('"quarterly_release_milestone"') as Array<{ fact_id: string }>;
        const origs = origStmt.all(source) as Array<{ original_id: string }>;
        loomLiteSamples.push(performance.now() - t0);
        if (facts.length === 0 || origs.length === 0) {
          throw new Error(`Expected LoomLiteDb hits for ${source}`);
        }
      }
    } finally {
      liteDb.close();
    }

    searchSamples.sort((a, b) => a - b);
    listSamples.sort((a, b) => a - b);
    loomSamples.sort((a, b) => a - b);
    loomLiteSamples.sort((a, b) => a - b);

    const searchMessagesP50Ms = percentile(searchSamples, 50);
    const searchMessagesP95Ms = percentile(searchSamples, 95);
    const listSessionMessagesP95Ms = percentile(listSamples, 95);
    const loomLookupP95Ms = percentile(loomSamples, 95);
    const loomLiteLookupP95Ms = percentile(loomLiteSamples, 95);
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMiB = Math.round(Math.max(0, (heapAfter - heapBefore) / (1024 * 1024)) * 100) / 100;

    const violations: string[] = [];
    if (searchMessagesP95Ms > MAX_SEARCH_P95_MS) {
      violations.push(`searchMessages P95 ${searchMessagesP95Ms}ms exceeds ${MAX_SEARCH_P95_MS}ms`);
    }
    if (listSessionMessagesP95Ms > MAX_LIST_SESSION_P95_MS) {
      violations.push(`listMessages P95 ${listSessionMessagesP95Ms}ms exceeds ${MAX_LIST_SESSION_P95_MS}ms`);
    }
    if (loomLookupP95Ms > MAX_LOOM_LOOKUP_P95_MS) {
      violations.push(`Loom indexed lookup P95 ${loomLookupP95Ms}ms exceeds ${MAX_LOOM_LOOKUP_P95_MS}ms`);
    }
    if (loomLiteLookupP95Ms > MAX_LOOM_LOOKUP_P95_MS) {
      violations.push(
        `LoomLiteDb FTS+index lookup P95 ${loomLiteLookupP95Ms}ms exceeds ${MAX_LOOM_LOOKUP_P95_MS}ms`
      );
    }
    if (heapDeltaMiB > MAX_HEAP_DELTA_MIB) {
      violations.push(`Heap delta ${heapDeltaMiB} MiB exceeds ${MAX_HEAP_DELTA_MIB} MiB`);
    }

    return {
      messageCount,
      loomRecordCount,
      seedMessagesMs,
      seedLoomMs,
      seedLoomLiteMs,
      searchMessagesP50Ms,
      searchMessagesP95Ms,
      listSessionMessagesP95Ms,
      loomLookupP95Ms,
      loomLiteLookupP95Ms,
      heapDeltaMiB,
      violations,
    };
  } finally {
    await moveToSystemTrash(scratchRoot).catch(() => {});
  }
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const report = await runScalePerfBenchmark();
  if (report.violations.length > 0) {
    console.error(`Scale Performance Benchmark FAILED:\n  ${report.violations.join("\n  ")}`);
    console.error(JSON.stringify(report, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ status: "ok", ...report }));
  }
}
