import assert from "node:assert/strict";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { resolveEntityAliases } from "@veloom/context-loom/lite/LoomEntityAliases";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  buildMemoryDrawerView,
  rebindEntityAlias,
  unbindEntityAlias,
  withdrawMemoryFact,
} from "@veloom/context-loom/lite/LoomMemoryDrawer";
import {
  createManualStylePreference,
  registerOutboundFollowUp,
  resolveOutboundFollowUpOnInboundReply,
} from "@veloom/context-loom/lite/LoomOutboundFollowUp";
import { buildPreMeetingBrief, listUpcomingMeetings } from "@veloom/context-loom/lite/LoomPreMeetingBrief";
import { permitted, type Card, type Fact } from "@veloom/context-loom/lite/LoomWork";
import { extractCitationAudioSeconds } from "@veloom/shared/DocDictationHelpers.js";
import { sanitizeEmailHtmlOffline } from "@veloom/shared/EmlDocumentReader.js";
import {
  buildSandboxHtmlDocument,
  buildSandboxResponseCsp,
  injectSrcDocCsp,
  parseSandboxRequestUrl,
} from "@veloom/shared/HtmlPreviewCsp.js";
import {
  extractOle2WorkbookStream,
  LegacyXlsNeedsSofficeError,
  parseBiff8WorkbookStream,
} from "@veloom/shared/LegacyXlsBiff8.js";
import { parseLegacyXlsBuffer } from "@veloom/shared/LegacyXlsReader.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { MutableTimelineAccumulator } from "@veloom/shared/Timeline.js";
import type { ApiProviderProfile, PromptAttachment, VeloomApi } from "@veloom/shared/Types.js";
import {
  sanitizeWorksheetTitle,
  saveMarkdownTableXlsxToDialogPath,
} from "../apps/desktop/src/ChatTableExportXlsx.js";
import {
  compareWorkspaceDocuments,
  extractPdfPageNumber,
} from "../apps/desktop/src/DocumentCompareEngine.js";
import {
  compareWorkbooks,
  loadSpreadsheetForCompare,
} from "../apps/desktop/src/DocumentCompareSpreadsheet.js";
import {
  createDynamicToolPiiShield,
  isLocalEndpointOrigin,
  isVettedLocalToolForPiiUnmask,
  listEgressLedger,
  maskDynamicToolOutput,
  prepareTurnEgressContext,
} from "../apps/desktop/src/EgressLedgerService.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  enrichQuickInboxInputWithMediaTranscripts,
  ingestMarkdownRecordToLoomi,
  transcribeWorkspaceMediaToMarkdown,
} from "../apps/desktop/src/MediaTranscriptIngest.js";
import { buildDetachedWorkbenchApi } from "../apps/desktop/src/PreloadDetachedWorkbench.js";
import { safeExtractZipArchive } from "../apps/desktop/src/SafeArchiveExtract.js";
import {
  MAX_SCOPED_PAGE_INTERVALS,
  readScopedStructuredDocument,
} from "../apps/desktop/src/ScopedDocumentRead.js";
import { buildFfmpegTranscodeLaunch } from "../apps/desktop/src/SpeechAudioFile.js";
import {
  collectAttachmentTexts,
  resolveChatTurnPrivacyDecision,
} from "../apps/desktop/src/TurnPrivacyRouter.js";
import { packWorkspaceCleanZip } from "../apps/desktop/src/WorkspaceBatchPackOps.js";
import { extractWorkspaceZipToSubfolder } from "../apps/desktop/src/WorkspaceZipPreview.js";
import {
  buildBiff8DateWorkbook,
  buildOle2HeaderBuffer,
  createMediaIngestTestHost,
  ingestPersonalCalendarEvent,
  installElectronStubHook,
  makeTempDir,
  seedLoomThreeMemberAliasSources,
  writeSingleEntryZip,
} from "./fixtures/AuditHardeningFixtures.js";

installElectronStubHook();

const { CoreReadSession } = await import("../apps/desktop/src/CoreReadSession.js");
const { createDirectSteerHandlers } = await import("../apps/desktop/src/DirectTurnSteer.js");

// 1. EML Sanitizer & Script-Free Sandbox (#56 P0 #1, #55 P1 #2)
test("EML sanitizer blocks <style> breakout, CSS hex escapes, image-set, bad attrs, and unwraps <html>/<body>", () => {
  const crafted = `<!DOCTYPE html><html lang="en"><head><style>
    </st/* */yle><script>alert(1)</script><img src="https://evil.com/px.gif">
    @\\69 mport "https://evil.com/t.css";
    @import "local.css";
    .a { background: u\\72 l(https://evil.com/px.png); }
    .b { background-image: image-set("https://evil.com/s.png" 1x); }
    .c { background-image: -webkit-image-set(url("https://evil.com/w.png") 2x); }
    .ok { background: url("data:image/png;base64,iVBORw0KGgo="); }
  </style></head><body background="https://evil.com/body-bg.png">
    <p foo"bar="x" bad:attr="1" class="ok">Hello Email</p>
  </body></html>`;
  const res = sanitizeEmailHtmlOffline(crafted);
  assert.equal(/<script/i.test(res.sanitizedHtml), false);
  assert.equal(/<\/style>\s*<script/i.test(res.sanitizedHtml), false);
  for (const forbidden of [
    "evil.com/px.png",
    "evil.com/t.css",
    "local.css",
    "evil.com/s.png",
    "evil.com/w.png",
    "bad:attr",
    'foo"bar',
  ]) {
    assert.equal(res.sanitizedHtml.includes(forbidden), false, `Forbidden token survived: ${forbidden}`);
  }
  assert.equal(/<\/?(?:html|body)\b/i.test(res.sanitizedHtml), false);
  assert.ok(res.sanitizedHtml.includes("data:image/png;base64,iVBORw0KGgo="));
  assert.ok(res.sanitizedHtml.includes('class="ok"') && res.sanitizedHtml.includes("Hello Email"));
  assert.ok(res.blockedRemoteImagesCount >= 5);
});

