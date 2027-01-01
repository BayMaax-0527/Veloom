import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { checkArchRules } from "./CheckArchRules.js";
import {
  checkBundleBudget,
  extractStaticEsmSpecifiers,
  OPTIONAL_DESKTOP_BUNDLE_BUDGETS_BYTES,
} from "./CheckBundleBudget.js";
import { checkContractParity } from "./CheckContractParity.js";
import { findPermanentDeleteViolations } from "./CheckIronRules.js";
import { checkRegexBaseline } from "./CheckRegexBaseline.js";
import { checkSupplyChain } from "./CheckSupplyChain.js";
import {
  auditJsxInlineStyles,
  checkThemeContrast,
  LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET,
  LEGACY_UNLAYERED_MODULE_CSS_FILES,
  PENDING_AA_CONTRAST_RATCHET_PAIRS,
} from "./CheckVisualRules.js";
import { extractRuleBodies } from "./CheckVisualRulesHelpers.js";

async function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave8-guards-"));
  try {
    await fn(dir);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
}

test("CheckBundleBudget AST detects Rolldown minified import/export edges and vendor-pdf leaks", async () => {
  const specs = extractStaticEsmSpecifiers(
    "App-test.js",
    'import{a as e,n as t}from"./vendor-pdf-X.js";export{r as default}from"./other-Y.js";'
  );
  assert.deepEqual(specs, ["./vendor-pdf-X.js", "./other-Y.js"]);
  assert.ok("dist/desktop/CodexEphemeral.mjs" in OPTIONAL_DESKTOP_BUNDLE_BUDGETS_BYTES);

  await withTempDir((root) => {
    mkdirSync(join(root, "dist/ui/assets"), { recursive: true });
    writeFileSync(
      join(root, "dist/ui/index.html"),
      '<style>@layer tokens, base, vendor, components, themes, overrides;</style><script type="module" src="./assets/index-A.js"></script>'
    );
    writeFileSync(join(root, "dist/ui/assets/index-A.js"), 'import{a}from"./mid-B.js";console.log(a);');
    writeFileSync(join(root, "dist/ui/assets/mid-B.js"), 'export{x}from"./vendor-pdf-Z.js";');
    writeFileSync(join(root, "dist/ui/assets/vendor-pdf-Z.js"), "export const x=1;");
    const report = checkBundleBudget(root);
    assert.ok(
      report.violations.some((v) => v.file === "dist/ui/assets/vendor-pdf-Z.js"),
      `Expected vendor-pdf leak violation, got: ${JSON.stringify(report.violations)}`
    );
  });
});

test("CheckSupplyChain blocks flow pull_request_target, workflow_run, PR write perms, run interpolation, bogus link, install scripts, and anthropic", async () => {
  await withTempDir((root) => {
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    mkdirSync(join(root, "packages/shared"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "tmp", workspaces: ["packages/*"], dependencies: { foo: "^1.0.0" } })
    );
    writeFileSync(join(root, "packages/shared/package.json"), JSON.stringify({ name: "@veloom/shared" }));
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { foo: "^2.0.0" } },
          "packages/shared": {},
          "node_modules/evil-link": { link: true, resolved: "outside/evil" },
          "node_modules/@anthropic-ai/sdk": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/@anthropic-ai/sdk/-/sdk-1.0.0.tgz",
            integrity: "sha512-abc",
            license: "MIT",
          },
          "node_modules/foo": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
            integrity: "sha512-abc",
            license: "MIT",
            hasInstallScript: true,
          },
        },
      })
    );
    writeFileSync(
      join(root, ".github/workflows/bad.yml"),
      [
        "name: bad",
        "on: [push, pull_request_target, pull_request]",
        "permissions:",
        "  contents: write",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        '          echo "$' + '{{ github.event.issue.title }}"',
      ].join("\n")
    );
    const report = checkSupplyChain(root);
    const details = report.violations.map((v) => v.detail).join("\n");
    assert.ok(details.includes("版本声明"), "should detect version spec mismatch");
    assert.ok(details.includes("link 依赖目标"), "should reject bogus meta.link");
    assert.ok(details.includes("anthropic"), "should block @anthropic-ai/*");
    assert.ok(details.includes("install script"), "should block unlisted hasInstallScript");
    assert.ok(details.includes("pull_request_target"), "should catch flow-syntax pull_request_target");
    assert.ok(details.includes("pull_request 工作流禁止声明写权限"), "should reject PR write perms");
    assert.ok(details.includes("直接插值不可信表达式"), "should catch github.event.* in run:");
  });
});

