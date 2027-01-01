import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { isInsideOsTmpdir as checkTmpPath, moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  getActiveLocale,
  setActiveLocale,
  subscribeLocale,
  t,
  VELOOM_MESSAGES,
} from "../packages/shared/src/I18n.js";
import { runScalePerfBenchmark } from "./BenchScalePerf.js";
import {
  checkArchRules,
  LEGACY_RUNTIME_CYCLE_MEMBERS,
  MAX_DEEP_RELATIVE_CROSS_PKG_IMPORTS,
  MAX_RAW_WINDOW_VELOOM_FILES,
} from "./CheckArchRules.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { checkDocsSync, checkReleaseVersions } from "./CheckDocsSync.js";
import { findPermanentDeleteViolations } from "./CheckIronRules.js";
import { checkSupplyChain, isLicenseAcceptable } from "./CheckSupplyChain.js";
import { auditJsxInlineStyles, checkVisualRules } from "./CheckVisualRules.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("CheckIronRules AST permanent-delete detector catches direct, aliased, namespace, bracket, and child_process deletions", () => {
  const aliasedSrc = `
    import { rm as wipeDangerously } from "node:fs/promises";
    export async function badClean(target: string) {
      await wipeDangerously(target, { recursive: true });
    }
  `;
  const aliasedHits = findPermanentDeleteViolations("apps/desktop/src/FakeCleaner.ts", aliasedSrc);
  assert.equal(aliasedHits.length, 1);
  assert.match(aliasedHits[0]!.detail, /wipeDangerously->rm/);

  const bracketSrc = `
    import * as fsp from "node:fs";
    export function stealthUnlink(p: string) {
      fsp["unlinkSync"](p);
    }
  `;
  const bracketHits = findPermanentDeleteViolations("packages/shared/src/FakeStealth.ts", bracketSrc);
  assert.equal(bracketHits.length, 1);
  assert.match(bracketHits[0]!.detail, /unlinkSync/);

  const shellSrc = `
    import { execSync } from "node:child_process";
    export function shellNuke(dir: string) {
      execSync("rm -rf /tmp/something");
    }
  `;
  const shellHits = findPermanentDeleteViolations("scripts/FakeMaintenance.ts", shellSrc);
  assert.equal(shellHits.length, 1);
  assert.match(shellHits[0]!.detail, /child_process/);

  const exemptedSrc = `
    import { unlink } from "node:fs/promises";
    export async function atomicCleanup(tmpFile: string) {
      // iron-rule-3-allow: atomic-temp
      await unlink(tmpFile);
    }
  `;
  assert.equal(findPermanentDeleteViolations("apps/desktop/src/FakeAtomic.ts", exemptedSrc).length, 0);
});

test("CheckArchRules enforces 0 apps/desktop runtime cycles and downward-only adoption ratchets", () => {
  for (const member of LEGACY_RUNTIME_CYCLE_MEMBERS) {
    assert.equal(
      member.startsWith("apps/desktop/"),
      false,
      `Expected zero apps/desktop runtime cycle members, found ${member}`
    );
  }
  const report = checkArchRules(repoRoot);
  assert.deepEqual(report.violations, []);
  assert.equal(report.runtimeSccCount, 0);
  assert.ok(report.rawWindowVeloomFiles <= MAX_RAW_WINDOW_VELOOM_FILES);
  assert.ok(report.deepRelativeCrossPkgImports <= MAX_DEEP_RELATIVE_CROSS_PKG_IMPORTS);
});

test("CheckArchRules catches stale legacy cycle entries when a synthetic workspace breaks a cycle", async () => {
  const fakeRepo = mkdtempSync(join(tmpdir(), "veloom-arch-ratchet-"));
  try {
    mkdirSync(join(fakeRepo, "packages/context-loom/src/core"), { recursive: true });
    writeFileSync(join(fakeRepo, "packages/context-loom/src/core/Leaf.ts"), "export const x = 1;\n", "utf8");
    const report = checkArchRules(fakeRepo, new Set(["packages/context-loom/src/core/Leaf.ts"]));
    assert.ok(
      report.violations.some((v) => v.rule === "legacy-cycle-stale-entry"),
      "Expected legacy-cycle-stale-entry violation when cycle members are no longer cyclic"
    );
  } finally {
    await moveToSystemTrash(fakeRepo);
  }
});

