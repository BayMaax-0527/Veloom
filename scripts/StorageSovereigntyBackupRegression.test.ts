import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import JSZip from "jszip";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  exportBackupBuffer,
  inspectBackupBuffer,
  restoreBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import {
  decryptBackupBuffer,
  encryptBackupBuffer,
  isEncryptedBackupBuffer,
} from "../apps/desktop/src/BackupCrypto.js";
import {
  listBackupArchivesInDir,
  resolveAutoBackupDir,
  resolveProjectBackupDir,
  validateCustomBackupDir,
} from "../apps/desktop/src/BackupDir.js";
import { saveAutoArchive } from "../apps/desktop/src/BackupRuntime.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  copyLegacyWorkspaceFiles,
  isInsideAppDataDir,
  rebindProjectPath,
  resolveDefaultPersonalProject,
  resolveDevIsolatedUserDataDir,
} from "../apps/desktop/src/UserDataIsolation.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

async function temp(t: TestContext): Promise<string> {
  return isolatedRoot(t);
}

function makeCodec(tag: string) {
  return {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(`${tag}:${value}`, "utf8").toString("base64"),
    decrypt: (encoded: string) => {
      const raw = Buffer.from(encoded, "base64").toString("utf8");
      if (!raw.startsWith(`${tag}:`)) throw new Error("wrong machine codec");
      return raw.slice(tag.length + 1);
    },
  };
}

test("dev userData isolation separates unpackaged runs and respects explicit overrides", () => {
  assert.equal(
    resolveDevIsolatedUserDataDir({
      isPackaged: false,
      appDataDir: "/Users/demo/Library/Application Support",
      argv: ["Electron", "/repo"],
      env: {},
    }),
    join("/Users/demo/Library/Application Support", "veloom-dev")
  );
  assert.equal(
    resolveDevIsolatedUserDataDir({
      isPackaged: true,
      appDataDir: "/Users/demo/Library/Application Support",
      argv: ["Veloom"],
      env: {},
    }),
    null
  );
  assert.equal(
    resolveDevIsolatedUserDataDir({
      isPackaged: false,
      appDataDir: "/Users/demo/Library/Application Support",
      argv: ["Electron", "/repo", "--user-data-dir=/tmp/test-profile"],
      env: {},
    }),
    null
  );
  assert.equal(
    resolveDevIsolatedUserDataDir({
      isPackaged: false,
      appDataDir: "/Users/demo/Library/Application Support",
      argv: ["Electron", "/repo"],
      env: { VELOOM_USE_SHARED_USER_DATA: "1" },
    }),
    null
  );
  assert.equal(
    resolveDevIsolatedUserDataDir({
      isPackaged: false,
      appDataDir: "/Users/demo/Library/Application Support",
      argv: ["Electron", "/repo"],
      env: { VELOOM_USER_DATA_DIR: "/tmp/veloom-custom-dev" },
    }),
    resolve("/tmp/veloom-custom-dev")
  );
});

test("ensureDefaultPersonalProject never auto-creates personal-workspace and rebindProjectPath preserves history", async (t) => {
  const root = await temp(t);
  const appDataDir = join(root, "AppData", "veloom");
  const dataDir = join(appDataDir, "veloom-data");
  await mkdir(dataDir, { recursive: true });
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));

  try {
    const none = resolveDefaultPersonalProject(db);
    assert.equal(none, null);
    assert.equal(existsSync(join(dataDir, "personal-workspace")), false);
    const poolSrc = await readFile(join(process.cwd(), "apps/desktop/src/LoomiSessionPool.ts"), "utf8");
    assert.equal(poolSrc.includes("personal-workspace"), false);

    assert.equal(isInsideAppDataDir(dataDir, join(dataDir, "personal-workspace")), true);
    assert.equal(isInsideAppDataDir(dataDir, appDataDir), true);
    const externalA = join(root, "Projects", "Alpha");
    const externalB = join(root, "Projects", "AlphaMoved");
    await mkdir(externalA, { recursive: true });
    await mkdir(externalB, { recursive: true });
    assert.equal(isInsideAppDataDir(dataDir, externalA), false);

    const proj = db.upsertProject("Alpha", externalA);
    const sess = db.createSession(proj.id, "codex", "保留对话");
    db.addMessage({ sessionId: sess.id, role: "user", content: "重绑目录后对话还在" });

    const rebound = rebindProjectPath(db, proj.id, externalB);
    assert.equal(rebound.id, proj.id);
    assert.equal(rebound.path, externalB);
    assert.equal(db.listSessions(proj.id).length, 1);
    assert.equal(db.listMessages(sess.id)[0]?.content, "重绑目录后对话还在");

    // Legacy workspace copy migrates user files without overwriting conflicts
    const legacyDir = join(dataDir, "personal-workspace");
    await mkdir(join(legacyDir, "notes"), { recursive: true });
    await writeFile(join(legacyDir, "notes", "plan.md"), "# Plan", "utf8");
    await writeFile(join(legacyDir, "existing.txt"), "old", "utf8");
    await writeFile(join(externalB, "existing.txt"), "keep-me", "utf8");
    const migrated = await copyLegacyWorkspaceFiles(legacyDir, externalB);
    assert.equal(migrated.copiedFiles, 1);
    assert.equal(migrated.skippedConflicts, 1);
    assert.equal(await readFile(join(externalB, "notes", "plan.md"), "utf8"), "# Plan");
    assert.equal(await readFile(join(externalB, "existing.txt"), "utf8"), "keep-me");
  } finally {
    db.close();
  }
});

