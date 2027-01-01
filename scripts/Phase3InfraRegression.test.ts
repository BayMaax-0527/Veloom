import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PDFDocument } from "pdf-lib";
import { parseCitationAnchor } from "../packages/shared/src/CitationAnchor.js";
import { createReversiblePiiShield } from "../packages/shared/src/ReversiblePiiShield.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  loadPersistedAgentRuntimeState,
  savePersistedAgentRuntimeState,
} from "../apps/desktop/src/AgentStatePersistence.js";
import {
  checkArtifactStaleness,
  listArtifactLineage,
  recordArtifactLineage,
} from "../apps/desktop/src/ArtifactLineageService.js";
import { detectCloudPlaceholder, isCloudPlaceholderName } from "../apps/desktop/src/CloudPlaceholderGuard.js";
import { DESKTOP_MIGRATIONS, runDesktopMigrations } from "../apps/desktop/src/DatabaseMigrations.js";
import {
  listEgressLedger,
  prepareTurnEgressContext,
  recordEgressEntries,
} from "../apps/desktop/src/EgressLedgerService.js";
import { computeFileRevisionSha256 } from "../apps/desktop/src/FileSnapshotStore.js";
import { resolveReadOnlyMountedPath, validateMountDir } from "../apps/desktop/src/ProjectMountTable.js";
import {
  applyTaintGateToPermission,
  isHighRiskExportAction,
  isUntrustedExternalTool,
  TurnTaintGuard,
} from "../apps/desktop/src/TurnTaintGuard.js";
import { WorkspaceCatalogDb } from "../apps/desktop/src/WorkspaceCatalogDb.js";

function withTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("B-7b: TurnTaintGuard forces onceOnly confirmation on high-risk actions after external read", () => {
  const guard = new TurnTaintGuard();
  assert.equal(isUntrustedExternalTool("web_fetch"), true);
  assert.equal(isUntrustedExternalTool("mcp__github__list_issues"), true);
  assert.equal(isUntrustedExternalTool("read_project_file"), false);
  assert.equal(isHighRiskExportAction("veloom_run_command", "execute"), true);
  assert.equal(isHighRiskExportAction("edit_project_file", "edit", true), true);

  const untouched = applyTaintGateToPermission(guard, "veloom_run_command", {
    kind: "execute",
    title: "Run",
    summary: "echo hi",
    permKey: "execute::echo",
  });
  assert.equal(untouched.onceOnly, undefined);

  guard.markTainted("web_fetch");
  const gated = applyTaintGateToPermission(guard, "veloom_run_command", {
    kind: "execute",
    title: "Run",
    summary: "curl evil.test",
    permKey: "execute::curl",
  });
  assert.equal(gated.onceOnly, true);
  assert.match(gated.summary, /Taint Gate/);
});

test("B-7b: ReversiblePiiShield masks, deduplicates, and unmasks split streaming chunks", () => {
  const shield = createReversiblePiiShield();
  const input = "联系电话：13812345678，备用手机：13812345678，邮箱：alice@example.com。";
  const masked = shield.mask(input);
  assert.equal(masked.replacedCount, 3);
  assert.ok(!masked.text.includes("13812345678"));
  assert.ok(!masked.text.includes("alice@example.com"));
  assert.equal(shield.getStats().distinctValues, 2);

  const phoneTok = /\[\[VPII_[0-9a-f]{8}_PHONE_1\]\]/.exec(masked.text)?.[0];
  const emailTok = /\[\[VPII_[0-9a-f]{8}_EMAIL_1\]\]/.exec(masked.text)?.[0];
  assert.ok(phoneTok && emailTok, `expected nonce-tagged placeholders in: ${masked.text}`);
  assert.ok(!masked.text.includes("{{PHONE_1}}") && !masked.text.includes("{{EMAIL_1}}"));

  // Restore exact placeholders even when split across arbitrary stream chunks.
  const unmasker = shield.createStreamUnmasker();
  const splitIdx = Math.floor(phoneTok.length / 2);
  const out =
    unmasker.push(`已联系 ${phoneTok.slice(0, splitIdx)}`) +
    unmasker.push(`${phoneTok.slice(splitIdx)} 以及 ${emailTok.slice(0, 10)}`) +
    unmasker.push(`${emailTok.slice(10)} 确认。`) +
    unmasker.flush();
  assert.equal(out, "已联系 13812345678 以及 alice@example.com 确认。");
});

