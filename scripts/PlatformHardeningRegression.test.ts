import { t } from "../packages/shared/src/I18n.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import mammoth from "mammoth";
import {
  computeBackoffDelayMs,
  fetchWithRetry,
  isContextOverflowError,
  parseRetryAfterMs,
  runApiTurn,
} from "../packages/acp-gateway/src/Index.js";
import type { ApiProviderProfile, MessageRecord, ScheduledTaskRecord } from "../packages/shared/src/Types.js";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import {
  CrashReloadTracker,
  isAllowedMainWindowUrl,
  isBenignTransientError,
} from "../apps/desktop/src/CrashGuardPolicy.js";
import { compileFileAttachmentForPrompt } from "../apps/desktop/src/DocumentPromptCompiler.js";
import {
  editDocxInPlace,
  editXlsxInPlace,
  replaceTextInWordXml,
} from "../apps/desktop/src/OfficeInPlaceEditor.js";
import { assessPdfTextLayer, extractScannedPdfFallback } from "../apps/desktop/src/ScannedPdfFallback.js";
import { allowsScheduledTool } from "../apps/desktop/src/TaskPermissions.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import {
  applyTargetedTextEdit,
  assertSafePublicHttpUrl,
  extractReadableTextFromHtml,
  fetchPublicWebPage,
} from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";

const REPO_ROOT = process.cwd();

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeDummyProfile(protocol: ApiProviderProfile["protocol"]): ApiProviderProfile {
  return {
    id: `test-${protocol}`,
    name: `Test ${protocol}`,
    protocol,
    baseUrl: protocol === "gemini" ? "https://generativelanguage.test/v1beta" : "https://api.openai.test/v1",
    apiKey: "test-key",
    models: ["test-model"],
    defaultModel: "test-model",
    enabled: true,
  };
}

