import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { recoverLoomAtStartup } from "../apps/desktop/src/LoomStartup.js";
import { LoomKernel, migrateLegacyLoomDir } from "../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";

const eventAt = "2026-11-01T12:00:00Z";
const reasoningView = { origin: "记录", goal: "核对", considerations: "关联", appliedRules: [], risks: [], simulationCheck: "通过" };

function seed(kernel: LoomKernel, label: string) {
  kernel.setSelfAnchor({ ownerPrincipal: "owner", ownerName: label });
  const evidence = kernel.recordEvidence({ sourceKind: "workspace_file", sourceLocator: "workspace:同名.md",
    channelId: "local", isolationKey: "project-file", eventAt, excerpt: "两个工作区中相同的原文" }).record;
  // Reproduce independently allocated IDs, using the same string for different entity kinds as well.
  kernel.db.prepare("UPDATE loom_evidence SET version_id='shared-evidence' WHERE project_id=? AND version_id=?")
    .run(kernel.projectId, evidence.versionId);
  const evidenceVersionIds = ["shared-evidence"];
  const doc = kernel.upsertDoc({ docId: "shared-id", slug: "shared-slug", title: label, role: "matter",
    body: `## 细节\n${label}的记录`, semanticSummary: label, eventAt, evidenceVersionIds }).doc;
  const anchor = doc.semantics.sectionAnchors[0];
  const rule = kernel.setHumanRule({ ruleId: "shared-rule", audience: "all", channel: "all", docKind: "all",
    strength: "hard", statement: label + "规则", sourceDocId: doc.index.docId, sourceAnchorId: anchor.anchorId, enabled: true });
  const inference = { kind: "conclusion" as const, title: label, summary: label, eventAt, confidence: 0.8,
    evidenceVersionIds, anchorRefs: [{ docId: doc.index.docId, anchorId: anchor.anchorId }] };
  kernel.upsertInference({ ...inference, id: "shared-id" });
  kernel.upsertInference({ ...inference, id: "linked", edges: [{ targetId: "shared-id", edgeKind: "refines" }] });
  const action = kernel.submitAction({ actionKind: "draft", title: label, ownerPrincipal: "owner", fingerprint: label,
    compiledAnchorIds: [anchor.anchorId], compiledInferenceIds: ["shared-id"], compiledRuleIds: [rule.ruleId],
    evidenceVersionIds, reasoningView, aiDraftText: label });
  kernel.setIngestCursor("workspace_file:同名.md", label);
  return { slug: doc.index.slug, originalId: action.actionId };
}

test("global import preserves each project's documents, edges, rule and action lineage with colliding IDs and slugs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-project-merge-"));
  const app = new VeloomDatabase(join(root, "app.sqlite"));
  const sheets = ["项目甲", "项目乙"].map((label) => {
    const project = app.upsertProject(label, join(root, label));
    const local = new LoomKernel({ dataRoot: root, projectId: project.id });
    const assets = seed(local, label);
    const paths = local.paths;
    local.close();
    return { project, paths, ...assets, originalDb: readFileSync(paths.dbPath) };
  });
  const target = new LoomKernel({ dataRoot: root, projectId: GLOBAL_LOOM_ID });
  t.after(() => { target.close(); app.close(); rmSync(root, { recursive: true, force: true }); });
  seed(target, "全局");
  recoverLoomAtStartup(root, app);
  recoverLoomAtStartup(root, app);
  assert.equal(target.countDocs(), 3);
  assert.equal(target.getSelfAnchor()?.ownerName, "全局");
  assert.equal(target.readDoc("shared-id", "full")?.index.title, "全局");
  for (const { project, paths, originalId, originalDb } of sheets) {
    const action = target.getAction(originalId)!;
    assert.equal(action.title, project.name);
    const doc = target.readDoc(target.searchDocs({ query: project.name })[0].docId, "full")!;
    assert.match(doc.body, new RegExp(project.name + "的记录"));
    assert.notEqual(doc.index.slug, "shared-slug");
    const evidence = target.readEvidence(action.evidenceVersionIds)[0];
    assert.notEqual(evidence.versionId, "shared-evidence");
    assert.deepEqual(doc.index.evidenceIds, [evidence.versionId]);
    const anchor = doc.semantics.sectionAnchors[0];
    assert.equal(anchor.docId, doc.index.docId);
    assert.ok(anchor.anchorId.startsWith(doc.index.docId + "::"));
    assert.deepEqual(action.compiledAnchorIds, [anchor.anchorId]);
    assert.deepEqual(anchor.evidenceVersionIds, [evidence.versionId]);
    const inference = target.getInference(action.compiledInferenceIds[0])!;
    assert.deepEqual(inference.anchorRefs, [{ docId: doc.index.docId, anchorId: anchor.anchorId }]);
    assert.deepEqual(inference.evidenceVersionIds, [evidence.versionId]);
    assert.equal(target.listInferenceEdges().find((e) => e.targetId === inference.id)?.evidenceVersionIds[0], evidence.versionId);
    const rule = target.listRules().find((r) => r.ruleId === action.compiledRuleIds[0])!;
    assert.equal(rule.sourceDocId, doc.index.docId);
    assert.equal(rule.sourceAnchorId, anchor.anchorId);
    assert.equal(target.getIngestCursor("workspace_file:" + project.id + ":同名.md")?.cursorValue, project.name);
    const repeat = migrateLegacyLoomDir(paths.spaceDir, target);
    assert.deepEqual([repeat.migratedCount, repeat.skippedCount], [0, 1]);
    assert.deepEqual(readFileSync(paths.dbPath), originalDb);
  }
  assert.equal(target.db.prepare("PRAGMA foreign_key_check").get(), undefined);
});