test("CheckArchRules catches require() in UI, ipcMain.addListener outside desktop, webContents.ipc, and globalThis.veloom", async () => {
  await withTempDir((root) => {
    mkdirSync(join(root, "packages/ui/src"), { recursive: true });
    mkdirSync(join(root, "packages/shared/src"), { recursive: true });
    writeFileSync(
      join(root, "packages/ui/src/Bad.tsx"),
      'const fs = require("node:fs");\nexport const x = () => globalThis.veloom && window["veloom"] && fs;\n'
    );
    writeFileSync(
      join(root, "packages/shared/src/BadIpc.mjs"),
      'import { ipcMain } from "electron";\nipcMain.addListener("x", () => {});\nexport function f(wc) { wc.ipc.handle("y", () => {}); }\n'
    );
    const report = checkArchRules(root);
    assert.ok(report.violations.some((v) => v.rule === "ui-no-node-import" && v.file.endsWith("Bad.tsx")));
    assert.ok(report.violations.some((v) => v.rule === "raw-window-veloom-ceiling"));
    assert.ok(report.violations.some((v) => v.rule === "no-raw-ipc-handle" && v.file.endsWith("BadIpc.mjs")));
  });
});

test("CheckIronRules catches getBuiltinModule, createRequire, promisify, call/apply, Reflect.apply, and stdin shell delete", () => {
  const cases = [
    'process.getBuiltinModule("node:fs").rmSync("/tmp/a");',
    'createRequire(import.meta.url)("node:fs").unlinkSync("/tmp/a");',
    'import { rm } from "node:fs"; import { promisify } from "node:util"; promisify(rm)("/tmp/a");',
    'import fs from "node:fs"; fs.rmSync.call(null, "/tmp/a");',
    'import { unlinkSync } from "node:fs"; Reflect.apply(unlinkSync, null, ["/tmp/a"]);',
    'import { execFileSync } from "node:child_process"; execFileSync("bash", { input: "rm -rf /tmp/a" });',
  ];
  for (const code of cases) {
    const hits = findPermanentDeleteViolations("scripts/Sample.ts", code);
    assert.ok(hits.length > 0, `Expected Iron Rule #3 hit for: ${code}`);
  }
});

test("CheckVisualRules scans nested CSS rules, ternary JSX colors, and enforces all 6 promoted AA pairs", () => {
  const bodies = extractRuleBodies(
    ".card { color: #ff0000; &:hover { opacity: 0.9; } border-color: #00ff00; }"
  );
  assert.ok(
    bodies.some((b) => b.includes("color: #ff0000")),
    `Missing outer nested color declaration in ${JSON.stringify(bodies)}`
  );
  assert.ok(
    bodies.some((b) => b.includes("border-color: #00ff00")),
    `Missing trailing outer declaration in ${JSON.stringify(bodies)}`
  );

  const jsx = auditJsxInlineStyles(
    "packages/ui/src/Sample.tsx",
    'export const A = ({ active }: { active: boolean }) => <div style={{ outlineColor: active ? "#ff0000" : "var(--vl-ink)" }} />;'
  );
  assert.equal(jsx.colorHits.length, 1);
  assert.equal(jsx.colorHits[0]?.prop, "outlineColor");

  assert.equal(PENDING_AA_CONTRAST_RATCHET_PAIRS.length, 0);
  assert.equal(LEGACY_UNLAYERED_MODULE_CSS_FILES.size, 0);
  assert.equal(
    LEGACY_JSX_SVG_COLOR_LITERAL_BUDGET["packages/ui/src/components/PluginsSkillsDirectory.tsx"],
    24
  );

  const repoRoot = process.cwd();
  const contrast = checkThemeContrast(repoRoot);
  assert.ok(contrast.length >= 56);
  assert.ok(contrast.every((c) => c.pass));
});

test("CheckContractParity fails closed on malformed plugin.json and CheckRegexBaseline decodes unicode escapes & const aliases", async () => {
  await withTempDir((root) => {
    mkdirSync(join(root, "plugins/bad"), { recursive: true });
    mkdirSync(join(root, "packages/workspace-mcp/src"), { recursive: true });
    mkdirSync(join(root, "apps/desktop/src"), { recursive: true });
    writeFileSync(join(root, "plugins/bad/plugin.json"), "{not-valid-json");
    writeFileSync(join(root, "packages/workspace-mcp/src/HostToolsRegistration.ts"), "");
    writeFileSync(join(root, "apps/desktop/src/AcpHostWorkspaceTools.ts"), "");
    writeFileSync(join(root, "apps/desktop/src/AcpInteractions.ts"), "");
    writeFileSync(join(root, "apps/desktop/src/MainAcpPrompts.ts"), "");
    const parity = checkContractParity(root);
    assert.ok(parity.violations.some((v) => v.detail.includes("Malformed bundled plugin manifest JSON")));

    mkdirSync(join(root, "plugins/rx"), { recursive: true });
    writeFileSync(
      join(root, "plugins/rx/Rule.mjs"),
      'export const a = /[\\u4e00-\\u9fff]/;\nconst p = "中文";\nexport const b = new RegExp(p);\n'
    );
    const rx = checkRegexBaseline(root, 1);
    assert.equal(rx.totalCjkRegexes, 2);
    assert.equal(rx.exceeded, true);
  });
});
