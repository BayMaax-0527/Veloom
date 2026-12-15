import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkThemeContrast, checkVisualRules, loadThemeTokens } from "./CheckVisualRules.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("all UI component CSS obeys design system guards (tokens, integer type scale, weights, radii, 4/8 spacing, z-index, zero dark overrides)", () => {
  const report = checkVisualRules(repoRoot);
  assert.ok(
    report.scannedCssFiles >= 60,
    `Expected >= 60 component CSS files, got ${report.scannedCssFiles}`
  );
  assert.equal(
    report.violations.length,
    0,
    report.violations
      .slice(0, 20)
      .map((v) => `[${v.rule}] ${v.file}: ${v.detail}`)
      .join("\n")
  );
});

test("Light and Dark semantic tokens pass WCAG AA (>= 4.5:1) contrast checks on all critical foreground/background pairs", () => {
  const checks = checkThemeContrast(repoRoot);
  assert.ok(checks.length >= 39, `Expected >= 39 contrast checks, got ${checks.length}`);
  const relaxed = checks.filter((c) => c.minRatio < 4.5);
  assert.equal(relaxed.length, 0, "All semantic text/control contrast pairs must enforce >= 4.5:1 AA");
  const failures = checks.filter((c) => !c.pass);
  assert.equal(
    failures.length,
    0,
    failures.map((f) => `[${f.theme}] ${f.pair}: ${f.ratio}:1 < ${f.minRatio}:1`).join("\n")
  );
});

test("CSS cascade layers, vendor wrappers, accent derivation chain, and font-scale wiring are intact", () => {
  const themeCss = readFileSync(join(repoRoot, "packages/ui/src/styles/Theme.css"), "utf8");
  assert.match(themeCss, /^@layer tokens, base, vendor, components, themes, overrides;/);

  for (const vendor of ["VendorMdxEditor.css", "VendorXterm.css", "VendorXyFlow.css"]) {
    const src = readFileSync(join(repoRoot, "packages/ui/src/styles/vendor", vendor), "utf8");
    assert.match(src, /layer\(vendor\);/);
  }

  const { light, dark } = loadThemeTokens(repoRoot);
  // Accent derivation chain: soft / hover / border / focus-ring / link / selection all derive from --vl-accent
  for (const [mode, map] of [
    ["light", light],
    ["dark", dark],
  ] as const) {
    assert.match(
      map.get("--vl-accent-soft") ?? "",
      /var\(--vl-accent\)/,
      `${mode} --vl-accent-soft must derive from --vl-accent`
    );
    assert.match(
      map.get("--vl-accent-hover") ?? "",
      /var\(--vl-accent\)/,
      `${mode} --vl-accent-hover must derive from --vl-accent`
    );
    assert.match(
      map.get("--vl-accent-border") ?? "",
      /var\(--vl-accent\)/,
      `${mode} --vl-accent-border must derive from --vl-accent`
    );
    assert.equal(map.get("--vl-focus-ring"), "var(--vl-accent)");
    assert.equal(map.get("--vl-link"), "var(--vl-accent)");
    assert.match(map.get("--vl-selection-bg") ?? "", /var\(--vl-accent\)/);
  }

  // Integer type scale composes cleanly with --vl-font-scale
  for (const [tok, px] of [
    ["--vl-text-2xs", 11],
    ["--vl-text-xs", 12],
    ["--vl-text-sm", 13],
    ["--vl-text-md", 14],
    ["--vl-text-lg", 16],
    ["--vl-text-xl", 18],
    ["--vl-text-2xl", 20],
    ["--vl-text-3xl", 24],
  ] as const) {
    assert.equal(light.get(tok), `calc(${px}px * var(--vl-font-scale, 1))`);
  }

  const prefsSrc = readFileSync(join(repoRoot, "packages/ui/src/app/UseAppPreferences.ts"), "utf8");
  assert.match(prefsSrc, /var\(--vl-font-scale, 1\)/);
});

test("Unified edge-to-edge disclosure styles and Space/RightCatalog category SSOT stay aligned", () => {
  const themeCss = readFileSync(join(repoRoot, "packages/ui/src/styles/Theme.css"), "utf8");
  assert.match(themeCss, /ThemeDisclosure\.css/);

  const disclosureCss = readFileSync(
    join(repoRoot, "packages/ui/src/styles/theme/ThemeDisclosure.css"),
    "utf8"
  );
  assert.match(disclosureCss, /\.vl-disclosure\s*,\s*\.vl-settings-disclosure/);
  assert.match(disclosureCss, /padding:\s*12px\s+var\(--vl-disclosure-px\)/);
  assert.match(disclosureCss, /border-radius:\s*0/);

  const providersCss = readFileSync(
    join(repoRoot, "packages/ui/src/components/SettingsProviders.css"),
    "utf8"
  );
  assert.match(providersCss, /\.vl-api-advanced\s*\{[^}]*padding:\s*0;/s);

  const catalogSrc = readFileSync(
    join(repoRoot, "packages/ui/src/components/RightContentCatalog.tsx"),
    "utf8"
  );
  assert.match(catalogSrc, /from\s+"\.\/SpaceViewHelpers\.js"/);
  assert.match(catalogSrc, /\bclassifyFileEntry\b/);
  assert.match(catalogSrc, /\bSPACE_FILE_CATEGORIES\b/);
  assert.doesNotMatch(catalogSrc, /const\s+OFFICE_EXTS\s*=/);

  const sidebarCss = readFileSync(
    join(repoRoot, "packages/ui/src/styles/theme/ThemeUnifiedSidebar.css"),
    "utf8"
  );
  assert.match(sidebarCss, /--vl-sidebar-label-indent:\s*calc\(/);
  assert.match(sidebarCss, /\.vl-project-sessions-tree\s*\{[^}]*padding-left:\s*0;/s);
  assert.match(
    sidebarCss,
    /\.vl-project-sessions-tree\s+\.vl-session-open\s*\{[^}]*var\(--vl-sidebar-label-indent\)/s
  );
});
