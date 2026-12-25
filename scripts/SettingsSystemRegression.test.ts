import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  evaluateShellCommandPolicy,
  isBackgroundPausedByBudget,
  isPathInsideTrustedExternalDirs,
  isProtectedSensitiveFile,
} from "../apps/desktop/src/SecurityRules.js";
import {
  DEFAULT_PERMISSION_POLICY,
  sanitizePermissionPolicy,
  sanitizePreferences,
} from "../packages/config-store/src/StoreHelpers.js";

test("SecurityRules enforces Shell deny-over-allow, chained segment checks, and sensitive file protection", () => {
  const policy = DEFAULT_PERMISSION_POLICY;

  // Chained command with a denied segment MUST be denied even though first segment is allowed
  assert.equal(evaluateShellCommandPolicy("ls -la && rm -rf /", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("git status; sudo whoami", policy).decision, "deny");
  assert.equal(evaluateShellCommandPolicy("git push --force origin main", policy).decision, "deny");

  // Single or chained allowlisted commands auto-approve; broad git diff/log and file readers require confirmation
  assert.equal(evaluateShellCommandPolicy("git status", policy).decision, "allow");
  assert.equal(evaluateShellCommandPolicy("ls -la && pwd", policy).decision, "allow");
  assert.equal(evaluateShellCommandPolicy("ls -la && git diff HEAD", policy).decision, "ask");

  // Mixed allowed + non-allowed segment requires confirmation
  assert.equal(evaluateShellCommandPolicy("ls -la && npm run deploy", policy).decision, "ask");

  // Even when requireConfirmForShell is false, deny list still hard-blocks
  assert.equal(
    evaluateShellCommandPolicy("sudo rm -rf /tmp/x", { ...policy, requireConfirmForShell: false }).decision,
    "deny"
  );
  assert.equal(
    evaluateShellCommandPolicy("echo hello", { ...policy, requireConfirmForShell: false }).decision,
    "allow"
  );

  // Sensitive file protection
  assert.equal(isProtectedSensitiveFile(".env", policy.protectedFilePatterns).protected, true);
  assert.equal(
    isProtectedSensitiveFile("/repo/config/.env.production", policy.protectedFilePatterns).protected,
    true
  );
  assert.equal(isProtectedSensitiveFile("/certs/server.pem", policy.protectedFilePatterns).protected, true);
  assert.equal(
    isProtectedSensitiveFile("/Users/me/.ssh/id_rsa", policy.protectedFilePatterns).protected,
    true
  );
  assert.equal(
    isProtectedSensitiveFile("/repo/api_credentials.json", policy.protectedFilePatterns).protected,
    true
  );
  assert.equal(
    isProtectedSensitiveFile("/repo/docs/quarterly-report.md", policy.protectedFilePatterns).protected,
    false
  );
});

test("SecurityRules trusted external read directory guard blocks prefix spoofing and traversal", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-trusted-")));
  const trusted = join(root, "docs");
  const spoofed = join(root, "docs-secret");
  await mkdir(trusted, { recursive: true });
  await mkdir(spoofed, { recursive: true });
  await writeFile(join(trusted, "ok.md"), "ok", "utf8");
  await writeFile(join(spoofed, "nope.md"), "nope", "utf8");
  try {
    assert.equal(await isPathInsideTrustedExternalDirs(join(trusted, "ok.md"), [trusted]), true);
    assert.equal(await isPathInsideTrustedExternalDirs(join(spoofed, "nope.md"), [trusted]), false);
    assert.equal(
      await isPathInsideTrustedExternalDirs(join(trusted, "..", "docs-secret", "nope.md"), [trusted]),
      false
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Config sanitizers clamp agent/backup/budget fields, strip invalid env keys, and guard budget pause", () => {
  const prefs = sanitizePreferences({
    agent: {
      customInstructions: "  回答精炼  ",
      autoCompactEnabled: true,
      autoCompactThresholdPercent: 120,
      autoCompactKeepRecentMessages: 1,
      maxToolRounds: 99,
      postChatAutoDistill: false,
      loomAutoCycleEnabled: true,
      defaultTodoDomain: "personal",
    },
    runtimeEnv: {
      customVars: {
        VALID_KEY_1: "https://mirror.example.com",
        "123INVALID": "drop-me",
        "HAS SPACE": "drop-me",
      },
      extraPathDirs: ["  /opt/custom/bin ", "", "/opt/custom/bin"],
    },
    autoBackup: {
      enabled: true,
      intervalDays: 1,
      maxCopies: 100,
    },
    budget: {
      dailyLimitUsd: 5.5,
      monthlyLimitUsd: -10,
      pauseBackgroundOnLimit: true,
    },
  });

  assert.equal(prefs.agent?.autoCompactThresholdPercent, 95);
  assert.equal(prefs.agent?.autoCompactKeepRecentMessages, 2);
  assert.equal(prefs.agent?.maxToolRounds, 30);
  assert.equal(prefs.agent?.postChatAutoDistill, false);
  assert.equal(prefs.agent?.defaultTodoDomain, "personal");
  assert.deepEqual(prefs.runtimeEnv?.customVars, { VALID_KEY_1: "https://mirror.example.com" });
  assert.deepEqual(prefs.runtimeEnv?.extraPathDirs, ["/opt/custom/bin"]);
  assert.equal(prefs.autoBackup?.intervalDays, 1);
  assert.equal(prefs.autoBackup?.maxCopies, 30);
  assert.equal(prefs.budget?.dailyLimitUsd, 5.5);
  assert.equal(prefs.budget?.monthlyLimitUsd, null);

  const policy = sanitizePermissionPolicy({
    shellAllowPatterns: ["  npm test* ", "npm test*", ""],
    requireConfirmForExternalWrites: false,
  });
  assert.deepEqual(policy.shellAllowPatterns, ["npm test*"]);
  assert.equal(policy.requireConfirmForExternalWrites, false);
  assert.ok((policy.shellDenyPatterns?.length ?? 0) > 0);

  assert.equal(
    isBackgroundPausedByBudget({
      todayUsd: 6,
      monthUsd: 6,
      dailyLimitUsd: 5,
      monthlyLimitUsd: null,
      dailyExceeded: true,
      monthlyExceeded: false,
      pauseBackgroundOnLimit: true,
    }),
    true
  );
  assert.equal(
    isBackgroundPausedByBudget({
      todayUsd: 6,
      monthUsd: 6,
      dailyLimitUsd: 5,
      monthlyLimitUsd: null,
      dailyExceeded: true,
      monthlyExceeded: false,
      pauseBackgroundOnLimit: false,
    }),
    false
  );
});

test("VeloomDatabase.pruneOldScheduledRuns removes only old finished runs", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-prune-")));
  const db = new VeloomDatabase(join(dir, "test.sqlite"));
  try {
    const proj = db.upsertProject("PruneDemo", dir);
    const task = db.upsertScheduledTask({
      projectId: proj.id,
      name: "巡检任务",
      prompt: "检查项目",
      cron: "0 9 * * *",
      providerId: "codex",
      enabled: true,
    });
    const r1 = db.createTaskRun(task, null, null);
    assert.ok(r1);
    db.finishTaskRun(r1.id, task.id, { status: "succeeded", summary: "old run", output: "" });
    // Force started_at to 45 days ago for test determinism
    (db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
      .prepare("UPDATE scheduled_task_runs SET started_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 45 * 86400_000).toISOString(), r1.id);

    const r2 = db.createTaskRun(task, null, null);
    assert.ok(r2);
    db.finishTaskRun(r2.id, task.id, { status: "succeeded", summary: "recent run", output: "" });

    const pruned = db.pruneOldScheduledRuns(30);
    assert.equal(pruned, 1);
    const remaining = db.listTaskRuns(task.id, 10);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, r2.id);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
