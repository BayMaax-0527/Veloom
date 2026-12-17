import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { CoreDatabase, databasePath } from "../packages/context-loom/src/core/Database.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { isolatedRoot, noon, workspace, owner, original, page } from "./fixtures/CoreSamples.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";

function seedLegacyDb(dataRoot: string, projectId: string, label: string): string {
  const dir = join(dataRoot, "looms", projectId);
  mkdirSync(join(dir, "docs"), { recursive: true });
  const dbPath = join(dir, "loom.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS legacy_docs (id TEXT PRIMARY KEY, label TEXT);");
    db.prepare("INSERT OR REPLACE INTO legacy_docs VALUES (?, ?)").run("shared-id", label);
  } finally {
    db.close();
  }
  writeFileSync(join(dir, "docs", "shared-slug.md"), `## 细节\n${label}的记录\n`, "utf8");
  return dbPath;
}

test("old global and project evidence, approved attempts, journals and documents never enter the new store", (t) => {
  const root = isolatedRoot(t);
  const app = new VeloomDatabase(join(root, "app.sqlite"));
  t.after(() => app.close());
  const sheets = ["项目甲", "项目乙"].map((label) => {
    const project = app.upsertProject(label, join(root, label));
    const dbPath = seedLegacyDb(root, project.id, label);
    return { project, dbPath, originalDb: readFileSync(dbPath) };
  });
  const globalLegacyPath = seedLegacyDb(root, GLOBAL_LOOM_ID, "全局");
  const globalLegacyBytes = readFileSync(globalLegacyPath);
  for (let n = 0; n < 2; n++) {
    const core = new CoreDatabase(root);
    try {
      assert.equal(core.auth.selection.name, "");
      for (const table of ["runs", "receipts", "coverage", "originals", "revisions", "matters", "personal"]) {
        assert.equal(core.sql.prepare("SELECT count(*) AS n FROM " + table).get()?.n, 0);
      }
      assert.deepEqual(readFileSync(globalLegacyPath), globalLegacyBytes);
      for (const { project, dbPath, originalDb } of sheets) {
        assert.deepEqual(readFileSync(dbPath), originalDb);
        assert.equal(app.getProject(project.id)?.name, project.name);
      }
    } finally {
      core.close();
    }
  }
});
test("interrupted bootstrap, corruption, wrong format, or missing database cannot be replaced by an empty store", (t) => {
  const root = isolatedRoot(t);
  for (const scenario of ["interrupted", "corrupt", "future", "missing", "damaged"]) {
    const dir = join(root, scenario);
    const path = databasePath(dir);
    if (scenario === "interrupted") mkdirSync(join(dir, ".loom-init-abandoned"), { recursive: true });
    if (scenario === "missing") {
      mkdirSync(join(dir, "loom-core"), { recursive: true });
      assert.throws(() => new CoreDatabase(dir));
      assert.ok(!existsSync(path));
      // When loom-core/ contains ONLY loom-lite.sqlite (Lite initialized first), seeding state.sqlite is allowed.
      const liteOnlyDir = join(root, "lite-first");
      mkdirSync(join(liteOnlyDir, "loom-core"), { recursive: true });
      writeFileSync(join(liteOnlyDir, "loom-core", "loom-lite.sqlite"), "lite-placeholder");
      const seeded = new CoreDatabase(liteOnlyDir);
      seeded.close();
      assert.ok(existsSync(databasePath(liteOnlyDir)));
      continue;
    }
    const db = new CoreDatabase(dir);
    db.set("test", "保留");
    assert.throws(() => new CoreDatabase(dir), /locked/);
    db.close();
    if (scenario === "interrupted") {
      const next = new CoreDatabase(dir);
      assert.equal(next.meta("test"), "保留");
      next.close();
      continue;
    }
    if (scenario === "corrupt") writeFileSync(path, "broken");
    else {
      const raw = new DatabaseSync(path);
      raw.exec(scenario === "damaged" ? "DROP TABLE receipts" : "PRAGMA user_version=123");
      raw.close();
    }
    const bytes = readFileSync(path);
    assert.throws(() => new CoreDatabase(dir));
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("only host reads advance receipt progress, no future version, transactional page rollback and late cancellation", (t) => {
  const root = isolatedRoot(t);
  const clock = () => Date.parse(noon);
  const db = new CoreDatabase(root);
  const journal = new Journal(db, clock);
  journal.configure({ selection: owner, revision: 0, bindings: [workspace], engine: "e" }, 0);
  const grant = journal.start("ordinary", 1);
  const seen = new Set<string>();
  const accept = (items: ReturnType<typeof original>[]) =>
    journal.receive(grant, page(workspace, items), seen, "");
  assert.equal(journal.coverage()[0].status, "pending");
  assert.throws(() => accept([original("绝不能看到", "tomorrow", { when: "2026-12-09T00:00:00Z" })]), /时点/);
  assert.throws(
    () => journal.receive(grant, page({ ...workspace, fingerprint: "spoof" }, []), seen, ""),
    /授权/
  );
  assert.throws(() => journal.advance(grant, "S3"), /跳过/);
  db.sql.exec(
    "CREATE TEMP TRIGGER fault BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'receipt fault'); END"
  );
  assert.throws(() => accept([original("now")]), /receipt fault/);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM originals").get()!.n, 0);
  assert.equal(seen.size, 0);
  db.sql.exec("DROP TRIGGER fault");
  accept([original("now")]);
  assert.equal(journal.coverage()[0].received, 1);
  assert.equal(journal.coverage()[0].processed, 0);
  journal.cancel();
  assert.throws(() => accept([]), /取消/);
  const another = journal.start("ordinary", 1);
  assert.equal(journal.coverage()[0].blocks, 0);
  const hints = journal.index(another, workspace.source);
  assert.equal(hints.length, 1);
  journal.receive(another, page(workspace, [], noon, { unchanged: [hints[0].id] }), new Set(), "");
  journal.advance(another, "S1");
  assert.throws(() => journal.receive(another, page(workspace, []), new Set(), ""), /阶段/);
  db.close();
  const recovered = new CoreDatabase(root);
  try {
    const second = new Journal(recovered, clock);
    assert.equal(second.latest()?.status, "interrupted");
    assert.equal(second.coverage()[0].blocks, 1);
    assert.throws(() => second.assert(another), /失效/);
    assert.throws(() => second.start("ordinary", 1, "2026-12-07T00:00:00Z"), /逆序/);
  } finally {
    recovered.close();
  }
});
