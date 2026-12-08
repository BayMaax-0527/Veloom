import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildLoomDocRewritePrompts, listOptedInWorkspaceSources, LoomKernel, runCoalaFastCycle, upsertExternalSource } from "../packages/context-loom/src/Index.js";
import type { LoomPhase } from "../packages/shared/src/LoomTypes.js";
import { applyTextReplacement } from "../packages/shared/src/TextDrafts.js";
import { makeLoomRevisionTarget } from "../packages/ui/src/components/markdown/LoomRevisionTarget.js";

const eventAt = "2026-10-01T01:00:00Z";

test("action isolation follows inference and section evidence; duplicate actions and dismissal receipts stay in their domain", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-action-scope-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "default" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  kernel.setSelfAnchor({ ownerName: "本人", ownerPrincipal: "owner" });
  const ev = (domainScope: "work" | "personal") => kernel.recordEvidence({
    sourceKind: "workspace_file", sourceLocator: domainScope, channelId: domainScope, isolationKey: domainScope,
    eventAt, excerpt: domainScope, metadata: { domainScope },
  }).record.versionId;
  const work = ev("work"), personal = ev("personal");
  const note = kernel.upsertDoc({ title: "个人备忘", role: "matter", body: "## 家庭\n私人记录",
    semanticSummary: "个人记录", eventAt, evidenceVersionIds: [personal] }).doc;
  const privateRef = { docId: note.index.docId, anchorId: note.semantics.sectionAnchors[0].anchorId };
  const infer = kernel.upsertInference({ title: "简记", summary: "包含关联段落", kind: "conclusion", confidence: 0.9,
    eventAt, evidenceVersionIds: [work], anchorRefs: [privateRef] }).inference;
  const direct = kernel.upsertInference({ title: "私事", summary: "私人证据", kind: "conclusion", confidence: 0.9,
    eventAt, evidenceVersionIds: [personal], anchorRefs: [] }).inference;
  const draft = { actionKind: "draft" as const, domainScope: "work" as const, title: "工作", ownerPrincipal: "owner",
    reasoningView: { origin: "源", goal: "推进", considerations: "核查", appliedRules: [], risks: [], simulationCheck: "" },
    compiledAnchorIds: [], compiledInferenceIds: [], evidenceVersionIds: [work], fingerprint: "同一标记", aiDraftText: "送审" };
  const privateCard = kernel.submitAction({ ...draft, title: "个人", domainScope: "personal", evidenceVersionIds: [personal] });
  const workCard = kernel.submitAction(draft);
  assert.notEqual(workCard.actionId, privateCard.actionId);
  assert.equal(kernel.submitAction(draft).actionId, workCard.actionId);
  for (const reference of [{ compiledInferenceIds: [infer.id] }, { compiledInferenceIds: [direct.id] }, { compiledAnchorIds: [privateRef.anchorId] }]) {
    assert.throws(() => kernel.submitAction({ ...draft, ...reference }), /工作\/个人隔离/);
  }
  kernel.dismissAction({ actionId: privateCard.actionId });
  assert.equal(kernel.submitAction(draft).actionId, workCard.actionId);
  assert.throws(() => kernel.submitAction({ ...draft, domainScope: "personal", evidenceVersionIds: [personal] }), /永不复扰/);
  // Cross-domain style rules (compiledRuleIds) must not poison drafts, and manual domain overrides must not break dedup.
  const styleRule = kernel.setHumanRule({
    strength: "hard",
    statement: "保持回复简洁",
    audience: "all",
    channel: "all",
    docKind: "all",
    sourceDocId: note.index.docId,
    sourceAnchorId: privateRef.anchorId,
  });
  const styledCard = kernel.submitAction({
    ...draft,
    fingerprint: "带全局规则的草稿",
    compiledRuleIds: [styleRule.ruleId],
  });
  assert.equal(styledCard.domainScope, "work");
  kernel.updateActionDomain(styledCard.actionId, "personal");
  assert.equal(
    kernel.submitAction({ ...draft, domainScope: "personal", fingerprint: "带全局规则的草稿", evidenceVersionIds: [personal] }).actionId,
    styledCard.actionId
  );
});

