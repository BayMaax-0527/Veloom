import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LoomGuardrailError, LoomKernel } from "../packages/context-loom/src/index.js";

test("L2 kernel enforces project physical isolation, cross-channel mirror dedup, and doc delete cancellation cascade", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-kernel-reg-"));
  const kA = new LoomKernel({ dataRoot: root, projectId: "space-alpha" });
  const kB = new LoomKernel({ dataRoot: root, projectId: "space-beta" });
  t.after(() => {
    kA.close();
    kB.close();
    rmSync(root, { recursive: true, force: true });
  });

  kA.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "Owner", goal: "Ship", bias: "Safe" });
  kB.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "Owner", goal: "Other", bias: "Fast" });

  // Cross-channel mirror dedup inside space-alpha
  const first = kA.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "dingtalk:cid1#m1",
    channelId: "dingtalk",
    isolationKey: "iso-1",
    eventAt: "2026-12-03T09:00:00Z",
    actorPrincipal: "u_client",
    excerpt: "周五 18:00 前发验收包",
  });
  const mirror = kA.recordEvidence({
    sourceKind: "external_plugin",
    sourceLocator: "gmail:m2",
    channelId: "gmail",
    isolationKey: "iso-2",
    eventAt: "2026-12-03T09:00:30Z",
    actorPrincipal: "u_client",
    excerpt: "  周五 18:00 前发验收包 ",
  });
  assert.equal(first.deduplicated, false);
  assert.equal(mirror.deduplicated, true);
  assert.equal(mirror.record.versionId, first.record.versionId);

  // Space B cannot see space A docs or link cross-space edges
  const docA = kA.upsertDoc({
    title: "空间 A 专属主线",
    role: "matter",
    body: "# 空间 A 专属主线\n\n## 目标\n- 交付 A",
    semanticSummary: "空间 A 主线",
    eventAt: "2026-12-03T09:00:00Z",
    evidenceVersionIds: [first.record.versionId],
  });
  assert.equal(kB.searchDocs({ query: "空间 A" }).length, 0);

  const infA = kA.upsertInference({
    kind: "conclusion",
    title: "A 结论",
    summary: "仅属 A",
    eventAt: "2026-12-03T09:00:00Z",
    confidence: 0.9,
    anchorRefs: [{ docId: docA.doc.index.docId, anchorId: docA.doc.semantics.sectionAnchors[0]!.anchorId }],
    evidenceVersionIds: [first.record.versionId],
  });
  const evB = kB.recordEvidence({
    sourceKind: "chat_window",
    sourceLocator: "sB",
    channelId: "chat",
    isolationKey: "sB",
    eventAt: "2026-12-03T09:05:00Z",
    isOwnerAction: true,
    excerpt: "B 会话",
  });
  assert.throws(
    () =>
      kB.upsertInference({
        kind: "conclusion",
        title: "试图跨空间连边",
        summary: "应被复合外键和空间校验拒绝",
        eventAt: "2026-12-03T09:05:00Z",
        confidence: 0.8,
        anchorRefs: [],
        evidenceVersionIds: [evB.record.versionId],
        edges: [{ targetId: infA.inference.id, edgeKind: "depends_on" }],
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "CROSS_SPACE_OR_MISSING_TARGET"
  );

  // Deleting sole-supporting doc cancels pending dependent draft!
  const actA = kA.submitAction({
    actionKind: "draft",
    title: "依赖 A 文档的草稿",
    ownerPrincipal: "u_me",
    reasoningView: {
      origin: "o",
      goal: "g",
      considerations: "c",
      appliedRules: [],
      risks: [],
      simulationCheck: "ok",
    },
    compiledAnchorIds: [docA.doc.semantics.sectionAnchors[0]!.anchorId],
    compiledInferenceIds: [infA.inference.id],
    evidenceVersionIds: [first.record.versionId],
    fingerprint: "fp-del-doc-cascade",
    aiDraftText: "草稿",
  });
  const del = kA.deleteDoc(docA.doc.index.docId);
  assert.equal(del.deleted, true);
  assert.deepEqual(del.cancelledActionIds, [actA.actionId]);
  assert.equal(kA.getAction(actA.actionId)?.status, "cancelled_source_deleted");
  assert.equal(kA.getInference(infA.inference.id)?.lifecycle, "superseded");
});