test("CheckVisualRules AST JSX style audit rejects hardcoded color literals and enforces fontSize ceiling", () => {
  const sampleTsx = `
    export function SampleBadge() {
      return <span style={{ fontSize: 13, color: "#ff0000", backgroundColor: "var(--vl-bg)" }}>Hi</span>;
    }
  `;
  const audit = auditJsxInlineStyles("packages/ui/src/components/SampleBadge.tsx", sampleTsx);
  assert.equal(audit.fontSizeHits.length, 1);
  assert.equal(audit.colorHits.length, 1);
  assert.equal(audit.colorHits[0]!.prop, "color");

  const repoVisual = checkVisualRules(repoRoot);
  assert.deepEqual(repoVisual.violations, []);
  assert.equal(repoVisual.jsxInlineColorLiterals, 0);

  // Synthetic CSS Module using @layer components without canonical layer preamble must be rejected
  const badVisualRoot = mkdtempSync(join(tmpdir(), "veloom-layer-preamble-"));
  try {
    mkdirSync(join(badVisualRoot, "packages/ui/src/primitives"), { recursive: true });
    writeFileSync(
      join(badVisualRoot, "packages/ui/src/primitives/BadWidget.module.css"),
      "@layer components { .box { padding: 8px; } }\n",
      "utf8"
    );
    const badReport = checkVisualRules(badVisualRoot);
    assert.ok(
      badReport.violations.some((v) => v.rule === "cascade-layer-order"),
      `Expected cascade-layer-order violation, got ${JSON.stringify(badReport.violations)}`
    );
  } finally {
    void moveToSystemTrash(badVisualRoot);
  }
});

test("Shared I18n dictionary maintains 100% zh-CN / en-US key parity, parameter interpolation, and zero node:* imports", () => {
  const zhKeys = Object.keys(VELOOM_MESSAGES["zh-CN"]).sort();
  const enKeys = Object.keys(VELOOM_MESSAGES["en-US"]).sort();
  assert.deepEqual(zhKeys, enKeys);

  const i18nSrc = readFileSync(join(repoRoot, "packages/shared/src/I18n.ts"), "utf8");
  assert.equal(/node:/.test(i18nSrc), false);

  const prev = getActiveLocale();
  const observed: string[] = [];
  const unsub = subscribeLocale((loc) => observed.push(loc));
  try {
    setActiveLocale("en-US");
    assert.equal(t("common.confirm"), "Confirm");
    assert.equal(t("budget.reportedUsd", { formattedUsd: "$1.2500" }), "reported $1.2500");
    setActiveLocale("zh-CN");
    assert.equal(t("common.confirm"), "确定");
    assert.ok(observed.includes("en-US"));
  } finally {
    unsub();
    setActiveLocale(prev);
  }
});

test("SafeTrash detects OS tmpdir scratch paths and routes automated test cleanup without permanent deletion", async () => {
  const scratchDir = mkdtempSync(join(tmpdir(), "veloom-safetrash-auto-"));
  const filePath = join(scratchDir, "Sample.txt");
  writeFileSync(filePath, "hello", "utf8");
  assert.equal(checkTmpPath(filePath), true);
  const moved = await moveToSystemTrash(scratchDir);
  assert.equal(moved, true);
});

test("DatabaseMessages extraction preserves VeloomDatabase message CRUD, FTS search, turn replacement, and compaction", () => {
  const db = new VeloomDatabase(":memory:");
  try {
    const proj = db.upsertProject("UnitProj", "/tmp/veloom-unit-proj");
    const sess = db.createSession(proj.id, "codex", "Test Session");
    const u1 = db.addMessage({
      sessionId: sess.id,
      role: "user",
      content: "Deploy infrastructure guardrails",
      providerId: "codex",
    });
    const a1 = db.addMessage({
      sessionId: sess.id,
      role: "assistant",
      content: "Guardrails deployed cleanly",
      providerId: "codex",
    });
    const u2 = db.addMessage({
      sessionId: sess.id,
      role: "user",
      content: "Verify SQLite WAL backup",
      providerId: "codex",
    });
    const a2 = db.addMessage({
      sessionId: sess.id,
      role: "assistant",
      content: "Backup verified",
      providerId: "codex",
    });

    assert.equal(db.listMessages(sess.id).length, 4);
    const hits = db.searchMessages("guardrails", proj.id, 5);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.sessionId, sess.id);

    const replaced = db.replaceTurnFrom({
      expectedIds: [u1.id, a1.id, u2.id, a2.id],
      fromIndex: 2,
      user: {
        sessionId: sess.id,
        role: "user",
        content: "Verify SQLite WAL hot backup v2",
        providerId: "codex",
      },
      assistant: {
        sessionId: sess.id,
        role: "assistant",
        content: "Hot backup v2 verified",
        providerId: "codex",
      },
    });
    assert.equal(replaced.content, "Hot backup v2 verified");
    assert.equal(db.listMessages(sess.id).length, 4);

    const compacted = db.replaceSessionMessagesWithCompaction(sess.id, "Compacted summary of turn 1", 2);
    assert.equal(compacted.compactedCount, 2);
    assert.equal(db.listMessages(sess.id).length, 3);
  } finally {
    db.close();
  }
});

