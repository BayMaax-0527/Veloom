import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSandboxHtmlDocument,
  findLastHtmlBodyCloseIndex,
  ISOLATED_PDF_CSP,
  SRC_DOC_PREVIEW_CSP,
} from "../packages/shared/src/HtmlPreviewCsp.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { checkArchRules } from "./CheckArchRules.js";
import {
  AUDITED_IRON_RULE_3_EXEMPT_FILES,
  checkIronRules,
  findPermanentDeleteViolations,
} from "./CheckIronRules.js";
import { checkSupplyChain, isLicenseAcceptable } from "./CheckSupplyChain.js";
import {
  auditJsxInlineStyles,
  checkRatchetedContrastFloors,
  checkThemeContrast,
  checkVisualRules,
} from "./CheckVisualRules.js";
import {
  buildMacosHelperEntitlementsPlist,
  createAsarArchive,
  readAsarHeaderAndIntegrity,
  shouldUnpackFromAsar,
} from "./PackageRelease.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("R3-P2-11: CheckSupplyChain enforces fail-closed SPDX allowlist, workspace/nested lockfile checks, resolved/inBundle integrity, and 40-char Action SHAs", (t) => {
  // Fail-closed SPDX allowlist
  assert.equal(isLicenseAcceptable(""), false);
  assert.equal(isLicenseAcceptable("   "), false);
  assert.equal(isLicenseAcceptable("Proprietary"), false);
  assert.equal(isLicenseAcceptable("SEE LICENSE IN LICENSE"), false);
  assert.equal(isLicenseAcceptable("Custom-Commercial-1.0"), false);
  assert.equal(isLicenseAcceptable("UNLICENSED"), false);
  assert.equal(isLicenseAcceptable("GPL-3.0-only"), false);
  assert.equal(isLicenseAcceptable("AGPL-3.0-only"), false);
  assert.equal(isLicenseAcceptable("(MIT AND GPL-3.0-only)"), false);
  assert.equal(isLicenseAcceptable("(MIT OR"), false);
  assert.equal(isLicenseAcceptable("Apache-2.0 WITH Proprietary-Exception"), false);

  assert.equal(isLicenseAcceptable("MIT"), true);
  assert.equal(isLicenseAcceptable("Apache-2.0"), true);
  assert.equal(isLicenseAcceptable("(MIT OR GPL-3.0-or-later)"), true);
  assert.equal(isLicenseAcceptable("(Apache-2.0 WITH LLVM-exception)"), true);
  assert.equal(isLicenseAcceptable("(MIT AND Zlib)"), true);
  assert.equal(isLicenseAcceptable("BlueOak-1.0.0"), true);
  assert.equal(isLicenseAcceptable("MIT/X11"), true);

  const synthetic = makeTempDir(t, "veloom-b5-supply-");
  mkdirSync(join(synthetic, "packages/demo"), { recursive: true });
  mkdirSync(join(synthetic, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(synthetic, "package.json"),
    JSON.stringify({
      name: "demo-root",
      workspaces: ["packages/*"],
      dependencies: { okpkg: "^1.0.0" },
    }),
    "utf8"
  );
  writeFileSync(
    join(synthetic, "packages/demo/package.json"),
    JSON.stringify({
      name: "@demo/sub",
      dependencies: { "missing-ws-dep": "^1.0.0" },
    }),
    "utf8"
  );
  writeFileSync(
    join(synthetic, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { okpkg: "^1.0.0" } },
        "packages/demo": { dependencies: {} },
        "node_modules/okpkg": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/okpkg/-/okpkg-1.0.0.tgz",
          integrity: "sha512-abc",
          license: "MIT",
        },
        "node_modules/no-resolved": {
          version: "1.0.0",
          integrity: "sha512-abc",
          license: "MIT",
        },
        "node_modules/bundled-no-hash": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/bundled-no-hash/-/bundled-no-hash-1.0.0.tgz",
          inBundle: true,
          license: "MIT",
        },
        "node_modules/missing-lic": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/missing-lic/-/missing-lic-1.0.0.tgz",
          integrity: "sha512-abc",
        },
        "node_modules/prop-lic": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/prop-lic/-/prop-lic-1.0.0.tgz",
          integrity: "sha512-abc",
          license: "Proprietary",
        },
        "packages/demo/node_modules/nested-evil": {
          version: "1.0.0",
          resolved: "https://evil.example/nested-evil-1.0.0.tgz",
          integrity: "sha512-abc",
          license: "MIT",
        },
      },
    }),
    "utf8"
  );
  writeFileSync(
    join(synthetic, ".github/workflows/test.yml"),
    [
      "name: Test",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  run:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: actions/setup-node@v4.4.0",
      "      - uses: docker://alpine:latest",
      "      - uses: docker://alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "",
    ].join("\n"),
    "utf8"
  );

  const badReport = checkSupplyChain(synthetic);
  const subjects = badReport.violations.map((v) => `${v.category}:${v.subject}`);
  assert.ok(subjects.includes("lockfile-integrity:packages/demo:missing-ws-dep"));
  assert.ok(subjects.includes("lockfile-integrity:node_modules/no-resolved"));
  assert.ok(subjects.includes("lockfile-integrity:node_modules/bundled-no-hash"));
  assert.ok(subjects.includes("lockfile-integrity:packages/demo/node_modules/nested-evil"));
  assert.ok(subjects.includes("license-compliance:node_modules/missing-lic"));
  assert.ok(subjects.includes("license-compliance:node_modules/prop-lic"));
  const wfViolations = badReport.violations.filter((v) => v.category === "workflow-security");
  assert.equal(
    wfViolations.length,
    3,
    `Expected 3 workflow violations (v4, v4.4.0, docker:latest), got ${wfViolations.length}`
  );
  assert.ok(wfViolations.some((v) => v.detail.includes("docker://alpine:latest")));
  assert.equal(
    wfViolations.some((v) => v.detail.includes("@sha256:01234567")),
    false
  );

  // Real repository must pass cleanly with all workflows SHA-pinned
  const repoReport = checkSupplyChain(REPO_ROOT);
  assert.deepEqual(repoReport.violations, []);
  for (const wf of ["ci.yml", "pages.yml", "release.yml"]) {
    const yml = readFileSync(join(REPO_ROOT, ".github/workflows", wf), "utf8");
    const uses = [...yml.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]!);
    assert.ok(uses.length > 0, `Expected uses: entries in ${wf}`);
    for (const ref of uses) {
      assert.match(ref, /@[0-9a-f]{40}$/, `Workflow ${wf} must pin ${ref} to 40-char commit SHA`);
    }
  }
});

