import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import { embedFontForText } from "../apps/desktop/src/PdfLibHelpers.js";
import { isAudioMediaExt, isPreviewableMediaExt } from "../packages/shared/src/MediaPortals.js";
import { checkContractParity } from "./CheckContractParity.js";
import { DUAL_ENGINE_EVAL_SCENARIOS } from "./DualEngineEvalScenarios.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("L1 Contract Parity Gate enforces ACP/API prompt-tool parity, host bridge completeness, bundled plugin icons, and showcase integrity", () => {
  const report = checkContractParity(repoRoot);
  assert.equal(report.status, "ok", JSON.stringify(report.violations, null, 2));
  assert.equal(report.violations.length, 0);
  assert.ok(report.acpToolsCount >= 18, `expected >= 18 ACP tools, got ${report.acpToolsCount}`);
  assert.ok(report.apiToolsCount >= 50, `expected >= 50 API tools, got ${report.apiToolsCount}`);
  assert.ok(report.bundledPluginsChecked >= 10, `expected >= 10 bundled plugins`);
  assert.ok(report.showcaseFilesChecked >= 20, `expected >= 20 required showcase assets`);
});

test("L3 dual-engine scenarios reference valid showcase files with unique IDs", () => {
  assert.ok(DUAL_ENGINE_EVAL_SCENARIOS.length >= 12);
  const ids = new Set<string>();
  const showcaseRoot = join(repoRoot, "examples", "showcase");
  for (const s of DUAL_ENGINE_EVAL_SCENARIOS) {
    assert.equal(ids.has(s.id), false, `Duplicate L3 scenario id: ${s.id}`);
    ids.add(s.id);
    for (const rel of s.requiredFiles) {
      assert.equal(existsSync(join(showcaseRoot, rel)), true, `Missing showcase file for ${s.id}: ${rel}`);
    }
  }
});

test("macOS PDF CJK font selection prefers single-face Unicode/Hiragino fonts ahead of STHeiti TTC", async () => {
  if (process.platform !== "darwin") return;
  const doc = await PDFDocument.create();
  const res = await embedFontForText(doc, "本地优先，支持私有化部署、细粒度管控：（2027-03-15）。");
  assert.equal(res.isStandardFont, false);
  assert.equal(res.unicodeFallbackUsed, false);
  if (
    existsSync("/System/Library/Fonts/Supplemental/Arial Unicode.ttf") &&
    !existsSync("/System/Library/Fonts/PingFang.ttc")
  ) {
    assert.ok(
      res.fontPath && !res.fontPath.includes("STHeiti"),
      `Expected Arial Unicode or Hiragino ahead of STHeiti on macOS, got: ${res.fontPath}`
    );
  }
});

test("MediaPortals classifies audio extensions (.wav/.mp3/.m4a/.ogg/.flac/.aac) as previewable media", () => {
  for (const ext of [".wav", ".WAV", ".mp3", ".m4a", ".ogg", ".flac", ".aac"]) {
    assert.equal(isAudioMediaExt(ext), true, `Expected ${ext} to be audio media`);
    assert.equal(isPreviewableMediaExt(ext), true, `Expected ${ext} to be previewable media`);
  }
  assert.equal(isAudioMediaExt(".pdf"), false);
  assert.equal(isAudioMediaExt(".docx"), false);
});
