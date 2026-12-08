import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildNativeMailDispatchChannels } from "../apps/desktop/src/LoomDeliverableOps.js";
import { collectOptedInExternalSources } from "../apps/desktop/src/LoomExternalSense.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  listExternalSources,
  LoomGuardrailError,
  LoomKernel,
  runCoalaFastCycle,
  upsertExternalSource,
} from "../packages/context-loom/src/Index.js";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  GLOBAL_LOOM_ID,
  type MailAccountConfig,
} from "../packages/shared/src/Types.js";

test("Bundled Mail and Calendar plugins default to enabled and gate collection/dispatch cleanly when disabled", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-builtin-plugins-")));
  const kernel = new LoomKernel({ dataRoot: join(root, "data"), projectId: GLOBAL_LOOM_ID });
  t.after(async () => {
    kernel.close();
    await rm(root, { recursive: true, force: true });
  });

  const store = new ConfigStore(join(root, "config"), resolve("plugins"));
  const initialPlugins = await store.listPlugins();
  const mailPlugin = initialPlugins.find((p) => p.id === BUILTIN_MAIL_PLUGIN_ID);
  const calPlugin = initialPlugins.find((p) => p.id === BUILTIN_CALENDAR_PLUGIN_ID);

  assert.ok(mailPlugin && mailPlugin.bundled && mailPlugin.enabled, "Bundled Mail plugin must default to enabled");
  assert.ok(calPlugin && calPlugin.bundled && calPlugin.enabled, "Bundled Calendar plugin must default to enabled");

  const icsPath = join(root, "personal.ics");
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const stamp = tomorrow.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  await writeFile(
    icsPath,
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:personal-dentist@veloom",
      `DTSTART:${stamp}`,
      "SUMMARY:周末牙科复诊",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
    "utf8"
  );

  await store.upsertCalendarFeed({
    name: "个人日程",
    sourceKind: "ics_file",
    location: icsPath,
    enabled: true,
    domainScope: "personal",
  });

  // Disabling the bundled Calendar plugin must immediately stop calendar collection
  await store.togglePlugin(BUILTIN_CALENDAR_PLUGIN_ID, false);
  const disabledItems = await collectOptedInExternalSources({ kernel, configStore: store, fetchImpl: fetch });
  assert.equal(disabledItems.length, 0);

  // Re-enabling collects with personal domainScope stamped
  await store.togglePlugin(BUILTIN_CALENDAR_PLUGIN_ID, true);
  const enabledItems = await collectOptedInExternalSources({ kernel, configStore: store, fetchImpl: fetch });
  assert.equal(enabledItems.length, 1);
  assert.equal(enabledItems[0].metadata?.domainScope, "personal");
  assert.match(enabledItems[0].excerpt, /归属域：个人/);
  assert.match(enabledItems[0].excerpt, /周末牙科复诊/);

  // Mail dispatch channel helper respects bundled Mail plugin enabled state & tags domainScope
  const fakeMail: MailAccountConfig = {
    id: "mail-p1",
    name: "个人邮箱",
    preset: "custom",
    email: "me@personal.test",
    imapHost: "imap.personal.test",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.personal.test",
    smtpPort: 465,
    smtpTls: true,
    username: "me@personal.test",
    hasPassword: true,
    enabled: true,
    domainScope: "personal",
  };
  const activeChannels = buildNativeMailDispatchChannels([fakeMail], await store.listPlugins());
  assert.equal(activeChannels.length, 1);
  assert.match(activeChannels[0].description, /个人 \(personal\)/);

  await store.togglePlugin(BUILTIN_MAIL_PLUGIN_ID, false);
  const suppressedChannels = buildNativeMailDispatchChannels([fakeMail], await store.listPlugins());
  assert.equal(suppressedChannels.length, 0);
});