test("R3-P2-12: CheckIronRules catches Windows/Unix delete commands, fs/promises aliases & dynamic loads, and unallowlisted exemptions", (t) => {
  const winAndUnixShellSrc = `
    import { execSync, execFileSync } from "node:child_process";
    export function badCommands(dir: string) {
      execSync("del /f /q C:\\\\temp\\\\a.txt");
      execSync("erase C:\\\\temp\\\\b.txt");
      execFileSync("cmd.exe", ["/c", "rd", "/s", "/q", dir]);
      execFileSync("powershell.exe", ["-NoProfile", "-Command", "Remove-Item -Recurse -Force C:\\\\x"]);
      execFileSync("pwsh", ["-c", "ri -Force foo"]);
      execSync("/usr/bin/rm -rf /tmp/evil");
      execSync("shred -u /tmp/secret");
      execSync("find /tmp/x -type f -delete");
      execFileSync("find", ["/tmp/x", "-delete"]);
    }
  `;
  const shellHits = findPermanentDeleteViolations("scripts/FakeWinUnixDelete.ts", winAndUnixShellSrc);
  assert.equal(shellHits.length, 9, `Expected all 9 shell delete lines caught, got ${shellHits.length}`);

  const aliasAndDynamicFsSrc = `
    import fs from "node:fs";
    export async function badAliases(target: string) {
      const p = fs.promises;
      await p.rm(target, { force: true });
      const { promises: p2 } = await import("node:fs");
      await p2.unlink(target);
      const { rm: wipe } = await import("node:fs/promises");
      await wipe(target);
      const rfs = require("node:fs");
      rfs.rmSync(target);
      await (await import("node:fs/promises")).rm(target);
      require("node:fs").unlinkSync(target);
      const delFn = p.rmdir;
      await delFn(target);
    }
  `;
  const aliasHits = findPermanentDeleteViolations("apps/desktop/src/FakeAliases.ts", aliasAndDynamicFsSrc);
  assert.equal(aliasHits.length, 7, `Expected all 7 fs alias/dynamic calls caught, got ${aliasHits.length}`);

  // Unallowlisted file cannot self-exempt via inline comment under checkIronRules
  const unallowlistedSrc = `
    import { unlink } from "node:fs/promises";
    export async function sneaky(p: string) {
      // iron-rule-3-allow: atomic-temp
      await unlink(p);
    }
  `;
  const rejected = findPermanentDeleteViolations("apps/desktop/src/UnallowlistedFile.ts", unallowlistedSrc, {
    allowedExemptFiles: AUDITED_IRON_RULE_3_EXEMPT_FILES,
  });
  assert.equal(rejected.length, 1);
  assert.match(rejected[0]!.detail, /AUDITED_IRON_RULE_3_EXEMPT_FILES/);

  const allowlisted = findPermanentDeleteViolations(
    "apps/desktop/src/SafeArchiveExtract.ts",
    unallowlistedSrc,
    {
      allowedExemptFiles: AUDITED_IRON_RULE_3_EXEMPT_FILES,
    }
  );
  assert.equal(allowlisted.length, 0);

  const synthetic = makeTempDir(t, "veloom-b5-iron-");
  mkdirSync(join(synthetic, "apps/desktop/src"), { recursive: true });
  writeFileSync(join(synthetic, "apps/desktop/src/SneakyExempt.ts"), unallowlistedSrc, "utf8");
  const synReport = checkIronRules(synthetic);
  assert.ok(synReport.violations.some((v) => v.rule === "no-permanent-delete"));

  // Real repository passes cleanly
  assert.deepEqual(checkIronRules(REPO_ROOT).violations, []);
});

