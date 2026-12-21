import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import {
  prepareVeloomChartBlock,
  serializeVeloomChartFence,
} from "../packages/shared/src/charts/ChartSchema.js";
import { DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE } from "../packages/shared/src/LoomBriefExportTypes.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

let nextDialogResult: { canceled: boolean; filePaths: string[] } = {
  canceled: true,
  filePaths: [],
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export default {};" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "data:text/javascript,export default {};") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const app = { getPath: () => process.env.TEMP || process.env.TMPDIR || "/tmp" };
          export const shell = { trashItem: async () => {} };
          export const dialog = {
            showOpenDialog: async () => globalThis.__veloomBriefExportDialogMock(),
          };
          export const BrowserWindow = class {};
          export const session = { fromPartition: () => ({}) };
          export default { app, shell, dialog, BrowserWindow, session };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

(
  globalThis as { __veloomBriefExportDialogMock?: () => typeof nextDialogResult }
).__veloomBriefExportDialogMock = () => nextDialogResult;

const { exportLoomiBriefInteractive, exportLoomiBriefToDirectory, previewLoomiBriefExport } = await import(
  "../apps/desktop/src/LoomiBriefExport.js"
);
const { buildIsolatedPdfHtml } = await import("../apps/desktop/src/IsolatedPdfPrint.js");
const { exportOrigin, exportOrigins, recordExportOrigin, retainExportOrigin } = await import(
  "../apps/desktop/src/CoreExportOrigins.js"
);
const { projectBinding, readProject } = await import("../apps/desktop/src/CoreSources.js");

function readPngDimensions(bytes: Buffer): { width: number; height: number } {
  assert.equal(bytes[0], 0x89, "PNG signature byte 0");
  assert.equal(bytes[1], 0x50, "PNG signature byte 1");
  assert.equal(bytes[2], 0x4e, "PNG signature byte 2");
  assert.equal(bytes[3], 0x47, "PNG signature byte 3");
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

function seedExportFixture(lite: LoomLiteDb) {
  const now = new Date(2026, 4, 15, 10, 30, 0, 0).getTime();
  const db = lite.db;

  db.prepare(
    `INSERT INTO sources_cursor (
      source_id, category, domain, collection_state, access_tier
    ) VALUES (?, ?, ?, ?, ?)`
  ).run("src-proc-1", "project", "work", "active", "full");

  db.prepare(
    `INSERT INTO originals (
      original_id, source_id, domain, external_object, version_stamp, origin_class,
      channel_kind, actor_id, actor_name, recipient_scope, thread_key,
      title, locator, raw_text, metadata_json, occurred_at, observed_at, active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 1)`
  ).run(
    "orig-proc-1",
    "src-proc-1",
    "work",
    "docs/2026Q2采购比价.md",
    "v1",
    "direct",
    "human",
    "actor-wang",
    "王敏",
    "owner",
    "thread-proc",
    "2026 Q2 供应商报价对比",
    "docs/2026Q2采购比价.md",
    "华东云盾报价 38 万元，交付周期 14 天。",
    now - 3600_000,
    now - 3600_000
  );

  const chartBlock = prepareVeloomChartBlock({
    title: "核心供应商报价对比",
    subtitle: "单位：万元",
    sourceNote: "采购部内部比价表",
    definition: { type: "bar", xField: "vendor", yFields: [{ field: "price", label: "报价(万元)" }] },
    rows: [
      { vendor: "华东云盾", price: 38 },
      { vendor: "星辰智联", price: 42 },
      { vendor: "北极光数科", price: 35.5 },
    ],
  });
  const chartFence = serializeVeloomChartFence(chartBlock);

  const turnBody = [
    "# 采购审批阶段汇报",
    "",
    "本周完成三家核心供应商比价，华东云盾综合报价 **38 万元**（含税），交付周期 14 天。",
    "",
    chartFence,
    "",
    "参考调试凭据 api_key=sk-test-1234567890abcdefghij",
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAsecretline",
    "-----END RSA PRIVATE KEY-----",
    "本机调试路径：/Users/alice/private/internal-export.db",
  ].join("\n");

  db.prepare(
    `INSERT INTO agent_turns (
      turn_id, domain, role, content_md, citations_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    "digest:work:2026-05-15",
    "work",
    "assistant_proactive",
    turnBody,
    JSON.stringify([{ originalId: "orig-proc-1", quote: "华东云盾报价 38 万元" }]),
    now
  );

  const longRows = Array.from({ length: 24 }, (_, idx) => ({
    code: `条目-${String(idx + 1).padStart(2, "0")}`,
    vendor: idx === 0 ? "华东云盾" : `候选商-${idx + 1}`,
    price: `${38 + idx}.00 万元`,
    status: idx % 2 === 0 ? "已核验" : "待复核",
  }));

  const cardFacets = {
    tables: [
      {
        id: "tbl-1",
        title: "供应商比价明细表",
        columns: [
          { key: "code", label: "编号" },
          { key: "vendor", label: "供应商" },
          { key: "price", label: "含税报价" },
          { key: "status", label: "状态" },
        ],
        rows: longRows,
      },
    ],
    artifacts: [
      {
        id: "art-1",
        kind: "document",
        title: "采购评标结论备忘",
        content: "建议优先推进华东云盾合同终审，预算控制在 38 万元以内。",
      },
    ],
    events: [
      {
        id: "ev-1",
        title: "采购终审评审会",
        startAt: "2026-05-16T09:30:00+08:00",
        endAt: "2026-05-16T10:30:00+08:00",
        location: "B 栋 402 会议室",
        attendees: ["王敏", "赵强"],
      },
    ],
    replyDrafts: [
      {
        id: "draft-1",
        recipient: "sales@cloudshield.example",
        subject: "关于 38 万元报价的补充确认",
        bodyText: "您好，请于本周五前确认 38 万元方案的质保条款。",
      },
    ],
    sensitive: "检测到身份证号与银行账号字段（SENSITIVE_ONLY_MARKER_991）",
    execution: {
      internalDebugToken: "HIDDEN_EXECUTION_JSON_SECRET_777",
    },
  };

  db.prepare(
    `INSERT INTO work_cards (
      card_id, turn_id, work_id, domain, dedupe_key, title, prepared_summary,
      facets_json, initial_snap_json, citations_json, card_state, created_at, updated_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "card-proc-1",
    "digest:work:2026-05-15",
    "work",
    "HIDDEN_DEDUPE_KEY_666",
    "2026 Q2 采购审批与比价",
    "三家报价均已入库，华东云盾 38 万元最优。",
    JSON.stringify(cardFacets),
    JSON.stringify({ secretSnap: "HIDDEN_INITIAL_SNAP_888" }),
    JSON.stringify([{ originalId: "orig-proc-1", quote: "华东云盾报价 38 万元" }]),
    "open",
    now,
    now
  );

  // Day 2: two ordinary turns with NO pre-built brief turn -> compiled_daily fallback
  const day2Start = new Date(2026, 4, 16, 9, 15, 0, 0).getTime();
  const day2Later = new Date(2026, 4, 16, 15, 45, 0, 0).getTime();
  db.prepare(
    `INSERT INTO agent_turns (turn_id, domain, role, content_md, citations_json, created_at)
     VALUES (?, ?, ?, ?, '[]', ?)`
  ).run("turn-day2-a", "work", "assistant_reply", "上午同步：法务已签发标准采购条款。", day2Start);
  db.prepare(
    `INSERT INTO agent_turns (turn_id, domain, role, content_md, citations_json, created_at)
     VALUES (?, ?, ?, ?, '[]', ?)`
  ).run("turn-day2-b", "work", "assistant_reply", "下午结论：财务确认首付款比例为 30%。", day2Later);
}

test("B4-02 zero-LLM offline export produces verified Markdown (+portable 2x PNG), Word, PDF, compiled daily, anti-reflow origins, and safe failure handling", async (t) => {
  const dataRoot = isolatedRoot(t);
  const projectDir = isolatedRoot(t);
  const exportDir = projectDir;
  const lite = new LoomLiteDb(join(dataRoot, "loom-lite.db"));
  const coreDb = new CoreDatabase(isolatedRoot(t));
  t.after(() => {
    lite.close();
    coreDb.close();
  });

  seedExportFixture(lite);

  // Guard: ZERO outbound network / LLM requests allowed during preview or export
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error("Unexpected network/LLM call during offline export");
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const originIndex = new Set(exportOrigins(coreDb));
  const record = async (digest: string) => {
    recordExportOrigin(coreDb, digest);
    retainExportOrigin(originIndex, digest);
  };

  // 1. Preview checks defaults (replyDrafts=false), sensitive isolation, credential scrubbing
  const preview = previewLoomiBriefExport(lite.db, {
    scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
  });
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.isCompiledDaily, false);
  assert.equal(DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE.replyDrafts, false);
  assert.ok(preview.counts.body >= 1);
  assert.equal(preview.counts.tables, 1);
  assert.equal(preview.counts.artifacts, 1);
  assert.equal(preview.counts.charts, 1);
  assert.equal(preview.counts.events, 1);
  assert.equal(preview.counts.sources, 1);
  assert.equal(preview.counts.replyDrafts, 1);
  assert.ok(preview.sensitiveNotices.some((s) => s.includes("SENSITIVE_ONLY_MARKER_991")));
  assert.ok(preview.redactedCredentialsCount >= 2, "must count scrubbed API key and private key");
  assert.equal(networkCalls, 0);

  // 2. Markdown export (default excludes replyDrafts; writes sibling 2x PNG; portable when moved)
  const mdRes = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    exportDir
  );
  assert.equal(mdRes.status, "written", mdRes.error);
  assert.equal(mdRes.writtenFiles.length, 2, "must emit markdown document + 2x chart PNG");
  const mdFile = mdRes.writtenFiles.find((f) => f.kind === "document")!;
  const pngFile = mdRes.writtenFiles.find((f) => f.kind === "image")!;
  assert.ok(mdFile && mdFile.relativePath.endsWith(".md"));
  assert.ok(pngFile && pngFile.relativePath.endsWith(".png"));

  const mdContent = await readFile(join(exportDir, mdFile.relativePath), "utf8");
  assert.match(mdContent, /采购审批阶段汇报/);
  assert.match(mdContent, /38 万元/);
  assert.match(mdContent, /供应商比价明细表/);
  assert.match(mdContent, /条目-24/);
  assert.match(mdContent, /采购评标结论备忘/);
  assert.match(mdContent, /采购终审评审会/);
  assert.match(mdContent, /2026 Q2 供应商报价对比/);
  assert.match(mdContent, /核心供应商报价对比/);
  // Unsent draft must NOT appear by default
  assert.doesNotMatch(mdContent, /sales@cloudshield\.example|质保条款/);
  // Hidden fields, credentials, sensitive notices, internal paths must NEVER leak
  assert.doesNotMatch(
    mdContent,
    /sk-test-123456|MIIEowIBAAKCAQEA|\/Users\/alice\/private|HIDDEN_INITIAL_SNAP_888|HIDDEN_DEDUPE_KEY_666|HIDDEN_EXECUTION_JSON_SECRET_777|SENSITIVE_ONLY_MARKER_991/
  );

  // Verify portable relative image link resolves after moving folder elsewhere
  const imgMatch = /!\[[^\]]*\]\(\.\/([^)]+\.png)\)/.exec(mdContent);
  assert.ok(imgMatch, "Markdown must reference sibling chart via relative ./ path");
  const portableCopyDir = isolatedRoot(t);
  await cp(join(exportDir, mdFile.relativePath), join(portableCopyDir, basename(mdFile.relativePath)));
  const assetParentDir = pngFile.relativePath.split("/")[0]!;
  await cp(join(exportDir, assetParentDir), join(portableCopyDir, assetParentDir), { recursive: true });
  const movedPngBytes = await readFile(join(portableCopyDir, ...imgMatch[1]!.split("/")));
  const dims = readPngDimensions(movedPngBytes);
  assert.ok(
    dims.width >= 1280 && dims.height >= 400,
    `Expected 2x chart PNG, got ${dims.width}x${dims.height}`
  );

  // 3. Opt-in replyDrafts must carry explicit "未发送" marker AND same-name export must NOT overwrite
  const mdWithDraftRes = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE, replyDrafts: true, charts: false },
    },
    exportDir
  );
  assert.equal(mdWithDraftRes.status, "written", mdWithDraftRes.error);
  const secondMdFile = mdWithDraftRes.writtenFiles[0]!;
  assert.notEqual(secondMdFile.relativePath, mdFile.relativePath, "same-name export must not overwrite");
  assert.match(secondMdFile.relativePath, /（2）\.md$/);
  const secondMdContent = await readFile(join(exportDir, secondMdFile.relativePath), "utf8");
  assert.match(secondMdContent, /未发送/);
  assert.match(secondMdContent, /sales@cloudshield\.example/);
  // First file remains completely untouched
  assert.equal(await readFile(join(exportDir, mdFile.relativePath), "utf8"), mdContent);

  // 4. Word (.docx) export: verify Chinese, currency, long 24-row table, and embedded 2x PNG
  const docxRes = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "docx",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    exportDir
  );
  assert.equal(docxRes.status, "written", docxRes.error);
  const docxFile = docxRes.writtenFiles[0]!;
  assert.ok(docxFile.relativePath.endsWith(".docx"));
  const docxBytes = await readFile(join(exportDir, docxFile.relativePath));
  const zip = await JSZip.loadAsync(docxBytes);
  const documentXml = await zip.file("word/document.xml")?.async("string");
  assert.ok(documentXml, "DOCX must contain word/document.xml");
  assert.match(documentXml, /采购审批阶段汇报/);
  assert.match(documentXml, /38 万元/);
  assert.match(documentXml, /条目-01/);
  assert.match(documentXml, /条目-24/);
  assert.doesNotMatch(
    documentXml,
    /sk-test-123456|HIDDEN_INITIAL_SNAP_888|HIDDEN_EXECUTION_JSON_SECRET_777|SENSITIVE_ONLY_MARKER_991/
  );
  const docxMedia = Object.keys(zip.files).filter((k) => k.startsWith("word/media/") && k.endsWith(".png"));
  assert.ok(docxMedia.length >= 1, "DOCX must embed 2x chart PNG in word/media/");
  const embeddedPng = Buffer.from(await zip.file(docxMedia[0]!)!.async("uint8array"));
  const embeddedDims = readPngDimensions(embeddedPng);
  assert.ok(embeddedDims.width >= 1280, "Embedded DOCX chart must be 2x resolution");

  // 5. PDF export: verify offline isolated HTML (zero remote URLs, repeating thead, embedded 2x PNG, strict CSP)
  let capturedPdfHtml = "";
  const pdfRes = await exportLoomiBriefToDirectory(
    {
      db: lite.db,
      record,
      renderPdf: async (html) => {
        capturedPdfHtml = html;
        return Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n", "utf8");
      },
    },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "pdf",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    exportDir
  );
  assert.equal(pdfRes.status, "written", pdfRes.error);
  assert.match(capturedPdfHtml, /thead\s*\{\s*display:\s*table-header-group;/);
  assert.match(capturedPdfHtml, /data:image\/png;base64,/);
  assert.match(capturedPdfHtml, /<strong>38 万元<\/strong>/);
  assert.doesNotMatch(capturedPdfHtml, /\*\*38 万元\*\*/);
  assert.match(capturedPdfHtml, /条目-24/);
  assert.doesNotMatch(capturedPdfHtml, /<(?:img|script|link|iframe)[^>]+https?:\/\//i);
  assert.doesNotMatch(capturedPdfHtml, /sk-test-123456|HIDDEN_INITIAL_SNAP_888|SENSITIVE_ONLY_MARKER_991/);
  const hardenedHtml = buildIsolatedPdfHtml(capturedPdfHtml);
  assert.match(hardenedHtml, /Content-Security-Policy/);
  assert.match(hardenedHtml, /default-src 'none'/);

  // 6. Anti-reflow verification: EVERY exported file (including Markdown sibling PNG) is registered & ignored by readProject
  const allWrittenPaths = [
    ...mdRes.writtenFiles,
    ...mdWithDraftRes.writtenFiles,
    ...docxRes.writtenFiles,
    ...pdfRes.writtenFiles,
  ].map((f) => join(exportDir, ...f.relativePath.split("/")));
  for (const fp of allWrittenPaths) {
    const dig = exportOrigin(await lstat(fp));
    assert.ok(originIndex.has(dig), `Export origin must be recorded for ${fp}`);
  }
  const project = { id: "p-exp", name: "导出验证项目", path: exportDir };
  const binding = await projectBinding(project);
  const collected: string[] = [];
  for await (const page of readProject(
    binding,
    project,
    new Date().toISOString(),
    new AbortController().signal,
    [],
    "",
    false,
    originIndex
  )) {
    collected.push(...page.items.map((item) => item.object));
  }
  assert.deepEqual(collected, [], "None of the exported files or sibling chart images may be re-collected");

  // 7. Compiled daily export when date has no pre-built brief
  const compiledPreview = previewLoomiBriefExport(lite.db, {
    scope: { mode: "compiled_daily", date: "2026-05-16", domain: "all" },
  });
  assert.equal(compiledPreview.ok, true);
  if (!compiledPreview.ok) return;
  assert.equal(compiledPreview.isCompiledDaily, true);
  assert.equal(compiledPreview.counts.turns, 2);
  const compiledRes = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "compiled_daily", date: "2026-05-16", domain: "all" },
      versionDigest: compiledPreview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    exportDir
  );
  assert.equal(compiledRes.status, "written", compiledRes.error);
  assert.equal(compiledRes.isCompiledDaily, true);
  const compiledMd = await readFile(join(exportDir, compiledRes.writtenFiles[0]!.relativePath), "utf8");
  assert.match(compiledMd, /汇编/);
  assert.ok(
    compiledMd.indexOf("法务已签发标准采购条款") < compiledMd.indexOf("财务确认首付款比例为 30%"),
    "Compiled daily export must preserve chronological order"
  );

  // 8. Interactive cancel, stale versionDigest, partial write failure, and pre-export revocation
  nextDialogResult = { canceled: true, filePaths: [] };
  const canceled = await exportLoomiBriefInteractive(
    { mainWindow: { isDestroyed: () => false } as never, isQuitting: false },
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    }
  );
  assert.equal(canceled.status, "canceled");

  const stale = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: "stale-digest-000",
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    exportDir
  );
  assert.equal(stale.status, "failed");
  assert.equal(stale.failedItems[0]?.issue, "changed");

  // Partial failure: allow 1st file (chart PNG) to write & record, fail recording on 2nd file (.md)
  const partialDir = isolatedRoot(t);
  let recordCalls = 0;
  const partialRes = await exportLoomiBriefToDirectory(
    {
      db: lite.db,
      record: async (digest) => {
        recordCalls += 1;
        if (recordCalls === 2) throw new Error("disk origin ledger busy");
        await record(digest);
      },
    },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    partialDir
  );
  assert.equal(partialRes.status, "partial", "must truthfully report partial when doc fails after asset");
  assert.equal(partialRes.writtenFiles.length, 1);
  assert.equal(partialRes.writtenFiles[0]?.kind, "image");
  assert.equal(partialRes.failedItems.length, 1);

  // Pre-export permission revocation removes source visibility and blocks export with 0 files written
  lite.db.prepare("UPDATE sources_cursor SET collection_state='removed' WHERE source_id='src-proc-1'").run();
  const revokedDir = isolatedRoot(t);
  await mkdir(revokedDir, { recursive: true });
  const revokedRes = await exportLoomiBriefToDirectory(
    { db: lite.db, record },
    {
      scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      versionDigest: preview.versionDigest,
      format: "markdown",
      include: { ...DEFAULT_LOOM_BRIEF_EXPORT_INCLUDE },
    },
    revokedDir
  );
  assert.equal(revokedRes.status, "failed");
  assert.deepEqual(await readdir(revokedDir), [], "Revoked export must write zero files");
  assert.equal(networkCalls, 0, "Entire export regression suite must make zero network/LLM calls");
});