function makeMinimalSinglePageVectorPdf(): Buffer {
  // Valid 1-page PDF containing only a drawn dark rectangle (zero text operators)
  const parts: string[] = [];
  const offsets: number[] = [];
  const push = (chunk: string) => {
    offsets.push(Buffer.byteLength(parts.join(""), "latin1"));
    parts.push(chunk);
  };
  parts.push("%PDF-1.4\n");
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  push("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R >>\nendobj\n");
  const stream = "0.1 0.2 0.3 rg 20 20 260 160 re f\n";
  push(`4 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`);
  const xrefOffset = Buffer.byteLength(parts.join(""), "latin1");
  parts.push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const off of offsets) {
    parts.push(`${String(off).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "latin1");
}

test("CrashGuard enforces host URL confinement, transient classification, and reload loop guard", () => {
  assert.equal(isAllowedMainWindowUrl("file:///Applications/Veloom/index.html"), true);
  assert.equal(
    isAllowedMainWindowUrl(
      "file:///Applications/Veloom/dist/ui/index.html#loomi-dialog",
      undefined,
      "file:///Applications/Veloom/dist/ui/index.html"
    ),
    true
  );
  assert.equal(
    isAllowedMainWindowUrl("file:///etc/passwd", undefined, "file:///Applications/Veloom/dist/ui/index.html"),
    false
  );
  assert.equal(
    isAllowedMainWindowUrl(
      "file:///tmp/evil/index.html",
      undefined,
      "file:///Applications/Veloom/dist/ui/index.html"
    ),
    false
  );
  assert.equal(isAllowedMainWindowUrl("devtools://devtools/bundled/inspector.html"), true);
  assert.equal(isAllowedMainWindowUrl("about:blank"), true);
  assert.equal(isAllowedMainWindowUrl("http://localhost:5179/#quick-capture", "http://localhost:5179"), true);
  assert.equal(isAllowedMainWindowUrl("https://evil.example/phish", "http://localhost:5179"), false);
  assert.equal(isAllowedMainWindowUrl("javascript:alert(1)"), false);

  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  assert.equal(isBenignTransientError(epipe), true);
  assert.equal(isBenignTransientError(new Error("SQLITE_CORRUPT")), false);

  const tracker = new CrashReloadTracker(60_000, 2);
  assert.equal(tracker.recordAndCheckAutoReload(1_000).shouldAutoReload, true);
  assert.equal(tracker.recordAndCheckAutoReload(10_000).shouldAutoReload, true);
  assert.equal(tracker.recordAndCheckAutoReload(20_000).shouldAutoReload, false);
  // After window slides past 60s from earlier timestamps, recovery is allowed again
  assert.equal(tracker.recordAndCheckAutoReload(90_000).shouldAutoReload, true);

  const mainSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/Main.ts"), "utf8");
  const winSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/MainWindow.ts"), "utf8");
  const uiMainSrc = readFileSync(join(REPO_ROOT, "packages/ui/src/Main.tsx"), "utf8");
  assert.ok(mainSrc.includes("installMainProcessCrashGuards"));
  assert.ok(winSrc.includes("sandbox: true") && winSrc.includes("attachWindowResilience"));
  assert.doesNotMatch(mainSrc + winSrc + uiMainSrc, /QuickCaptureWindow|QuickCaptureFloatingApp/);
  assert.ok(uiMainSrc.includes("<ErrorBoundary"));
  const ebSrc = readFileSync(join(REPO_ROOT, "packages/ui/src/components/ErrorBoundary.tsx"), "utf8");
  const ebCss = readFileSync(join(REPO_ROOT, "packages/ui/src/styles/theme/ThemeErrorBoundary.css"), "utf8");
  assert.match(ebSrc, /Failed to fetch dynamically imported module/);
  assert.match(ebSrc, /isStaleChunkError/);
  assert.match(ebSrc, /t\("cc\.errBoundary\.refreshWindow"\)/);
  assert.equal(t("cc.errBoundary.refreshWindow", undefined, "zh-CN"), "刷新窗口");
  assert.match(ebCss, /border:\s*(?:0\.5px|var\(--vl-border-width\)) solid/);
});

test("Direct API retry handles 429 Retry-After, 529 overload, and network drops across supported protocols", async () => {
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("999"), 20_000);
  assert.ok(computeBackoffDelayMs(1, null, 0, 0) >= 1000);
  assert.equal(
    isContextOverflowError(new Error("400 context_length_exceeded: maximum context length")),
    true
  );
  assert.equal(isContextOverflowError(new Error("prompt is too long: 210000 tokens")), true);
  assert.equal(
    isContextOverflowError(new Error("input token count exceeds the maximum number of tokens")),
    true
  );
  assert.equal(isContextOverflowError(new Error("401 invalid_api_key")), false);

  // Non-retryable 401 must fail immediately on first attempt
  let authCalls = 0;
  const authRes = await fetchWithRetry({
    fetchImpl: (async () => {
      authCalls += 1;
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch,
    url: "https://example.test/v1/chat",
    init: { method: "POST" },
    providerName: "Test",
    maxRetries: 3,
    sleep: async () => {},
  });
  assert.equal(authRes.status, 401);
  assert.equal(authCalls, 1);

  // OpenAI-compatible: 429 -> network reset -> 200 SSE
  let openAiAttempts = 0;
  const stages: string[] = [];
  let openAiText = "";
  await runApiTurn({
    profile: makeDummyProfile("openai-compatible"),
    modelId: "test-model",
    thoughtLevel: null,
    systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    maxToolRounds: 0,
    retrySleep: async () => {},
    callbacks: {
      onStage: (_s, label) => stages.push(label),
      onTextDelta: (d) => {
        openAiText += d;
      },
    },
    fetchImpl: (async () => {
      openAiAttempts += 1;
      if (openAiAttempts === 1) {
        return new Response("rate limit", { status: 429, headers: { "retry-after": "1" } });
      }
      if (openAiAttempts === 2) {
        throw new TypeError("fetch failed: ECONNRESET");
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"RetryOK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch,
  });
  assert.equal(openAiAttempts, 3);
  assert.equal(openAiText, "RetryOK");
  assert.ok(stages.some((s) => s.includes("429") && s.includes("重试")));

  // OpenAI-compatible: 529 overloaded -> 200 SSE
  let overloadAttempts = 0;
  let overloadText = "";
  await runApiTurn({
    profile: makeDummyProfile("openai-compatible"),
    modelId: "test-model",
    thoughtLevel: null,
    systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    maxToolRounds: 0,
    retrySleep: async () => {},
    callbacks: {
      onTextDelta: (d) => {
        overloadText += d;
      },
    },
    fetchImpl: (async () => {
      overloadAttempts += 1;
      if (overloadAttempts === 1) return new Response("overloaded", { status: 529 });
      return new Response(
        'data: {"choices":[{"delta":{"content":"OverloadOK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch,
  });
  assert.equal(overloadAttempts, 2);
  assert.equal(overloadText, "OverloadOK");

  // Legacy Anthropic protocol must be rejected without issuing any fetch call
  let blockedCalls = 0;
  await assert.rejects(
    () =>
      runApiTurn({
        profile: {
          ...makeDummyProfile("openai-compatible"),
          protocol: "anthropic" as unknown as ApiProviderProfile["protocol"],
          baseUrl: "https://api.anthropic.com",
        },
        modelId: "test-model",
        thoughtLevel: null,
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi" }],
        maxToolRounds: 0,
        retrySleep: async () => {},
        fetchImpl: (async () => {
          blockedCalls += 1;
          return new Response("unexpected", { status: 200 });
        }) as typeof fetch,
      }),
    /已禁用/
  );
  assert.equal(blockedCalls, 0);

  // Gemini: 503 -> 200 SSE
  let gemAttempts = 0;
  let gemText = "";
  await runApiTurn({
    profile: makeDummyProfile("gemini"),
    modelId: "test-model",
    thoughtLevel: null,
    systemPrompt: "sys",
    messages: [{ role: "user", content: "hi" }],
    maxToolRounds: 0,
    retrySleep: async () => {},
    callbacks: {
      onTextDelta: (d) => {
        gemText += d;
      },
    },
    fetchImpl: (async () => {
      gemAttempts += 1;
      if (gemAttempts === 1) return new Response("unavailable", { status: 503 });
      return new Response(
        'data: {"candidates":[{"content":{"parts":[{"text":"GemOK"}]},"finishReason":"STOP"}]}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as typeof fetch,
  });
  assert.equal(gemAttempts, 2);
  assert.equal(gemText, "GemOK");
});

test("buildApiChatHistory preserves latest summary & recent turns while bounding older images and chars", async () => {
  const dir = makeTempDir("veloom-hist-");
  try {
    const messages: MessageRecord[] = [
      {
        id: "sys-1",
        sessionId: "s1",
        role: "system",
        content: "前期关键结论：预算上限 50 万",
        thought: "",
        toolCalls: [],
        providerId: null,
        createdAt: "2026-12-01T00:00:00Z",
      },
    ];
    for (let i = 1; i <= 10; i += 1) {
      messages.push({
        id: `u-${i}`,
        sessionId: "s1",
        role: "user",
        content: `第 ${i} 轮提问：${"内容".repeat(200)}`,
        thought: "",
        toolCalls: [],
        attachments: [
          {
            id: `img-${i}`,
            kind: "image",
            name: `shot-${i}.png`,
            mimeType: "image/png",
            dataBase64: "AAAA",
          },
        ],
        providerId: "api:test",
        createdAt: `2026-12-01T00:${String(i).padStart(2, "0")}:00Z`,
      });
      messages.push({
        id: `a-${i}`,
        sessionId: "s1",
        role: "assistant",
        content: `第 ${i} 轮回复：${"回答".repeat(200)}`,
        thought: "",
        toolCalls: [],
        providerId: "api:test",
        createdAt: `2026-12-01T00:${String(i).padStart(2, "0")}:30Z`,
      });
    }

    const history = await buildApiChatHistory(
      messages,
      (m) => m.attachments ?? [],
      {
        projectRoot: dir,
        authorizedLocalPaths: new Set(),
        assertInsideProject: (p, r) => resolveProjectPath(r, p),
      },
      undefined,
      {
        maxMessages: 25,
        maxTotalChars: 12_000,
        maxHistoricalImages: 2,
        maxRecentImageMessages: 2,
      }
    );

    assert.ok(
      history.some((m) => m.content.includes("预算上限 50 万")),
      "must retain latest system summary"
    );
    assert.ok(
      history[history.length - 1].content.includes("第 10 轮回复"),
      "must keep most recent turn intact"
    );
    const totalImages = history.reduce((sum, m) => sum + (m.images?.length ?? 0), 0);
    assert.equal(totalImages, 2, "must cap historical images to budget");
    assert.ok(
      history.some((m) => m.content.includes("历史图片附件已省略")),
      "older image turns must downgrade to concise text placeholders"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Direct API workspace tools: edit_project_file, search_project_files, and SSRF-hardened web_fetch", async () => {
  // Targeted text edit pure behavior
  const ambig = applyTargetedTextEdit("foo bar foo", "foo", "baz", false);
  assert.equal(ambig.ok, false);
  const all = applyTargetedTextEdit("foo bar foo", "foo", "baz", true);
  assert.equal(all.ok, true);
  if (all.ok) {
    assert.equal(all.nextContent, "baz bar baz");
    assert.equal(all.replacements, 2);
  }

  // SSRF protection: blocks localhost, RFC1918, metadata IP, file://, credentials, DNS rebinding, private redirect
  for (const bad of [
    "http://127.0.0.1:8080/admin",
    "http://localhost/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/internal",
    "http://192.168.1.1/",
    "http://[::1]:3000/",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
  ]) {
    await assert.rejects(() => assertSafePublicHttpUrl(bad), /安全限制|仅支持|拒绝/);
  }
  await assert.rejects(
    () => assertSafePublicHttpUrl("https://rebind.example.com/", async () => [{ address: "127.0.0.1" }]),
    /内网\/保留地址/
  );

  // Readable HTML extraction & redirect SSRF block
  const extracted = extractReadableTextFromHtml(
    "<html><head><title>Q4 报告 &amp; 规划</title><style>.x{color:red}</style></head><body><h1>核心结论</h1><script>alert(1)</script><p>营收增长 28%</p></body></html>"
  );
  assert.equal(extracted.title, "Q4 报告 & 规划");
  assert.ok(extracted.text.includes("核心结论") && extracted.text.includes("营收增长 28%"));
  assert.ok(!extracted.text.includes("alert(1)") && !extracted.text.includes("color:red"));

  const page = await fetchPublicWebPage({
    url: "https://public.example.com/article",
    lookupImpl: async () => [{ address: "93.184.216.34" }],
    fetchImpl: (async () =>
      new Response("<html><head><title>Doc</title></head><body><p>Hello Veloom</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });
  assert.equal(page.title, "Doc");
  assert.equal(page.text, "Hello Veloom");

  await assert.rejects(
    () =>
      fetchPublicWebPage({
        url: "https://public.example.com/jump",
        lookupImpl: async (h) =>
          h === "public.example.com" ? [{ address: "93.184.216.34" }] : [{ address: "127.0.0.1" }],
        fetchImpl: (async () =>
          new Response("", {
            status: 302,
            headers: { location: "http://127.0.0.1:9222/json" },
          })) as typeof fetch,
      }),
    /安全限制/
  );

  // Full workspace toolset integration: edit_project_file + search_project_files respect protected patterns
  const projDir = makeTempDir("veloom-tools-");
  const draftsDir = makeTempDir("veloom-drafts-");
  try {
    writeFileSync(join(projDir, "plan.md"), "# 计划\n状态：草稿\n预算：10万\n", "utf8");
    writeFileSync(join(projDir, ".env"), "API_TOKEN=secret_plan_value\n", "utf8");

    const written: string[] = [];
    const toolset = await buildApiWorkspaceToolset({
      projectRoot: projDir,
      projectName: "TestProj",
      draftsDir,
      listMcpServers: async () => [],
      permissionPolicy: {
        autoApproveProjectReads: true,
        autoApproveProjectWrites: false,
        requireConfirmForShell: true,
        rememberSessionApprovals: true,
        protectedFilePatterns: [".env", "*.pem"],
        shellAllowPatterns: [],
        shellDenyPatterns: [],
        trustedExternalReadDirs: [],
      },
      authorize: async () => true,
      onDraft: async () => {},
      onWrite: (p) => written.push(p),
    });

    try {
      const searchRes = await toolset.executeTool("search_project_files", { query: "plan" });
      assert.ok(!searchRes.isError);
      assert.ok(!searchRes.outputText.includes("secret_plan_value"), "search must filter protected .env");

      const editRes = await toolset.executeTool("edit_project_file", {
        path: "plan.md",
        oldText: "状态：草稿",
        newText: "状态：已确认",
      });
      assert.ok(!editRes.isError, editRes.outputText);
      assert.equal(readFileSync(join(projDir, "plan.md"), "utf8"), "# 计划\n状态：已确认\n预算：10万\n");
      assert.equal(written.length, 1);

      const envEdit = await toolset.executeTool("edit_project_file", {
        path: ".env",
        oldText: "API_TOKEN",
        newText: "HACK",
      });
      assert.equal(envEdit.isError, true);
    } finally {
      await toolset.dispose();
    }
  } finally {
    rmSync(projDir, { recursive: true, force: true });
    rmSync(draftsDir, { recursive: true, force: true });
  }

  // Scheduled task permissions contract
  const baseTask = {
    externalPaths: [],
    permissions: {
      projectWrites: false,
      commands: false,
      externalMcp: false,
      nativeAgent: false,
      loomWrites: false,
    },
  } as unknown as ScheduledTaskRecord;
  assert.equal(allowsScheduledTool(baseTask, "search_project_files"), true);
  assert.equal(allowsScheduledTool(baseTask, "edit_project_file"), false);
  assert.equal(allowsScheduledTool(baseTask, "veloom_edit_xlsx"), false);
  assert.equal(allowsScheduledTool(baseTask, "veloom_edit_docx"), false);
  assert.equal(allowsScheduledTool(baseTask, "web_fetch"), false);
  const writableTask = {
    ...baseTask,
    permissions: { ...baseTask.permissions, projectWrites: true, externalMcp: true },
  } as ScheduledTaskRecord;
  assert.equal(allowsScheduledTool(writableTask, "edit_project_file"), true);
  assert.equal(allowsScheduledTool(writableTask, "veloom_edit_xlsx"), true);
  assert.equal(allowsScheduledTool(writableTask, "veloom_edit_docx"), true);
  assert.equal(allowsScheduledTool(writableTask, "web_fetch"), true);
});

test("In-place Office editors modify existing .xlsx and .docx while preserving styles and split XML runs", async () => {
  const dir = makeTempDir("veloom-office-edit-");
  try {
    // 1. Excel (.xlsx) in-place edit preserving styles & untouched sheet
    const xlsxPath = join(dir, "budget.xlsx");
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet("预算表");
    const hdr = s1.addRow(["项目", "金额"]);
    hdr.font = { bold: true, color: { argb: "FFFFFFFF" } };
    s1.addRow(["招聘", 100]);
    s1.addRow(["培训", 200]);
    s1.addRow(["合计", { formula: "SUM(B2:B3)" }]);
    const s2 = wb.addWorksheet("备注");
    s2.addRow(["保持不动"]);
    await wb.xlsx.writeFile(xlsxPath);

    const xlsxRes = await editXlsxInPlace(xlsxPath, [
      { op: "set_cell", sheet: "预算表", cell: "B2", value: 180 },
      { op: "set_cell", sheet: "预算表", cell: "B4", formula: "SUM(B2:B3)" },
      { op: "append_rows", sheet: "预算表", rows: [["差旅", 50]] },
      { op: "add_sheet", sheet: "明细", headers: ["编号", "说明"], rows: [[1, "新增项"]] },
    ]);
    assert.equal(xlsxRes.ok, true);
    assert.equal(xlsxRes.appliedOps, 4);

    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.readFile(xlsxPath);
    const rs1 = reloaded.getWorksheet("预算表")!;
    assert.equal(rs1.getRow(1).font?.bold, true, "header bold style must be preserved");
    assert.equal(rs1.getCell("B2").value, 180);
    assert.deepEqual(rs1.getCell("B4").value, { formula: "SUM(B2:B3)" });
    assert.equal(rs1.getCell("A5").value, "差旅");
    assert.equal(rs1.getCell("B5").value, 50);
    assert.equal(reloaded.getWorksheet("备注")!.getCell("A1").value, "保持不动");
    assert.equal(reloaded.getWorksheet("明细")!.getCell("B2").value, "新增项");

    // 2. Word (.docx) in-place edit handling split <w:t> runs + headers + XML escaping
    const splitXml =
      "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>{{</w:t></w:r><w:r><w:t>合同</w:t></w:r><w:r><w:t>金额}}</w:t></w:r></w:p>";
    const xmlReplaced = replaceTextInWordXml(splitXml, "{{合同金额}}", "¥120,000 & 税费", true);
    assert.equal(xmlReplaced.count, 1);
    assert.ok(xmlReplaced.xml.includes("<w:b/>"), "bold run property must survive replacement");
    assert.ok(xmlReplaced.xml.includes("¥120,000 &amp; 税费"), "XML entities must be escaped");

    const docxPath = join(dir, "contract.docx");
    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
        "</Types>"
    );
    zip.file(
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        "</Relationships>"
    );
    zip.file(
      "word/document.xml",
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        splitXml +
        "<w:sectPr/></w:body></w:document>"
    );
    zip.file(
      "word/header1.xml",
      '<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        "<w:p><w:r><w:t>甲方：{{公司名}}</w:t></w:r></w:p></w:hdr>"
    );
    writeFileSync(docxPath, await zip.generateAsync({ type: "nodebuffer" }));

    const docxRes = await editDocxInPlace(docxPath, [
      { op: "replace_text", find: "{{合同金额}}", replace: "人民币 50 万元 <含税>" },
      { op: "replace_text", find: "{{公司名}}", replace: "星河科技有限公司" },
      { op: "append_paragraph", text: "补充条款：本合同自双方盖章之日起生效。", headingLevel: 2 },
    ]);
    assert.equal(docxRes.ok, true);
    assert.equal(docxRes.replacements, 2);
    assert.equal(docxRes.appendedParagraphs, 1);

    const extractedDoc = await mammoth.extractRawText({ path: docxPath });
    assert.ok(extractedDoc.value.includes("人民币 50 万元 <含税>"));
    assert.ok(extractedDoc.value.includes("补充条款：本合同自双方盖章之日起生效。"));

    const checkZip = await JSZip.loadAsync(readFileSync(docxPath));
    const hdrAfter = await checkZip.file("word/header1.xml")!.async("text");
    assert.ok(hdrAfter.includes("星河科技有限公司"), "header placeholder must be replaced");
    const docAfter = await checkZip.file("word/document.xml")!.async("text");
    assert.ok(
      docAfter.indexOf("补充条款") < docAfter.lastIndexOf("<w:sectPr"),
      "appended paragraph must precede sectPr"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Scanned PDF detection and multimodal/OCR fallback compile real image-only PDFs cleanly", async () => {
  const normal = assessPdfTextLayer([
    {
      number: 1,
      totalPages: 2,
      text: "这是一份包含完整文字层的正式业务文档，用于验证非扫描 PDF 不会被误判为扫描件。",
    },
    { number: 2, totalPages: 2, text: "第二页同样包含充分的业务条款、数据说明与里程碑安排。" },
  ]);
  assert.equal(normal.isLikelyScanned, false);
  assert.ok(normal.extractedText?.includes("[第 1 页]"));

  const scanned = assessPdfTextLayer([
    { number: 1, totalPages: 2, text: "" },
    { number: 2, totalPages: 2, text: "   " },
  ]);
  assert.equal(scanned.isLikelyScanned, true);

  const dir = makeTempDir("veloom-pdf-scan-");
  const cacheDir = makeTempDir("veloom-pdf-cache-");
  try {
    const pdfPath = join(dir, "scanned-seal.pdf");
    writeFileSync(pdfPath, makeMinimalSinglePageVectorPdf());

    const fallback = await extractScannedPdfFallback(pdfPath, { maxPages: 2, cacheDir });
    if (process.platform === "darwin") {
      assert.notEqual(
        fallback.method,
        "none",
        "macOS must render scanned PDF page via swift_vision/pdftoppm/sips/qlmanage"
      );
      assert.ok(fallback.images.length >= 1, "must produce at least one rendered page image");
      assert.ok(fallback.images[0].data.length > 100);
    }

    const compiled = await compileFileAttachmentForPrompt({
      attachment: {
        id: "pdf-att-1",
        kind: "file",
        name: "scanned-seal.pdf",
        path: pdfPath,
        relativePath: "scanned-seal.pdf",
      },
      projectRoot: dir,
      authorizedLocalPaths: new Set([pdfPath]),
      assertInsideProject: (p, r) => resolveProjectPath(r, p),
      remainingImageBudget: 4,
    });
    assert.ok(compiled.textRef.includes("扫描件/图片型 PDF"));
    if (process.platform === "darwin") {
      assert.ok(compiled.images.length >= 1, "compiled prompt must attach rendered scanned PDF page image");
      assert.ok(compiled.textRef.includes("<attached_visual_images>"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("Excel structural edits preserve qualified ranges and reject unresolvable references before publishing", async () => {
  const dir = makeTempDir("veloom-office-formulas-");
  const path = join(dir, "formulas.xlsx");
  try {
    const book = new ExcelJS.Workbook();
    const data = book.addWorksheet("数据");
    data.addRows([[10], [20], [30], [40]]);
    const summary = book.addWorksheet("Summary");
    summary.getCell("A1").value = { formula: "SUM(数据!$A$2:A4)", result: 90 };
    summary.getCell("B1").value = { formula: 'IF(数据!A3>0,"数据!A2","")' };
    summary.getCell("D1").value = { formula: 'SUMIFS(数据!$A$2:A4,数据!$A$2:A4,">10")' };
    await book.xlsx.writeFile(path);
    await editXlsxInPlace(path, [
      { op: "rename_sheet", sheet: "数据", newName: "Jon's Data" },
      { op: "delete_rows", sheet: "Jon's Data", startRow: 1, count: 1 },
    ]);
    const restored = new ExcelJS.Workbook();
    await restored.xlsx.readFile(path);
    assert.equal(restored.getWorksheet("Summary")!.getCell("A1").formula, "SUM('Jon''s Data'!$A$1:A3)");
    assert.equal(
      restored.getWorksheet("Summary")!.getCell("B1").formula,
      "IF('Jon''s Data'!A2>0,\"数据!A2\",\"\")"
    );
    assert.equal(
      restored.getWorksheet("Summary")!.getCell("D1").formula,
      "SUMIFS('Jon''s Data'!$A$1:A3,'Jon''s Data'!$A$1:A3,\">10\")"
    );
    const original = readFileSync(path);
    // Deleting row 2 destroys single-cell reference 'Jon''s Data'!A2 in B1 -> must reject atomically
    await assert.rejects(
      editXlsxInPlace(path, [
        { op: "set_cell", sheet: "Summary", cell: "C1", value: 123 },
        { op: "delete_rows", sheet: "Jon's Data", startRow: 2, count: 1 },
      ]),
      /引用的单元格将被删除/
    );
    assert.deepEqual(readFileSync(path), original);
    // Deleting all rows covered by range $A$1:A3 must also reject atomically
    await assert.rejects(
      editXlsxInPlace(path, [
        { op: "set_cell", sheet: "Summary", cell: "B1", value: null },
        { op: "delete_rows", sheet: "Jon's Data", startRow: 1, count: 3 },
      ]),
      /引用的单元格将被删除/
    );
    assert.deepEqual(readFileSync(path), original);
    await assert.rejects(
      editXlsxInPlace(path, [
        { op: "set_cell", sheet: "Summary", cell: "C1", formula: 'INDIRECT("A1")' },
        { op: "rename_sheet", sheet: "Jon's Data", newName: "New" },
      ]),
      /无法安全调整/
    );
    assert.deepEqual(readFileSync(path), original);
    // Deleting boundary row 1 of range $A$1:A3 shrinks the range like Excel ($A$1:A2) while shifting A2 -> A1
    await editXlsxInPlace(path, [{ op: "delete_rows", sheet: "Jon's Data", startRow: 1, count: 1 }]);
    await restored.xlsx.readFile(path);
    assert.equal(restored.getWorksheet("Summary")!.getCell("A1").formula, "SUM('Jon''s Data'!$A$1:A2)");
    assert.equal(
      restored.getWorksheet("Summary")!.getCell("B1").formula,
      "IF('Jon''s Data'!A1>0,\"数据!A2\",\"\")"
    );
    await editXlsxInPlace(path, [
      { op: "set_cell", sheet: "Summary", cell: "A1", value: null },
      { op: "set_cell", sheet: "Summary", cell: "B1", value: null },
      { op: "set_cell", sheet: "Summary", cell: "D1", value: null },
      { op: "delete_rows", sheet: "Jon's Data", startRow: 2, count: 1 },
    ]);
    await restored.xlsx.readFile(path);
    assert.equal(restored.getWorksheet("Jon's Data")!.rowCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