test("R3-P2-13: CheckVisualRules, ViteConfig, and CheckArchRules close unlayered CSS Modules, JSX SVG colors, contrast tokens, and ipcMain aliases", (t) => {
  // 1. JSX SVG color literal detection
  const svgTsx = `
    export function BadSvg() {
      return (
        <svg>
          <path d="M0 0" stroke="#334155" fill={"rgb(255, 0, 0)"} />
        </svg>
      );
    }
  `;
  const svgAudit = auditJsxInlineStyles("packages/ui/src/components/BadSvg.tsx", svgTsx);
  assert.equal(svgAudit.svgColorHits.length, 2);

  // 2. Unlayered CSS Module + JSX SVG literal rejected by checkVisualRules
  const syntheticVisual = makeTempDir(t, "veloom-b5-visual-");
  mkdirSync(join(syntheticVisual, "packages/ui/src/components"), { recursive: true });
  writeFileSync(
    join(syntheticVisual, "packages/ui/src/components/UnlayeredCard.module.css"),
    ".card { padding: 8px; }\n",
    "utf8"
  );
  writeFileSync(join(syntheticVisual, "packages/ui/src/components/BadSvg.tsx"), svgTsx, "utf8");
  const visualRep = checkVisualRules(syntheticVisual);
  assert.ok(
    visualRep.violations.some(
      (v) => v.file.endsWith("UnlayeredCard.module.css") && v.rule === "cascade-layer-order"
    )
  );
  assert.ok(
    visualRep.violations.some((v) => v.file.endsWith("BadSvg.tsx") && v.rule === "jsx-svg-color-literal")
  );

  // 3. Contrast matrix covers warn-label, loomi-amber-ink, and on-vivid/success pairs
  const aaChecks = checkThemeContrast(REPO_ROOT);
  assert.ok(aaChecks.some((c) => c.theme === "dark" && c.fg === "--vl-warn-label" && c.pass));
  assert.ok(aaChecks.some((c) => c.theme === "dark" && c.fg === "--vl-loomi-amber-ink" && c.pass));
  assert.ok(
    aaChecks.some(
      (c) => c.theme === "light" && c.fg === "--vl-on-vivid" && c.bg === "--vl-success-ink" && c.pass
    )
  );
  const strictChecks = checkThemeContrast(REPO_ROOT, { strict: true });
  assert.ok(
    strictChecks.some((c) => c.theme === "light" && c.fg === "--vl-warn-label" && c.minRatio === 4.5)
  );
  assert.ok(
    strictChecks.some((c) => c.theme === "light" && c.fg === "--vl-loomi-amber-ink" && c.minRatio === 4.5)
  );
  assert.ok(
    strictChecks.some((c) => c.theme === "light" && c.fg === "--vl-on-vivid" && c.bg === "--vl-success")
  );
  assert.ok(checkRatchetedContrastFloors(REPO_ROOT).every((c) => c.pass));

  // 4. ViteConfig wraps unlayered CSS Modules and CSS assets
  const viteConfigSrc = readFileSync(join(REPO_ROOT, "packages/ui/ViteConfig.ts"), "utf8");
  assert.ok(viteConfigSrc.includes("wrapUnlayeredCssModulesPlugin"));
  assert.ok(viteConfigSrc.includes("@layer components{"));

  // 5. CheckArchRules catches aliased/destructured/namespaced/bracket ipcMain registrations
  const syntheticArch = makeTempDir(t, "veloom-b5-arch-");
  mkdirSync(join(syntheticArch, "apps/desktop/src"), { recursive: true });
  writeFileSync(
    join(syntheticArch, "apps/desktop/src/BypassDestructure.ts"),
    'import { ipcMain } from "electron";\nconst { handle } = ipcMain;\nhandle("veloom:a", () => 1);\n',
    "utf8"
  );
  writeFileSync(
    join(syntheticArch, "apps/desktop/src/BypassNamespace.ts"),
    'import * as elec from "electron";\nelec.ipcMain.handle("veloom:b", () => 1);\n',
    "utf8"
  );
  writeFileSync(
    join(syntheticArch, "apps/desktop/src/BypassBracket.ts"),
    'import { ipcMain } from "electron";\nipcMain["on"]("veloom:c", () => {});\n',
    "utf8"
  );
  writeFileSync(
    join(syntheticArch, "apps/desktop/src/BypassDynamic.ts"),
    'export async function bad() {\n  const { ipcMain: bus } = await import("electron");\n  const fn = bus.handleOnce;\n  fn("veloom:d", () => 1);\n}\n',
    "utf8"
  );
  const archRep = checkArchRules(syntheticArch);
  const ipcViolFiles = new Set(
    archRep.violations.filter((v) => v.rule === "no-raw-ipc-handle").map((v) => v.file)
  );
  for (const name of ["BypassDestructure.ts", "BypassNamespace.ts", "BypassBracket.ts", "BypassDynamic.ts"]) {
    assert.ok(ipcViolFiles.has(`apps/desktop/src/${name}`), `Expected no-raw-ipc-handle for ${name}`);
  }

  // Real repo passes both Visual & Arch checks cleanly
  assert.deepEqual(checkVisualRules(REPO_ROOT).violations, []);
  assert.deepEqual(checkArchRules(REPO_ROOT).violations, []);
});

