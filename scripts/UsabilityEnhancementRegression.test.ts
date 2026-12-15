import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
  appendRuntimeDiagnostic,
  buildSanitizedDiagnosticsMarkdown,
  exportSanitizedBackupBuffer,
  isWithinQuietHours,
  redactSensitiveText,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupDiagnostics.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { clearRichTextSearchCache, searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import { writeOfficeDeliverableToProject } from "../apps/desktop/src/OfficeWorkspaceOps.js";
import { searchProjectContent } from "../apps/desktop/src/ProjectDevtools.js";
import {
  QUICK_CAPTURE_SHADOW_PADDING,
  computeQuickCaptureWindowPosition,
} from "../apps/desktop/src/QuickCapturePosition.js";
import { createDefaultMindMap } from "../packages/shared/src/Mindmap.js";
import { applyStreamEventToBlocks } from "../packages/shared/src/Timeline.js";
import { formatIpcError } from "../packages/ui/src/app/ErrorMessages.js";
import { findMatchingChatMessageIds } from "../packages/ui/src/components/ChatInPageSearchBar.js";
import { sortTodoActions } from "../packages/ui/src/components/TodoCatalogControls.js";
import {
  computeDuePresetDate,
  computeSnoozeUntilIso,
} from "../packages/ui/src/components/TodoReviewHubHelpers.js";

test("FullTextIndexer and searchProjectContent index and match inside DOCX, XLSX, PPTX, MindMap, and Markdown", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-fulltext-")));
  clearRichTextSearchCache();
  try {
    await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "docx",
      relativePath: "docs/季度策略.docx",
      title: "季度策略",
      markdown: "# 重点突破\n\n本季度聚焦华东区星辰客户成功项目。",
    });
    await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "xlsx",
      relativePath: "sheets/预算表.xlsx",
      xlsx: {
        sheets: [
          {
            name: "华东预算",
            headers: ["客户", "金额"],
            rows: [["星辰科技", 580000]],
          },
        ],
      },
    });
    await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "decks/汇报.pptx",
      title: "汇报",
      pptx: {
        title: "汇报",
        slides: [{ title: "星辰里程碑", layout: "bullets", bullets: ["已完成一期验收"] }],
      },
    });
    const mm = createDefaultMindMap("星辰项目蓝图");
    await writeFile(join(dir, "plan.vmap"), JSON.stringify(mm, null, 2), "utf8");
    await writeFile(join(dir, "notes.md"), "# 会议记录\n\n星辰项目计划下周二评审。\n", "utf8");

    const hits = await searchWorkspaceRichDocs(dir, "星辰", { maxHits: 20, maxHitsPerFile: 2 });
    const matchedRels = new Set(hits.map((h) => h.relativePath));
    assert.ok(
      matchedRels.has("docs/季度策略.docx"),
      `Expected docx hit, got ${Array.from(matchedRels).join(", ")}`
    );
    assert.ok(
      matchedRels.has("sheets/预算表.xlsx"),
      `Expected xlsx hit, got ${Array.from(matchedRels).join(", ")}`
    );
    assert.ok(
      matchedRels.has("decks/汇报.pptx"),
      `Expected pptx hit, got ${Array.from(matchedRels).join(", ")}`
    );
    assert.ok(
      matchedRels.has("plan.vmap"),
      `Expected mindmap hit, got ${Array.from(matchedRels).join(", ")}`
    );
    assert.ok(
      matchedRels.has("notes.md"),
      `Expected markdown hit, got ${Array.from(matchedRels).join(", ")}`
    );

    // Verify ProjectDevtools right-pane content search also returns binary Office matches!
    const devSearch = await searchProjectContent(dir, "星辰");
    const devPaths = new Set(devSearch.files.map((f) => f.relativePath));
    assert.ok(devPaths.has("docs/季度策略.docx"));
    assert.ok(devPaths.has("decks/汇报.pptx"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Database.forkSessionFromMessage clones exact prefix into a new isolated session", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-fork-")));
  const db = new VeloomDatabase(join(dir, "test.sqlite"));
  try {
    const project = db.upsertProject("ForkDemo", dir);
    const s1 = db.createSession(project.id, "codex", "方案讨论");
    const m1 = db.addMessage({
      sessionId: s1.id,
      role: "user",
      content: "第一轮提问",
      thought: "",
      toolCalls: [],
      providerId: null,
    });
    const m2 = db.addMessage({
      sessionId: s1.id,
      role: "assistant",
      content: "第一轮回答",
      thought: "",
      toolCalls: [],
      providerId: "codex",
    });
    db.addMessage({
      sessionId: s1.id,
      role: "user",
      content: "第二轮提问",
      thought: "",
      toolCalls: [],
      providerId: null,
    });

    const forked = db.forkSessionFromMessage(s1.id, m2.id);
    assert.notEqual(forked.id, s1.id);
    assert.match(forked.title, /方案讨论（分支）/);

    const forkedMsgs = db.listMessages(forked.id);
    assert.equal(forkedMsgs.length, 2);
    assert.equal(forkedMsgs[0].content, m1.content);
    assert.equal(forkedMsgs[1].content, m2.content);
    // Original session remains completely untouched
    assert.equal(db.listMessages(s1.id).length, 3);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Sanitized backup strips all credentials, blocks path traversal on restore, and round-trips clean data", async () => {
  const srcDataDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-backup-src-")));
  const dstDataDir = await realpath(await mkdtemp(join(tmpdir(), "veloom-backup-dst-")));
  try {
    const cfgDir = join(srcDataDir, "config");
    await mkdir(join(cfgDir, "skills", "custom-skill"), { recursive: true });
    await mkdir(join(srcDataDir, "loom2", "proj1"), { recursive: true });

    await writeFile(
      join(cfgDir, "preferences.json"),
      JSON.stringify({ theme: "dark", globalShortcut: "Alt+Space" }),
      "utf8"
    );
    await writeFile(
      join(cfgDir, "api-providers.json"),
      JSON.stringify({
        profiles: [
          {
            id: "openai",
            name: "OpenAI",
            apiKey: "sk-live-SUPERSECRETKEY1234567890",
            headers: { Authorization: "Bearer tok_secret_value_999" },
          },
        ],
      }),
      "utf8"
    );
    await writeFile(
      join(cfgDir, "mail-accounts.json"),
      JSON.stringify([{ id: "m1", email: "user@example.com", encryptedPassword: "enc:v1:c2VjcmV0cGFzcw==" }]),
      "utf8"
    );
    await writeFile(
      join(cfgDir, "mcp-tokens.json"),
      JSON.stringify({ vault: "MUST_NOT_EXIST_IN_BACKUP" }),
      "utf8"
    );
    await writeFile(join(cfgDir, "skills", "custom-skill", "SKILL.md"), "# Custom Office Skill", "utf8");
    await writeFile(join(srcDataDir, "loom2", "proj1", "doc.md"), "## 核心脉络笔记", "utf8");

    const { buffer, fileCount } = await exportSanitizedBackupBuffer({ dataDir: srcDataDir });
    assert.ok(fileCount >= 4);

    // Inspect EVERY file in the zip for ZERO secret leakage!
    const zip = await JSZip.loadAsync(buffer);
    assert.equal(zip.file("config/mcp-tokens.json"), null, "mcp-tokens.json must NEVER be backed up");
    for (const [name, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const text = await entry.async("string");
      assert.ok(!text.includes("SUPERSECRETKEY"), `${name} leaked apiKey`);
      assert.ok(!text.includes("tok_secret_value_999"), `${name} leaked Bearer token`);
      assert.ok(!text.includes("c2VjcmV0cGFzcw=="), `${name} leaked encrypted mail password`);
      assert.ok(!text.includes("MUST_NOT_EXIST_IN_BACKUP"), `${name} leaked token vault`);
    }

    // Inject malicious path traversal entry into zip and verify restore blocks it
    zip.file("config/../../evil.txt", "pwned");
    const tamperedBuf = await zip.generateAsync({ type: "nodebuffer" });
    const restored = await restoreSanitizedBackupBuffer({ zipBuffer: tamperedBuf, dataDir: dstDataDir });
    await assert.rejects(readFile(join(dstDataDir, "loom2", "proj1", "doc.md")), { code: "ENOENT" });
    assert.equal(restored.ok, true);
    assert.ok(restored.restoredFiles >= 4);

    const restoredSkill = await readFile(
      join(dstDataDir, "config", "skills", "custom-skill", "SKILL.md"),
      "utf8"
    );
    assert.match(restoredSkill, /Custom Office Skill/);
  } finally {
    await rm(srcDataDir, { recursive: true, force: true });
    await rm(dstDataDir, { recursive: true, force: true });
  }
});