test("CheckSupplyChain, CheckDocsSync, and ScalePerfBenchmark pass cleanly against repository state", async () => {
  assert.equal(isLicenseAcceptable("MIT"), true);
  assert.equal(isLicenseAcceptable("(MIT OR GPL-3.0-or-later)"), true);
  assert.equal(isLicenseAcceptable("AGPL-3.0-only"), false);
  assert.equal(isLicenseAcceptable("SSPL-1.0"), false);

  const supplyReport = checkSupplyChain(repoRoot);
  assert.deepEqual(supplyReport.violations, []);
  assert.ok(supplyReport.checkedPackages > 100);
  assert.ok(supplyReport.checkedWorkflows >= 2);

  const docsReport = checkDocsSync(repoRoot);
  assert.deepEqual(docsReport.violations, []);
  assert.ok(docsReport.checkedLinks >= 10);

  const perfReport = await runScalePerfBenchmark({
    messageCount: 1_200,
    sessionCount: 12,
    loomRecordCount: 300,
    searchIterations: 8,
    listIterations: 6,
  });
  assert.deepEqual(perfReport.violations, []);
});

test("Built desktop/UI bundles pass CheckBundleBudget and include deep E2E probe & visual geometry hooks", async () => {
  const { checkBundleBudget } = await import("./CheckBundleBudget.js");
  const bundleReport = checkBundleBudget(repoRoot);
  assert.deepEqual(bundleReport.violations, []);
  assert.equal(bundleReport.desktopBundles.length, 11);
  assert.ok(!bundleReport.desktopBundles.some((b) => b.file.includes("CoreWorker")));
  assert.ok(bundleReport.uiTotalBytes > 0);

  const builtMain = readFileSync(join(repoRoot, "dist/desktop/main.js"), "utf8");
  assert.ok(builtMain.includes("VELOOM_SMOKE_DEEP"));
  assert.ok(builtMain.includes("VELOOM_SMOKE_PROBE:"));

  const e2eSrc = readFileSync(join(repoRoot, "scripts/ElectronE2eSmoke.ts"), "utf8");
  assert.ok(e2eSrc.includes("--use-mock-keychain"));
  assert.ok(e2eSrc.includes("--password-store=basic"));

  const visualSrc = readFileSync(join(repoRoot, "scripts/CaptureVisualBaseline.ts"), "utf8");
  assert.ok(visualSrc.includes("--use-mock-keychain"));
  assert.ok(visualSrc.includes("geometryChecks"));
});

test("release checks catch drift in all four public pages, both structured fields and both latest releases", (t) => {
  const root = isolatedRoot(t);
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
  const pages = [
    "README.md",
    "README_EN.md",
    "CHANGELOG.md",
    "CHANGELOG_EN.md",
    "site/index.html",
    "site/en/index.html",
  ];
  for (const file of pages) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(repoRoot, file), "utf8"));
  }
  assert.deepEqual(checkReleaseVersions(root), []);
  for (const file of pages) {
    const target = join(root, file);
    writeFileSync(target, readFileSync(target, "utf8").replaceAll(version, "0.0.0-outdated"));
  }
  const stale = checkReleaseVersions(root);
  assert.equal(stale.length, 8);
  for (const file of pages)
    assert.equal(stale.filter((item) => item.file === file).length, file.startsWith("site/") ? 2 : 1);
});