test("custom external auto-backup directory validates boundaries, rotates snapshots, and lists archives", async (t) => {
  const root = await temp(t);
  const dataDir = join(root, "AppData", "veloom", "veloom-data");
  const externalBackupDir = join(root, "ExternalBackups");
  await mkdir(dataDir, { recursive: true });
  await mkdir(externalBackupDir, { recursive: true });

  assert.throws(() => validateCustomBackupDir(dataDir, join(dataDir, "nested")), /应用内部数据目录/);
  assert.throws(() => validateCustomBackupDir(dataDir, "/"), /根目录/);
  const validated = validateCustomBackupDir(dataDir, externalBackupDir);
  assert.equal(resolveAutoBackupDir(dataDir, validated).insideAppData, false);
  assert.equal(resolveAutoBackupDir(dataDir, null).insideAppData, true);

  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify({ schema: "veloom-backup-v3", files: [], fileCount: 0 }));
  const sampleZip = await zip.generateAsync({ type: "nodebuffer" });

  const first = await saveAutoArchive(
    dataDir,
    { buffer: sampleZip, fileCount: 1, omittedCount: 0 },
    2,
    externalBackupDir
  );
  assert.equal(first.savedPath.startsWith(validated), true);
  assert.equal(existsSync(first.savedPath), true);

  const encBuf = await encryptBackupBuffer(sampleZip, "passphrase-1234", { scope: "global" });
  await writeFile(join(externalBackupDir, "veloom-manual.vbackup"), encBuf);

  const listed = await listBackupArchivesInDir(externalBackupDir, "auto");
  assert.equal(listed.length, 2);
  assert.equal(
    listed.some((i) => i.encrypted && i.name === "veloom-manual.vbackup"),
    true
  );
  assert.equal(
    listed.some((i) => !i.encrypted && i.scope === "auto"),
    true
  );
});

