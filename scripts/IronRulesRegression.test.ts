import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_CODE_FILE_LINES,
  checkIronRules,
  isValidCodeFileName,
} from "./CheckIronRules.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("isValidCodeFileName rejects hyphens and non-PascalCase code filenames", () => {
  assert.equal(isValidCodeFileName("Main.ts").valid, true);
  assert.equal(isValidCodeFileName("PluginMarketplace.ts").valid, true);
  assert.equal(isValidCodeFileName("Global.d.ts").valid, true);
  assert.equal(isValidCodeFileName("AppIconsRegression.test.ts").valid, true);
  assert.equal(isValidCodeFileName("ThemeTokens.css").valid, true);

  assert.equal(isValidCodeFileName("plugin-marketplace.ts").valid, false);
  assert.equal(isValidCodeFileName("main.ts").valid, false);
  assert.equal(isValidCodeFileName("vite.config.ts").valid, false);
  assert.equal(isValidCodeFileName("editorDrafts.ts").valid, false);
});

test(`all repository code files obey the two Iron Rules (<= ${MAX_CODE_FILE_LINES} lines & strict PascalCase naming)`, () => {
  const report = checkIronRules(repoRoot);
  assert.ok(report.totalFiles > 0, "Expected code files to be scanned");
  assert.equal(
    report.violations.length,
    0,
    report.violations.map((v) => `[${v.rule}] ${v.file}: ${v.detail}`).join("\n")
  );
});