test("QuietHours midnight wrap, diagnostics redaction, and Timeline image_block work accurately", () => {
  const overnight = { enabled: true, start: "22:00", end: "08:30" };
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 11, 7, 23, 15)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 11, 7, 7, 45)), true);
  assert.equal(isWithinQuietHours(overnight, new Date(2026, 11, 7, 14, 0)), false);
  assert.equal(isWithinQuietHours({ ...overnight, enabled: false }, new Date(2026, 11, 7, 23, 15)), false);

  const scrubbed = redactSensitiveText(
    "Failed with Authorization: Bearer secret_abc123456789 and key sk-proj-9999999999999999 and enc:v1:YWJjZGVmZ2hp"
  );
  assert.ok(!scrubbed.includes("secret_abc123456789"));
  assert.ok(!scrubbed.includes("sk-proj-9999999999999999"));
  assert.ok(!scrubbed.includes("YWJjZGVmZ2hp"));

  appendRuntimeDiagnostic("warn", "test", "Auth header Bearer topsecret_12345678 failed");
  const report = buildSanitizedDiagnosticsMarkdown({
    appVersion: "0.1.0",
    platform: "darwin-arm64",
    nodeVersion: process.version,
    keychainEncrypted: true,
    providersSummary: [{ id: "codex", ready: true }],
    mcpSummary: [],
    mailSummary: [
      { name: "工作邮箱", enabled: true, hasPassword: true, lastError: "Bearer leaked_token_123456" },
    ],
    projectCount: 2,
  });
  assert.ok(!report.includes("topsecret_12345678"));
  assert.ok(!report.includes("leaked_token_123456"));

  const blocks = applyStreamEventToBlocks([], {
    type: "image_block",
    sessionId: "s1",
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    alt: "架构图",
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "image");
  if (blocks[0].type === "image") {
    assert.equal(blocks[0].mimeType, "image/png");
    assert.equal(blocks[0].alt, "架构图");
  }

  assert.equal(
    formatIpcError(
      new Error(
        "Error invoking remote method 'veloom:settings:setPreferences': Error: 快捷键「Alt+Space」已被占用"
      )
    ),
    "快捷键「Alt+Space」已被占用"
  );
  assert.equal(formatIpcError("   ", "默认错误"), "默认错误");
});

