import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  DEFAULT_GLOBAL_PII_RULESET,
  filterHighSignalTerms,
  findGlobalPiiRedactions,
  findRedactions,
  isStopword,
  isValidLuhnCard,
  isValidZhResidentId,
  redactGlobalPii,
  redactionPreview,
  redactionSummary,
} from "../src/privacy/Index.js";
import {
  type AccessScope,
  type BetterSqlite3DatabaseLike,
  type BunSqliteDatabaseLike,
  createBetterSqlite3Driver,
  createBunSqliteDriver,
  createNodeSqliteDriver,
  DEFAULT_NAMESPACE,
  deleteShortTokens,
  ensureShortFts,
  ensureSyncSqliteDriver,
  extractShortTokens,
  type FileDisposalPort,
  initMemoryCoreSchema,
  MEMORY_CORE_FTS_TABLES,
  MEMORY_CORE_TABLES,
  normalizeNamespace,
  PRINCIPAL_BASIS_KIND,
  PRINCIPAL_ORIGIN_CLASS,
  type Principal,
  prepareShortFts,
  resolveScopeNamespace,
  resolveShortTokensFunctionName,
  type SqlValue,
  type StorageExtensionPort,
  type SyncSqliteDriver,
  syncFactShortTokens,
  syncOriginalShortTokens,
  twoCharQueryToken,
} from "../src/storage/Index.js";

function createSimulatedBunDriver(options?: { omitInTransaction?: boolean }): {
  driver: SyncSqliteDriver;
  raw: DatabaseSync;
} {
  const raw = new DatabaseSync(":memory:");
  let closed = false;
  const bunLike: BunSqliteDatabaseLike = {
    exec: (sql: string) => raw.exec(sql),
    query(sql: string) {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: SqlValue[]) => stmt.run(...params),
        get: (...params: SqlValue[]) => {
          const row = stmt.get(...params);
          return row === undefined ? null : row;
        },
        all: (...params: SqlValue[]) => stmt.all(...params),
      };
    },
    close() {
      closed = true;
      raw.close();
    },
    get closed() {
      return closed;
    },
  };
  if (!options?.omitInTransaction) {
    Object.defineProperty(bunLike, "inTransaction", {
      get: () => raw.isTransaction,
      enumerable: true,
    });
  }

  const base = createBunSqliteDriver(bunLike);
  const guarded = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "function") {
        throw new Error("Bun/WASM driver must never access or invoke .function()");
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { driver: guarded, raw };
}

function createSimulatedBetterSqlite3Driver(): SyncSqliteDriver {
  const raw = new DatabaseSync(":memory:");
  const betterLike: BetterSqlite3DatabaseLike = {
    exec(sql: string) {
      raw.exec(sql);
      return betterLike;
    },
    prepare(sql: string) {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: SqlValue[]) => stmt.run(...params),
        get: (...params: SqlValue[]) => stmt.get(...params),
        all: (...params: SqlValue[]) => stmt.all(...params),
        iterate: (...params: SqlValue[]) => stmt.iterate(...params),
      };
    },
    function(name, optionsOrFn, maybeFn) {
      if (typeof optionsOrFn === "function") {
        raw.function(name, optionsOrFn);
      } else if (maybeFn) {
        raw.function(name, optionsOrFn, maybeFn);
      }
      return betterLike;
    },
    close() {
      raw.close();
    },
    get open() {
      return raw.isOpen;
    },
    get inTransaction() {
      return raw.isTransaction;
    },
  };
  return createBetterSqlite3Driver(betterLike);
}

function seedCoreSource(driver: SyncSqliteDriver, sourceId: string, namespace: string) {
  driver
    .prepare(
      `INSERT OR REPLACE INTO sources_cursor(source_id, category, domain, collection_state, access_tier)
       VALUES (?, 'mail', ?, 'active', 'full')`
    )
    .run(sourceId, namespace);
}

