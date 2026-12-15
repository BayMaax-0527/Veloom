import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { checkArchRules, findStronglyConnectedCycles } from "./CheckArchRules.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("repository obeys all architecture boundary, UI isolation, patch-CSS, and runtime cycle rules", () => {
  const report = checkArchRules(repoRoot);
  assert.ok(report.scannedFiles > 200, `Expected > 200 scanned files, got ${report.scannedFiles}`);
  assert.equal(
    report.violations.length,
    0,
    report.violations.map((v) => `[${v.rule}] ${v.file}: ${v.detail}`).join("\n")
  );
});

test("findStronglyConnectedCycles deterministically catches runtime import cycles", () => {
  const graph = new Map<string, string[]>([
    ["a.ts", ["b.ts"]],
    ["b.ts", ["c.ts"]],
    ["c.ts", ["a.ts"]],
    ["d.ts", ["a.ts"]],
  ]);
  assert.deepEqual(findStronglyConnectedCycles(graph), [["a.ts", "b.ts", "c.ts"]]);
});

test("checkArchRules rejects reverse package dependencies, UI Node imports, new patch CSS, and new runtime cycles", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "veloom-arch-rules-"));
  t.after(async () => {
    await moveToSystemTrash(tempRoot).catch(() => {});
  });

  const write = (rel: string, content: string) => {
    const full = join(tempRoot, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };

  write("apps/desktop/src/Secret.ts", "export const secret = 1;\n");
  write(
    "packages/workspace-mcp/src/Bad.ts",
    'import { secret } from "../../../apps/desktop/src/Secret.js";\nexport const x = secret;\n'
  );
  write(
    "packages/ui/src/BadNode.ts",
    'import { readFileSync } from "node:fs";\nexport const f = readFileSync;\n'
  );
  write("packages/ui/src/styles/theme/ThemeNewPatchRefined.css", ".x { color: red; }\n");
  write("packages/shared/src/CycleA.ts", 'import { b } from "./CycleB.js";\nexport const a = b;\n');
  write("packages/shared/src/CycleB.ts", 'import { a } from "./CycleA.js";\nexport const b = a;\n');
  write(
    "apps/desktop/src/UnsafeIpc.ts",
    'import { ipcMain } from "electron";\nipcMain.handle("veloom:unsafe", () => 1);\n'
  );
  write(
    "packages/ui/src/components/BadLazyGlobal.tsx",
    'import "./LegacyGlobal.css";\nexport const Bad = () => null;\n'
  );
  write(
    "packages/ui/src/components/GoodScoped.tsx",
    'import styles from "./GoodScoped.module.css";\nimport "../styles/vendor/VendorXterm.css";\nexport const Good = () => styles;\n'
  );

  const report = checkArchRules(tempRoot);
  const rules = new Set(report.violations.map((v) => v.rule));
  assert.ok(rules.has("package-boundary"), "Should reject workspace-mcp -> apps/desktop");
  assert.ok(rules.has("ui-no-node-import"), "Should reject node:fs in packages/ui/src");
  assert.ok(rules.has("no-new-patch-css"), "Should reject new *Refined.css patch stylesheet");
  assert.ok(rules.has("runtime-import-cycle"), "Should reject new runtime cycle");
  assert.ok(rules.has("no-raw-ipc-handle"), "Should reject raw ipcMain.handle outside SecureIpc.ts");
  assert.ok(
    rules.has("no-lazy-global-css"),
    "Should reject direct non-module global CSS import in UI component"
  );
  assert.ok(
    !report.violations.some((v) => v.file.endsWith("GoodScoped.tsx")),
    "Should allow *.module.css and styles/vendor/*.css imports in UI components"
  );
});