test("R1-P3-04 & R3-P3-04: HtmlPreviewCsp hardens ISOLATED_PDF_CSP and locates real </body> safely across Unicode & <script>", () => {
  // R3-P3-04
  assert.ok(ISOLATED_PDF_CSP.includes("base-uri 'none';"));
  assert.ok(ISOLATED_PDF_CSP.includes("form-action 'none';"));
  assert.ok(ISOLATED_PDF_CSP.includes("object-src 'none';"));
  assert.ok(SRC_DOC_PREVIEW_CSP.includes("object-src 'none';"));

  // R1-P3-04: Turkish capital dotted I (\u0130) expands to 2 UTF-16 code units under .toLowerCase()
  const unicodeHtml = "<!doctype html><html><body><p>\u0130STANBUL \u0130ZM\u0130R</p></body></html>";
  const bodyIdx = findLastHtmlBodyCloseIndex(unicodeHtml);
  assert.equal(unicodeHtml.slice(bodyIdx, bodyIdx + 7), "</body>");
  const builtUnicode = buildSandboxHtmlDocument({ html: unicodeHtml, mode: "raw", inlineStage: true });
  assert.ok(builtUnicode.endsWith("</script></body></html>"));

  // R1-P3-04: "</body>" inside <script>, HTML comment, or quoted attribute must not be split
  const scriptOnlyHtml = '<!doctype html><html><body><script>const s = "</body>";</script></html>';
  assert.equal(findLastHtmlBodyCloseIndex(scriptOnlyHtml), -1);
  const builtScriptOnly = buildSandboxHtmlDocument({ html: scriptOnlyHtml, mode: "raw", inlineStage: true });
  assert.ok(builtScriptOnly.includes('const s = "</body>";</script>'));
  assert.ok(builtScriptOnly.endsWith("</script>"));

  const mixedHtml =
    '<!doctype html><html><body><div data-x="</body>">ok</div><!-- </body> --><script>const x = "</BODY>";</script></BODY ></html>';
  const mixedIdx = findLastHtmlBodyCloseIndex(mixedHtml);
  assert.equal(mixedHtml.slice(mixedIdx, mixedIdx + 8), "</BODY >");
  const builtMixed = buildSandboxHtmlDocument({ html: mixedHtml, mode: "raw", inlineStage: true });
  assert.ok(builtMixed.includes('const x = "</BODY>";</script><script>'));
  assert.ok(builtMixed.endsWith("</script></BODY ></html>"));
});