function insertOriginal(
  driver: SyncSqliteDriver,
  row: {
    id: string;
    sourceId: string;
    domain: string;
    title: string;
    actorName: string;
    rawText: string;
    originClass?: "owner" | "direct" | "group_or_cc" | "system";
    active?: number;
  }
): number | bigint {
  const res = driver
    .prepare(
      `INSERT INTO originals(
        original_id, source_id, domain, external_object, version_stamp, origin_class,
        actor_name, title, locator, raw_text, occurred_at, observed_at, active
      ) VALUES (?, ?, ?, ?, 'v1', ?, ?, ?, ?, ?, 1000, 1000, ?)`
    )
    .run(
      row.id,
      row.sourceId,
      row.domain,
      row.id,
      row.originClass ?? "direct",
      row.actorName,
      row.title,
      row.id,
      row.rawText,
      row.active ?? 1
    );
  return res.lastInsertRowid ?? 0;
}

function insertFact(
  driver: SyncSqliteDriver,
  row: {
    id: string;
    domain: string;
    topicKey: string;
    tagsText: string;
    narrative: string;
  }
): number | bigint {
  const res = driver
    .prepare(
      `INSERT INTO narrative_facts(
        fact_id, domain, fact_kind, basis_kind, topic_key, tags_text, narrative, valid_from, created_at
      ) VALUES (?, ?, 'decision', 'evidence', ?, ?, ?, 1000, 1000)`
    )
    .run(row.id, row.domain, row.topicKey, row.tagsText, row.narrative);
  return res.lastInsertRowid ?? 0;
}

function queryShortOriginalIds(driver: SyncSqliteDriver, term: string): string[] {
  const token = twoCharQueryToken(term);
  assert.ok(token, `Expected 2-char token for "${term}"`);
  assert.equal(ensureShortFts(driver, [term]), true);
  const rows = driver
    .prepare(
      `SELECT o.original_id AS id
       FROM temp.originals_bi_fts bi
       CROSS JOIN main.originals o ON o.rowid = bi.rowid
       WHERE bi.originals_bi_fts MATCH ? AND o.active = 1
       ORDER BY o.original_id ASC`
    )
    .all<{ id: string }>(`"${token}"`);
  return rows.map((r) => r.id);
}

function queryShortFactIds(driver: SyncSqliteDriver, term: string): string[] {
  const token = twoCharQueryToken(term);
  assert.ok(token, `Expected 2-char token for "${term}"`);
  assert.equal(ensureShortFts(driver, [term]), true);
  const rows = driver
    .prepare(
      `SELECT f.fact_id AS id
       FROM temp.facts_bi_fts bi
       CROSS JOIN main.narrative_facts f ON f.rowid = bi.rowid
       WHERE bi.facts_bi_fts MATCH ?
       ORDER BY f.fact_id ASC`
    )
    .all<{ id: string }>(`"${token}"`);
  return rows.map((r) => r.id);
}