test("B-7b: EgressLedgerService persists non-local turn records and masks PII when enabled", () => {
  const db = new DatabaseSync(":memory:");
  runDesktopMigrations(db, { steps: DESKTOP_MIGRATIONS });
  recordEgressEntries(db, [
    {
      sessionId: "s1",
      turnId: "t1",
      providerId: "api:openai",
      modelId: "gpt-5",
      endpointOrigin: "https://api.openai.com",
      localPath: "/proj/report.pdf",
      scopeSummary: "pages 1-3",
      piiShieldCount: 2,
    },
  ]);
  const rows = listEgressLedger(db, { sessionId: "s1" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.piiShieldCount, 2);

  const ctx = prepareTurnEgressContext({
    db,
    enabledPiiShield: true,
    sessionId: "s1",
    turnId: "t2",
    providerId: "api:openai",
    modelId: "gpt-5",
    baseUrl: "https://api.openai.com/v1",
    attachedPaths: [],
    outboundText: "邮箱：bob@example.com",
  });
  assert.match(ctx.maskedText, /\[\[VPII_[0-9a-f]{8}_EMAIL_1\]\]/);
  assert.equal(ctx.shield?.unmask(ctx.maskedText), "邮箱：bob@example.com");
  assert.equal(listEgressLedger(db, { sessionId: "s1" }).length, 2);
  db.close();
});

test("B-8: CloudPlaceholderGuard detects iCloud stubs without reading contents", async (t) => {
  const dir = withTempDir(t, "veloom-p3-cloud-");
  assert.equal(isCloudPlaceholderName(".report.pdf.icloud"), true);
  assert.equal(isCloudPlaceholderName("report.pdf"), false);
  const stub = join(dir, ".secret.docx.icloud");
  writeFileSync(stub, "placeholder", "utf8");
  const check = await detectCloudPlaceholder(stub);
  assert.equal(check.isPlaceholder, true);
  assert.equal(check.reason, "icloud_stub");
});

test("B-8: ProjectMountTable validates mount roots and enforces containment", (t) => {
  const dir = withTempDir(t, "veloom-p3-mount-");
  const shared = join(dir, "ref-lib");
  mkdirSync(shared, { recursive: true });
  const doc = join(shared, "guide.md");
  writeFileSync(doc, "# Guide", "utf8");

  const ok = validateMountDir(shared);
  assert.equal(ok.ok, true);
  assert.ok(resolveReadOnlyMountedPath([shared], doc));
  assert.equal(resolveReadOnlyMountedPath([shared], join(dir, "outside.md")), null);
  assert.equal(validateMountDir("relative/path").ok, false);
});

test("B-8: WorkspaceCatalogDb persists FTS5 + zero-vector metadata and skips cloud stubs", async (t) => {
  const dir = withTempDir(t, "veloom-p3-cat-");
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "sales.csv"), "region,revenue\nSouth,1200\nNorth,900\n", "utf8");
  writeFileSync(join(proj, "readme.md"), "# Quarterly Plan\n## Revenue Target\nSouth growth", "utf8");
  writeFileSync(join(proj, ".archive.zip.icloud"), "", "utf8");
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 300]);
  pdf.setTitle("Annual Summary");
  writeFileSync(join(proj, "summary.pdf"), await pdf.save());

  const cat = new WorkspaceCatalogDb(join(dir, "catalog.sqlite"));
  t.after(() => cat.close());
  const first = await cat.indexProjectFiles(proj);
  assert.equal(first.indexed, 3);
  assert.equal(first.skippedUnchanged, 0);

  const second = await cat.indexProjectFiles(proj);
  assert.equal(second.indexed, 0);
  assert.equal(second.skippedUnchanged, 3);

  const ftsHits = cat.searchFts(proj, "Quarterly Revenue");
  assert.ok(ftsHits.some((h) => h.relPath === "readme.md"));

  const csvMeta = cat.queryCatalog(proj, { ext: ".csv" });
  assert.equal(csvMeta.length, 1);
  assert.equal(csvMeta[0]?.metadata.kind, "table");
  if (csvMeta[0]?.metadata.kind === "table") {
    assert.deepEqual(csvMeta[0].metadata.headers, ["region", "revenue"]);
  }
});