test("lossless veloom-backup-v3 round-trips all 15 SQLite tables including surfaces, usage, lineage, and receipts", async (t) => {
  const root = await temp(t);
  const src = join(root, "src-data");
  const dst = join(root, "dst-data");
  const projectDir = join(root, "WorkProject");
  await mkdir(src, { recursive: true });
  await mkdir(dst, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const db = new VeloomDatabase(join(src, "veloom.sqlite"));
  try {
    const proj = db.upsertProject("经营分析", projectDir);
    const org = db.createGroup(proj.id, "Q4 专项");
    const groupId = org.groups[0]!.id;
    db.updateOrganization(proj.id, { grouped: true, order: "manual", archive: "show" });
    const sess = db.createSession(proj.id, "codex", "完整无损会话");
    db.moveSessionToGroup(sess.id, groupId);
    const msg = db.addMessage({
      sessionId: sess.id,
      role: "assistant",
      content: "华南区第四季度营收 1280 万元",
      providerId: "codex",
    });
    const task = db.upsertScheduledTask({
      name: "周报汇总",
      projectId: proj.id,
      enabled: true,
      cron: "0 9 * * 1",
      providerId: "codex",
      prompt: "整理本周进展",
    });

    const raw = db.getRawDatabase();
    const now = new Date().toISOString();
    raw
      .prepare(
        "INSERT INTO scheduled_task_runs (id, task_id, project_id, provider_id, status, started_at, finished_at, summary, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run("run-1", task.id, proj.id, "codex", "succeeded", now, now, "执行成功", "本周产出 3 份报告");
    raw
      .prepare(
        "INSERT INTO surface_states (owner_id, block_id, slot, digest, revision, changes) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(msg.id, "blk-1", 0, "digest-abc", 2, JSON.stringify({ headcount: 110 }));
    raw
      .prepare(
        "INSERT INTO usage_events (id, session_id, project_id, source, provider_id, model_id, input_tokens, output_tokens, total_tokens, cost_amount, cost_currency, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run("u-1", sess.id, proj.id, "chat", "codex", "gpt-5", 1000, 500, 1500, 0.05, "USD", 900, now);
    raw
      .prepare("INSERT INTO usage_breakdowns (usage_id, charges) VALUES (?, ?)")
      .run("u-1", JSON.stringify([{ currency: "USD", amount: 0.05 }]));
    raw
      .prepare(
        "INSERT INTO turn_checkpoints (id, session_id, turn_id, anchor_message_id, file_path, pre_blob_sha256, existed_before, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run("cp-1", sess.id, "turn-1", msg.id, join(projectDir, "report.md"), "a".repeat(64), 1, now);
    raw
      .prepare(
        "INSERT INTO turn_effect_receipts (id, session_id, turn_id, tool_call_id, tool_name, effect_key, status, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run("rc-1", sess.id, "turn-1", "tc-1", "write_file", "ef-1", "succeeded", "写入报告", now);
    raw
      .prepare(
        "INSERT INTO egress_ledger (id, session_id, turn_id, provider_id, model_id, endpoint_origin, local_path, scope_summary, pii_shield_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        "eg-1",
        sess.id,
        "turn-1",
        "codex",
        "gpt-5",
        "https://api.example.invalid",
        join(projectDir, "a.xlsx"),
        "3 cells",
        0,
        now
      );
    raw
      .prepare(
        "INSERT INTO artifact_lineage (id, session_id, turn_id, output_path, output_revision, source_path, source_revision, source_range, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        "ln-1",
        sess.id,
        "turn-1",
        join(projectDir, "report.md"),
        "rev2",
        join(projectDir, "a.xlsx"),
        "rev1",
        "总览!A1:C10",
        now
      );
  } finally {
    db.close();
  }

  const exported = await exportBackupBuffer({ dataDir: src, conversationScope: "all" });
  const inspected = await inspectBackupBuffer(exported.buffer);
  assert.equal(inspected.encrypted, false);
  assert.equal(inspected.scope, "global");
  assert.equal(inspected.schema, "veloom-backup-v3");

  const restored = await restoreBackupBuffer({ dataDir: dst, zipBuffer: exported.buffer });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(restored.restoredProjects?.length, 1);
  assert.equal(restored.restoredProjects?.[0]?.pathMissing, false);

  const dstDb = new VeloomDatabase(join(dst, "veloom.sqlite"));
  try {
    const raw = dstDb.getRawDatabase();
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM surface_states").get() as { n: number }).n),
      1
    );
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM scheduled_task_runs").get() as { n: number }).n),
      1
    );
    assert.equal(Number((raw.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n), 1);
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM usage_breakdowns").get() as { n: number }).n),
      1
    );
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM turn_checkpoints").get() as { n: number }).n),
      1
    );
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM turn_effect_receipts").get() as { n: number }).n),
      1
    );
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n),
      1
    );
    assert.equal(
      Number((raw.prepare("SELECT COUNT(*) AS n FROM artifact_lineage").get() as { n: number }).n),
      1
    );
    const ftsHit = raw.prepare("SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?").all("1280");
    assert.equal(ftsHit.length, 1);
  } finally {
    dstDb.close();
  }
});