test("R3-P3-03: PackageRelease builds SHA-256 integrity-verified ASAR archives and scopes macOS Hardened Runtime entitlements", (t) => {
  // 1. Verify our ASAR header integrity calculation matches Electron's real stock default_app.asar on macOS
  if (process.platform === "darwin") {
    const stockPlist = join(REPO_ROOT, "node_modules/electron/dist/Electron.app/Contents/Info.plist");
    const stockAsar = join(
      REPO_ROOT,
      "node_modules/electron/dist/Electron.app/Contents/Resources/default_app.asar"
    );
    if (existsSync(stockPlist) && existsSync(stockAsar)) {
      const info = JSON.parse(
        execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", stockPlist], { encoding: "utf8" })
      ) as { ElectronAsarIntegrity?: Record<string, { hash?: string }> };
      const expected = info.ElectronAsarIntegrity?.["Resources/default_app.asar"]?.hash;
      const actual = readAsarHeaderAndIntegrity(stockAsar).headerHash;
      assert.equal(actual, expected, "ASAR SHA-256 header hash must match Electron's Info.plist format");
    }
  }

  // 2. Round-trip createAsarArchive with packed JS/HTML, unpacked native addon, and archive-root-relative symlink
  const scratch = makeTempDir(t, "veloom-b5-asar-");
  const stageDir = join(scratch, "stage");
  mkdirSync(join(stageDir, "dist/desktop"), { recursive: true });
  mkdirSync(join(stageDir, "dist/ui"), { recursive: true });
  mkdirSync(join(stageDir, "node_modules/@napi-rs/canvas-darwin-arm64"), { recursive: true });
  mkdirSync(join(stageDir, "node_modules/@agentclientprotocol/codex-acp/dist"), { recursive: true });
  mkdirSync(join(stageDir, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(stageDir, "package.json"), '{"name":"veloom","main":"dist/desktop/main.js"}\n', "utf8");
  writeFileSync(join(stageDir, "dist/desktop/main.js"), "console.log('veloom');\n", "utf8");
  writeFileSync(join(stageDir, "dist/ui/index.html"), "<!doctype html><html></html>\n", "utf8");
  writeFileSync(
    join(stageDir, "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node"),
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe])
  );
  writeFileSync(
    join(stageDir, "node_modules/@agentclientprotocol/codex-acp/dist/index.js"),
    "export const ok = true;\n",
    "utf8"
  );
  let symlinkCreated = false;
  try {
    symlinkSync(
      "../@agentclientprotocol/codex-acp/dist/index.js",
      join(stageDir, "node_modules/.bin/codex-acp")
    );
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  assert.equal(shouldUnpackFromAsar("dist/desktop/main.js"), false);
  assert.equal(shouldUnpackFromAsar("dist/desktop/CoreOfficeWorker.js"), false);
  assert.equal(shouldUnpackFromAsar("dist/desktop/SheetWorker.js"), false);
  assert.equal(shouldUnpackFromAsar("dist/desktop/BackupWorker.js"), false);
  assert.equal(shouldUnpackFromAsar("dist/workspace-mcp/server.js"), false);
  assert.equal(shouldUnpackFromAsar("dist/desktop/cua-proxy.js"), true);
  assert.equal(shouldUnpackFromAsar("dist/ui/index.html"), false);
  assert.equal(
    shouldUnpackFromAsar("node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node"),
    true
  );

  const asarPath = join(scratch, "out/app.asar");
  const created = createAsarArchive(stageDir, asarPath);
  assert.equal(created.packedFiles, 4);
  assert.equal(created.unpackedFiles, symlinkCreated ? 2 : 1);
  assert.match(created.headerHash, /^[0-9a-f]{64}$/);
  assert.equal(
    existsSync(
      join(`${asarPath}.unpacked`, "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node")
    ),
    true
  );
  assert.deepEqual(JSON.parse(readFileSync(join(`${asarPath}.unpacked`, "package.json"), "utf8")), {
    private: true,
    type: "module",
  });
  const parsed = readAsarHeaderAndIntegrity(asarPath);
  assert.equal(parsed.headerHash, created.headerHash);
  assert.ok(parsed.headerJson.includes('"algorithm":"SHA256"'));
  if (symlinkCreated) {
    // ASAR header symlink must be stored relative to archive root (never raw "../...")
    const nm = parsed.header.files.node_modules as {
      files: Record<string, { files: Record<string, { link?: string }> }>;
    };
    assert.equal(
      nm.files[".bin"]?.files["codex-acp"]?.link,
      "node_modules/@agentclientprotocol/codex-acp/dist/index.js"
    );

    // Verify bundled Electron resolves the ASAR symlink transparently
    let electronBin: string | undefined;
    try {
      const resolved = createRequire(import.meta.url)("electron");
      if (typeof resolved === "string") electronBin = resolved;
    } catch {
      electronBin = undefined;
    }
    if (electronBin && existsSync(electronBin)) {
      const resolvedOut = execFileSync(
        electronBin,
        [
          "-e",
          `const fs = require("node:fs"); process.stdout.write(fs.readFileSync(${JSON.stringify(join(asarPath, "node_modules/.bin/codex-acp"))}, "utf8"));`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        }
      );
      assert.equal(resolvedOut, "export const ok = true;\n");
    }
  }

  // Symlink escaping archive root must fail closed
  const escapeStage = join(scratch, "escape-stage");
  const outsideFile = join(scratch, "outside.txt");
  mkdirSync(escapeStage, { recursive: true });
  writeFileSync(outsideFile, "secret", "utf8");
  let escapeLinkCreated = false;
  try {
    symlinkSync(outsideFile, join(escapeStage, "escape-link"));
    escapeLinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  if (escapeLinkCreated) {
    assert.throws(
      () => createAsarArchive(escapeStage, join(scratch, "out/escape.asar")),
      /escapes archive root/
    );
  }

  // 3. Verify PackageRelease writes ElectronAsarIntegrity rather than deleting it
  const pkgRelSrc = readFileSync(join(REPO_ROOT, "scripts/PackageRelease.ts"), "utf8");
  assert.equal(pkgRelSrc.includes("delete original.ElectronAsarIntegrity"), false);
  assert.ok(pkgRelSrc.includes('"Resources/app.asar"'));

  // 4. Verify entitlements.mac.plist tightens main bundle and helper entitlements isolate Plugin only
  const mainPlistPath = join(REPO_ROOT, "apps/desktop/build/entitlements.mac.plist");
  const mainPlist = readFileSync(mainPlistPath, "utf8");
  assert.match(mainPlist, /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
  assert.match(
    mainPlist,
    /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<false\/>/
  );
  assert.match(mainPlist, /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<false\/>/);
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/plutil", ["-lint", mainPlistPath], { stdio: "pipe" });
  }

  const rendererHelper = buildMacosHelperEntitlementsPlist("Electron Helper (Renderer).app");
  assert.match(
    rendererHelper,
    /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<false\/>/
  );
  assert.equal(rendererHelper.includes("audio-input"), false);
  assert.equal(rendererHelper.includes("calendars"), false);

  const pluginHelper = buildMacosHelperEntitlementsPlist("Electron Helper (Plugin).app");
  assert.match(pluginHelper, /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\/>/);
  assert.match(
    pluginHelper,
    /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<false\/>/
  );
  assert.equal(pluginHelper.includes("audio-input"), false);
});

test("R3-P3-06: Landing pages enforce strict <meta> CSP and no-referrer without unpinned Google Fonts", () => {
  for (const rel of ["site/index.html", "site/en/index.html"]) {
    const html = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.match(html, /http-equiv="Content-Security-Policy"/i, `${rel} missing meta CSP`);
    assert.ok(html.includes("default-src 'none'"), `${rel} CSP must default-src 'none'`);
    assert.ok(html.includes("script-src 'self'"), `${rel} CSP must restrict script-src`);
    assert.ok(html.includes("style-src 'self'"), `${rel} CSP must restrict style-src`);
    assert.ok(html.includes("object-src 'none'"), `${rel} CSP must block objects`);
    assert.match(
      html,
      /<meta\s+name="referrer"\s+content="no-referrer"\s*\/>/i,
      `${rel} missing referrer policy`
    );
    assert.equal(html.includes("fonts.googleapis.com"), false, `${rel} must not load Google Fonts`);
    assert.equal(html.includes("fonts.gstatic.com"), false, `${rel} must not preconnect Google Fonts`);
  }
});

test("R4-P3-07: README, architecture, FrontendConventions, and DesktopExperienceRoadmap stay synced with current product code", () => {
  const readmeZh = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const readmeEn = readFileSync(join(REPO_ROOT, "README_EN.md"), "utf8");
  const arch = readFileSync(join(REPO_ROOT, "docs/architecture.md"), "utf8");
  const fe = readFileSync(join(REPO_ROOT, "docs/FrontendConventions.md"), "utf8");
  const roadmap = readFileSync(join(REPO_ROOT, "docs/DesktopExperienceRoadmap.md"), "utf8");

  assert.equal(readmeZh.includes("全局代理配置"), false);
  assert.equal(readmeEn.includes("Settings → Speech Input"), false);
  assert.ok(readmeEn.includes("Settings → Voice Input"));
  assert.equal(readmeEn.includes("proxy support"), false);

  assert.equal(arch.includes("系统/自定义代理"), false);
  assert.equal(arch.includes("、代理配置、"), false);
  assert.ok(arch.includes("Anthropic（后续已按项目政策全面封禁）"));

  assert.equal(fe.includes("`SearchInput`"), false);
  assert.equal(fe.includes("`SettingSection`"), false);
  assert.equal(fe.includes("`SettingRow`"), false);

  assert.ok(roadmap.includes("设置 → 提示词模板"));
  assert.ok(roadmap.includes("设置 → 联网搜索"));
  assert.ok(roadmap.includes("设置 → 记忆来源"));
});