test("Pure 3-table core schema supports arbitrary multi-tenant namespaces, Principal, and Extension Ports", async (t) => {
  const driver = createNodeSqliteDriver(":memory:");
  t.after(() => driver.close());

  assert.equal(driver.isOpen, true);
  assert.equal(driver.isTransaction, false);
  assert.equal(driver.supportsScalarFunctions, true);
  assert.equal(ensureSyncSqliteDriver(driver), driver);

  driver.exec("PRAGMA foreign_keys = ON;");
  initMemoryCoreSchema(driver);

  // Exactly 3 base tables and 2 FTS5 virtual tables (no extra proactive/UI tables).
  const baseTables = driver
    .prepare(
      "SELECT name FROM pragma_table_list WHERE type='table' AND schema='main' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all<{ name: string }>()
    .map((r) => r.name);
  assert.deepEqual(baseTables, [...MEMORY_CORE_TABLES].sort());

  const virtualTables = driver
    .prepare("SELECT name FROM pragma_table_list WHERE type='virtual' AND schema='main' ORDER BY name")
    .all<{ name: string }>()
    .map((r) => r.name);
  assert.deepEqual(virtualTables, [...MEMORY_CORE_FTS_TABLES].sort());

  // Arbitrary multi-tenant & repository namespaces work out of the box.
  for (const ns of ["work", "personal", "tenant:acme", "repo:veloom", "service:checkout"]) {
    assert.equal(normalizeNamespace(ns), ns);
    seedCoreSource(driver, `src:${ns}`, ns);
    insertOriginal(driver, {
      id: `orig:${ns}`,
      sourceId: `src:${ns}`,
      domain: ns,
      title: `Notes for ${ns}`,
      actorName: "Lead",
      rawText: `Namespace isolation check for ${ns}`,
      originClass: PRINCIPAL_ORIGIN_CLASS,
    });
    insertFact(driver, {
      id: `fact:${ns}`,
      domain: ns,
      topicKey: `topic:${ns}`,
      tagsText: ns,
      narrative: `Confirmed decision inside ${ns}`,
    });
  }

  assert.equal(normalizeNamespace(undefined), DEFAULT_NAMESPACE);
  assert.throws(() => normalizeNamespace(""), /non-empty/);
  assert.throws(() => normalizeNamespace("   "), /non-empty/);
  assert.throws(() => normalizeNamespace("bad\u0000ns"), /non-empty/);

  // SQLite CHECK (length(trim(domain)) > 0) rejects empty/whitespace namespaces.
  assert.throws(() => {
    driver
      .prepare("INSERT INTO sources_cursor(source_id, category, domain) VALUES ('bad', 'mail', '   ')")
      .run();
  });

  // Principal & AccessScope semantics.
  const principal: Principal = {
    id: "adr-board",
    displayName: "Architecture Review",
    role: "tech-lead",
    aliases: ["arch@acme.test"],
  };
  assert.equal(principal.id, "adr-board");
  assert.equal(PRINCIPAL_ORIGIN_CLASS, "owner");
  assert.equal(PRINCIPAL_BASIS_KIND, "owner");

  const scope: AccessScope = { domain: "work", namespace: "tenant:acme", external: true };
  assert.equal(resolveScopeNamespace(scope), "tenant:acme");

  // StorageExtensionPort & FileDisposalPort contract verification.
  const events: string[] = [];
  const ext: StorageExtensionPort = {
    id: "custom-audit-log",
    initSchema(db) {
      db.exec("CREATE TABLE IF NOT EXISTS ext_audit(id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
    },
    snapshotTables(db) {
      return { ext_audit: db.prepare("SELECT * FROM ext_audit ORDER BY id").all() };
    },
    restoreTables(db, tables) {
      db.exec("DELETE FROM ext_audit");
      const stmt = db.prepare("INSERT INTO ext_audit(id, payload) VALUES (?, ?)");
      for (const row of (tables.ext_audit ?? []) as Array<{ id: string; payload: string }>) {
        stmt.run(row.id, row.payload);
      }
    },
    onOriginalMutated(_db, originalId, event) {
      events.push(`orig:${event}:${originalId}`);
    },
    onFactsInvalidated(_db, factIds, originalIds) {
      events.push(`inv:${factIds.join(",")}:${originalIds.join(",")}`);
    },
  };
  ext.initSchema(driver);
  driver.prepare("INSERT INTO ext_audit(id, payload) VALUES ('e1', 'ok')").run();
  const snap = ext.snapshotTables!(driver);
  assert.equal(snap.ext_audit?.length, 1);
  ext.restoreTables!(driver, snap);
  ext.onOriginalMutated!(driver, "orig:tenant:acme", "retire", 2000);
  ext.onFactsInvalidated!(driver, ["fact:tenant:acme"], ["orig:tenant:acme"], 2000);
  assert.deepEqual(events, ["orig:retire:orig:tenant:acme", "inv:fact:tenant:acme:orig:tenant:acme"]);

  const disposed: string[] = [];
  const disposalPort: FileDisposalPort = {
    async dispose(targetPath) {
      disposed.push(targetPath);
    },
  };
  await disposalPort.dispose("/virtual/old-backup.sqlite");
  assert.deepEqual(disposed, ["/virtual/old-backup.sqlite"]);
});

test("AdaptiveShortFts produces 100% identical results across Node UDF mode and Bun/WASM app-layer mode", (t) => {
  const nodeDriver = createNodeSqliteDriver(":memory:");
  const { driver: bunDriver } = createSimulatedBunDriver();
  const betterDriver = createSimulatedBetterSqlite3Driver();
  t.after(() => {
    nodeDriver.close();
    bunDriver.close();
    betterDriver.close();
  });

  assert.equal(nodeDriver.supportsScalarFunctions, true);
  assert.equal(betterDriver.supportsScalarFunctions, true);
  assert.equal(bunDriver.supportsScalarFunctions, false);
  assert.equal(resolveShortTokensFunctionName(), "loomer_short_tokens");
  assert.equal(resolveShortTokensFunctionName({ namespace: "veloom" }), "veloom_short_tokens");
  assert.throws(() => resolveShortTokensFunctionName({ functionName: "bad; DROP TABLE x" }));

  const drivers: SyncSqliteDriver[] = [nodeDriver, bunDriver, betterDriver];

  // Phase 1: Seed pre-existing rows BEFORE prepareShortFts (tests lazy dirty-table backfill on both paths).
  for (const drv of drivers) {
    initMemoryCoreSchema(drv);
    seedCoreSource(drv, "mail", "tenant:acme");
    insertOriginal(drv, {
      id: "pre_1",
      sourceId: "mail",
      domain: "tenant:acme",
      title: "致林岚",
      actorName: "王敏",
      rawText: "请核对 AI 与 Q4 预算清单",
    });
    insertOriginal(drv, {
      id: "pre_sys",
      sourceId: "mail",
      domain: "tenant:acme",
      title: "系统日志",
      actorName: "bot",
      rawText: "林岚 AI 自动化日志不应被索引",
      originClass: "system",
    });
    insertFact(drv, {
      id: "f_pre",
      domain: "tenant:acme",
      topicKey: "采购",
      tagsText: "Q4",
      narrative: "由林岚确认采购上限",
    });
    assert.equal(prepareShortFts(drv, { namespace: "loomer" }), true);
  }

  // Verify pre-existing 2-char CJK and 2-char ASCII lookups match identically across all 3 drivers.
  for (const term of ["林岚", "采购", "AI", "Q4"]) {
    const nodeOrigs = queryShortOriginalIds(nodeDriver, term);
    const bunOrigs = queryShortOriginalIds(bunDriver, term);
    const betterOrigs = queryShortOriginalIds(betterDriver, term);
    assert.deepEqual(bunOrigs, nodeOrigs, `originals mismatch for "${term}"`);
    assert.deepEqual(betterOrigs, nodeOrigs, `better-sqlite3 originals mismatch for "${term}"`);

    const nodeFacts = queryShortFactIds(nodeDriver, term);
    const bunFacts = queryShortFactIds(bunDriver, term);
    const betterFacts = queryShortFactIds(betterDriver, term);
    assert.deepEqual(bunFacts, nodeFacts, `facts mismatch for "${term}"`);
    assert.deepEqual(betterFacts, nodeFacts, `better-sqlite3 facts mismatch for "${term}"`);
  }
  assert.deepEqual(queryShortOriginalIds(bunDriver, "林岚"), ["pre_1"]);
  assert.deepEqual(queryShortOriginalIds(bunDriver, "AI"), ["pre_1"]);
  assert.deepEqual(queryShortFactIds(bunDriver, "采购"), ["f_pre"]);

  // Phase 2: Live inserts inside transactions (UDF triggers in Node/better-sqlite3 vs app hooks in Bun).
  const liveRowIds = new Map<SyncSqliteDriver, { orig: number | bigint; fact: number | bigint }>();
  for (const drv of drivers) {
    drv.exec("BEGIN IMMEDIATE");
    assert.equal(drv.isTransaction, true);
    const origRowid = insertOriginal(drv, {
      id: "live_1",
      sourceId: "mail",
      domain: "tenant:acme",
      title: "季度复盘",
      actorName: "张总",
      rawText: "请张总同步 DB 迁移安排",
    });
    syncOriginalShortTokens(drv, {
      rowid: origRowid,
      title: "季度复盘",
      actor_name: "张总",
      raw_text: "请张总同步 DB 迁移安排",
      active: 1,
      external_object: "live_1",
      origin_class: "direct",
    });
    const factRowid = insertFact(drv, {
      id: "f_live",
      domain: "tenant:acme",
      topicKey: "迁移",
      tagsText: "DB",
      narrative: "张总拍板 DB 周五切换",
    });
    syncFactShortTokens(drv, {
      rowid: factRowid,
      topic_key: "迁移",
      tags_text: "DB",
      narrative: "张总拍板 DB 周五切换",
    });
    drv.exec("COMMIT");
    assert.equal(drv.isTransaction, false);
    liveRowIds.set(drv, { orig: origRowid, fact: factRowid });
  }

  for (const term of ["张总", "DB"]) {
    assert.deepEqual(queryShortOriginalIds(bunDriver, term), queryShortOriginalIds(nodeDriver, term));
    assert.deepEqual(queryShortOriginalIds(bunDriver, term), ["live_1"]);
    assert.deepEqual(queryShortFactIds(bunDriver, term), queryShortFactIds(nodeDriver, term));
    assert.deepEqual(queryShortFactIds(bunDriver, term), ["f_live"]);
  }

  // Phase 3: O(1) active=0 retirement fast-path MUST remove hit AND preserve temp.lite_bi_covered.
  const coveredBeforeNode = nodeDriver
    .prepare("SELECT token FROM temp.lite_bi_covered ORDER BY token")
    .all<{ token: string }>()
    .map((r) => r.token);
  const coveredBeforeBun = bunDriver
    .prepare("SELECT token FROM temp.lite_bi_covered ORDER BY token")
    .all<{ token: string }>()
    .map((r) => r.token);
  assert.deepEqual(coveredBeforeBun, coveredBeforeNode);
  assert.ok(coveredBeforeBun.includes("林岚"));

  for (const drv of drivers) {
    const rowid = liveRowIds.get(drv)!.orig;
    drv.prepare("UPDATE originals SET active = 0 WHERE original_id = 'live_1'").run();
    // Minimal O(1) retirement call with only rowid + active: 0 (no lookup needed)
    syncOriginalShortTokens(drv, { rowid, active: 0 });
  }

  assert.deepEqual(queryShortOriginalIds(nodeDriver, "张总"), []);
  assert.deepEqual(queryShortOriginalIds(bunDriver, "张总"), []);
  assert.deepEqual(queryShortOriginalIds(betterDriver, "张总"), []);
  // Covered tokens must NOT have been wiped by retirement!
  const coveredAfterBun = bunDriver
    .prepare("SELECT token FROM temp.lite_bi_covered ORDER BY token")
    .all<{ token: string }>()
    .map((r) => r.token);
  assert.deepEqual(coveredAfterBun, coveredBeforeBun);

  // Partial-field update hydration (by original_id or partial columns) must stay identical across drivers.
  for (const drv of drivers) {
    drv
      .prepare("UPDATE originals SET title = '周会补充', raw_text = '请赵雷跟进' WHERE original_id = 'pre_1'")
      .run();
    syncOriginalShortTokens(drv, { original_id: "pre_1" });
  }
  assert.deepEqual(queryShortOriginalIds(bunDriver, "赵雷"), ["pre_1"]);
  assert.deepEqual(queryShortOriginalIds(nodeDriver, "赵雷"), ["pre_1"]);
  assert.deepEqual(queryShortOriginalIds(bunDriver, "林岚"), []);
  assert.deepEqual(queryShortOriginalIds(nodeDriver, "林岚"), []);

  // Phase 4: Fact update + delete parity across UDF and app-layer paths.
  for (const drv of drivers) {
    const factRowid = liveRowIds.get(drv)!.fact;
    drv
      .prepare("UPDATE narrative_facts SET narrative = '李明接管 GO 服务发布' WHERE fact_id = 'f_live'")
      .run();
    syncFactShortTokens(drv, {
      rowid: factRowid,
      fact_id: "f_live",
      topic_key: "迁移",
      tags_text: "DB",
      narrative: "李明接管 GO 服务发布",
    });
  }
  assert.deepEqual(queryShortFactIds(bunDriver, "张总"), []);
  assert.deepEqual(queryShortFactIds(nodeDriver, "张总"), []);
  assert.deepEqual(queryShortFactIds(bunDriver, "李明"), ["f_live"]);
  assert.deepEqual(queryShortFactIds(nodeDriver, "李明"), ["f_live"]);
  assert.deepEqual(queryShortFactIds(bunDriver, "GO"), ["f_live"]);
  assert.deepEqual(queryShortFactIds(nodeDriver, "GO"), ["f_live"]);

  for (const drv of drivers) {
    const factRowid = liveRowIds.get(drv)!.fact;
    drv.prepare("DELETE FROM narrative_facts WHERE fact_id = 'f_live'").run();
    deleteShortTokens(drv, "fact", factRowid);
  }
  assert.deepEqual(queryShortFactIds(bunDriver, "李明"), []);
  assert.deepEqual(queryShortFactIds(nodeDriver, "李明"), []);

  // Phase 5: Transaction rollback reverts temp FTS identically in both Node and Bun drivers.
  for (const drv of [nodeDriver, bunDriver]) {
    drv.exec("BEGIN IMMEDIATE");
    const rowid = insertOriginal(drv, {
      id: "rolled_1",
      sourceId: "mail",
      domain: "tenant:acme",
      title: "回滚测试",
      actorName: "测试",
      rawText: "涉及债务回滚",
    });
    syncOriginalShortTokens(drv, {
      rowid,
      title: "回滚测试",
      actor_name: "测试",
      raw_text: "涉及债务回滚",
      active: 1,
      external_object: "rolled_1",
      origin_class: "direct",
    });
    assert.deepEqual(queryShortOriginalIds(drv, "债务"), ["rolled_1"]);
    drv.exec("ROLLBACK");
    assert.deepEqual(queryShortOriginalIds(drv, "债务"), []);
  }

  assert.equal(extractShortTokens(["林岚 AI"]), "林岚 ai");
});

test("GlobalPiiRedaction detects API secrets, Luhn cards, E.164, IPv4, US SSN, and zh-CN pack with 0 false positives", () => {
  // Construct synthetic secret fixtures dynamically so VCS secret scanners never false-positive on test strings.
  const sampleJwt = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiJ1c2VyXzEyMyIsImV4cCI6MTc5OTk5OTk5OX0",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join(".");
  const sampleOpenAi = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("-");
  const sampleGhp = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
  const sampleGho = ["gho", "9876543210zyxwvutsrqponmlkjihgfe"].join("_");
  const sampleAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const sampleSlack = ["xoxb", "123456789012", "1234567890123", "abcdefghijklmnop"].join("-");
  const sampleGoogle = ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join("");

  const secretText = [
    `OpenAI key: ${sampleOpenAi}`,
    `GitHub PAT: ${sampleGhp}`,
    `GitHub OAuth: ${sampleGho}`,
    `AWS Access: ${sampleAws}`,
    `Slack Bot: ${sampleSlack}`,
    `Google Key: ${sampleGoogle}`,
    `Authorization: Bearer ${sampleJwt}`,
  ].join("\n");

  const secretRes = redactGlobalPii(secretText);
  assert.ok(secretRes);
  assert.equal(secretRes.locations.length, 7);
  assert.ok(secretRes.locations.every((l) => l.kind === "api_secret"));
  assert.ok(!secretRes.masked.includes(sampleOpenAi));
  assert.ok(!secretRes.masked.includes(sampleGhp));
  assert.ok(!secretRes.masked.includes(sampleGho));
  assert.ok(!secretRes.masked.includes(sampleAws));
  assert.ok(!secretRes.masked.includes(sampleSlack));
  assert.ok(!secretRes.masked.includes(sampleGoogle));
  assert.ok(!secretRes.masked.includes(sampleJwt.slice(0, 12)));
  assert.ok(secretRes.masked.includes("Authorization: Bearer [REDACTED:API_SECRET]"));

  // Payment cards (labeled AND unlabeled 13-19 digit Luhn), E.164, IPv4, US SSN, email, zh-CN ID/mobile.
  assert.equal(isValidLuhnCard("4111 1111 1111 1111"), true);
  assert.equal(isValidLuhnCard("4222222222222"), true); // 13-digit valid Luhn
  assert.equal(isValidLuhnCard("4111 1111 1111 1112"), false);
  assert.equal(isValidLuhnCard("4444444444444444"), false);
  assert.equal(isValidZhResidentId("11010519491231002X"), true);
  assert.equal(isValidZhResidentId("110105194912310021"), false);
  assert.equal(isValidZhResidentId("11010519490231002X"), false);

  const mixedGlobal = [
    "Contact alice@acme.example or +1 415-555-2671 / +44 20 7946 0958.",
    "Unlabeled card: please charge 4532-0151-1283-0366 or 4222222222222.",
    "Internal host 10.0.1.42 and public DNS 8.8.8.8.",
    "US SSN 123-45-6789; 身份证：11010519491231002X; 手机号：138-0000-0000.",
  ].join("\n");

  const globalRes = redactGlobalPii(mixedGlobal);
  assert.ok(globalRes);
  assert.deepEqual(
    globalRes.locations.map((l) => [l.kind, mixedGlobal.slice(l.start, l.end)]),
    [
      ["email", "alice@acme.example"],
      ["phone", "+1 415-555-2671"],
      ["phone", "+44 20 7946 0958"],
      ["payment_card", "4532-0151-1283-0366"],
      ["payment_card", "4222222222222"],
      ["ipv4", "10.0.1.42"],
      ["ipv4", "8.8.8.8"],
      ["ssn", "123-45-6789"],
      ["national_id", "11010519491231002X"],
      ["phone", "138-0000-0000"],
    ]
  );

  // Order IDs, invalid SSNs, invalid IPv4/versions, currency amounts must NOT false-positive.
  for (const clean of [
    "Order #4111111111111111 and 采购单号 4111111111111111",
    "Cashflow 4111 1111 1111 1111 USD; 现金流 4111 1111 1111 1111 元",
    "Release v1.2.3, invalid IP 999.1.2.3, OID 1.2.3.4.5",
    "Invalid SSN 000-12-3456, 666-12-3456, 901-12-3456, 123-00-4567",
  ]) {
    assert.deepEqual(findGlobalPiiRedactions(clean), [], `Unexpected PII match in: ${clean}`);
  }

  // Regional pack disabling works cleanly.
  assert.deepEqual(
    findGlobalPiiRedactions("US SSN 123-45-6789; 身份证：11010519491231002X", {
      ...DEFAULT_GLOBAL_PII_RULESET,
      regionalPacks: [],
    }),
    []
  );

  // 100% legacy zh-CN compatibility checks matching existing regression expectations.
  const zhDoc =
    "联系 ops.review+tag@east.example.test，手机：+86 138-0000-0000。\r座机 010-12345678\n证件号码：11010519491231002x\r\n银行卡：4111 1111 1111 1111\n产品部经理月薪 35000 元。";
  const zhPreview = redactionPreview(zhDoc);
  assert.ok(zhPreview);
  assert.deepEqual(
    zhPreview.locations.map((l) => [l.kind, l.line, zhDoc.slice(l.start, l.end)]),
    [
      ["邮箱", 1, "ops.review+tag@east.example.test"],
      ["手机号", 1, "+86 138-0000-0000"],
      ["座机", 2, "010-12345678"],
      ["身份证", 3, "11010519491231002x"],
      ["银行卡", 4, "4111 1111 1111 1111"],
      ["个人薪酬", 5, "35000 元"],
    ]
  );
  assert.match(redactionSummary(zhPreview.locations), /个人薪酬/);
  assert.deepEqual(
    findRedactions("订单 13800000000，申请编号 11010519491231002X，采购单号 4111111111111111。"),
    []
  );
});

test("Stopwords strip English/universal conversational noise while preserving high-signal entities", () => {
  for (const noise of ["the", "meeting", "update", "re", "fwd", "please", "sync", "thanks", "回复", "通知"]) {
    assert.equal(isStopword(noise), true, `Expected "${noise}" to be a stopword`);
  }
  assert.equal(isStopword("Kubernetes"), false);
  assert.equal(isStopword("PROJ-42"), false);
  assert.equal(isStopword("星海扩容"), false);

  const filtered = filterHighSignalTerms([
    "Re",
    "Fwd",
    "the",
    "Meeting",
    "update",
    "please",
    "sync",
    "thanks",
    "2026",
    "Q4-Budget",
    "kubernetes",
    "Kubernetes",
    "PROJ-42",
    "回复",
    "星海扩容",
    "林岚",
  ]);

  assert.deepEqual(filtered, ["Q4-Budget", "kubernetes", "PROJ-42", "星海扩容", "林岚"]);

  // Respects maxTerms and locale filtering.
  assert.deepEqual(filterHighSignalTerms(["the", "meeting", "Alice", "Bob", "Carol"], { maxTerms: 2 }), [
    "Alice",
    "Bob",
  ]);
  assert.equal(isStopword("回复", { locales: ["en"] }), false);
  assert.equal(isStopword("回复", { locales: ["zh-CN"] }), true);
});

test("Regression: tracked isTransaction stays true across trigger BEGIN..END blocks and quoted literals", (t) => {
  const { driver, raw } = createSimulatedBunDriver({ omitInTransaction: true });
  t.after(() => driver.close());

  assert.equal(driver.isTransaction, false);
  driver.exec("BEGIN IMMEDIATE");
  assert.equal(driver.isTransaction, true);

  // Running full DDL with CREATE TRIGGER ... BEGIN ...; END; must keep isTransaction === true.
  initMemoryCoreSchema(driver);
  assert.equal(driver.isTransaction, true);
  assert.equal(prepareShortFts(driver), true);
  assert.equal(driver.isTransaction, true);

  // Trigger with CASE..END and string literal containing '; COMMIT; END; ROLLBACK;' must not clear isTransaction.
  driver.exec(`
    CREATE TEMP TRIGGER trig_case_test AFTER INSERT ON main.sources_cursor BEGIN
      SELECT CASE WHEN new.source_id = 'x' THEN 1 ELSE 0 END;
    END;
    INSERT INTO sources_cursor(source_id, category, domain, last_gap_note)
      VALUES ('s1', 'mail', 'work', 'literal; COMMIT; END; ROLLBACK;');
    SAVEPOINT sp1;
    ROLLBACK TO sp1;
    RELEASE sp1;
  `);
  assert.equal(driver.isTransaction, true);
  assert.equal(raw.isTransaction, true);

  driver.exec("COMMIT");
  assert.equal(driver.isTransaction, false);
  assert.equal(raw.isTransaction, false);
});

test("Regression: nested rollback after external data_version bump rebuilds short FTS, and UDF rename replaces triggers", (t) => {
  const uri = `file:loomer_nested_rb_${process.pid}_${Date.now()}?mode=memory&cache=shared`;
  const conn1 = createNodeSqliteDriver(uri);
  const conn2 = createNodeSqliteDriver(uri);
  t.after(() => {
    conn1.close();
    conn2.close();
  });

  initMemoryCoreSchema(conn1);
  seedCoreSource(conn1, "mail", "tenant:acme");
  assert.equal(prepareShortFts(conn1, { namespace: "loomer" }), true);

  // External connection commits a new row, advancing PRAGMA main.data_version for conn1.
  insertOriginal(conn2, {
    id: "ext_1",
    sourceId: "mail",
    domain: "tenant:acme",
    title: "外部写入",
    actorName: "周明",
    rawText: "请周明核查跨连接同步",
  });

  // Conn1 prepares inside a nested transaction and then rolls it back.
  conn1.exec("BEGIN IMMEDIATE");
  assert.equal(prepareShortFts(conn1, { namespace: "loomer" }), true);
  conn1.exec("ROLLBACK");

  // Next nested transaction MUST detect rolled-back temp.lite_bi_meta and rebuild cleanly!
  conn1.exec("BEGIN IMMEDIATE");
  assert.deepEqual(queryShortOriginalIds(conn1, "周明"), ["ext_1"]);
  conn1.exec("COMMIT");

  // Switching namespace/UDF name must drop and recreate all 6 TEMP TRIGGERs with the new UDF name.
  assert.equal(prepareShortFts(conn1, { namespace: "veloom" }), true);
  const triggers = conn1
    .prepare("SELECT name, sql FROM sqlite_temp_master WHERE type='trigger' ORDER BY name")
    .all<{ name: string; sql: string }>();
  assert.equal(triggers.length, 6);
  const udfTriggers = triggers.filter((tr) => tr.name.endsWith("_ai") || tr.name.endsWith("_au"));
  assert.equal(udfTriggers.length, 4);
  for (const tr of udfTriggers) {
    assert.ok(tr.sql.includes("veloom_short_tokens("), `Expected veloom_short_tokens in ${tr.name}`);
    assert.ok(!tr.sql.includes("loomer_short_tokens("), `Stale loomer_short_tokens in ${tr.name}`);
  }
  insertOriginal(conn1, {
    id: "after_rename",
    sourceId: "mail",
    domain: "tenant:acme",
    title: "切换后",
    actorName: "陈晨",
    rawText: "请陈晨确认新触发器生效",
  });
  assert.deepEqual(queryShortOriginalIds(conn1, "陈晨"), ["after_rename"]);
});
