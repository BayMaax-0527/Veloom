import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DisclosureNotice } from "../packages/ui/src/components/CoreRedaction.js";
import assert from "node:assert/strict";
import { t } from "../packages/shared/src/I18n.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const REPO_ROOT = process.cwd();

function readSrc(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

test("L4 UI and loom2 IPC contain zero hardcoded vendor names", () => {
  const files = [
    "packages/ui/src/components/TodoReviewHubView.tsx",
    "packages/ui/src/components/LoomSidebarV2.tsx",
    "packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx",
    "packages/ui/src/components/LoomWorkbenchV2View.tsx",
    "packages/ui/src/components/LoomStarMapCanvas.tsx",
    "apps/desktop/src/CoreLoomIpc.ts",
    "packages/ui/src/components/LoomiScope.tsx",
    "packages/ui/src/components/LoomiScopeDetails.tsx",
    "packages/ui/src/components/CoreSettingsSources.tsx",
    "packages/ui/src/components/CoreSettingsModels.tsx",
    "packages/ui/src/components/LoomCoverageCard.tsx",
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

test("App shell has one agent entry, work filters, native previews and no legacy page routes", () => {
  const appSrc = readSrc("packages/ui/src/App.tsx");
  const unifiedSrc = readSrc("packages/ui/src/components/UnifiedSidebar.tsx");
  assert.match(appSrc, /type NavTab = "chat" \| "todo" \| "space" \| "loom" \| "schedules" \| "plugins";/);
  assert.doesNotMatch(appSrc, /className="vl-rail"/);
  assert.match(appSrc, /<AppUnifiedSidebar/);
  assert.match(unifiedSrc, /vl-sidebar-nav-badge/);
  assert.doesNotMatch(appSrc, /<TodoReviewHubView|<LoomWorkbenchV2View/);
  assert.match(appSrc, /<ProactiveAgentView/);
  assert.match(unifiedSrc, /onSelectNavTab\("loom"\)/);
  assert.doesNotMatch(unifiedSrc, /onSelectNavTab\("todo"\)/);
  const right = readSrc("packages/ui/src/app/AppRightPaneHost.tsx");
  assert.match(right, /<RightAgentWorkTab/);
  assert.ok(right.includes("agentPage && agent.selection"));
  const ipcLite = readSrc("apps/desktop/src/IpcSchemas.ts");
  assert.match(ipcLite, /"veloom:core:lite":\s*z.tuple\(\[liteCommand\]\)/);
  const todoSrc = readSrc("packages/ui/src/components/TodoReviewHubView.tsx");
  assert.ok(todoSrc.includes('action?.origin === "user"'));
  for (const apiCall of [
    "snoozeAction",
    "completeActionManually",
    "deleteAction",
    "reopenAction",
    "onOpenLoomDoc",
  ]) {
    assert.ok(todoSrc.includes(apiCall), apiCall);
  }
  assert.doesNotMatch(
    todoSrc,
    /authorizeAndDispatch|reconcileDispatch|getActiveUnknownAttempt|rejectActionAsWrong/
  );

  const page = readSrc("packages/ui/src/components/LoomWorkbenchV2View.tsx");
  const toolbar = readSrc("packages/ui/src/components/CoreToolbar.tsx");
  assert.ok(
    page.includes("<CoreToolbar") &&
      page.includes("refresh={onRunFastCycle}") &&
      toolbar.includes("onClick={props.refresh}")
  );
  const loomSrc = page + toolbar;
  const loomSideSrc = readSrc("packages/ui/src/components/LoomSidebarV2.tsx");
  const loomDetailSrc = readSrc("packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx");
  for (const [roleKey, roleLabel] of [
    ["lc.role.entity", "人物与组织"],
    ["lc.role.matter", "事项与项目"],
    ["lc.role.domain", "领域与知识"],
    ["lc.role.case", "案例与复盘"],
    ["lc.role.playbook", "方法与套路"],
  ] as const) {
    assert.ok(loomSideSrc.includes(roleKey), `LoomSidebarV2 must reference i18n key ${roleKey}`);
    assert.equal(t(roleKey, undefined, "zh-CN"), roleLabel);
  }
  const config =
    readSrc("packages/ui/src/components/LoomiScopeDetails.tsx") +
    readSrc("packages/ui/src/app/SaveLoomiSelection.ts");
  const coverageCard = readSrc("packages/ui/src/components/LoomCoverageCard.tsx");
  const proposal = readSrc("packages/ui/src/components/CoreProposalCard.tsx");
  const ipc = readSrc("apps/desktop/src/CoreLoomIpc.ts");
  const preload = readSrc("apps/desktop/src/Preload.ts");
  const star =
    readSrc("packages/ui/src/components/LoomStarMapCanvas.tsx") +
    readSrc("packages/ui/src/components/CoreEvidenceDialog.tsx");
  const sched = readSrc("packages/ui/src/components/ScheduleTaskEditor.tsx");
  assert.ok((loomSrc + coverageCard).includes("lt.coverage.scopeHeader") && loomSrc.includes("onProgress"));
  assert.equal(t("lt.coverage.scopeHeader", undefined, "zh-CN"), "读取与处理范围");
  assert.ok(loomSrc.includes("onSearchQueryChange") && loomSrc.includes("lt.toolbar.refreshLoom"));
  assert.equal(t("lt.toolbar.refreshLoom", undefined, "zh-CN"), "更新脉络");
  assert.ok(
    config.includes("core.configure") &&
      config.includes("lc.id.nameLabel") &&
      config.includes("lc.id.rulesLabel")
  );
  for (const token of [
    "core.history",
    "core.edit",
    "lc.historyDiff",
    "useDebouncedAutoSave",
    "lc.doc.matterBodyAria",
    "lc.doc.matterTitleAria",
  ]) {
    assert.ok(loomDetailSrc.includes(token), token);
  }
  assert.match(proposal, /<DisclosureNotice\s+body=[\s\S]+?risk=\{p\.risk\}/);
  const alert = renderToStaticMarkup(
    createElement(DisclosureNotice, {
      body: "个人信息",
      risk: "含个人信息",
      recipient: "account@example.test",
    })
  );
  assert.match(alert, /请核对外发范围/);
  assert.match(alert, /account@example.test/);
  assert.match(alert, /role="alert"/);
  for (const token of [
    "core.decide",
    "core.checkPreview",
    "core.editPreview",
    "cm.proposal.statusReviewOnly",
  ]) {
    assert.ok(proposal.includes(token), token);
  }
  const secureIpc = readSrc("apps/desktop/src/SecureIpc.ts");
  assert.ok(star.includes("core.inspect") && star.includes("doc.links") && star.includes("lc.map.focus"));
  assert.match(ipc, /registerSecureIpc\(/);
  assert.match(ipc, /scope:\s*"main-only"/);
  assert.match(secureIpc, /event\.sender === wc && event\.senderFrame === wc\.mainFrame/);
  assert.doesNotMatch(
    ipc + preload,
    /authorizeAndDispatch|rewriteDoc|importLegacy|loom2:upsert|loom2:runCycle/
  );
  assert.match(sched, /loomWrites:\s*false/);
  assert.doesNotMatch(sched, /loomCycleMode|setLoomWrites/);
});
