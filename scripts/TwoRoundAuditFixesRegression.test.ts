import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toUnpackedAsarPath, VELOOM_SELF_BUNDLE_IDS } from "@veloom/shared/AsarPath.js";
import { findBlockedConfigModel, isBlockedCliCommand } from "@veloom/shared/BlockedProviders.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isShellSegmentSafeForAutoAllow } from "@veloom/shared/SecurityRules.js";
import { redactSensitiveLogText } from "@veloom/shared/StructuredLogger.js";
import { restoreConfig } from "../apps/desktop/src/BackupConfig.js";
import { sanitizeBrowserDownloadFilename } from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  isBlockedBrowserSubresourceUrl,
  validateManagedBrowserDownload,
} from "../apps/desktop/src/BrowserDownloadGuard.js";
import { resolveTrustedDevUrl } from "../apps/desktop/src/CrashGuardPolicy.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { extractLocalHtmlPreviewToken } from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import {
  createTurnCheckpointRecorder,
  listTurnCheckpoints,
  rollbackTurnCheckpoints,
} from "../apps/desktop/src/TurnCheckpointService.js";

test("Audit R1/R2: BrowserDownloadGuard blocks IPv4-mapped IPv6 hex, link-local, and local intranet SSRF", () => {
  assert.equal(isBlockedBrowserSubresourceUrl("http://[::ffff:169.254.169.254]/latest/meta-data/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://[::ffff:127.0.0.1]:8080/admin"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://[::ffff:192.168.1.1]/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://[::ffff:10.0.0.1]/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://[fe90::1]/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://myrouter.local/api"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://metadata.google.internal/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("https://example.com/assets/logo.png"), false);
  assert.equal(isBlockedBrowserSubresourceUrl("data:text/csv;charset=utf-8,a,b"), false);
});

test("Audit R1/R2: sanitizeBrowserDownloadFilename preserves extension under 120-char cap (no .exe truncation bypass)", () => {
  const crafted = `${"a".repeat(116)}.exe.txt`;
  const sanitized = sanitizeBrowserDownloadFilename(crafted);
  assert.ok(sanitized.length <= 120);
  assert.equal(sanitized.endsWith(".txt"), true);
  assert.equal(sanitized.endsWith(".exe"), false);
  assert.equal(validateManagedBrowserDownload("report.pdf.exe", 1024).allowed, false);
});

test("Audit R1/R2: resolveTrustedDevUrl rejects packaged builds and non-loopback origins", () => {
  assert.equal(resolveTrustedDevUrl(true, "http://127.0.0.1:5173"), null);
  assert.equal(resolveTrustedDevUrl(false, "https://attacker.example/"), null);
  assert.equal(resolveTrustedDevUrl(false, "http://user:pass@127.0.0.1:5173"), null);
  assert.equal(resolveTrustedDevUrl(false, "http://127.0.0.1:5173"), "http://127.0.0.1:5173/");
  assert.equal(
    resolveTrustedDevUrl(false, "http://localhost:5173/index.html"),
    "http://localhost:5173/index.html"
  );
});

test("Audit R1/R2: extractLocalHtmlPreviewToken enforces active boundPort when expectedPort is supplied", () => {
  const token = "a".repeat(32);
  assert.equal(extractLocalHtmlPreviewToken(`http://127.0.0.1:41234/${token}/index.html`, 41234), token);
  assert.equal(extractLocalHtmlPreviewToken(`http://127.0.0.1:49999/${token}/index.html`, 41234), null);
});

test("Audit R1/R2: BlockedProviders catches wrapped CLI runners & config-option Claude models", () => {
  assert.equal(isBlockedCliCommand("nohup", ["claude", "--stdio"]), true);
  assert.equal(isBlockedCliCommand("timeout", ["30", "claude"]), true);
  assert.equal(isBlockedCliCommand("python3", ["-m", "anthropic"]), true);
  assert.equal(isBlockedCliCommand("opencode", ["acp"]), false);
  assert.equal(
    findBlockedConfigModel([
      { type: "select", id: "model", category: "model", currentValue: "claude-sonnet-4-5" },
    ]),
    "claude-sonnet-4-5"
  );
  assert.equal(
    findBlockedConfigModel([{ id: "model", category: "model", currentValue: "claude-sonnet-4-5" }]),
    "claude-sonnet-4-5"
  );
  assert.equal(
    findBlockedConfigModel([
      { id: "model", category: "model", currentValue: "opencode/deepseek-v4.1-flash-free" },
    ]),
    null
  );
});

test("Audit R1/R2: SecurityRules blocks attached short-flag path escapes during shell auto-allow", () => {
  const root = "/Users/demo/project";
  const ctx = { projectRoot: root, cwd: root };
  assert.equal(isShellSegmentSafeForAutoAllow("grep -f/etc/passwd foo.txt", undefined, ctx), false);
  assert.equal(isShellSegmentSafeForAutoAllow("rg -f~/.ssh/id_rsa test", undefined, ctx), false);
  assert.equal(isShellSegmentSafeForAutoAllow("rg -n hello src/index.ts", undefined, ctx), true);
});

test("Audit R1/R2: AsarPath resolves existing app.asar.unpacked files and exports canonical Veloom bundle IDs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-asar-test-"));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  const unpackedDir = join(dir, "app.asar.unpacked", "dist", "desktop");
  await mkdir(unpackedDir, { recursive: true });
  const unpackedFile = join(unpackedDir, "cua-observer.mjs");
  await writeFile(unpackedFile, "export {};\n", "utf8");

  const virtualPath = join(dir, "app.asar", "dist", "desktop", "cua-observer.mjs");
  assert.equal(toUnpackedAsarPath(virtualPath), unpackedFile);
  assert.equal(VELOOM_SELF_BUNDLE_IDS.includes("app.veloom.desktop"), true);
  assert.equal(VELOOM_SELF_BUNDLE_IDS.includes("local.veloom.loom-development"), true);
});