test("SurfaceSandbox enforces script-src 'none' and strict URL parsing for ?noscript=1", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  assert.deepEqual(parseSandboxRequestUrl(`veloom-app://sandbox/${uuid}?noscript=1`), {
    baseUrl: `veloom-app://sandbox/${uuid}`,
    noscript: true,
  });
  assert.deepEqual(parseSandboxRequestUrl(`veloom-app://sandbox/${uuid}`), {
    baseUrl: `veloom-app://sandbox/${uuid}`,
    noscript: false,
  });
  assert.equal(parseSandboxRequestUrl(`veloom-app://sandbox/${uuid}?foo=bar`), null);
  assert.equal(parseSandboxRequestUrl(`veloom-app://sandbox/${uuid}#frag`), null);
  const strictCsp = buildSandboxResponseCsp(true);
  assert.ok(strictCsp.includes("script-src 'none'"));
  assert.equal(/script-src[^;]*unsafe-inline/.test(strictCsp), false);
  assert.equal(strictCsp.includes("allow-scripts"), false);
  assert.equal(
    buildSandboxHtmlDocument({
      html: "<body><p>Mail</p></body>",
      mode: "raw",
      inlineStage: true,
      noscript: true,
    }).includes("<script"),
    false
  );
  assert.ok(injectSrcDocCsp("<p>Mail</p>", { noscript: true }).includes("script-src 'none'"));
});

// 2. Privacy Mode & PII Shield Hardening (#56 P0 #2, P1 #4, #5, #9; #57 P0 #3)
test("ReversiblePiiShield stream unmasker handles trailing '{' within 24 chars after a closed placeholder", () => {
  const shield = createReversiblePiiShield();
  const masked = shield.mask("Send to alice@corp.com and bob@corp.com");
  assert.ok(masked.text.includes("{{EMAIL_1}}") && masked.text.includes("{{EMAIL_2}}"));
  const u = shield.createStreamUnmasker();
  assert.equal(u.push("{{EMAIL_1}} {") + u.push("{EMAIL_2}}") + u.flush(), "alice@corp.com bob@corp.com");
});