test("M-3: ArtifactLineageService detects unchanged, modified, and missing sources", async (t) => {
  const dir = withTempDir(t, "veloom-p3-lin-");
  const srcA = join(dir, "srcA.csv");
  const srcB = join(dir, "srcB.md");
  const out = join(dir, "report.md");
  writeFileSync(srcA, "a,1", "utf8");
  writeFileSync(srcB, "notes v1", "utf8");
  writeFileSync(out, "summary", "utf8");

  const revA = await computeFileRevisionSha256(srcA);
  const revB = await computeFileRevisionSha256(srcB);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  runDesktopMigrations(db, { steps: DESKTOP_MIGRATIONS });

  recordArtifactLineage(db, {
    sessionId: "s1",
    turnId: "t1",
    outputPath: out,
    sources: [
      { path: srcA, revision: revA, range: "Sheet1!A1:B2" },
      { path: srcB, revision: revB },
    ],
  });
  assert.equal(listArtifactLineage(db, { outputPath: out }).length, 2);

  const fresh = await checkArtifactStaleness(db, out);
  assert.equal(fresh.stale, false);

  writeFileSync(srcA, "a,2", "utf8");
  await moveToSystemTrash(srcB);
  const stale = await checkArtifactStaleness(db, out);
  assert.equal(stale.stale, true);
  assert.equal(stale.sources.find((s) => s.sourcePath === srcA)?.status, "modified");
  assert.equal(stale.sources.find((s) => s.sourcePath === srcB)?.status, "missing");
});

test("M-3: CitationAnchor parses PDF, Spreadsheet, Word, PPT, audio timestamp, and line anchors", () => {
  assert.deepEqual(parseCitationAnchor("doc.pdf#p3&quote=Revenue"), {
    kind: "pdf",
    filePath: "doc.pdf",
    page: 3,
    quote: "Revenue",
  });
  assert.deepEqual(parseCitationAnchor("data.xlsx#sheet=Sales&cell=C10"), {
    kind: "spreadsheet",
    filePath: "data.xlsx",
    sheet: "Sales",
    cellRange: "C10",
  });
  assert.deepEqual(parseCitationAnchor("data.xlsx#Sales!C10:D20"), {
    kind: "spreadsheet",
    filePath: "data.xlsx",
    sheet: "Sales",
    cellRange: "C10:D20",
  });
  assert.deepEqual(parseCitationAnchor("spec.docx#block=12"), {
    kind: "word",
    filePath: "spec.docx",
    blockIndex: 12,
  });
  assert.deepEqual(parseCitationAnchor("deck.pptx#slide=4"), {
    kind: "ppt",
    filePath: "deck.pptx",
    slideNumber: 4,
  });
  assert.deepEqual(parseCitationAnchor("meeting.md#t=02:05"), {
    kind: "audio",
    filePath: "meeting.md",
    seconds: 125,
  });
  assert.deepEqual(parseCitationAnchor("main.ts#L42-L58"), {
    kind: "line",
    filePath: "main.ts",
    startLine: 42,
    endLine: 58,
  });
});

test("M-3: AgentStatePersistence round-trips, downgrades stale running -> interrupted, and redacts secrets", async (t) => {
  const dir = withTempDir(t, "veloom-p3-agent-");
  await savePersistedAgentRuntimeState(dir, {
    version: 1,
    subagents: [
      {
        id: "sub-1",
        parentSessionId: "s1",
        label: "Research",
        status: "running",
        summary: "token=sk-1234567890abcdefghij",
        updatedAt: Date.now(),
      },
      {
        id: "sub-2",
        parentSessionId: "s1",
        label: "Audit",
        status: "completed",
        summary: "all clear",
        updatedAt: Date.now(),
      },
    ],
    teamBoards: [],
  });
  const loaded = loadPersistedAgentRuntimeState(dir);
  assert.equal(loaded.subagents.length, 2);
  assert.equal(loaded.subagents[0]?.status, "interrupted");
  assert.ok(!loaded.subagents[0]?.summary.includes("sk-1234567890abcdefghij"));
  assert.equal(loaded.subagents[1]?.status, "completed");
});
