import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { CoreDatabase, databasePath } from "../packages/context-loom/src/core/Database.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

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
      const metaIds = core.sql
        .prepare("SELECT id FROM meta ORDER BY id")
        .all()
        .map((row) => String(row.id));
      assert.deepEqual(metaIds, ["auth", "format", "instance", "schema"]);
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
      raw.exec(
        scenario === "damaged"
          ? "DROP TABLE meta"
          : "UPDATE meta SET value='\"veloom.matter-store.999\"' WHERE id='format'"
      );
      raw.close();
    }
    const bytes = readFileSync(path);
    assert.throws(() => new CoreDatabase(dir));
    assert.deepEqual(readFileSync(path), bytes);
  }
});
