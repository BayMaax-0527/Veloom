import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { LoomKernel } from "../packages/context-loom/src/Kernel.js";
import { evaluateCycleWindow } from "../packages/context-loom/src/KernelCadence.js";
import { filterReadOnlyToolNames } from "../packages/context-loom/src/SenseCollector.js";
import { createDefaultMindMap, parseMindMapDraftItems } from "../packages/shared/src/Mindmap.js";
import { generatePptxBuffer, generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { validateElicitationUrl } from "../apps/desktop/src/AcpInteractions.js";
import { sanitizeSkill } from "../apps/desktop/src/BackupConfig.js";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import { pruneExpiredCliScreenshots } from "../apps/desktop/src/CliToolMediaStore.js";
import { decodeRfc2047Header, parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { editDocxInPlace, editXlsxInPlace } from "../apps/desktop/src/OfficeInPlaceEditor.js";
import {
  evaluateShellCommandPolicy,
  isProtectedSensitiveFile,
  resolveTrustedExternalPath,
} from "../apps/desktop/src/SecurityRules.js";
import { assertSafePublicHttpUrl, isPrivateOrReservedIp } from "../apps/desktop/src/WorkspaceToolsExtra.js";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("Shell policy blocks newline/background/subshell/redirect bypasses while preserving safe chains", () => {
  const policy = DEFAULT_PERMISSION_POLICY;
  // Deny bypasses via newline, single &, command substitution, backticks
  assert.equal(evaluateShellCommandPolicy("ls .\nrm -rf /", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("ls . & rm -rf ~", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("ls $(sudo whoami)", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("git status `sudo id`", policy).decision, "deny");

  // Output redirection and benign command substitutions must NOT be auto-allowed
  assert.equal(evaluateShellCommandPolicy("git status > ~/.zshrc", policy).decision, "ask");
  assert.equal(evaluateShellCommandPolicy("ls $(echo .)", policy).decision, "ask");

  // Safe allowlisted chains still auto-allow
  assert.equal(evaluateShellCommandPolicy("git status && ls -la", policy).decision, "allow");
});

test("SSRF & elicitation URL validation blocks IPv4-mapped IPv6 targets and allows public fc*/fd* domains", async () => {
  // IPv4-mapped / IPv4-translated / NAT64 IPv6 must all be blocked
  assert.equal(isPrivateOrReservedIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:0:7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("64:ff9b::7f00:1"), true);
  assert.equal(isPrivateOrReservedIp("fe90::1"), true);

  await assert.rejects(() => assertSafePublicHttpUrl("http://[::ffff:127.0.0.1]/"));
  await assert.rejects(() => assertSafePublicHttpUrl("http://[::ffff:169.254.169.254]/latest/meta-data/"));
  assert.equal(validateElicitationUrl("https://[::ffff:127.0.0.1]/admin"), null);
  assert.equal(validateElicitationUrl("https://[::ffff:169.254.169.254]/latest/meta-data"), null);
  assert.equal(validateElicitationUrl("https://[fe90::1]/login"), null);

  // Legitimate public domains starting with fc* / fd* MUST be allowed
  assert.equal(validateElicitationUrl("https://fcm.googleapis.com/auth"), "https://fcm.googleapis.com/auth");
  assert.equal(validateElicitationUrl("https://fdic.gov/login"), "https://fdic.gov/login");
});

test("resolveTrustedExternalPath canonicalizes intermediate directory symlinks for protected-file checks", async () => {
  const root = await makeTempDir("veloom-ext-symlink-");
  try {
    const shared = join(root, "shared");
    const secrets = join(shared, "secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, "config.txt"), "top-secret", "utf8");
    await symlink(secrets, join(shared, "public"));

    const rawAttempt = join(shared, "public", "config.txt");
    assert.equal(isProtectedSensitiveFile(rawAttempt, DEFAULT_PERMISSION_POLICY.protectedFilePatterns).protected, false);

    const canonical = await resolveTrustedExternalPath(rawAttempt, [shared], root);
    assert.equal(canonical, join(secrets, "config.txt"));
    assert.equal(isProtectedSensitiveFile(canonical!, DEFAULT_PERMISSION_POLICY.protectedFilePatterns).protected, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Loom read-only MCP tool filter blocks camelCase and snake_case write/side-effect tools", () => {
  const filtered = filterReadOnlyToolNames([
    "gmail_search_messages",
    "getCalendarEvents",
    "listProjects",
    "sendMessage",
    "createIssue",
    "deleteFile",
    "updatePage",
    "postComment",
    "executeSql",
    "add_comment",
    "close_issue",
    "merge_pr",
    "submit_form",
    "revoke_token",
  ]);
  assert.deepEqual(filtered, ["gmail_search_messages", "getCalendarEvents", "listProjects"]);
});

test("Mail MIME parser handles nested multipart + GBK headers, and ICS parser ignores nested VALARM", () => {
  const nestedMime = [
    "Message-ID: <nested-1@example.com>",
    "Subject: =?GBK?B?suLK1NPKvP4=?=",
    "From: alice@example.com",
    "To: bob@example.com",
    'Content-Type: multipart/mixed; boundary="OUTER"',
    "",
    "--OUTER",
    'Content-Type: multipart/alternative; boundary="INNER"',
    "",
    "--INNER",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    "这是嵌套多段邮件正文内容",
    "--INNER",
    'Content-Type: text/html; charset="utf-8"',
    "",
    "<p>HTML 内容</p>",
    "--INNER--",
    "--OUTER",
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    "",
    "BINARYDATA",
    "--OUTER--",
  ].join("\r\n");

  const parsed = parseRawMimeMessage(nestedMime);
  assert.equal(parsed.subject, "测试邮件");
  assert.equal(parsed.textBody, "这是嵌套多段邮件正文内容");
  assert.equal(decodeRfc2047Header("=?GB18030?B?suLK1NPKvP4=?="), "测试邮件");

  const now = Date.parse("2026-12-10T10:00:00Z");
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:evt-valarm-1",
    "DTSTART:20261210T120000Z",
    "DTEND:20261210T130000Z",
    "SUMMARY:Q4 复盘评审会",
    "DESCRIPTION:真实议程与参会链接 https://meet.example/q4",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "SUMMARY:Alarm Summary Should Be Ignored",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = parseIcsEvents(ics, now);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.summary, "Q4 复盘评审会");
  assert.equal(events[0]!.description, "真实议程与参会链接 https://meet.example/q4");
});

test("Loom kernel: anti-double-send terminal guard, plan_saved stale/eviction, mergeDocs claims+stale, weekly grace, UTC timestamps", async () => {
  const root = await makeTempDir("veloom-loom-audit-");
  const kernel = new LoomKernel({ dataRoot: root, projectId: "proj-audit" });
  try {
    // 1. Weekly cadence 1-day post-anchor grace window (Saturday after Friday anchor, leadDays=0)
    const satWindow = evaluateCycleWindow(
      { frequency: "weekly", anchorWeekday: 5, leadDays: 0 },
      new Date(2026, 11, 12, 10, 0, 0) // Saturday Dec 12, 2026
    );
    assert.equal(satWindow.daysUntilAnchor, -1);
    assert.equal(satWindow.inWarmupWindow, true);

    // 2. Create two docs, verify UTC timezone comparison for human-edit soft protection
    const ev1 = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1/m1",
      channelId: "chat",
      isolationKey: "chat:s1",
      eventAt: "2026-12-10T12:00:00Z",
      excerpt: "初始证据：预算 100 万",
    }).record;

    const docA = kernel.upsertDoc({
      title: "年度招聘推进",
      role: "matter",
      body: "# 年度招聘推进\n\n## 当前结论\n\n原始预算 100 万。\n",
      semanticSummary: "年度招聘推进",
      eventAt: "2026-12-10T12:00:00Z",
      evidenceVersionIds: [ev1.versionId],
      claims: [{
        anchorId: "",
        slotKey: "budget",
        scopeDomain: "work",
        value: "100万",
        authority: "owner",
        eventAt: "2026-12-10T12:00:00Z",
        statement: "A 文档主张",
        confidence: 0.9,
        lifecycle: "active",
        evidenceVersionIds: [ev1.versionId],
      }],
    }).doc;

    const docB = kernel.upsertDoc({
      title: "年度校招补充",
      role: "matter",
      body: "# 年度校招补充\n\n## 校招渠道\n\n重点高校 10 所。\n",
      semanticSummary: "年度校招补充",
      eventAt: "2026-12-10T12:00:00Z",
      evidenceVersionIds: [ev1.versionId],
      claims: [{
        anchorId: "",
        slotKey: "campus_schools",
        scopeDomain: "work",
        value: "10所",
        authority: "owner",
        eventAt: "2026-12-10T12:00:00Z",
        statement: "B 文档独有主张",
        confidence: 0.85,
        lifecycle: "active",
        evidenceVersionIds: [ev1.versionId],
      }],
    }).doc;

    // Human edits docA at current UTC time (~12:00+ in 2026-12-10), then older +08:00 timestamp must NOT count as newer
    kernel.humanEditDoc({
      docId: docA.index.docId,
      body: "# 年度招聘推进\n\n## 当前结论\n\n人工修订：预算调整为 120 万。\n",
    });
    const evOldTz = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1/m2",
      channelId: "chat",
      isolationKey: "chat:s1",
      eventAt: "2026-12-10T18:00:00+08:00", // 10:00:00Z (older than human edit!)
      excerpt: "旧时间带偏移证据",
    }).record;
    const afterTzUpsert = kernel.upsertDoc({
      docId: docA.index.docId,
      title: "年度招聘推进",
      role: "matter",
      body: "# 年度招聘推进\n\n## 当前结论\n\nAI 试图改回 100 万。\n",
      semanticSummary: "年度招聘推进",
      eventAt: "2026-12-10T18:00:00+08:00",
      evidenceVersionIds: [evOldTz.versionId],
    });
    assert.ok(afterTzUpsert.doc.body.includes("预算调整为 120 万"));
    const conclusionAnchor = afterTzUpsert.doc.semantics.sectionAnchors.find((a) => a.sectionHeading === "当前结论")!;
    assert.equal(conclusionAnchor.conflictHitCount, 0);

    // 3. Submit an execution plan (`plan_saved`) referencing docB's anchor, then merge docB -> docA
    const bAnchor = docB.semantics.sectionAnchors[0]!.anchorId;
    const infRes = kernel.upsertInference({
      kind: "conclusion",
      title: "推进校招方案",
      summary: "需要起草校招执行计划",
      eventAt: "2026-12-10T12:00:00Z",
      confidence: 0.9,
      anchorRefs: [{ docId: docB.index.docId, anchorId: bAnchor }],
      evidenceVersionIds: [ev1.versionId],
    });
    const planAction = kernel.submitAction({
      actionKind: "plan",
      title: "起草年度校招执行计划",
      ownerPrincipal: "owner",
      reasoningView: {
        origin: "校招讨论",
        goal: "输出计划文档",
        considerations: "高校覆盖",
        appliedRules: [],
        risks: [],
        simulationCheck: "通过",
      },
      compiledAnchorIds: [bAnchor],
      compiledInferenceIds: [infRes.inference.id],
      evidenceVersionIds: [ev1.versionId],
      fingerprint: "fp-plan-audit",
      executionPlan: {
        category: "document",
        summary: "输出校招方案",
        deliverables: [{ path: "campus-plan.md", description: "校招方案" }],
        steps: ["梳理高校列表"],
      },
    });
    kernel.savePlanEdit({
      actionId: planAction.actionId,
      executionPlan: {
        category: "document",
        summary: "修改后的校招方案",
        deliverables: [{ path: "campus-plan.md", description: "校招方案" }],
        steps: ["梳理高校列表", "明确校招时间线"],
      },
    });
    assert.equal(kernel.getAction(planAction.actionId)?.status, "plan_saved");

    // Merging docB into docA must preserve B's claim AND mark plan_saved action stale
    const merged = kernel.mergeDocs({
      sourceDocIds: [docB.index.docId],
      targetDocId: docA.index.docId,
      mergedBody: "# 年度招聘推进\n\n## 当前结论\n\n合并后正文。\n",
      mergedSummary: "合并汇总",
    });
    assert.ok(merged.targetDoc.semantics.claims.some((c) => c.statement === "B 文档独有主张"));
    assert.ok(merged.targetDoc.body.includes("预算调整为 120 万"));
    const stalePlan = kernel.getAction(planAction.actionId)!;
    assert.equal(stalePlan.staleNeedsRefresh, true);

    // 4. Anti-double-send: once a dispatch attempt is `dispatched`, a subsequent `failed` call CANNOT roll it back
    const draftAct = kernel.submitAction({
      actionKind: "draft",
      title: "发送通知",
      ownerPrincipal: "owner",
      reasoningView: {
        origin: "测试",
        goal: "外发",
        considerations: "无",
        appliedRules: [],
        risks: [],
        simulationCheck: "通过",
      },
      compiledAnchorIds: [merged.targetDoc.semantics.sectionAnchors[0]!.anchorId],
      compiledInferenceIds: [infRes.inference.id],
      evidenceVersionIds: [ev1.versionId],
      fingerprint: "fp-dispatch-audit",
      aiDraftText: "测试外发内容",
      dispatchPreview: {
        adapterKind: "manual_copy",
        channelLabel: "测试渠道",
        targetLabel: "测试群",
        actionName: "send",
        payload: { text: "测试外发内容" },
        readableFields: [{ label: "正文", value: "测试外发内容" }],
      },
    });
    const issued = kernel.issueDispatchAttempt({
      actionId: draftAct.actionId,
      providedApprovalHash: draftAct.approvalHash!,
    });
    kernel.completeDispatchAttempt({
      attemptId: issued.attemptId,
      outcome: "dispatched",
      receiptId: "rcpt-001",
    });
    // Attempt to roll back to failed after already dispatched -> must remain dispatched!
    const retryFailed = kernel.completeDispatchAttempt({
      attemptId: issued.attemptId,
      outcome: "failed",
      errorMessage: "late backfill error",
    });
    assert.equal(retryFailed.attempt.status, "dispatched");
    assert.equal(retryFailed.action.status, "dispatched");
  } finally {
    kernel.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Office OOXML, MindMap update_node, BackupConfig skill JSON, and fallback CLI screenshot pruning", async () => {
  const root = await makeTempDir("veloom-office-audit-");
  try {
    // 1. Excel: History & quoted sheet names + fullCalcOnLoad on ExcelJS workbook without calcChain
    const xlsxBuf = await generateXlsxBuffer({
      title: "财务测试",
      sheets: [
        { name: "History", headers: ["项目", "金额"], rows: [["A", 10], ["B", 20], ["合计", "=SUM(B2:B3)"]] },
        { name: "'Summary'", headers: ["项"], rows: [["ok"]] },
      ],
    });
    const xlsxPath = join(root, "calc.xlsx");
    await writeFile(xlsxPath, xlsxBuf);
    await editXlsxInPlace(xlsxPath, [{ op: "set_cell", sheet: "Sheet1", cell: "B2", value: 999 }]);
    const editedZip = await JSZip.loadAsync(await (await import("node:fs/promises")).readFile(xlsxPath));
    const wbXml = await editedZip.file("xl/workbook.xml")!.async("text");
    assert.match(wbXml, /fullCalcOnLoad="1"/);
    await assert.rejects(() => editXlsxInPlace(xlsxPath, [{ op: "bogus_op" } as unknown as Parameters<typeof editXlsxInPlace>[1][number]]));

    // 2. PPTX: empty two_column side has valid <a:p>, notesSlide has back-rels, control chars stripped
    const pptBuf = await generatePptxBuffer({
      title: "演示\x0b标题",
      slides: [
        { layout: "two_column", title: "对比", leftTitle: "左列", leftBullets: ["要点\x0b一"], rightBullets: [] },
        { layout: "bullets", title: "备注页", bullets: ["正文"], notes: "演讲\x0b备注" },
      ],
    });
    const pptZip = await JSZip.loadAsync(pptBuf);
    const slide2Xml = await pptZip.file("ppt/slides/slide2.xml")!.async("text");
    assert.doesNotMatch(slide2Xml, /<a:lstStyle\/><\/p:txBody>/);
    assert.equal(slide2Xml.includes("\x0b"), false);
    const notesRel = await pptZip.file("ppt/notesSlides/_rels/notesSlide3.xml.rels")?.async("text");
    assert.ok(notesRel && notesRel.includes("../slides/slide3.xml"));

    // 3. DOCX: inline <w:pPr><w:sectPr> not corrupted by append_paragraph + textbox does not drop trailing runs
    const docZip = new JSZip();
    docZip.file(
      "word/document.xml",
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        "<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Before </w:t></w:r>" +
        "<w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Box</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>" +
        "<w:r><w:t>TARGET</w:t></w:r></w:p></w:body></w:document>"
    );
    const docxPath = join(root, "tbx.docx");
    await writeFile(docxPath, await docZip.generateAsync({ type: "nodebuffer" }));
    const docxRes = await editDocxInPlace(docxPath, [
      { op: "replace_text", find: "TARGET", replace: "REPLACED\x0bOK" },
      { op: "append_paragraph", text: "末尾段落" },
    ]);
    assert.equal(docxRes.replacements, 1);
    assert.equal(docxRes.appendedParagraphs, 1);
    const nextDocXml = await (await JSZip.loadAsync(await (await import("node:fs/promises")).readFile(docxPath)))
      .file("word/document.xml")!
      .async("text");
    assert.ok(nextDocXml.includes("REPLACEDOK"));
    assert.equal(nextDocXml.includes("\x0b"), false);
    assert.ok(nextDocXml.includes("<w:pPr><w:sectPr/></w:pPr>"));
    assert.ok(nextDocXml.endsWith("<w:p><w:r><w:t xml:space=\"preserve\">末尾段落</w:t></w:r></w:p></w:body></w:document>"));

    // 4. MindMap update_node preserves url/filePath-only edits
    const baseMap = createDefaultMindMap("主题");
    const firstChildId = baseMap.nodes[baseMap.rootId]!.children[0]!;
    const draftItems = parseMindMapDraftItems(
      baseMap,
      JSON.stringify({ ops: [{ op: "update_node", nodeId: firstChildId, url: "https://example.com/spec" }] })
    );
    assert.equal(draftItems.length, 1);
    assert.equal(draftItems[0]!.url, "https://example.com/spec");

    // 5. BackupConfig sanitizeSkill tolerates non-object env/headers arrays
    const scrubbed = sanitizeSkill("meta.json", Buffer.from(JSON.stringify({ env: ["NODE_ENV"], headers: ["X-Test"] })));
    assert.deepEqual(JSON.parse(scrubbed.toString("utf8")), { env: ["NODE_ENV"], headers: ["X-Test"] });

    // 6. pruneExpiredCliScreenshots prunes cli-media/<provider>/<session> at session level, preserving recent sessions
    const dataDir = join(root, "app-data");
    const providerDir = join(dataDir, "cli-media", "codex");
    const oldSessionDir = join(providerDir, "sess-old");
    const newSessionDir = join(providerDir, "sess-new");
    await mkdir(oldSessionDir, { recursive: true });
    await mkdir(newSessionDir, { recursive: true });
    const oldShot = join(oldSessionDir, "shot-1.png");
    const newShot = join(newSessionDir, "shot-2.png");
    await writeFile(oldShot, "old");
    await writeFile(newShot, "new");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(oldShot, tenDaysAgo, tenDaysAgo);
    await utimes(oldSessionDir, tenDaysAgo, tenDaysAgo);
    await utimes(providerDir, tenDaysAgo, tenDaysAgo);

    await pruneExpiredCliScreenshots({ dataDir, homeDir: join(root, "empty-home") });
    await assert.rejects(() => stat(oldSessionDir));
    assert.equal((await stat(newShot)).isFile(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Quick Chat expand/collapse, instant hover tooltips, and /compact slash command", async () => {
  const { readFile } = await import("node:fs/promises");
  const { buildSlashOptions } = await import("../packages/ui/src/components/ComposerHelpers.js");
  const [navSrc, titlebarSrc, quickChatSrc, chatActionsSrc, shellCss] = await Promise.all([
    readFile("packages/ui/src/app/UseAppNavigation.ts", "utf8"),
    readFile("packages/ui/src/app/AppTitlebar.tsx", "utf8"),
    readFile("packages/ui/src/app/AppQuickChat.tsx", "utf8"),
    readFile("packages/ui/src/app/UseChatActions.ts", "utf8"),
    readFile("packages/ui/src/styles/theme/ThemeShell.css", "utf8"),
  ]);

  // Expanding quick chat records origin tab; collapsing restores origin tab + quick chat panel
  assert.match(navSrc, /quickChatReturnOrigin/);
  assert.match(navSrc, /async function collapseBackToQuickChat\(\)/);
  assert.match(navSrc, /setQuickShowTranscript\(true\);\s*setQuickOpen\(true\);/);

  // Titlebar Minimize2 button is dedicated strictly to collapsing back to Quick Chat; compact removed from titlebar
  assert.match(titlebarSrc, /aria-label="折叠回快捷对话"[\s\S]*onClick=\{onCollapseToQuickChat\}[\s\S]*<Minimize2/);
  assert.doesNotMatch(titlebarSrc, /压缩/);

  // Quick Chat header buttons carry instant optical hover tooltips (data-tooltip) backed by GlobalOpticalTooltip portal
  const mainTsxSrc = await readFile(join(process.cwd(), "packages/ui/src/Main.tsx"), "utf8");
  assert.match(quickChatSrc, /data-tooltip="切回底部输入条"/);
  assert.match(quickChatSrc, /data-tooltip=\{quickDocked \? "取消固定到右侧" : "固定到右侧栏"\}/);
  assert.match(quickChatSrc, /data-tooltip="在完整对话中打开"/);
  assert.match(quickChatSrc, /data-tooltip="收起快捷对话 \(Esc\)"/);
  assert.match(shellCss, /\.vl-optical-tooltip\s*\{/);
  assert.match(mainTsxSrc, /<GlobalOpticalTooltip\s*\/>/);

  // /compact is always available in slash commands (even for Direct API engines with empty availableCommands)
  const directApiSlash = buildSlashOptions("comp", [], [], []);
  assert.equal(directApiSlash.some((o) => o.name === "compact" && o.category === "command"), true);
  assert.match(chatActionsSrc, /\^\\\/compact\$/);
  assert.match(chatActionsSrc, /await handleCompactSession\(\);/);
});