test("Global unique Loom scans ONLY opted-in workspaces without filename collisions and isolates work/personal actions", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-global-isolation-")));
  const dataRoot = join(root, "data");
  const wsWork = join(root, "ws-work");
  const wsPersonal = join(root, "ws-personal");
  const wsIgnored = join(root, "ws-ignored");
  await Promise.all([
    mkdir(wsWork, { recursive: true }),
    mkdir(wsPersonal, { recursive: true }),
    mkdir(wsIgnored, { recursive: true }),
  ]);
  await writeFile(join(wsWork, "notes.md"), "# Q4 客户续约\n\n周四前发给客户正式报价单。", "utf8");
  await writeFile(join(wsPersonal, "notes.md"), "# 家庭旅行\n\n周五前预定机票和酒店。", "utf8");
  await writeFile(join(wsIgnored, "notes.md"), "# 临时测试目录\n\n不应该进入脉络。", "utf8");

  const kernel = new LoomKernel({ dataRoot, projectId: GLOBAL_LOOM_ID });
  t.after(async () => {
    kernel.close();
    await rm(root, { recursive: true, force: true });
  });

  kernel.setSelfAnchor({ ownerPrincipal: "me@veloom.test", ownerName: "张明", role: "负责人" });

  // Persist workspace opt-in configurations into loom_external_sources (v3 schema)
  upsertExternalSource(kernel, {
    sourceId: "workspace:w1",
    pluginId: wsWork,
    displayName: "工作项目",
    sourceType: "workspace",
    enabled: true,
    domainScope: "work",
    scopeInstruction: "",
    allowedReadTools: [],
    enhancedCollectorId: null,
  });
  upsertExternalSource(kernel, {
    sourceId: "workspace:p1",
    pluginId: wsPersonal,
    displayName: "个人笔记",
    sourceType: "workspace",
    enabled: true,
    domainScope: "personal",
    scopeInstruction: "",
    allowedReadTools: [],
    enhancedCollectorId: null,
  });

  const savedSources = listExternalSources(kernel);
  assert.equal(savedSources.filter((s) => s.sourceType === "workspace" && s.enabled).length, 2);

  const report = await runCoalaFastCycle({
    kernel,
    workspaceSources: [
      { projectId: "w1", name: "工作项目", path: wsWork, domainScope: "work" },
      { projectId: "p1", name: "个人笔记", path: wsPersonal, domainScope: "personal" },
    ],
    triggerSource: "scheduled_fast",
    runner: async () => ({ summaryText: "ok", toolCallsExecuted: 0 }),
  });

  assert.equal(report.stage0DeltaCount, 2, "Only opted-in workspaces should be ingested; identical filenames must not collide");
  const evidences = kernel.readEvidence(report.recordedEvidenceIds);
  const workEv = evidences.find((e) => e.metadata?.domainScope === "work");
  const personalEv = evidences.find((e) => e.metadata?.domainScope === "personal");
  assert.ok(workEv && workEv.excerpt.includes("正式报价单"));
  assert.ok(personalEv && personalEv.excerpt.includes("预定机票和酒店"));
  assert.ok(!evidences.some((e) => e.excerpt.includes("不应该进入脉络")));

  const baseReasoning = {
    origin: "依据工作/个人记录",
    goal: "推进执行",
    considerations: "按域隔离",
    appliedRules: [],
    risks: [],
    simulationCheck: "校验通过",
  };

  // Same-domain actions succeed and preserve domainScope
  const workDraft = kernel.submitAction({
    actionKind: "draft",
    domainScope: "work",
    title: "发给客户 Q4 正式报价邮件",
    ownerPrincipal: "me@veloom.test",
    reasoningView: baseReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [workEv.versionId],
    fingerprint: "fp-work-quote",
    aiDraftText: "附上 Q4 正式报价单。",
  });
  assert.equal(workDraft.domainScope, "work");

  const personalDraft = kernel.submitAction({
    actionKind: "draft",
    title: "确认周末机票预订信息",
    ownerPrincipal: "me@veloom.test",
    reasoningView: baseReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [personalEv.versionId],
    fingerprint: "fp-personal-flight",
    aiDraftText: "已选好航班班次。",
  });
  assert.equal(personalDraft.domainScope, "personal", "Personal-only evidence must infer personal domainScope");

  // Cross-domain leakage MUST be deterministically blocked for drafts & plans!
  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "draft",
        domainScope: "work",
        title: "混入个人机票的工作邮件",
        ownerPrincipal: "me@veloom.test",
        reasoningView: baseReasoning,
        compiledAnchorIds: [],
        compiledInferenceIds: [],
        evidenceVersionIds: [workEv.versionId, personalEv.versionId],
        fingerprint: "fp-cross-leak-1",
        aiDraftText: "报价顺便附机票",
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "DOMAIN_ISOLATION_VIOLATION"
  );

  assert.throws(
    () =>
      kernel.submitAction({
        actionKind: "plan",
        domainScope: "personal",
        title: "混入公司报价的个人方案",
        ownerPrincipal: "me@veloom.test",
        reasoningView: baseReasoning,
        compiledAnchorIds: [],
        compiledInferenceIds: [],
        evidenceVersionIds: [workEv.versionId],
        fingerprint: "fp-cross-leak-2",
        executionPlan: {
          category: "document",
          summary: "个人文档",
          deliverables: [{ path: "plan.md", description: "个人计划" }],
          steps: ["整理行程"],
        },
      }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "DOMAIN_ISOLATION_VIOLATION"
  );

  // Global QuickInbox captures cleanly with domainScope even when NO workspace folder is open
  const inboxRes = await saveQuickInboxCapture({
    dataDir: dataRoot,
    projectId: GLOBAL_LOOM_ID,
    projectRoot: null,
    input: { domainScope: "personal", text: "周六上午十点体检空腹" },
  });
  assert.equal(inboxRes.result.ok, true);
  assert.equal(inboxRes.delta.metadata?.domainScope, "personal");
  const rawMd = await readFile(inboxRes.result.rawFilePath!, "utf8");
  assert.match(rawMd, /· 个人/);
  assert.match(rawMd, /周六上午十点体检空腹/);
});