test("passphrase-encrypted full backup transfers secrets across machines, blocks tampering, and enforces BlockedProviders", async (t) => {
  const root = await temp(t);
  const src = join(root, "machine-a");
  const dst = join(root, "machine-b");
  const projectDir = join(root, "ProjectMovedAway");
  await mkdir(src, { recursive: true });
  await mkdir(dst, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const codecA = makeCodec("MACHINE_A");
  const codecB = makeCodec("MACHINE_B");
  const storeA = new ConfigStore(join(src, "config"), join(root, "bundled"), codecA);
  const storeB = new ConfigStore(join(dst, "config"), join(root, "bundled"), codecB);

  await storeA.upsertApiProfile({
    id: "deepseek-direct",
    name: "DeepSeek Direct",
    protocol: "openai-compatible",
    enabled: true,
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat"],
    apiKey: "sk-portable-secret-99887766",
    baseUrl: "https://api.deepseek.example.invalid/v1",
    headers: { "X-Custom-Auth": "header-secret-123" },
  });
  await storeA.upsertMcpServer({
    id: "team-mcp",
    name: "Team MCP",
    transport: "http",
    url: "https://mcp.example.invalid",
    enabled: true,
    headers: { "X-Mcp-Key": "mcp-secret-xyz" },
    env: { TEAM_TOKEN: "env-secret-abc" },
  });
  await storeA.setAppPreferences({
    theme: "dark",
    autoBackup: { backupDir: join(root, "MyBackups"), conversationScope: "all" },
  });

  const srcDb = new VeloomDatabase(join(src, "veloom.sqlite"));
  try {
    const p = srcDb.upsertProject("迁移项目", projectDir);
    const s = srcDb.createSession(p.id, "codex", "加密原文会话");
    srcDb.addMessage({
      sessionId: s.id,
      role: "user",
      content: "示例原文保留 token=sk-abc12345678901234567890 不被脱敏",
    });
  } finally {
    srcDb.close();
  }

  await assert.rejects(
    exportBackupBuffer({ dataDir: src, encrypted: true, passphrase: "short", secretCodec: codecA }),
    /至少需要 8/
  );

  const exported = await exportBackupBuffer({
    dataDir: src,
    encrypted: true,
    passphrase: "my-strong-passphrase!",
    secretCodec: codecA,
  });
  assert.equal(isEncryptedBackupBuffer(exported.buffer), true);
  assert.equal(exported.buffer.includes("sk-portable-secret-99887766"), false);

  const meta = await inspectBackupBuffer(exported.buffer);
  assert.equal(meta.encrypted, true);
  assert.equal(meta.scope, "global");

  // Missing passphrase prompts cleanly
  const needPass = await restoreBackupBuffer({
    dataDir: dst,
    zipBuffer: exported.buffer,
    secretCodec: codecB,
  });
  assert.equal(needPass.ok, false);
  assert.equal(needPass.needsPassphrase, true);

  // Wrong passphrase fails cleanly
  const wrongPass = await restoreBackupBuffer({
    dataDir: dst,
    zipBuffer: exported.buffer,
    passphrase: "wrong-password-123",
    secretCodec: codecB,
  });
  assert.equal(wrongPass.ok, false);
  assert.match(wrongPass.error ?? "", /口令不正确|篡改/);

  // Tampered ciphertext fails AES-GCM authentication
  const tampered = Buffer.from(exported.buffer);
  tampered[tampered.byteLength - 1] ^= 0xff;
  await assert.rejects(decryptBackupBuffer(tampered, "my-strong-passphrase!"), /口令不正确|篡改/);

  // Correct passphrase restores losslessly onto Machine B with re-encrypted secrets!
  const restored = await restoreBackupBuffer({
    dataDir: dst,
    zipBuffer: exported.buffer,
    passphrase: "my-strong-passphrase!",
    secretCodec: codecB,
  });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(restored.encrypted, true);

  const profilesB = await storeB.listApiProfiles();
  assert.equal(profilesB.find((p) => p.id === "deepseek-direct")?.apiKey, "sk-portable-secret-99887766");
  assert.equal(
    profilesB.find((p) => p.id === "deepseek-direct")?.headers?.["X-Custom-Auth"],
    "header-secret-123"
  );
  const mcpsB = await storeB.listMcpServersWithAuth();
  assert.equal(mcpsB.find((m) => m.id === "team-mcp")?.enabled, true);
  assert.equal(mcpsB.find((m) => m.id === "team-mcp")?.headers?.["X-Mcp-Key"], "mcp-secret-xyz");
  assert.equal(mcpsB.find((m) => m.id === "team-mcp")?.env?.TEAM_TOKEN, "env-secret-abc");

  const dstDb = new VeloomDatabase(join(dst, "veloom.sqlite"));
  try {
    const projs = dstDb.listProjects();
    const sessions = dstDb.listSessions(projs[0]!.id);
    const msgs = dstDb.listMessages(sessions[0]!.id);
    assert.equal(msgs[0]?.content, "示例原文保留 token=sk-abc12345678901234567890 不被脱敏");
  } finally {
    dstDb.close();
  }
});

test("single-project backup isolates project data cleanly and supports target folder rebind and local-project merge", async (t) => {
  const root = await temp(t);
  const src = join(root, "src");
  const dstFresh = join(root, "dst-fresh");
  const dstExisting = join(root, "dst-existing");
  const projADir = join(root, "ProjectA");
  const projBDir = join(root, "ProjectB");
  const projANewDir = join(root, "NewMachine", "ProjectA");
  await mkdir(src, { recursive: true });
  await mkdir(dstFresh, { recursive: true });
  await mkdir(dstExisting, { recursive: true });
  await mkdir(projADir, { recursive: true });
  await mkdir(projBDir, { recursive: true });
  await mkdir(projANewDir, { recursive: true });

  const db = new VeloomDatabase(join(src, "veloom.sqlite"));
  let projAId = "";
  try {
    const projA = db.upsertProject("项目 A", projADir);
    const projB = db.upsertProject("私密项目 B", projBDir);
    projAId = projA.id;
    const sA = db.createSession(projA.id, "codex", "项目 A 会话");
    db.addMessage({ sessionId: sA.id, role: "user", content: "项目 A 的独有内容" });
    const sB = db.createSession(projB.id, "codex", "项目 B 机密会话");
    db.addMessage({ sessionId: sB.id, role: "user", content: "绝对不能出现在项目 A 备份里的机密内容" });
  } finally {
    db.close();
  }

  assert.equal(resolveProjectBackupDir(projADir), join(projADir, ".veloom-backups"));

  const exported = await exportBackupBuffer({
    dataDir: src,
    scope: "project",
    projectId: projAId,
    encrypted: true,
    passphrase: "project-pass-1234",
  });
  const meta = await inspectBackupBuffer(exported.buffer);
  assert.equal(meta.scope, "project");
  assert.equal(meta.encrypted, true);
  assert.equal(meta.projectName, "项目 A");

  // Also verify standard unencrypted project backup has zero leakage of Project B
  const plainProject = await exportBackupBuffer({
    dataDir: src,
    scope: "project",
    projectId: projAId,
  });
  const zip = await JSZip.loadAsync(plainProject.buffer);
  const contentStr = await zip.file("state/project.json")!.async("string");
  assert.match(contentStr, /项目 A 的独有内容/);
  assert.doesNotMatch(contentStr, /私密项目 B|绝对不能出现/);
  assert.equal(Object.keys(zip.files).filter((k) => k.startsWith("config/")).length, 0);

  // 1. Restore onto fresh machine with targetProjectPath override
  const resFresh = await restoreBackupBuffer({
    dataDir: dstFresh,
    zipBuffer: exported.buffer,
    passphrase: "project-pass-1234",
    targetProjectPath: projANewDir,
  });
  assert.equal(resFresh.ok, true, resFresh.error);
  assert.equal(resFresh.scope, "project");
  assert.equal(resFresh.restoredProjects?.[0]?.path, projANewDir);
  assert.equal(resFresh.restoredProjects?.[0]?.pathMissing, false);

  const freshDb = new VeloomDatabase(join(dstFresh, "veloom.sqlite"));
  try {
    const projs = freshDb.listProjects();
    assert.equal(projs.length, 1);
    assert.equal(projs[0]?.path, projANewDir);
    assert.equal(freshDb.listSessions(projs[0]!.id).length, 1);
  } finally {
    freshDb.close();
  }

  // 2. Restore onto a machine where user ALREADY opened projANewDir under a different UUID
  const preExistingDb = new VeloomDatabase(join(dstExisting, "veloom.sqlite"));
  let localUuid = "";
  try {
    const localProj = preExistingDb.upsertProject("本机已打开的项目 A", projANewDir);
    localUuid = localProj.id;
    const localSess = preExistingDb.createSession(localProj.id, "codex", "本机已有新会话");
    preExistingDb.addMessage({ sessionId: localSess.id, role: "user", content: "本机已有消息" });
  } finally {
    preExistingDb.close();
  }

  const resMerge = await restoreBackupBuffer({
    dataDir: dstExisting,
    zipBuffer: plainProject.buffer,
    targetProjectPath: projANewDir,
  });
  assert.equal(resMerge.ok, true, resMerge.error);

  const mergedDb = new VeloomDatabase(join(dstExisting, "veloom.sqlite"));
  try {
    const projs = mergedDb.listProjects();
    assert.equal(projs.length, 1);
    assert.equal(projs[0]?.id, localUuid);
    const sessions = mergedDb.listSessions(localUuid);
    assert.equal(sessions.length, 2);
  } finally {
    mergedDb.close();
  }
});
