import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { computeApprovalHash, sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";
import { syncFtsRow } from "./KernelContext.js";
import { computeBodyHash } from "./MarkdownSections.js";
import type { LegacyMigrationReport } from "./MigrateLegacy.js";
import { ProjectImportReferences, type ImportRow } from "./ProjectImportReferences.js";
import { LOOM_SCHEMA_VERSION, runImmediateTx } from "./Schema.js";

const tables = [
  "loom_self_anchor", "loom_external_sources", "loom_evidence", "loom_doc_index", "loom_doc_semantics",
  "loom_doc_links", "loom_inferences", "loom_inference_edges", "loom_user_rules", "loom_actions", "loom_feedback_ledger",
  "loom_dispatch_audit", "loom_clusters", "loom_sticky_dismissals", "loom_ingest_cursors", "loom_chat_revisions",
  "loom_fast_cycles", "loom_fast_units", "loom_fast_writes",
];

function importProject(source: DatabaseSync, dir: string, kernel: LoomKernel, createdFiles: string[]): LegacyMigrationReport {
  const { db, projectId, paths } = kernel;
  const report: LegacyMigrationReport = { migratedCount: 0, skippedCount: 0, migratedSelfAnchor: false, warnings: [] };
  const meta = source.prepare("SELECT project_id, schema_version FROM loom_meta").all();
  if (meta.length !== 1 || Number(meta[0].schema_version) > LOOM_SCHEMA_VERSION) {
    throw new Error("旧项目脉络的数据库版本或项目标识无法识别。");
  }
  const sourceId = String(meta[0].project_id);
  if (sourceId === projectId) throw new Error("请选择需要合并的旧项目脉络目录。");
  if (db.prepare("SELECT 1 FROM loom_project_imports WHERE project_id=? AND source_project_id=?").get(projectId, sourceId)) {
    report.skippedCount = Number(source.prepare("SELECT COUNT(*) AS n FROM loom_doc_index WHERE project_id=?").get(sourceId)?.n);
    return report;
  }

  const available = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
  const data = new Map(tables.map((table) => [table, available.has(table)
    ? source.prepare(`SELECT * FROM ${table} WHERE project_id=?`).all(sourceId) as ImportRow[] : []]));
  const rows = (table: string) => data.get(table)!;
  const refs = new ProjectImportReferences(sourceId, projectId, db, rows);
  const sourceKey = (key: string) => key.startsWith("workspace_file:") && !key.startsWith(`workspace_file:${sourceId}:`)
    ? `workspace_file:${sourceId}:${key.slice("workspace_file:".length)}` : key;

  // An identical remote/chat receipt can be shared. Workspace files in two old projects keep separate provenance.
  const sharedEvidence = new Set<string>();
  for (const evidence of rows("loom_evidence")) {
    const existing = db.prepare("SELECT * FROM loom_evidence WHERE project_id=? AND mirror_fingerprint=?")
      .get(projectId, evidence.mirror_fingerprint);
    if (!existing) continue;
    if (["chat_window", "external_plugin"].includes(String(evidence.source_kind)) &&
        ["source_kind","source_locator","channel_id","event_at","content_hash","metadata_json"].every((k) => existing[k] === evidence[k])) {
      sharedEvidence.add(String(evidence.version_id));
      refs.alias("evidence", String(evidence.version_id), String(existing.version_id));
    } else {
      evidence.mirror_fingerprint = sha256Hex(JSON.stringify([sourceId, evidence.version_id, evidence.mirror_fingerprint]));
    }
  }
  const pendingCycle = db.prepare("SELECT cycle_id FROM loom_fast_cycles WHERE project_id=? AND status='pending'").get(projectId);
  const pending = rows("loom_fast_cycles").find((cycle) => cycle.status === "pending");
  if (pending && pendingCycle) refs.alias("cycle", String(pending.cycle_id), String(pendingCycle.cycle_id));

  const docSlugs = new Map<string, string>();
  const usedSlugs = new Set(db.prepare("SELECT slug FROM loom_doc_index WHERE project_id=?").all(projectId).map((r) => String(r.slug)));
  for (const doc of rows("loom_doc_index")) {
    const oldSlug = String(doc.slug);
    if (!oldSlug || oldSlug !== basename(oldSlug) || oldSlug.includes("\\")) throw new Error("旧项目文档路径无效。");
    const file = join(dir, "docs", oldSlug + ".md");
    if (!lstatSync(file).isFile() || realpathSync(file) !== join(realpathSync(dir), "docs", oldSlug + ".md")) {
      throw new Error(`无法读取原始文档 ${oldSlug}.md`);
    }
    const body = readFileSync(file, "utf8");
    if (computeBodyHash(body) !== doc.body_hash) throw new Error(`原始文档 ${oldSlug}.md 与数据库校验值不一致。`);
    let slug = oldSlug;
    for (let n = 2; ; n++) {
      const dest = join(paths.docsDir, slug + ".md");
      if (!usedSlugs.has(slug)) {
        if (!existsSync(dest)) {
          writeFileSync(dest, body, { flag: "wx", mode: 0o600 });
          createdFiles.push(dest);
          break;
        }
        // An interruption after writing the file but before SQLite COMMIT can leave this exact body.
        if (lstatSync(dest).isFile() && readFileSync(dest, "utf8") === body) break;
      }
      slug = `${oldSlug}-${refs.suffix}${n === 2 ? "" : "-" + n}`;
    }
    usedSlugs.add(slug);
    docSlugs.set(oldSlug, slug);
  }

  for (const table of tables) {
    const knownCols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
    const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
    for (const old of rows(table)) {
      const row = refs.row(table, old, projectId);
      if (table === "loom_self_anchor") {
        if (kernel.getSelfAnchor()) {
          const current = db.prepare("SELECT * FROM loom_self_anchor WHERE project_id=?").get(projectId)!;
          if (["owner_principal","owner_name","owner_aliases_json","role","goal","bias"].some((key) => current[key] !== old[key])) {
            report.warnings.push(`项目 ${sourceId} 的旧身份已保存在原库，沿用已有全局身份。`);
          }
          continue;
        }
        report.migratedSelfAnchor = true;
      }
      if (table === "loom_external_sources" && db.prepare("SELECT 1 FROM loom_external_sources WHERE project_id=? AND source_id=?").get(projectId, row.source_id)) {
        report.warnings.push(`来源 ${row.display_name} 已配置，沿用全局配置。原配置仍在旧项目。`);
        continue;
      }
      if (table === "loom_evidence" && sharedEvidence.has(String(old.version_id))) continue;
      if (table === "loom_doc_index") row.slug = docSlugs.get(String(old.slug))!;
      if (table === "loom_actions") {
        if (row.origin == null && String(row.fingerprint).startsWith("manual:")) row.origin = "user";
        if (row.action_id !== old.action_id && row.approval_hash && row.action_kind === "draft") {
          row.approval_hash = computeApprovalHash({ actionId: String(row.action_id), actionKind: "draft",
            draftText: row.draft_text == null ? null : String(row.draft_text), dispatchPreview: JSON.parse(String(row.dispatch_preview_json ?? "null")) });
        }
      }
      if (table === "loom_sticky_dismissals") {
        if (row.domain_scope == null) {
          const action = rows("loom_actions").find((a) => a.fingerprint === row.fingerprint && ["dismissed","deleted"].includes(String(a.status)));
          row.domain_scope = row.reason_kind === "deleted_doc" ? "" : action?.domain_scope ?? "work";
        }
      }
      if (table === "loom_ingest_cursors" || table === "loom_fast_units") row.source_key = sourceKey(String(old.source_key));
      if (table === "loom_fast_cycles" && old === pending && pendingCycle) {
        const target = db.prepare("SELECT stale_docs_json FROM loom_fast_cycles WHERE project_id=? AND cycle_id=?").get(projectId, row.cycle_id)!;
        const staleDocs = new Set([...JSON.parse(String(target.stale_docs_json)), ...JSON.parse(String(row.stale_docs_json))]);
        db.prepare("UPDATE loom_fast_cycles SET stale_docs_json=? WHERE project_id=? AND cycle_id=?")
          .run(JSON.stringify([...staleDocs]), projectId, row.cycle_id);
        continue;
      }
      // These keys are idempotency receipts. Keep the receiver's existing record on a duplicate.
      const receipts = ["loom_sticky_dismissals","loom_ingest_cursors","loom_chat_revisions","loom_fast_units","loom_fast_writes"].includes(table);
      const columns = Object.keys(row).filter((col) => knownCols.has(col));
      const key = columns.join(",");
      let stmt = statements.get(key);
      if (!stmt) {
        stmt = db.prepare(`INSERT INTO ${table} (${key}) VALUES (${columns.map(() => "?").join(",")})${receipts ? " ON CONFLICT DO NOTHING" : ""}`);
        statements.set(key, stmt);
      }
      stmt.run(...columns.map((col) => row[col]));
    }
  }
  for (const original of rows("loom_doc_index")) {
    const docId = refs.get("doc", String(original.doc_id));
    const doc = kernel.readDoc(docId, "full");
    if (!doc || computeBodyHash(doc.body) !== original.body_hash) throw new Error(`迁移后文档校验失败：${original.title}`);
    syncFtsRow(kernel, docId, doc.index.title, doc.index.tags, doc.index.entityKeys, doc.index.keywordsText, doc.semantics.semanticSummary);
    report.migratedCount++;
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("迁移后脉络数据的关联校验失败。");
  db.prepare("INSERT INTO loom_project_imports (project_id, source_project_id) VALUES (?, ?)").run(projectId, sourceId);
  return report;
}

export function migrateProjectLoom(dir: string, kernel: LoomKernel): LegacyMigrationReport {
  const path = join(dir, "loom.sqlite");
  if (realpathSync(path) === realpathSync(kernel.paths.dbPath)) throw new Error("当前全局脉络已经打开，请选择旧项目目录。");
  const source = new DatabaseSync(path, { readOnly: true });
  const files: string[] = [];
  try {
    source.exec("BEGIN");
    return runImmediateTx(kernel.db, () => {
      try {
        return importProject(source, dir, kernel, files);
      } catch (error) {
        // The receiver's write lock still protects files deployed by this transaction.
        for (const file of files) rmSync(file, { force: true });
        throw error;
      }
    });
  } finally {
    source.close();
  }
}