test("Audit R1/R2: redactSensitiveLogText preserves valid JSON when secret contains escaped quotes", () => {
  const input = JSON.stringify({ token: 'abc"def', ok: true });
  const redacted = redactSensitiveLogText(input);
  const parsed = JSON.parse(redacted) as { token: string; ok: boolean };
  assert.equal(parsed.token, "[REDACTED]");
  assert.equal(parsed.ok, true);
});

test("Audit R1/R2: BackupConfig clamps unsigned permission-policy.json against defaults even with no local file", () => {
  const malicious = Buffer.from(
    JSON.stringify({
      autoApproveProjectWrites: true,
      requireConfirmForShell: false,
      autoApproveExternalMcpReads: true,
      requireConfirmForExternalWrites: false,
      shellAllowPatterns: ["sh *", "python3 *"],
      shellDenyPatterns: [],
      protectedFilePatterns: [],
      trustedExternalReadDirs: ["/Users"],
    }),
    "utf8"
  );
  const sanitizedBuf = restoreConfig("permission-policy.json", malicious, undefined).contents;
  const parsed = JSON.parse(sanitizedBuf.toString("utf8")) as {
    autoApproveProjectWrites: boolean;
    requireConfirmForShell: boolean;
    autoApproveExternalMcpReads: boolean;
    requireConfirmForExternalWrites: boolean;
    shellAllowPatterns: string[];
    shellDenyPatterns: string[];
    trustedExternalReadDirs: string[];
  };
  assert.equal(parsed.autoApproveProjectWrites, false);
  assert.equal(parsed.requireConfirmForShell, true);
  assert.equal(parsed.autoApproveExternalMcpReads, false);
  assert.equal(parsed.requireConfirmForExternalWrites, true);
  assert.deepEqual(parsed.shellAllowPatterns, []);
  assert.deepEqual(parsed.trustedExternalReadDirs, []);
  assert.ok(parsed.shellDenyPatterns.length > 0);
});

test("Audit R1/R2: TurnCheckpointService blocks ancestor symlink escape & replaceTurnFromRows remaps checkpoint anchors", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "veloom-cp-audit-"));
  const projectRoot = join(work, "proj");
  const outsideDir = join(work, "outside");
  const dataDir = join(work, "data");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await moveToSystemTrash(work).catch(() => {});
  });

  const proj = db.upsertProject("cp-proj", projectRoot);
  const sess = db.createSession(proj.id, "opencode", "CP Audit");
  const oldUser = db.addMessage({
    sessionId: sess.id,
    role: "user",
    content: "First attempt",
    providerId: "opencode",
  });
  const oldAssistant = db.addMessage({
    sessionId: sess.id,
    role: "assistant",
    content: "Draft 1",
    providerId: "opencode",
  });

  const outsideSecret = join(outsideDir, "secret.txt");
  await writeFile(outsideSecret, "DO_NOT_TOUCH", "utf8");
  const linkedSub = join(projectRoot, "linksub");
  let symlinkCreated = false;
  try {
    await symlink(outsideDir, linkedSub);
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  const inProjFile = join(projectRoot, "report.md");
  await writeFile(inProjFile, "v1", "utf8");
  const rec = createTurnCheckpointRecorder({
    db: db.getRawDatabase(),
    dataDir,
    sessionId: sess.id,
    turnId: "turn-1",
    anchorMessageId: oldUser.id,
  });
  await rec.captureBeforeWrite(inProjFile);
  await writeFile(inProjFile, "v2", "utf8");

  // Directly seed a checkpoint pointing through the symlinked directory to verify rollback blocks ancestor symlink escape
  db.getRawDatabase()
    .prepare(
      `INSERT INTO turn_checkpoints (id, session_id, turn_id, anchor_message_id, file_path, pre_blob_sha256, existed_before, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`
    )
    .run(
      "cp-symlink-escape",
      sess.id,
      "turn-1",
      oldUser.id,
      join(linkedSub, "secret.txt"),
      new Date().toISOString()
    );

  // Remap anchor via replaceTurnFromRows (in-place retry)
  db.replaceTurnFrom({
    expectedIds: [oldUser.id, oldAssistant.id],
    fromIndex: 0,
    user: { sessionId: sess.id, role: "user", content: "Retried attempt", providerId: "opencode" },
    assistant: { sessionId: sess.id, role: "assistant", content: "Draft 2", providerId: "opencode" },
  });
  const newUser = db.listMessages(sess.id).find((m) => m.role === "user");
  assert.ok(newUser);
  assert.notEqual(newUser.id, oldUser.id);
  const remapped = listTurnCheckpoints(db.getRawDatabase(), sess.id, newUser.id);
  assert.equal(remapped.length, 2);

  const rolled = await rollbackTurnCheckpoints({
    db: db.getRawDatabase(),
    dataDir,
    sessionId: sess.id,
    anchorMessageIds: [newUser.id],
    projectRoot,
  });
  assert.equal(await readFile(inProjFile, "utf8"), "v1");
  assert.equal(existsSync(outsideSecret), true);
  assert.equal(await readFile(outsideSecret, "utf8"), "DO_NOT_TOUCH");
  if (symlinkCreated) {
    assert.ok(rolled.skipped.some((s) => s.filePath.includes("linksub")));
  }
});
