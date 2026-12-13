import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DisclosureNotice } from "../packages/ui/src/components/CoreRedaction.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLoomDocRewritePrompts,
  locateLoomSelectionSlice,
  LoomKernel,
  parseLoomDocRewriteResponse,
} from "../packages/context-loom/src/Index.js";

const REPO_ROOT = process.cwd();

function readSrc(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

test("L4 UI and loom2 IPC contain zero hardcoded vendor names", () => {
  const files = [
    "packages/ui/src/components/TodoReviewHubView.tsx",
    "packages/ui/src/components/LoomSidebarV2.tsx",
    "packages/ui/src/components/LoomDocCatalogList.tsx",
    "packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx",
    "packages/ui/src/components/LoomWorkbenchV2View.tsx",
    "packages/ui/src/components/LoomStarMapCanvas.tsx",
    "apps/desktop/src/CoreLoomIpc.ts",
    "packages/ui/src/components/LoomConfigModal.tsx",
    "packages/ui/src/components/CoreProposalCard.tsx",
  ];
  const forbidden = /\b(dingtalk|feishu|slack|wecom|dws)\b|钉钉|飞书|企微/i;

  for (const rel of files) {
    const src = readSrc(rel);
    const match = src.match(forbidden);
    assert.equal(match, null, `${rel} must not hardcode vendor "${match?.[0]}"`);
  }
});

test("L4 UI exposes zero CoALA academic jargon to human users", () => {
  const files = [
    "packages/ui/src/components/TodoReviewHubView.tsx",
    "packages/ui/src/components/LoomSidebarV2.tsx",
    "packages/ui/src/components/LoomDocCatalogList.tsx",
    "packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx",
    "packages/ui/src/components/LoomWorkbenchV2View.tsx",
    "packages/ui/src/components/LoomStarMapCanvas.tsx",
  ];
  const academic = /\b(CoALA|Working Memory|Episodic|Procedural|Semantic Memory)\b/i;

  for (const rel of files) {
    const src = readSrc(rel);
    const match = src.match(academic);
    assert.equal(match, null, `${rel} must not expose academic jargon "${match?.[0]}"`);
  }
});

test("App shell wires unified single sidebar with Todo badge, manual todos, evidence and review-only previews with no legacy cycles", () => {
  const appSrc = readSrc("packages/ui/src/App.tsx");
  const unifiedSrc = readSrc("packages/ui/src/components/UnifiedSidebar.tsx");
  assert.match(appSrc, /type NavTab = "chat" \| "todo" \| "space" \| "loom" \| "schedules" \| "plugins";/);
  assert.doesNotMatch(appSrc, /className="vl-rail"/);
  assert.match(appSrc, /<AppUnifiedSidebar/);
  assert.match(unifiedSrc, /vl-sidebar-nav-badge/);
  assert.match(appSrc, /<TodoReviewHubView/);
  assert.match(appSrc, /<LoomWorkbenchV2View/);
  assert.match(appSrc, /onSelectCategory=\{/);
  assert.match(appSrc, /onSelectRoleFilter=\{/);

  const todoSrc = readSrc("packages/ui/src/components/TodoReviewHubView.tsx");
  assert.ok(todoSrc.includes('action?.origin === "user"'));
  for (const apiCall of ["snoozeAction","completeActionManually","deleteAction","reopenAction","onOpenLoomDoc"]) {
    assert.ok(todoSrc.includes(apiCall), apiCall);
  }
  assert.doesNotMatch(todoSrc, /authorizeAndDispatch|reconcileDispatch|getActiveUnknownAttempt|rejectActionAsWrong/);

  const page = readSrc("packages/ui/src/components/LoomWorkbenchV2View.tsx");
  const toolbar = readSrc("packages/ui/src/components/CoreToolbar.tsx");
  assert.ok(page.includes("<CoreToolbar") && page.includes("refresh={onRunFastCycle}") && toolbar.includes("onClick={props.refresh}"));
  const loomSrc = page + toolbar;
  const loomSideSrc = readSrc("packages/ui/src/components/LoomSidebarV2.tsx");
  const loomDetailSrc = readSrc("packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx");
  for (const roleLabel of ["人物与组织", "事项与项目", "领域与知识", "案例与复盘", "方法与套路"]) {
    assert.ok(loomSideSrc.includes(roleLabel), `LoomSidebarV2 must include 5-role label ${roleLabel}`);
  }
  const config = readSrc("packages/ui/src/components/LoomConfigModal.tsx");
  const proposal = readSrc("packages/ui/src/components/CoreProposalCard.tsx");
  const ipc = readSrc("apps/desktop/src/CoreLoomIpc.ts");
  const preload = readSrc("apps/desktop/src/Preload.ts");
  const star = readSrc("packages/ui/src/components/LoomStarMapCanvas.tsx");
  const sched = readSrc("packages/ui/src/components/ScheduleTaskEditor.tsx");
  assert.ok(loomSrc.includes("读取与处理范围") && loomSrc.includes("onProgress"));
  assert.ok(loomSrc.includes("onSearchQueryChange") && loomSrc.includes("更新脉络"));
  assert.ok(config.includes("core.configure") && config.includes("我的姓名") && config.includes("需要遵守的规则"));
  for (const token of ["core.history", "core.edit", "历史差异", "useDebouncedAutoSave", "事项正文", "事项标题"]) {
    assert.ok(loomDetailSrc.includes(token), token);
  }
  assert.match(proposal,/<DisclosureNotice body=.+risk=\{p.risk\}/);
  const alert=renderToStaticMarkup(createElement(DisclosureNotice,{body:"个人信息",risk:"含个人信息",recipient:"account@example.test"}));
  assert.match(alert,/请核对外发范围/);
  assert.match(alert,/account@example.test/);
  assert.match(alert,/role="alert"/);
  for (const token of ["core.decide", "core.checkPreview", "core.editPreview", "仅供审阅"]) {
    assert.ok(proposal.includes(token), token);
  }
  assert.ok(star.includes("core.inspect") && star.includes("doc.links") && star.includes("聚焦"));
  assert.match(ipc, /senderFrame === owner\.webContents\.mainFrame/);
  assert.doesNotMatch(ipc + preload, /authorizeAndDispatch|rewriteDoc|importLegacy|loom2:upsert|loom2:runCycle/);
  assert.match(sched, /loomWrites:\s*false/);
  assert.doesNotMatch(sched, /loomCycleMode|setLoomWrites/);
});

test("Star Map live projection dynamically classifies same doc anchors as Planet vs Comet with cross-galaxy links", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-m7-ui-starmap-")));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "proj-ui-star" });
  try {
    kernel.setSelfAnchor({
      ownerPrincipal: "owner@veloom.test",
      ownerName: "Owner",
      role: "PM",
      goal: "Ship M7 cleanly",
    });

    const ev1 = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1#m1",
      channelId: "chat:s1",
      isolationKey: "chat:s1",
      eventAt: "2026-12-01T10:00:00Z",
      excerpt: "Alpha launch deadline confirmed for Friday.",
    });
    const ev2 = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s2#m1",
      channelId: "chat:s2",
      isolationKey: "chat:s2",
      eventAt: "2026-12-01T11:00:00Z",
      excerpt: "Beta vendor quote needs approval.",
    });

    const docA = kernel.upsertDoc({
      title: "Alpha Release Plan",
      role: "matter",
      body: "## Launch Window\nAlpha ships Friday.\n\n## Budget Note\nContingency reserve untouched.",
      semanticSummary: "Alpha release timeline and budget.",
      eventAt: "2026-12-01T10:00:00Z",
      evidenceVersionIds: [ev1.record.versionId],
    });
    const docB = kernel.upsertDoc({
      title: "Beta Vendor Review",
      role: "matter",
      body: "## Vendor Quote\nBeta vendor requires sign-off before Wednesday.",
      semanticSummary: "Beta vendor review details.",
      eventAt: "2026-12-01T11:00:00Z",
      evidenceVersionIds: [ev2.record.versionId],
    });

    const anchorA1 = docA.doc.semantics.sectionAnchors[0];
    const anchorA2 = docA.doc.semantics.sectionAnchors[1];
    const anchorB1 = docB.doc.semantics.sectionAnchors[0];
    assert.ok(anchorA1 && anchorA2 && anchorB1);

    const infA = kernel.upsertInference({
      kind: "conclusion",
      title: "Alpha ready for Friday",
      summary: "Confirmed Friday ship date.",
      eventAt: "2026-12-01T10:05:00Z",
      confidence: 0.9,
      anchorRefs: [{ docId: docA.doc.index.docId, anchorId: anchorA1.anchorId }],
      evidenceVersionIds: [ev1.record.versionId],
    });
    const infB = kernel.upsertInference({
      kind: "risk",
      title: "Beta vendor awaiting sign-off",
      summary: "Needs owner confirmation.",
      eventAt: "2026-12-01T11:05:00Z",
      confidence: 0.85,
      anchorRefs: [{ docId: docB.doc.index.docId, anchorId: anchorB1.anchorId }],
      evidenceVersionIds: [ev2.record.versionId],
    });

    const actA = kernel.submitAction({
      actionKind: "draft",
      title: "Send Alpha Friday Launch Note",
      ownerPrincipal: "owner@veloom.test",
      reasoningView: {
        origin: "Alpha deadline locked",
        goal: "Notify team",
        considerations: "Matches confirmed window",
        appliedRules: [],
        risks: [],
        simulationCheck: "Passed",
      },
      compiledAnchorIds: [anchorA1.anchorId],
      compiledInferenceIds: [infA.inference.id],
      evidenceVersionIds: [ev1.record.versionId],
      fingerprint: "fp-alpha-note",
      aiDraftText: "Alpha launches this Friday.",
    });

    const actB = kernel.submitAction({
      actionKind: "todo",
      title: "Review Beta Vendor Quote",
      ownerPrincipal: "owner@veloom.test",
      reasoningView: {
        origin: "Vendor quote received",
        goal: "Sign off by Wednesday",
        considerations: "Required before procurement",
        appliedRules: [],
        risks: [],
        simulationCheck: "Passed",
      },
      compiledAnchorIds: [anchorB1.anchorId],
      compiledInferenceIds: [infB.inference.id],
      evidenceVersionIds: [ev2.record.versionId],
      fingerprint: "fp-beta-quote",
    });

    // Focus on Action A: anchorA1 is Planet; anchorA2 (unused anywhere) AND anchorB1 (used by Action B!) are Comets!
    const focusA = kernel.projectStarMap({
      mode: "focus",
      focusedCoreId: actA.actionId,
      includeComets: true,
    });

    const nodeA1 = focusA.nodes.find((n) => n.entityId === anchorA1.anchorId);
    const nodeA2 = focusA.nodes.find((n) => n.entityId === anchorA2.anchorId);
    const nodeB1 = focusA.nodes.find((n) => n.entityId === anchorB1.anchorId);

    assert.equal(nodeA1?.effectiveTier, "planet");
    assert.equal(nodeA2?.effectiveTier, "comet");
    assert.deepEqual(nodeA2?.adoptedByCoreIds ?? [], []);
    assert.equal(nodeB1?.effectiveTier, "comet");
    assert.ok(
      nodeB1?.adoptedByCoreIds?.includes(actB.actionId),
      "Unadopted doc anchor in Focus A must expose cross-galaxy adoption by Core B"
    );
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LoomDocRewrite resolves exact, rendered-markdown-block, and full-doc slices and parses XML output", () => {
  const md = [
    "## 项目进展",
    "核心模块 **Alpha** 预计在周五完成联调。",
    "",
    "## 风险与阻塞",
    "- 供应商报价尚未盖章确认。",
    "- 联调环境需要额外扩容。",
  ].join("\n");

  const exact = locateLoomSelectionSlice(md, "selection", "联调环境需要额外扩容。");
  assert.equal(exact.matchedScope, "exact");
  assert.equal(exact.originalText, "联调环境需要额外扩容。");

  // Selection copied from rendered preview (missing ** markdown markers) maps to its unique Markdown block
  const block = locateLoomSelectionSlice(md, "selection", "核心模块 Alpha 预计在周五完成联调");
  assert.equal(block.matchedScope, "block");
  assert.ok(block.originalText.includes("**Alpha**"));

  const full = locateLoomSelectionSlice(md, "full");
  assert.equal(full.matchedScope, "full");
  assert.equal(full.originalText, md);

  const built = buildLoomDocRewritePrompts({
    title: "Alpha 发布计划",
    role: "matter",
    mode: "full",
    currentContent: md,
    instruction: "按优先级重新排序风险项",
  });
  assert.match(built.userPrompt, /按优先级重新排序风险项/);
  assert.match(built.systemPrompt, /<replacement>/);

  const parsed = parseLoomDocRewriteResponse(
    `<rationale>合并重复条目并明确负责人</rationale>\n<replacement>\n\`\`\`markdown\n## 项目进展\n已完成核心联调。\n\`\`\`\n</replacement>`
  );
  assert.equal(parsed.rationale, "合并重复条目并明确负责人");
  assert.equal(parsed.replacement, "## 项目进展\n已完成核心联调。");
});