test("post-chat respects opt-in, and manual scanning shares the same file receipt", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-chat-files-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "default" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const projects = ["on", "off"].map((id) => ({ id, name: id, path: join(root, id) }));
  for (const project of projects) {
    mkdirSync(project.path);
    writeFileSync(join(project.path, "相同.md"), project.name);
    upsertExternalSource(kernel, { sourceId: "workspace:" + project.id, pluginId: project.path, displayName: project.name,
      sourceType: "workspace", enabled: project.id === "on", domainScope: "personal", allowedReadTools: [],
      scopeInstruction: "只看已记录内容", enhancedCollectorId: null });
  }
  const runner = async () => ({ summaryText: "", toolCallsExecuted: 0 });
  for (const project of projects) {
    const report = await runCoalaFastCycle({ kernel, projectRoot: project.path, onlyWorkspaceRelativePaths: ["相同.md"],
      workspaceSources: listOptedInWorkspaceSources(kernel, [project]), triggerSource: "post_chat", runner });
    const files = kernel.readEvidence(report.recordedEvidenceIds);
    if (project.id === "off") assert.deepEqual(files, []);
    else {
      assert.equal(files.length, 1);
      assert.deepEqual([files[0].sourceLocator, files[0].metadata.workspaceProjectId, files[0].metadata.domainScope],
        ["workspace:on/相同.md", "on", "personal"]);
      assert.match(files[0].excerpt, /只看已记录内容/);
    }
  }
  const manual = await runCoalaFastCycle({ kernel, workspaceSources: listOptedInWorkspaceSources(kernel, projects), triggerSource: "scheduled_fast", runner });
  assert.equal(manual.skippedZeroToken, true);
  assert.equal(manual.stage1DistillRuns, 0);
});

test("an image load failure leaves its stored fast-cycle unit pending for retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-image-retry-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "default" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const phases: LoomPhase[] = [];
  const run = { kernel, triggerSource: "scheduled_fast" as const, runner: async (req: { phase: LoomPhase }) => {
    phases.push(req.phase); return { summaryText: "", toolCallsExecuted: 0 };
  } };
  const item = { sourceKey: "capture/a", sourceKind: "workspace_file" as const, sourceLocator: "capture", channelId: "capture",
    isolationKey: "capture", eventAt, excerpt: "带图片的速记" };
  await assert.rejects(runCoalaFastCycle({ ...run, externalPluginItems: [item], loadEvidenceImages: async () => { throw new Error("临时不可读"); } }), /临时不可读/);
  assert.equal(phases.length, 0);
  const retried = await runCoalaFastCycle({ ...run, loadEvidenceImages: async () => [{ mimeType: "image/png", dataBase64: "AA==" }] });
  assert.equal(retried.stage1DistillRuns, 1);
  assert.ok(phases.includes("reason"));
});

test("the second repeated selection rewrites exactly its own characters and ambiguous or stale selections are rejected", () => {
  const body = "## 第一段\n周五交付\n\n## 第二段\n周五交付\n\n## 保留末段\n不可误改的结尾";
  const selectedText = "周五交付", selectionStart = body.lastIndexOf(selectedText);
  const req = { title: "样例", role: "matter" as const, mode: "selection" as const, currentContent: body, selectedText };
  assert.throws(() => buildLoomDocRewritePrompts(req), /出现了多次/);
  assert.throws(() => buildLoomDocRewritePrompts({ ...req, selectionStart: selectionStart - 1 }), /内容已变化/);
  const { slice } = buildLoomDocRewritePrompts({ ...req, selectionStart });
  assert.deepEqual(slice, { matchedScope: "exact", originalText: selectedText });
  const target = makeLoomRevisionTarget(body, slice.originalText, "周六交付", selectionStart);
  assert.equal(applyTextReplacement(body, target.originalText, target.replacement), body.slice(0, selectionStart) + "周六交付" + body.slice(selectionStart + selectedText.length));
  assert.throws(() => buildLoomDocRewritePrompts({ ...req, selectedText: "已经删除的字句" }), /无法唯一定位/);
});
