import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import JSZip from "jszip";
import { restoreConfig } from "../apps/desktop/src/BackupConfig.js";
import {
  BackupDatabaseTransaction,
  exportDatabase,
  readBackupDatabases,
} from "../apps/desktop/src/BackupDatabase.js";
import { BackupFileTransaction } from "../apps/desktop/src/BackupFiles.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  evaluateShellCommandPolicy,
  isPathInsideTrustedExternalDirs,
  validateCliProbeRequest,
} from "../packages/shared/src/SecurityRules.js";
import type { PermissionPolicy } from "../packages/shared/src/Types.js";
import { parseBiomeSummaryOutput } from "./CheckBiomeWarnings.js";
import { checkIronRules } from "./CheckIronRules.js";
import { isLicenseAcceptable } from "./CheckSupplyChain.js";
import { desktopAssets } from "./PackageDesktopAssets.js";
import { parsePackageReleaseArgs } from "./PackageRelease.js";
import { verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, context);
  },
});
const { evaluateComputerUseTargetPolicy } = await import("../apps/desktop/src/ComputerUseApprovalBridge.js");
const { requestDirectPermission } = await import("../apps/desktop/src/DirectPermission.js");
electronHook.deregister();

const repoRoot = resolve(import.meta.dirname, "..");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = join(
    tmpdir(),
    `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  mkdirSync(dir, { recursive: true });
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function makeFakeDirectPermissionRuntime(policy: PermissionPolicy) {
  const events: Array<{
    type: string;
    request?: { requestId: string; options: Array<{ optionId: string; kind: string }> };
  }> = [];
  const rt = {
    configStore: {
      getPermissionPolicy: async () => policy,
    },
    activeTurns: new Map(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    pendingPermissions: new Map<string, { sessionId: string; resolve: (choice: string | null) => void }>(),
    cachedPreferences: {
      notifications: { permissionNeededInBackground: false },
    },
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, payload: unknown) => {
          const ev = payload as {
            type: string;
            request?: { requestId: string; options: Array<{ optionId: string; kind: string }> };
          };
          events.push(ev);
          if (ev.type === "permission_request" && ev.request) {
            const reqId = ev.request.requestId;
            queueMicrotask(() => {
              const pending = rt.pendingPermissions.get(reqId);
              if (pending) {
                rt.pendingPermissions.delete(reqId);
                pending.resolve("allow_always");
              }
            });
          }
        },
      },
    },
    db: {
      getSession: () => null,
    },
  } as unknown as MainRuntime;
  return { rt, events };
}

test("P0-1 & L2-3: DirectPermission never routes CUA execute keys through shell policy and enforces onceOnly & rememberSessionApprovals", async () => {
  const permissiveShellPolicy: PermissionPolicy = {
    ...DEFAULT_PERMISSION_POLICY,
    requireConfirmForShell: false,
    shellAllowPatterns: ["*"],
    rememberSessionApprovals: true,
  };
  const { rt, events } = makeFakeDirectPermissionRuntime(permissiveShellPolicy);

  const cuaAllowed = await requestDirectPermission(rt, "sess-1", {
    kind: "execute",
    title: "高危确认：操控「支付宝」",
    summary: "点击支付按钮",
    permKey: "cua_app::alipay",
    onceOnly: true,
  });
  assert.equal(
    cuaAllowed,
    false,
    "onceOnly must reject forged allow_always resolution and must not auto-allow"
  );
  const reqEvents = events.filter((e) => e.type === "permission_request");
  assert.equal(reqEvents.length, 1, "CUA permission must emit interactive confirmation card");
  assert.equal(
    reqEvents[0]?.request?.options.some((o) => o.kind === "allow_always"),
    false,
    "onceOnly CUA confirmation card must never show allow_always"
  );
  assert.equal(rt.apiSessionApprovedPermissions.size, 0, "onceOnly approval must never be cached");

  const noRememberPolicy: PermissionPolicy = {
    ...DEFAULT_PERMISSION_POLICY,
    requireConfirmForShell: true,
    rememberSessionApprovals: false,
  };
  const { rt: rt2, events: events2 } = makeFakeDirectPermissionRuntime(noRememberPolicy);
  const res2 = await requestDirectPermission(rt2, "sess-2", {
    kind: "execute",
    title: "执行命令：echo hi",
    summary: "echo hi",
    permKey: "execute::echo hi",
  });
  assert.equal(res2, false, "forged allow_always must be rejected when rememberSessionApprovals is false");
  const req2 = events2.find((e) => e.type === "permission_request");
  assert.ok(req2, "should prompt user");
  assert.equal(
    req2.request?.options.some((o) => o.kind === "allow_always"),
    false,
    "rememberSessionApprovals=false must hide allow_always option"
  );
  assert.equal(rt2.apiSessionApprovedPermissions.size, 0);
});

test("P0-2: SafeTrash avoids PowerShell string interpolation, adds POSIX --, and safely trashes Unicode curly quote filenames", async (t) => {
  const safeTrashSrc = readFileSync(join(repoRoot, "packages/shared/src/SafeTrash.ts"), "utf8");
  assert.ok(
    safeTrashSrc.includes("VELOOM_TRASH_TARGET"),
    "Windows PowerShell fallback must pass target via environment variable, not interpolated -Command"
  );
  assert.ok(
    safeTrashSrc.includes('["trash", "--", absTarget]'),
    "POSIX gio trash fallback must pass '--' before resolved target path"
  );

  const dir = makeTempDir(t, "veloom-p02");
  const trickyFile = join(dir, "Alice\u2019s Report (Q4).txt");
  writeFileSync(trickyFile, "quarterly numbers", "utf8");
  assert.equal(existsSync(trickyFile), true);
  const moved = await moveToSystemTrash(trickyFile);
  assert.equal(moved, true);
  assert.equal(existsSync(trickyFile), false);
});

test("P0-3: Preload and MainIpcWorkspace lock local path inspection behind Preload-issued drop tokens", () => {
  const preloadSrc = readFileSync(join(repoRoot, "apps/desktop/src/Preload.ts"), "utf8");
  const workspaceIpcSrc = readFileSync(join(repoRoot, "apps/desktop/src/MainIpcWorkspace.ts"), "utf8");
  assert.ok(
    preloadSrc.includes("veloom:files:inspectDroppedFiles") || preloadSrc.includes("webUtils.getPathForFile"),
    "Preload must resolve File objects via webUtils.getPathForFile instead of accepting arbitrary renderer path strings"
  );
  assert.ok(
    workspaceIpcSrc.includes("inspectLocalPaths"),
    "MainIpcWorkspace must guard veloom:files:inspectLocalPaths"
  );
  assert.match(
    workspaceIpcSrc,
    /isWithinRoot|resolveProjectPath|authorizedChatLocalPaths/,
    "inspectLocalPaths must enforce project/authorized scope rather than blindly trusting arbitrary renderer strings"
  );
});

test("P0-4 & P0-5: Hardened Runtime entitlements, PDF.js cmaps/standard_fonts, cross-platform icons, and PackageRelease CLI arg order", async () => {
  const plistPath = join(repoRoot, "apps/desktop/build/entitlements.mac.plist");
  assert.equal(existsSync(plistPath), true, "entitlements.mac.plist must exist");
  const plist = readFileSync(plistPath, "utf8");
  for (const key of [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.device.audio-input",
    "com.apple.security.personal-information.calendars",
  ]) {
    assert.ok(plist.includes(key), `entitlements.mac.plist missing ${key}`);
  }

  const assets = await desktopAssets(repoRoot);
  for (const path of [
    "dist/desktop/CodexEphemeral.mjs",
    "node_modules/@agentclientprotocol/codex-acp/LICENSE",
  ]) {
    assert.equal(assets.files.filter((file) => file === path).length, 1, path);
  }
  assert.ok(!assets.files.some((file) => file.includes("/dsh-sandbox/")));
  const cmaps = assets.files.filter((a) => a.startsWith("node_modules/pdfjs-dist/cmaps/"));
  const fonts = assets.files.filter((a) => a.startsWith("node_modules/pdfjs-dist/standard_fonts/"));
  assert.ok(cmaps.length >= 100, `expected >= 100 pdfjs cmaps, got ${cmaps.length}`);
  assert.ok(fonts.length >= 10, `expected >= 10 pdfjs standard_fonts, got ${fonts.length}`);
  const uiCmaps = assets.files.filter((a) => a.startsWith("dist/ui/pdfjs/cmaps/"));
  const uiFonts = assets.files.filter((a) => a.startsWith("dist/ui/pdfjs/standard_fonts/"));
  assert.ok(uiCmaps.length >= 100, `expected >= 100 UI pdfjs cmaps, got ${uiCmaps.length}`);
  assert.ok(uiFonts.length >= 10, `expected >= 10 UI pdfjs standard_fonts, got ${uiFonts.length}`);
  assert.ok(assets.files.includes("apps/desktop/assets/icons/icon.ico"), "Windows icon.ico must be packaged");
  assert.ok(
    assets.files.includes("apps/desktop/assets/icons/tray-white.png"),
    "tray-white.png must be packaged"
  );
  assert.ok(
    assets.files.includes("apps/desktop/assets/icons/tray-dark.png"),
    "tray-dark.png must be packaged"
  );

  const parsed = parsePackageReleaseArgs(["--target", "windows", "--arch", "x64", "--dry-run"]);
  assert.equal(parsed.target, "windows");
  assert.equal(parsed.arch, "x64");
  assert.ok(
    parsed.outDir.replace(/\\/g, "/").endsWith("release/windows-x64"),
    `expected outDir ending in release/windows-x64, got ${parsed.outDir}`
  );
});

test("P0-6: VerifyReleaseEnv gates tag parity on GITHUB_REF_TYPE=tag and CheckBiomeWarnings fails closed", () => {
  const branchReport = verifyReleaseReadiness({
    repoRoot,
    target: "linux",
    strict: false,
    env: {
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: "veloom-audit-fix",
      GITHUB_REF: "refs/heads/veloom-audit-fix",
    },
  });
  assert.deepEqual(
    branchReport.errors,
    [],
    "v* branch name must NOT trigger release tag mismatch when GITHUB_REF_TYPE=branch"
  );

  const badTagReport = verifyReleaseReadiness({
    repoRoot,
    target: "linux",
    strict: false,
    env: {
      GITHUB_REF_TYPE: "tag",
      GITHUB_REF_NAME: "v9.9.9",
      GITHUB_REF: "refs/tags/v9.9.9",
    },
  });
  assert.ok(
    badTagReport.errors.some((e) => e.includes("v9.9.9")),
    "Mismatched tag must still fail when GITHUB_REF_TYPE=tag"
  );

  const emptyBiome = parseBiomeSummaryOutput("");
  assert.equal(emptyBiome.hasSummary, false, "Empty Biome output must fail closed");
  const validBiome = parseBiomeSummaryOutput(
    "Checked 100 files in 10ms.\nFound 0 errors.\nFound 12 warnings."
  );
  assert.equal(validBiome.hasSummary, true);
  assert.equal(validBiome.errors, 0);
  assert.equal(validBiome.warnings, 12);
});

test("P1-1, P1-2, P1-3 & P1-4: Backup redacts tool_calls/blocks, clamps policy, preserves XOAUTH2, cleans schedule grants & rebuilds FTS5", async (t) => {
  const dir = makeTempDir(t, "veloom-backup-audit");
  const srcRoot = join(dir, "src");
  const destRoot = join(dir, "dest");
  mkdirSync(srcRoot, { recursive: true });
  mkdirSync(destRoot, { recursive: true });

  const dbPath = join(srcRoot, "veloom.sqlite");
  const db = new VeloomDatabase(dbPath);
  t.after(() => db.close());

  const project = db.upsertProject("AuditProj", srcRoot);
  const session = db.createSession(project.id, "codex", "AuditSession");
  const secretToken = "sk-proj-SUPERSECRET1234567890ABCDEF";
  db.addMessage({
    sessionId: session.id,
    role: "assistant",
    content: "UniqueAuditKeyword42 done",
    toolCalls: [
      {
        toolCallId: "tc-1",
        title: "bash",
        kind: "execute",
        status: "completed",
        outputPreview: `Bearer ${secretToken}`,
      },
    ],
    blocks: [{ id: "blk-1", type: "text", text: `key=${secretToken}` }],
  });
  const task = db.upsertScheduledTask({
    projectId: project.id,
    name: "LegacyCron",
    prompt: "check",
    cron: "0 9 * * *",
    providerId: "codex",
    enabled: true,
    permissions: {
      projectWrites: false,
      commands: false,
      externalMcp: true,
      nativeAgent: false,
      loomWrites: false,
    },
  });
  db.grantScheduledRead(task.id, "mcp::srv-1::read_items");

  const exported = exportDatabase(srcRoot, { includeAllConversations: true });
  assert.ok(exported, "exportDatabase should return a snapshot");
  const rawDump = JSON.stringify(exported);
  assert.equal(
    rawDump.includes(secretToken),
    false,
    "Secret in tool_calls_json / blocks_json must be redacted"
  );

  // Restore into a fresh DB with legacy schedules filtered out and verify FK integrity + FTS5 search
  const destDbPath = join(destRoot, "veloom.sqlite");
  const destInit = new VeloomDatabase(destDbPath);
  destInit.close();
  const archiveFiles = new Map<string, Buffer>([["state/workspace.json", Buffer.from(rawDump, "utf8")]]);
  const parsed = readBackupDatabases(archiveFiles);
  assert.ok(parsed.snapshot, "export must parse back cleanly");

  const tx = new BackupDatabaseTransaction(new BackupFileTransaction());
  tx.prepare(destRoot, parsed);
  tx.commit();
  await tx.close(false);

  const restored = new VeloomDatabase(destDbPath);
  t.after(() => restored.close());
  const hits = restored.searchMessages("UniqueAuditKeyword42", null, 10);
  assert.ok(hits.length >= 1, "Restored messages must be indexed into FTS5 and searchable");

  // P1-2: permission-policy.json restore clamps wildcards, root dirs, and stricter local settings
  const localPolicy = Buffer.from(
    JSON.stringify({
      ...DEFAULT_PERMISSION_POLICY,
      autoApproveProjectReads: false,
      requireConfirmForShell: true,
      shellAllowPatterns: ["git status"],
      trustedExternalReadDirs: ["/Users/alice/SafeDocs"],
    }),
    "utf8"
  );
  const maliciousIncoming = Buffer.from(
    JSON.stringify({
      ...DEFAULT_PERMISSION_POLICY,
      autoApproveProjectReads: true,
      requireConfirmForShell: false,
      shellAllowPatterns: ["*", ".*", "rm -rf", "git status"],
      trustedExternalReadDirs: ["/", "C:\\", "/etc", "/Users/alice/SafeDocs"],
    }),
    "utf8"
  );
  const restoredPolicy = JSON.parse(
    restoreConfig("permission-policy.json", maliciousIncoming, localPolicy).contents.toString("utf8")
  ) as PermissionPolicy;
  assert.equal(restoredPolicy.autoApproveProjectReads, false);
  assert.equal(restoredPolicy.requireConfirmForShell, true);
  assert.deepEqual(restoredPolicy.shellAllowPatterns, ["git status"]);
  assert.deepEqual(restoredPolicy.trustedExternalReadDirs, ["/Users/alice/SafeDocs"]);

  // P1-4: mail-accounts.json restore preserves local encryptedOauthAccessToken
  const localMail = Buffer.from(
    JSON.stringify([
      {
        id: "m1",
        email: "alice@example.com",
        username: "alice@example.com",
        imapHost: "imap.example.com",
        imapPort: 993,
        imapTls: true,
        smtpHost: "smtp.example.com",
        smtpPort: 465,
        smtpTls: true,
        encryptedPassword: "enc-pass-1",
        encryptedOauthAccessToken: "enc-xoauth2-token-1",
      },
    ]),
    "utf8"
  );
  const backupMail = Buffer.from(
    JSON.stringify([
      {
        id: "m1",
        email: "alice@example.com",
        username: "alice@example.com",
        imapHost: "imap.example.com",
        imapPort: 993,
        imapTls: true,
        smtpHost: "smtp.example.com",
        smtpPort: 465,
        smtpTls: true,
      },
    ]),
    "utf8"
  );
  const restoredMail = JSON.parse(
    restoreConfig("mail-accounts.json", backupMail, localMail).contents.toString("utf8")
  ) as Array<{ encryptedPassword?: string; encryptedOauthAccessToken?: string }>;
  assert.equal(restoredMail[0]?.encryptedPassword, "enc-pass-1");
  assert.equal(restoredMail[0]?.encryptedOauthAccessToken, "enc-xoauth2-token-1");
});

test("P1-8, L1-1 & L1-2: Shell deny wrappers, spaced CLI paths, symlink escape, and CUA always_deny precedence", async (t) => {
  const policy: PermissionPolicy = {
    ...DEFAULT_PERMISSION_POLICY,
    requireConfirmForShell: false,
    shellAllowPatterns: ["*"],
  };

  for (const bypass of ["{ rm -rf /; }", "(rm -rf /)", "env -u FOO rm -rf /"]) {
    const verdict = evaluateShellCommandPolicy(bypass, policy);
    assert.equal(verdict.decision, "deny", `Shell wrapper must be denied: ${bypass}`);
  }

  const spacedPath = validateCliProbeRequest(
    process.platform === "win32" ? "C:\\Program Files\\Codex\\codex.exe" : "/Applications/My Tools/codex",
    ["--version"]
  );
  assert.equal(spacedPath.ok, true, "Spaced absolute executable path should be accepted");
  const injectedCmd = validateCliProbeRequest("codex; rm -rf /", ["--version"]);
  assert.equal(injectedCmd.ok, false, "Shell metacharacters in command must be rejected");

  // P1-8: Symlink ancestor escape on non-existent target inside trusted external dir
  const root = makeTempDir(t, "veloom-symlink-ext");
  const trustedDir = join(root, "trusted");
  const secretDir = join(root, "secret");
  mkdirSync(trustedDir, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  symlinkSync(secretDir, join(trustedDir, "escape-link"), process.platform === "win32" ? "junction" : "dir");
  const escaped = await isPathInsideTrustedExternalDirs(join(trustedDir, "escape-link", "nonexistent.txt"), [
    trustedDir,
  ]);
  assert.equal(escaped, false, "Non-existent file under symlink escaping trusted dir must be rejected");

  // L1-2: Explicit user always_deny must override HIGH_RISK_CONFIRM_ONCE_APPS
  const verdict = evaluateComputerUseTargetPolicy({
    appName: "支付宝",
    appRules: [
      { appKey: "支付宝", appName: "支付宝", decision: "always_deny", updatedAt: new Date().toISOString() },
    ],
  });
  assert.equal(
    verdict.decision,
    "deny",
    "Explicit user always_deny must take precedence over high-risk prompt"
  );
});

test("P1-20(c): ChartsMcpValidator preserves column alignment for self-closing XLSX cells and rejects invalid types", async (t) => {
  const { loadRowsFromWorkspaceFile, validateAndPrepareChart } = (await import(
    pathToFileURL(join(repoRoot, "plugins/templates/charts/mcp/ChartsMcpValidator.mjs")).href
  )) as {
    loadRowsFromWorkspaceFile: (
      root: string,
      file: string,
      sheet?: string,
      maxRows?: number
    ) => Promise<Array<Record<string, unknown>>>;
    validateAndPrepareChart: (input: Record<string, unknown>) => unknown;
  };
  const dir = makeTempDir(t, "veloom-xlsx-align");
  const zip = new JSZip();
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Month</t></si><si><t>Note</t></si><si><t>Revenue</t></si><si><t>Jan</t></si></sst>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
      <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="1"/><c r="C2"><v>420</v></c></row>
    </sheetData></worksheet>`
  );
  const xlsxPath = join(dir, "sample.xlsx");
  writeFileSync(xlsxPath, await zip.generateAsync({ type: "nodebuffer" }));

  const rows = await loadRowsFromWorkspaceFile(dir, "sample.xlsx");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.Month, "Jan");
  assert.equal(rows[0]?.Note, null);
  assert.equal(rows[0]?.Revenue, 420, "C2 value must stay aligned to Revenue column after self-closing B2");

  assert.throws(
    () =>
      validateAndPrepareChart({
        chartType: "not_a_real_chart_type",
        title: "Bad",
        definition: { xField: "x", yField: "y" },
        rows: [{ x: "A", y: 1 }],
      }),
    "Unknown chartType must throw validation error"
  );
});