test("EgressLedgerService masks LAN/.local endpoints, enforces vetted tool unmask allowlist, and masks tool output & recovered history", () => {
  assert.equal(isLocalEndpointOrigin("http://192.168.1.50:11434/v1"), false);
  assert.equal(isLocalEndpointOrigin("http://10.0.0.8:8000/v1"), false);
  assert.equal(isLocalEndpointOrigin("http://macbook.local:11434/v1"), false);
  assert.equal(isLocalEndpointOrigin("http://127.0.0.1:11434/v1"), true);
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE egress_ledger (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, provider_id TEXT, model_id TEXT, endpoint_origin TEXT, local_path TEXT, scope_summary TEXT, pii_shield_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`
  );
  try {
    const lanHistory = [{ content: "手机 13800138000 邮箱 alice@corp.com" }];
    const ctx = prepareTurnEgressContext({
      db,
      enabledPiiShield: true,
      sessionId: "sess-lan",
      turnId: "turn-1",
      providerId: "api:lan",
      modelId: "qwen",
      baseUrl: "http://192.168.1.50:11434/v1",
      attachedPaths: [],
      outboundText: lanHistory[0]!.content,
      messages: lanHistory,
    });
    assert.ok(ctx.shield && !lanHistory[0]!.content.includes("13800138000"));
    assert.equal(listEgressLedger(db, { sessionId: "sess-lan" }).length, 1);

    const loopbackCtx = prepareTurnEgressContext({
      db,
      enabledPiiShield: true,
      sessionId: "sess-loopback",
      turnId: "turn-2",
      providerId: "api:local",
      modelId: "qwen",
      baseUrl: "http://127.0.0.1:11434/v1",
      attachedPaths: [],
      outboundText: "邮箱 secret@corp.com",
    });
    assert.ok(loopbackCtx.maskedText.includes("{{EMAIL_1}}"));
    assert.equal(listEgressLedger(db, { sessionId: "sess-loopback" }).length, 1);

    assert.equal(isVettedLocalToolForPiiUnmask("read_project_file"), true);
    assert.equal(isVettedLocalToolForPiiUnmask("veloom_read_document"), true);
    for (const risky of [
      "web_search",
      "mcp__slack__post_message",
      "veloom_browser_navigate",
      "veloom_run_command",
      "python",
    ]) {
      assert.equal(isVettedLocalToolForPiiUnmask(risky), false);
    }
    const phoneToken = /\{\{PHONE_\d+\}\}/.exec(lanHistory[0]!.content)![0];
    assert.equal(
      (ctx.unmaskArgsForTool("read_project_file", { query: phoneToken }) as { query: string }).query,
      "13800138000"
    );
    assert.equal(
      (ctx.unmaskArgsForTool("web_search", { query: phoneToken }) as { query: string }).query,
      phoneToken
    );
    assert.equal(
      (ctx.unmaskArgsForTool("mcp__github__create_issue", { body: phoneToken }) as { body: string }).body,
      phoneToken
    );
    assert.equal(
      (ctx.unmaskArgsForTool("veloom_run_command", { cmd: phoneToken }) as { cmd: string }).cmd,
      phoneToken
    );

    const maskedOut = ctx.maskToolOutput("Read file: 手机 13912345678, email bob@corp.com");
    assert.equal(maskedOut.includes("13912345678") || maskedOut.includes("bob@corp.com"), false);
    const recovered = [{ content: "Recovered history 手机 13800138000" }];
    assert.ok(ctx.maskMessages(recovered) >= 1 && !recovered[0]!.content.includes("13800138000"));

    // Dynamic PII tool output on an initially-unshielded cloud turn activates shield + taints session + unmasks stream
    const unshieldedCloud = prepareTurnEgressContext({
      db,
      enabledPiiShield: false,
      sessionId: "sess-dyn-cloud",
      turnId: "turn-dyn-1",
      providerId: "api:cloud",
      modelId: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
      attachedPaths: [],
      outboundText: "Read notes/client.txt and summarize",
    });
    assert.equal(unshieldedCloud.shield, null);
    let taintedCount = 0;
    assert.equal(
      maskDynamicToolOutput({
        egressCtx: unshieldedCloud,
        privacyModeEnabled: true,
        outputText: "Ordinary summary without secrets",
        onPrivacyTriggered: () => {
          taintedCount += 1;
        },
      }),
      "Ordinary summary without secrets"
    );
    assert.equal(unshieldedCloud.shield, null);
    assert.equal(taintedCount, 0);

    const dynMasked = maskDynamicToolOutput({
      egressCtx: unshieldedCloud,
      privacyModeEnabled: true,
      outputText: "Client 手机 13800138000 key sk-1234567890abcdefghijklmnop1234567890",
      onPrivacyTriggered: () => {
        taintedCount += 1;
      },
    });
    assert.equal(taintedCount, 1);
    assert.ok(unshieldedCloud.shield !== null);
    assert.equal(dynMasked.includes("13800138000") || dynMasked.includes("sk-1234567890"), false);
    const dynPhoneTok = /\{\{PHONE_\d+\}\}/.exec(dynMasked)![0];
    assert.equal(
      (unshieldedCloud.streamUnmasker?.push(`Reply: ${dynPhoneTok}`) ?? "") +
        (unshieldedCloud.streamUnmasker?.flush() ?? ""),
      "Reply: 13800138000"
    );

    const unshieldedLocal = prepareTurnEgressContext({
      db,
      enabledPiiShield: false,
      sessionId: "sess-dyn-local",
      turnId: "turn-dyn-2",
      providerId: "api:local",
      modelId: "qwen",
      baseUrl: "http://127.0.0.1:11434/v1",
      attachedPaths: [],
      outboundText: "Read notes/client.txt",
    });
    assert.equal(
      maskDynamicToolOutput({
        egressCtx: unshieldedLocal,
        privacyModeEnabled: true,
        outputText: "Client 手机 13800138000",
      }),
      "Client 手机 13800138000"
    );
    assert.equal(unshieldedLocal.shield, null);

    // Loomi dynamic tool shield activates mid-turn on cloud PII tool output and unmasks vetted present args + stream
    const loomiDyn = createDynamicToolPiiShield({
      initialEnabled: false,
      privacyModeEnabled: true,
      isCloudModel: true,
      extraVettedToolNames: new Set(["loomi_present"]),
    });
    assert.equal(loomiDyn.maskToolOutput("clean text"), "clean text");
    assert.equal(loomiDyn.shield, null);
    const loomiMasked = loomiDyn.maskToolOutput("客户手机 13912345678 邮箱 vip@corp.com");
    assert.ok(loomiDyn.shield !== null);
    assert.equal(loomiMasked.includes("13912345678") || loomiMasked.includes("vip@corp.com"), false);
    const loomiTok = /\{\{PHONE_\d+\}\}/.exec(loomiMasked)![0];
    assert.equal(
      (loomiDyn.unmaskArgsForTool("loomi_present", { summary: loomiTok }) as { summary: string }).summary,
      "13912345678"
    );
    assert.equal(
      (loomiDyn.unmaskArgsForTool("web_search", { query: loomiTok }) as { query: string }).query,
      loomiTok
    );
    assert.equal(loomiDyn.pushStream(`OK ${loomiTok}`) + loomiDyn.flushStream(), "OK 13912345678");
  } finally {
    db.close();
  }
});

test("TurnPrivacyRouter fixes same-provider model switch, inspects pasted_text/docScope.excerpt, and preserves session taint across restart", async () => {
  const gw: ApiProviderProfile = {
    id: "gw",
    name: "Gateway",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "k",
    models: ["local-qwen", "gpt-4o"],
    defaultModel: "local-qwen",
    enabled: true,
  };
  const makeRt = () =>
    ({
      cachedPreferences: {
        privacyModeEnabled: true,
        privacyProviderId: "api:gw",
        privacyModelId: "local-qwen",
        privacyThoughtLevel: null,
      },
      configStore: { listApiProfiles: async () => [gw] },
    }) as unknown as MainRuntime;

  const sameProv = await resolveChatTurnPrivacyDecision({
    rt: makeRt(),
    sessionId: "sess-gw",
    projectId: "p1",
    currentProviderId: "api:gw",
    currentModelId: "gpt-4o",
    currentProfile: gw,
    text: "请记录手机号 13800138000",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.equal(sameProv.triggered, true);
  assert.equal(sameProv.routedToPrivacyModel, true);
  assert.equal(sameProv.targetOverride?.modelId, "local-qwen");

  const pastedAtt: PromptAttachment = {
    id: "pasted-1",
    kind: "pasted_text",
    name: "Pasted",
    previewText: "API key sk-1234567890abcdefghijklmnop1234567890",
  };
  const scopedAtt: PromptAttachment = {
    id: "file-1",
    kind: "file",
    name: "contract.pdf",
    path: "/tmp/contract.pdf",
    docScope: { kind: "pdf", label: "P1", excerpt: "联系电话 13912345678" },
  };
  assert.equal(collectAttachmentTexts([pastedAtt, scopedAtt]).length, 2);

  const excerptDec = await resolveChatTurnPrivacyDecision({
    rt: makeRt(),
    sessionId: "sess-excerpt",
    projectId: "p1",
    currentProviderId: "api:gw",
    currentModelId: "gpt-4o",
    currentProfile: gw,
    text: "summarize this",
    attachments: [scopedAtt],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.equal(excerptDec.triggered, true);
  assert.ok(excerptDec.reasons.includes("strong_pii"));

  const afterRestart = await resolveChatTurnPrivacyDecision({
    rt: makeRt(),
    sessionId: "sess-restarted",
    projectId: "p1",
    currentProviderId: "api:gw",
    currentModelId: "gpt-4o",
    currentProfile: gw,
    text: "summarize what I sent earlier",
    attachments: [],
    attachedPaths: [],
    priorMessages: [{ role: "user", content: "我的手机号是 13800138000" }],
    hasLocalOnlyOverride: false,
  });
  assert.equal(afterRestart.triggered, true);
  assert.equal(afterRestart.routedToPrivacyModel, true);
});

test("DirectTurnSteer masks text-only mid-stream steers and CoreReadSession fails closed on unavailable privacyRoute", async () => {
  const egressCtx = prepareTurnEgressContext({
    db: null,
    enabledPiiShield: true,
    sessionId: "s-steer",
    turnId: "t-steer",
    providerId: "api:cloud",
    modelId: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    attachedPaths: [],
    outboundText: "Initial prompt",
  });
  const handlers = createDirectSteerHandlers({
    rt: { cachedPreferences: { privacyModeEnabled: true } } as unknown as MainRuntime,
    sessionId: "s-steer",
    projectId: "p1",
    projectRoot: "/tmp",
    providerId: "api:cloud",
    modelId: "gpt-4o",
    loomReferenceEnabled: false,
    brief: false,
    signal: new AbortController().signal,
    blockAccumulator: new MutableTimelineAccumulator(),
    consumeHandoffNotice: () => {},
    imageAccess: {
      projectRoot: "/tmp",
      signal: new AbortController().signal,
      dataDir: "/tmp",
      authorizedLocalPaths: new Set(),
      assertInsideProject: async (p) => p,
    },
    resolveMentions: async (a) => a,
    sessionAuthorizedPaths: new Set(),
    onUserMessageSaved: () => {},
    egressCtx,
  });
  const maskedMsg = await handlers.resolveInboxItemsForModel([
    {
      id: "steer-1",
      kind: "steer",
      text: "补充手机号 13800138000 邮箱 alice@corp.com",
      createdAt: Date.now(),
    },
  ]);
  assert.ok(
    maskedMsg && !maskedMsg.content.includes("13800138000") && !maskedMsg.content.includes("alice@corp.com")
  );
  assert.ok(maskedMsg.content.includes("{{PHONE_1}}"));

  const access = {
    auth: {
      revision: 1,
      selection: { name: "owner", paused: [], projectIds: [], personalProjectIds: [] },
      bindings: [{ source: "mail:1", category: "mail", account: "a", label: "Mail", localOnly: false }],
    },
    options: { unavailable: false, projects: [] },
    routes: {
      primary: {
        kind: "api",
        provider: "api:cloud",
        model: "gpt-4o",
        profile: { id: "cloud", baseUrl: "https://api.openai.com/v1", enabled: true },
        privacy: { kind: "api", provider: "api:priv", model: "local-qwen", unavailable: "隐私模型未就绪" },
      },
      readers: {},
    },
  } as unknown as ConstructorParameters<typeof CoreReadSession>[1];
  const session = new CoreReadSession(
    {
      cachedPreferences: { privacyModeEnabled: true },
      db: { recordUsageEvent: () => {} },
    } as unknown as MainRuntime,
    access,
    async () => access
  );
  try {
    const completeFn = (
      session as unknown as { complete: (req: unknown, signal: AbortSignal) => Promise<unknown> }
    ).complete.bind(session);
    await assert.rejects(
      () =>
        completeFn(
          { stage: "S2", system: "sys", input: "客户手机 13800138000，身份证 110105199001011234", hash: "h" },
          new AbortController().signal
        ),
      /隐私模型未就绪/
    );
  } finally {
    session.close();
  }
});

// 3. OLE2/BIFF8 Security + Date/Formula Fidelity (#56 P0 #3; #57 P1 #8c)
test("LegacyXlsBiff8 rejects invalid miniSectorShift, caps DIFAT amplification, and decodes 1900/1904 dates + XML ss:Formula", async () => {
  assert.throws(
    () => extractOle2WorkbookStream(buildOle2HeaderBuffer({ sectorShift: 9, miniSectorShift: 31 })),
    LegacyXlsNeedsSofficeError
  );
  assert.throws(
    () => extractOle2WorkbookStream(buildOle2HeaderBuffer({ sectorShift: 9, miniSectorShift: 9 })),
    LegacyXlsNeedsSofficeError
  );
  const difatBomb = buildOle2HeaderBuffer({
    sectorShift: 12,
    miniSectorShift: 6,
    firstDifatSector: 1,
    numDifatSectors: 5000,
    totalSectors: 4,
  });
  for (let i = 0; i < 1023; i += 1) difatBomb.writeUInt32LE(0, 2 * 4096 + i * 4);
  difatBomb.writeUInt32LE(0xfffffffe, 2 * 4096 + 1023 * 4);
  for (let i = 0; i < 1024; i += 1) difatBomb.writeUInt32LE(0xfffffffe, 4096 + i * 4);
  assert.throws(() => extractOle2WorkbookStream(difatBomb), LegacyXlsNeedsSofficeError);

  const biff1900 = parseBiff8WorkbookStream(buildBiff8DateWorkbook(45658, false));
  assert.equal(biff1900[0]?.rows.get(1)?.[0]?.text, "2025-01-01");
  assert.equal(biff1900[0]?.rows.get(1)?.[1]?.text, "123.5");
  assert.equal(
    parseBiff8WorkbookStream(buildBiff8DateWorkbook(44196, true, "yyyy-mm-dd"))[0]?.rows.get(1)?.[0]?.text,
    "2025-01-01"
  );

  const dir = await makeTempDir("veloom-xls-date-");
  try {
    const xlsxPath = join(dir, "sample.xlsx");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sheet1");
    ws.getCell("A1").value = new Date(Date.UTC(2025, 0, 1));
    ws.getCell("B1").value = { formula: "SUM(C1:C2)", result: 30 };
    await wb.xlsx.writeFile(xlsxPath);

    const xmlXls = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Sheet1"><Table><Row><Cell><Data ss:Type="String">2025-01-01</Data></Cell><Cell ss:Formula="=SUM(C1:C2)"><Data ss:Type="Number">30</Data></Cell></Row></Table></Worksheet></Workbook>`;
    const xmlPath = join(dir, "sample.xls");
    await writeFile(xmlPath, xmlXls, "utf8");
    assert.equal(
      parseLegacyXlsBuffer(Buffer.from(xmlXls, "utf8")).sheets[0]?.rows.get(1)?.[1]?.formula,
      "=SUM(C1:C2)"
    );

    const [xlsxSheets, xlsSheets] = await Promise.all([
      loadSpreadsheetForCompare(xlsxPath),
      loadSpreadsheetForCompare(xmlPath),
    ]);
    const diff = compareWorkbooks(xlsxSheets, xlsSheets, "coordinate");
    assert.equal(diff.addedCount + diff.removedCount + diff.modifiedCount, 0);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

// 4. Loom Memory, Alias Unbind, Pre-Meeting Brief & Style Rules
test("Loom transitive 3-node Alias Unbind, full-tier manual style rules + preference_json preservation, outbound watch & Pre-Meeting Brief", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.UTC(2026, 11, 31, 9, 0, 0);
  const addCal = (
    sourceId: string,
    extObj: string,
    title: string,
    startMs: number,
    attendees?: string[],
    opts?: { occurredAt?: number; durationMs?: number }
  ) => ingestPersonalCalendarEvent(store, now, sourceId, extObj, title, startMs, attendees, opts);

  try {
    seedLoomThreeMemberAliasSources(store, now);

    const unbindFactId = unbindEntityAlias(store, "work", "alice@corp.com", "小艾", now);
    const aliases = resolveEntityAliases(store.db, { domain: "work", external: false, now: now + 1000 });
    assert.equal(aliases.areVerifiedSameEntity("alice@corp.com", "小艾"), false);
    assert.throws(() => rebindEntityAlias(store, unbindFactId, now + 2000, "personal"), /未找到/);

    const styleId = createManualStylePreference(store, {
      domain: "work",
      scopeTarget: "boss@corp.com",
      styleCategory: "reporting",
      text: "先给结论再给数据",
      now,
    });
    const styleRow = store.db
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=?")
      .get(styleId) as unknown as Fact;
    assert.equal(permitted(store.db, styleRow, true), true);
    const correctedId = store.correct(styleId, "先给核心结论，再列关键指标", undefined, now + 500);
    const edited = buildMemoryDrawerView(store, "work", now + 1000).rulesAndPreferences.find(
      (f) => f.id === correctedId
    );
    assert.equal(edited?.styleCategory, "reporting");
    assert.throws(() => withdrawMemoryFact(store, correctedId, now + 1500, "personal"), /找不到/);

    const cardId = store.card(
      {
        domain: "work",
        card_state: "open",
        title: "发送报价邮件",
        status_badge: "待发",
        due_label: "",
        prepared_summary: "",
        facets_json: "{}",
        initial_snap_json: "{}",
        dedupe_key: "new-outbound-1",
      },
      now
    );
    const card = store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(cardId) as unknown as Card;
    assert.equal(
      registerOutboundFollowUp(store, {
        card,
        draft: {
          id: "d-1",
          revision: 1,
          sourceRef: "",
          bodyText: "请确认报价",
          subject: "Q1 报价单",
          channel: "email",
          recipient: "client@partner.com",
          followUpExpectation: { expectsReply: true },
        },
        receiptOriginalId: "receipt-1",
        now,
      }).tracked,
      true
    );
    assert.equal(
      resolveOutboundFollowUpOnInboundReply(
        store.db,
        {
          originalId: "in-other",
          domain: "work",
          sourceId: "mail:work",
          threadKey: "th-other",
          originClass: "direct",
          occurredAt: now + 60_000,
          actorId: "other@random.com",
          title: "Newsletter",
        },
        now + 60_000
      ).length,
      0
    );
    assert.equal(
      resolveOutboundFollowUpOnInboundReply(
        store.db,
        {
          originalId: "in-client",
          domain: "work",
          sourceId: "mail:work",
          threadKey: "th-new-1",
          originClass: "direct",
          occurredAt: now + 120_000,
          actorId: "client@partner.com",
          title: "Re: Q1 报价单",
        },
        now + 120_000
      ).length,
      1
    );

    store.source({
      source_id: "cal:personal-local",
      category: "calendar",
      domain: "personal",
      collection_state: "active",
      access_tier: "local_only",
    });
    store.source({
      source_id: "cal:personal-paused",
      category: "calendar",
      domain: "personal",
      collection_state: "active",
      access_tier: "full",
    });
    // 200 future recurring instances sharing sync timestamp `occurred_at = now` must not starve
    // imminent or in-progress meetings whose `occurred_at` (DTSTAMP/modified) is >24h old.
    for (let i = 1; i <= 200; i += 1)
      addCal("cal:personal-local", `future-${i}`, `Future #${i}`, now + (24 + i) * 3600_000, undefined, {
        occurredAt: now,
      });
    const soonStart = now + 20 * 60_000;
    const soonId = addCal("cal:personal-local", "soon-1", "家庭体检复查", soonStart, ["doctor@clinic.org"], {
      occurredAt: now - 7 * 24 * 3600_000,
    });
    const inProgressId = addCal(
      "cal:personal-local",
      "inprog-1",
      "正在进行的复盘",
      now - 45 * 60_000,
      undefined,
      { occurredAt: now - 14 * 24 * 3600_000, durationMs: 60 * 60_000 }
    );
    const pausedId = addCal("cal:personal-paused", "paused-1", "已暂停日程", soonStart, undefined, {
      occurredAt: now - 7 * 24 * 3600_000,
    });
    const busyId = addCal("cal:personal-local", "busy-1", "忙碌", soonStart, undefined, {
      occurredAt: now - 7 * 24 * 3600_000,
    });
    store.source({
      source_id: "cal:personal-paused",
      category: "calendar",
      domain: "personal",
      collection_state: "paused",
      access_tier: "full",
    });

    const personalUpcoming = listUpcomingMeetings(store.db, "personal", now);
    assert.deepEqual(
      personalUpcoming.map((m) => m.originalId),
      [inProgressId, soonId]
    );
    assert.equal(personalUpcoming[0]?.domain, "personal");
    assert.equal(personalUpcoming[1]?.domain, "personal");
    assert.equal(
      buildPreMeetingBrief(store, { domain: "personal", meetingOriginalId: pausedId, now }).meeting,
      undefined
    );
    assert.equal(
      buildPreMeetingBrief(store, { domain: "personal", meetingOriginalId: busyId, now }).meeting,
      undefined
    );
    assert.equal(
      buildPreMeetingBrief(store, { domain: "personal", meetingOriginalId: soonId, external: true, now })
        .meeting,
      undefined
    );
    const localBrief = buildPreMeetingBrief(store, { domain: "personal", meetingOriginalId: soonId, now });
    assert.equal(localBrief.meeting?.title, "家庭体检复查");
    assert.equal(localBrief.meeting?.domain, "personal");
  } finally {
    store.close();
  }
});

// 5. Media, FFmpeg, DocDictation, ScopedRead, Compare, ZIP, XLSX & BatchPack
test("DocDictation audio citation guard + FFmpeg protocol_whitelist + MediaTranscriptIngest project/local_only guards", async () => {
  assert.equal(
    extractCitationAudioSeconds("2026-12-31 [10:30] server started", "[10:30] server started"),
    undefined
  );
  assert.equal(
    extractCitationAudioSeconds("<!-- veloom-audio: meeting.m4a -->\n- [02:15] 讨论方案", "[02:15] 讨论方案"),
    135
  );

  const launch = buildFfmpegTranscodeLaunch("/usr/bin/ffmpeg", "/tmp/a.mp4", "/tmp/out.wav", {}, "darwin");
  const idxI = launch.args.indexOf("-i");
  assert.ok(launch.args.indexOf("-nostdin") >= 0 && launch.args.indexOf("-nostdin") < idxI);
  const idxProto = launch.args.indexOf("-protocol_whitelist");
  assert.ok(idxProto >= 0 && idxProto < idxI && launch.args[idxProto + 1] === "file");

  const dir = await makeTempDir("veloom-media-sec-");
  try {
    const authProj = join(dir, "proj-auth");
    const otherProj = join(dir, "proj-other");
    const dataDir = join(dir, "data");
    await Promise.all([
      mkdir(authProj, { recursive: true }),
      mkdir(otherProj, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
    ]);
    const mdPath = join(otherProj, "secret.md");
    const wavPath = join(authProj, "call.wav");
    await writeFile(mdPath, "# Private Note\n", "utf8");
    await writeFile(wavPath, Buffer.alloc(64));

    const { host, state } = createMediaIngestTestHost({ dataDir, authProj, otherProj });
    const ingestRes = await ingestMarkdownRecordToLoomi(host, {
      projectRoot: otherProj,
      filePath: mdPath,
      projectId: "p-auth",
    });
    assert.equal(state.workspaceNudged, false);
    assert.notEqual(ingestRes.ingestMode, "workspace");

    const asrBlocked = await transcribeWorkspaceMediaToMarkdown(host, {
      projectRoot: authProj,
      filePath: wavPath,
      projectId: "p-auth",
    });
    assert.equal(asrBlocked.ok, false);
    assert.equal(state.transcribeCalled, false);
    assert.match(asrBlocked.error ?? "", /仅本机/);

    let quickCalls = 0;
    const skipped = await enrichQuickInboxInputWithMediaTranscripts({
      input: { text: "note", files: [{ path: wavPath, copyToProject: false }] },
      dataDir,
      isFileAuthorized: () => false,
      transcribeAudioFile: async () => {
        quickCalls += 1;
        return { ok: true, text: "nope", segments: [], durationSec: 1 };
      },
    });
    assert.equal(quickCalls, 0);
    assert.equal(skipped.text, "note");
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("DocumentCompareEngine strict PDF headers, scanned PDF error, bounded diff, and ScopedDocumentRead interval cap", async () => {
  assert.equal(extractPdfPageNumber("[第 3 页 / 共 12 页]"), 3);
  assert.equal(extractPdfPageNumber("[2026/05/01]"), null);
  assert.equal(extractPdfPageNumber("[1/3]"), null);
  assert.equal(extractPdfPageNumber("[Version 2/3]"), null);

  const dir = await makeTempDir("veloom-compare-sec-");
  try {
    const scan1 = join(dir, "scan1.pdf");
    const scan2 = join(dir, "scan2.pdf");
    for (const p of [scan1, scan2]) {
      const pdf = await PDFDocument.create();
      pdf.addPage([300, 400]);
      await writeFile(p, await pdf.save());
    }
    const scanRes = await compareWorkspaceDocuments({ projectRoot: dir, basePath: scan1, targetPath: scan2 });
    assert.equal(scanRes.ok, false);
    assert.match(scanRes.error ?? "", /文字层|扫描/);

    const big1 = join(dir, "big1.txt");
    const big2 = join(dir, "big2.txt");
    await writeFile(big1, Array.from({ length: 6000 }, (_, i) => `alpha-line-${i}`).join("\n"), "utf8");
    await writeFile(big2, Array.from({ length: 6000 }, (_, i) => `beta-line-${i}`).join("\n"), "utf8");
    const t0 = Date.now();
    const bigRes = await compareWorkspaceDocuments({ projectRoot: dir, basePath: big1, targetPath: big2 });
    assert.equal(bigRes.ok, true);
    assert.equal(bigRes.truncated, true);
    assert.ok(Date.now() - t0 < 5_000);

    const manyPdfPath = join(dir, "many.pdf");
    const manyPdf = await PDFDocument.create();
    const font = await manyPdf.embedFont(StandardFonts.Helvetica);
    for (let p = 1; p <= 40; p += 1)
      manyPdf.addPage([300, 400]).drawText(`Page ${p} content`, { x: 20, y: 350, size: 12, font });
    await writeFile(manyPdfPath, await manyPdf.save());
    const scoped = await readScopedStructuredDocument({
      filePath: manyPdfPath,
      scope: { kind: "pdf", label: "20 pages", pages: Array.from({ length: 20 }, (_, i) => i * 2 + 1) },
      textOnly: true,
    });
    assert.ok(scoped.remaining.some((r) => r.includes(String(MAX_SCOPED_PAGE_INTERVALS))));
    assert.equal(scoped.text.includes("Page 39 content"), false);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("ZIP extraction blocks .env/.git and strips +x bits; BatchPack deduplicates colliding zip paths; XLSX guards symlinks & surrogate pairs; DetachedWorkbench exposes exportMarkdownTableXlsx", async () => {
  const dir = await makeTempDir("veloom-zip-xlsx-sec-");
  try {
    const envZipPath = join(dir, "env.zip");
    await writeSingleEntryZip(envZipPath, "app/.env", "SECRET=123");
    const envRes = await extractWorkspaceZipToSubfolder(envZipPath, dir);
    assert.equal(envRes.ok, false);
    assert.match(envRes.error ?? "", /敏感/);

    const gitZipPath = join(dir, "git.zip");
    await writeSingleEntryZip(gitZipPath, ".git/hooks/pre-commit", "#!/bin/sh\necho pwn");
    const gitRes = await extractWorkspaceZipToSubfolder(gitZipPath, dir);
    assert.equal(gitRes.ok, false);
    assert.match(gitRes.error ?? "", /\.git/);

    const execZipPath = join(dir, "tool.zip");
    await writeSingleEntryZip(execZipPath, "run.sh", "#!/bin/sh\necho hi\n", 0o100755);
    const execDest = join(dir, "exec-out");
    await safeExtractZipArchive(execZipPath, execDest);
    if (process.platform !== "win32") assert.equal((await stat(join(execDest, "run.sh"))).mode & 0o111, 0);

    const packRoot = join(dir, "pack-proj");
    await Promise.all([
      mkdir(join(packRoot, "x", "a"), { recursive: true }),
      mkdir(join(packRoot, "a"), { recursive: true }),
      mkdir(join(packRoot, "b"), { recursive: true }),
    ]);
    await writeFile(join(packRoot, "x", "a", "report.pdf"), "from-x-a");
    await writeFile(join(packRoot, "a", "report.pdf"), "from-a");
    await writeFile(join(packRoot, "b", "report.pdf"), "from-b");
    const packRes = await packWorkspaceCleanZip({
      projectRoot: packRoot,
      paths: [join(packRoot, "x", "a"), join(packRoot, "a", "report.pdf"), join(packRoot, "b", "report.pdf")],
      outputFileName: "bundle.zip",
    });
    assert.equal(packRes.ok, true);
    const outZip = await JSZip.loadAsync(await readFile(packRes.savedPath!));
    const names = Object.keys(outZip.files).filter((n) => !outZip.files[n]!.dir);
    assert.equal(names.length, 3);
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 3);

    const safeTitle = sanitizeWorksheetTitle(`${"A".repeat(30)}🚀Extra`);
    assert.ok(safeTitle.length <= 31);
    const lastCode = safeTitle.charCodeAt(safeTitle.length - 1);
    assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

    const fakeDataDir = join(dir, "veloom-data");
    await mkdir(fakeDataDir, { recursive: true });
    const symlinkParent = join(dir, "sym-to-data");
    await symlink(fakeDataDir, symlinkParent);
    assert.equal(
      (
        await saveMarkdownTableXlsxToDialogPath({
          filePath: join(symlinkParent, "escape.xlsx"),
          bytes: Buffer.from("PK\x03\x04"),
          dataDir: fakeDataDir,
        })
      ).ok,
      false
    );

    const mockExport = async () => ({ ok: true });
    const detachedApi = buildDetachedWorkbenchApi({
      workbench: {} as VeloomApi["workbench"],
      files: { exportMarkdownTableXlsx: mockExport } as unknown as VeloomApi["files"],
      git: {} as VeloomApi["git"],
      terminal: {} as VeloomApi["terminal"],
      surface: {} as VeloomApi["surface"],
      browserBridge: {} as VeloomApi["browserBridge"],
      agent: {} as VeloomApi["agent"],
      chat: {} as VeloomApi["chat"],
      settings: {} as VeloomApi["settings"],
      diagnostics: {} as VeloomApi["diagnostics"],
    } as VeloomApi);
    assert.equal(detachedApi.files.exportMarkdownTableXlsx, mockExport);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});
