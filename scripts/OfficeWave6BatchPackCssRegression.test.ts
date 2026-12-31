import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readUiCss(relPath: string): string {
  return readFileSync(join(REPO_ROOT, "packages/ui/src/components", relPath), "utf8");
}

function extractRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `Expected CSS rule for ${selector}`);
  return match[1]!;
}

test("WorkspaceBatchPack.module.css forbids left-border stripes and uses Veloom V3 capsule styles", () => {
  const css = readUiCss("WorkspaceBatchPack.module.css");

  assert.doesNotMatch(css, /border-left\s*:/i, "Must not use border-left");
  assert.doesNotMatch(css, /border-inline-start\s*:/i, "Must not use border-inline-start");
  assert.doesNotMatch(css, /inset\s+\d+px\s+0\s+0/i, "Must not use inset left-border stripe box-shadow");
  assert.doesNotMatch(
    css,
    /\.nameInput\b|\.cancelBtn\b|\.confirmBtn\b/,
    "Unused raw input/button rules should be deleted in favor of V3 primitives"
  );

  const selectedRule = extractRuleBody(css, ".treeRowSelected");
  assert.match(selectedRule, /background:\s*var\(--vl-selected\)/);
  assert.match(selectedRule, /border-radius:\s*var\(--vl-radius-sm\)/);

  const barRule = extractRuleBody(css, ".treeSelectionBar");
  assert.match(barRule, /background:\s*var\(--vl-subtle\)/);
  assert.doesNotMatch(barRule, /var\(--vl-accent-soft\)/);

  const btnRule = extractRuleBody(css, ".treeSelectionBtn");
  assert.match(btnRule, /border-radius:\s*var\(--vl-radius-pill\)/);
  assert.match(btnRule, /corner-shape:\s*round/);
  assert.match(btnRule, /background:\s*var\(--vl-capsule-bg\)/);
  assert.match(btnRule, /var\(--vl-capsule-stroke\)/);

  const clearRule = extractRuleBody(css, ".treeSelectionClear");
  assert.match(clearRule, /border-radius:\s*var\(--vl-radius-pill\)/);
});

test("DocumentThumbRail.module.css & ExtraFormatPreview.module.css align multi-bar and controls to Veloom V3 capsules", () => {
  const thumbCss = readUiCss("DocumentThumbRail.module.css");
  const multiBar = extractRuleBody(thumbCss, ".thumbMultiBar");
  assert.match(multiBar, /background:\s*var\(--vl-subtle\)/);
  assert.match(multiBar, /border-radius:\s*var\(--vl-radius-md\)/);
  assert.match(extractRuleBody(thumbCss, ".thumbMultiBtn"), /border-radius:\s*var\(--vl-radius-pill\)/);
  assert.match(extractRuleBody(thumbCss, ".thumbMultiClear"), /border-radius:\s*var\(--vl-radius-pill\)/);

  const extraCss = readUiCss("ExtraFormatPreview.module.css");
  assert.doesNotMatch(extraCss, /border-left\s*:/i);
  assert.doesNotMatch(extraCss, /border-inline-start\s*:/i);
  assert.doesNotMatch(extraCss, /inset\s+\d+px\s+0\s+0/i);

  assert.match(extractRuleBody(extraCss, ".extractBtn"), /border-radius:\s*var\(--vl-radius-pill\)/);
  assert.match(extractRuleBody(extraCss, ".emlModeSwitch"), /border-radius:\s*var\(--vl-radius-pill\)/);
  assert.match(extractRuleBody(extraCss, ".emlModeBtn"), /border-radius:\s*var\(--vl-radius-pill\)/);
  const activeMode = extractRuleBody(extraCss, ".emlModeBtnActive");
  assert.match(activeMode, /background:\s*var\(--vl-surface\)/);
  assert.match(activeMode, /box-shadow:\s*var\(--vl-capsule-thumb-shadow\)/);

  const saveBtn = extractRuleBody(extraCss, ".emlSaveBtn");
  assert.match(saveBtn, /border-radius:\s*var\(--vl-radius-pill\)/);
  assert.match(saveBtn, /background:\s*var\(--vl-capsule-bg\)/);
  assert.match(saveBtn, /var\(--vl-capsule-stroke\)/);
});