test("Todo sort modes, due/snooze presets, and in-chat message search match accurately", () => {
  const base = {
    projectId: "p1",
    actionKind: "todo" as const,
    origin: "user" as const,
    domainScope: "work" as const,
    status: "pending" as const,
    dueAt: null as string | null,
    snoozedUntil: null as string | null,
    title: "",
    shortLabel: "待办",
    ownerPrincipal: "u_me",
    reasoningView: {
      origin: "",
      goal: "",
      considerations: "",
      appliedRules: [],
      risks: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: "fp",
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
  const items = [
    {
      ...base,
      actionId: "a1",
      title: "最早截止人工待办",
      origin: "user" as const,
      dueAt: "2026-12-09T18:00:00",
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
    {
      ...base,
      actionId: "a2",
      title: "AI 建议待办",
      origin: "ai" as const,
      dueAt: "2026-12-20T18:00:00",
      updatedAt: "2026-12-04T10:00:00.000Z",
    },
    {
      ...base,
      actionId: "a3",
      title: "最新无截止人工待办",
      origin: "user" as const,
      dueAt: null,
      updatedAt: "2026-12-08T10:00:00.000Z",
    },
  ];

  assert.deepEqual(
    sortTodoActions(items, "due").map((x) => x.actionId),
    ["a1", "a2", "a3"]
  );
  assert.deepEqual(
    sortTodoActions(items, "updated").map((x) => x.actionId),
    ["a3", "a2", "a1"]
  );
  assert.deepEqual(
    sortTodoActions(items, "ai").map((x) => x.actionId),
    ["a2", "a3", "a1"]
  );

  const today = computeDuePresetDate("today");
  const tomorrow = computeDuePresetDate("tomorrow");
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(tomorrow, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(today, tomorrow);

  const snoozeIso = computeSnoozeUntilIso("tomorrow_morning");
  assert.ok(Date.parse(snoozeIso) > Date.now());

  const matched = findMatchingChatMessageIds(
    [
      {
        id: "m1",
        sessionId: "s1",
        role: "user",
        content: "请整理华东区复盘报告",
        thought: "",
        toolCalls: [],
        providerId: null,
        createdAt: "",
      },
      {
        id: "m2",
        sessionId: "s1",
        role: "assistant",
        content: "已完成摘要",
        thought: "内部推理：检查华东区指标",
        toolCalls: [],
        providerId: "codex",
        createdAt: "",
      },
      {
        id: "m3",
        sessionId: "s1",
        role: "assistant",
        content: "无关内容",
        thought: "",
        toolCalls: [],
        providerId: "codex",
        createdAt: "",
      },
    ],
    "华东区"
  );
  assert.deepEqual(matched, ["m1", "m2"]);
  assert.deepEqual(findMatchingChatMessageIds([], "   "), []);
});

test("QuickCaptureWindow dynamically centers its visible card on the main window with safe display clamping", async () => {
  const floatSize = { width: 676, height: 262 };
  const pad = QUICK_CAPTURE_SHADOW_PADDING;

  // 1. Main window at arbitrary offset & size on primary display
  const mainA = { x: 140, y: 90, width: 1120, height: 760 };
  const workAreaA = { x: 0, y: 25, width: 1728, height: 1092 };
  const posA = computeQuickCaptureWindowPosition({
    mainWindowBounds: mainA,
    floatSize,
    workArea: workAreaA,
  });
  const cardCenterXA = posA.x + pad.left + (floatSize.width - pad.left - pad.right) / 2;
  const cardCenterYA = posA.y + pad.top + (floatSize.height - pad.top - pad.bottom) / 2;
  assert.equal(cardCenterXA, mainA.x + mainA.width / 2);
  assert.equal(cardCenterYA, mainA.y + mainA.height / 2);

  // 2. Main window moved to secondary monitor (negative / shifted coordinates) & resized
  const mainB = { x: -1600, y: 200, width: 1280, height: 900 };
  const workAreaB = { x: -1920, y: 0, width: 1920, height: 1080 };
  const posB = computeQuickCaptureWindowPosition({
    mainWindowBounds: mainB,
    floatSize,
    workArea: workAreaB,
  });
  const cardCenterXB = posB.x + pad.left + (floatSize.width - pad.left - pad.right) / 2;
  const cardCenterYB = posB.y + pad.top + (floatSize.height - pad.top - pad.bottom) / 2;
  assert.equal(cardCenterXB, mainB.x + mainB.width / 2);
  assert.equal(cardCenterYB, mainB.y + mainB.height / 2);
  assert.notEqual(posA.x, posB.x);
  assert.notEqual(posA.y, posB.y);

  // 3. Fallback when main window is hidden/minimized: dead-center of active display workArea
  const posFallback = computeQuickCaptureWindowPosition({
    mainWindowBounds: null,
    floatSize,
    workArea: workAreaA,
  });
  const cardCenterXFallback = posFallback.x + pad.left + (floatSize.width - pad.left - pad.right) / 2;
  const cardCenterYFallback = posFallback.y + pad.top + (floatSize.height - pad.top - pad.bottom) / 2;
  assert.equal(cardCenterXFallback, workAreaA.x + workAreaA.width / 2);
  assert.equal(cardCenterYFallback, workAreaA.y + workAreaA.height / 2);

  // 4. Main window dragged partially off-screen: visible card stays clamped inside workArea
  const offscreenMain = { x: 1450, y: 850, width: 1000, height: 700 };
  const posClamped = computeQuickCaptureWindowPosition({
    mainWindowBounds: offscreenMain,
    floatSize,
    workArea: workAreaA,
  });
  const visibleRight = posClamped.x + floatSize.width - pad.right;
  const visibleBottom = posClamped.y + floatSize.height - pad.bottom;
  assert.ok(visibleRight <= workAreaA.x + workAreaA.width);
  assert.ok(visibleBottom <= workAreaA.y + workAreaA.height);

  // 5. Verify QuickCaptureWindow wires live mainWindow bounds (no hardcoded height * 0.16 offset)
  const quickSrc = await readFile(join(process.cwd(), "apps/desktop/src/QuickCaptureWindow.ts"), "utf8");
  assert.ok(quickSrc.includes("rt.mainWindow"));
  assert.ok(quickSrc.includes("computeQuickCaptureWindowPosition"));
  assert.ok(!quickSrc.includes("height * 0.16"));
});