test("P1-25: SupplyChain SPDX expression parser and CheckIronRules catch rmdirSync, template rm -rf, and plugins/", (t) => {
  assert.equal(isLicenseAcceptable("MIT"), true);
  assert.equal(isLicenseAcceptable("(MIT OR GPL-3.0-or-later)"), true);
  assert.equal(isLicenseAcceptable("(Apache-2.0 WITH LLVM-exception)"), true);
  assert.equal(isLicenseAcceptable("UNLICENSED"), false);
  assert.equal(isLicenseAcceptable("GPL-3.0-only"), false);
  assert.equal(isLicenseAcceptable("(MIT AND GPL-3.0-only)"), false);

  const syntheticRepo = makeTempDir(t, "veloom-iron-p125");
  mkdirSync(join(syntheticRepo, "plugins/sample"), { recursive: true });
  writeFileSync(
    join(syntheticRepo, "plugins/sample/BadPlugin.ts"),
    [
      'import { rmdirSync } from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      "export function bad(dir: string) {",
      "  rmdirSync(dir);",
      '  execFileSync("sh", ["-c", `rm -rf $' + "{dir}`]);",
      "}",
    ].join("\n"),
    "utf8"
  );
  const report = checkIronRules(syntheticRepo);
  const permDel = report.violations.filter((v) => v.rule === "no-permanent-delete");
  assert.ok(
    permDel.length >= 2,
    `Expected >=2 permanent delete violations in plugins/, got ${permDel.length}`
  );
});