test("missing or changed body rolls back the project and restoring the original permits an idempotent retry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-migration-retry-"));
  const local = new LoomKernel({ dataRoot: root, projectId: "saved" });
  seed(local, "原项目");
  local.upsertDoc({ slug: "later", title: "次篇", role: "matter", body: "## 保留\n全部内容", semanticSummary: "次篇", eventAt,
    evidenceVersionIds: ["shared-evidence"] });
  const dir = local.paths.spaceDir, missing = join(local.paths.docsDir, "later.md");
  local.close();
  const target = new LoomKernel({ dataRoot: root, projectId: GLOBAL_LOOM_ID });
  t.after(() => { target.close(); rmSync(root, { recursive: true, force: true }); });
  const original = readFileSync(missing);
  writeFileSync(missing, "损坏的试验数据");
  assert.throws(() => migrateLegacyLoomDir(dir, target), /校验值/);
  assert.equal(target.countDocs(), 0);
  assert.equal(target.getSelfAnchor(), null);
  assert.deepEqual(readdirSync(target.paths.docsDir), []);
  writeFileSync(missing, original);
  assert.equal(migrateLegacyLoomDir(dir, target).migratedCount, 2);
  assert.equal(migrateLegacyLoomDir(dir, target).skippedCount, 2);
  assert.equal(target.listActions().length, 1);
});

test("colliding action and attempt IDs keep local receipt references while preserving the original receipt payload", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-merge-receipt-"));
  const target = new LoomKernel({ dataRoot: root, projectId: GLOBAL_LOOM_ID });
  t.after(() => { target.close(); rmSync(root, { recursive: true, force: true }); });
  for (const label of ["第一份", "第二份"]) {
    const local = new LoomKernel({ dataRoot: root, projectId: label === "第一份" ? "one" : "two" });
    const { originalId } = seed(local, label);
    local.db.prepare("UPDATE loom_actions SET action_id='old-action' WHERE project_id=? AND action_id=?").run(local.projectId, originalId);
    const draft = local.saveDraftEdit({ actionId: "old-action", draftText: label });
    const attempt = local.issueDispatchAttempt({ actionId: "old-action", providedApprovalHash: draft.approvalHash! });
    local.db.prepare("UPDATE loom_dispatch_audit SET attempt_id='old-attempt' WHERE project_id=? AND attempt_id=?")
      .run(local.projectId, attempt.attemptId);
    const receipt = local.completeDispatchAttempt({ attemptId: "old-attempt", outcome: "dispatched", receiptId: "fixture",
      receiptPayload: { actionId: "old-action" } }).receiptEvidence!;
    const dir = local.paths.spaceDir;
    local.close();
    migrateLegacyLoomDir(dir, target);
    const imported = target.readEvidence([receipt.versionId])[0];
    const action = target.listActions().find((a) => a.title === label)!;
    assert.equal(imported.metadata.actionId, action.actionId);
    const importedAttempt = target.getDispatchAttempt(String(imported.metadata.attemptId))!;
    assert.equal(importedAttempt.actionId, action.actionId);
    assert.equal(imported.isolationKey, "receipt:" + importedAttempt.attemptId);
    assert.deepEqual(imported.metadata.receiptPayload, { actionId: "old-action" });
  }
});
