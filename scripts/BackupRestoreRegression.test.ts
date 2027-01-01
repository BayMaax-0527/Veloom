import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import JSZip from "jszip";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupDiagnostics.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";

async function temp(t: TestContext) {
  return isolatedRoot(t);
}
const store = (root: string) =>
  new ConfigStore(join(root, "config"), join(root, "bundled"), {
    isAvailable: () => true,
    encrypt: (value) => Buffer.from(value).toString("base64"),
    decrypt: (value) => Buffer.from(value, "base64").toString("utf8"),
  });
const restore = (zipBuffer: Buffer, dataDir: string) => restoreSanitizedBackupBuffer({ zipBuffer, dataDir });

test("restore rejects unreadable archives and records before pausing live work", async (t) => {
  const dataDir = await temp(t);
  const zip = new JSZip();
  const files = ["state/workspace.json"];
  zip.file("manifest.json", JSON.stringify({ schema: "veloom-backup-v2", files, fileCount: files.length }));
  zip.file(files[0], "{");
  const invalidJson = await zip.generateAsync({ type: "nodebuffer" });
  zip.file(
    files[0],
    JSON.stringify({ tables: { projects: [{ id: "broken", path: 10 }], scheduled_tasks: [] } })
  );
  const invalidRecord = await zip.generateAsync({ type: "nodebuffer" });
  let pauses = 0;
  for (const zipBuffer of [Buffer.from("incomplete zip"), invalidJson, invalidRecord]) {
    const result = await restoreSanitizedBackupBuffer({ zipBuffer, dataDir }, async (apply) => {
      pauses++;
      return apply();
    });
    assert.equal(result.ok, false);
    assert.equal(result.restoredFiles, 0);
  }
  assert.equal(pauses, 0);
  assert.deepEqual(await readdir(dataDir), []);
});

async function seedLegacyLoomDb(root: string, id: string, ownerName: string): Promise<void> {
  const dir = join(root, "looms", id);
  await mkdir(join(dir, "docs"), { recursive: true });
  const db = new DatabaseSync(join(dir, "loom.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS legacy_anchor (owner_name TEXT);");
    db.prepare("INSERT INTO legacy_anchor VALUES (?)").run(ownerName);
  } finally {
    db.close();
  }
}

test("backup reads live WAL, restores project IDs and ordinary schedules, excludes legacy Loom and preserves conflicting local data", async (t) => {
  const root = await temp(t);
  const src = join(root, "source");
  const dst = join(root, "fresh");
  const db = new VeloomDatabase(join(src, "veloom.sqlite"));
  const project = db.upsertProject("样本项目", join(root, "workspace"));
  try {
    const task = db.upsertScheduledTask({
      name: "已暂停",
      projectId: project.id,
      enabled: false,
      cron: "0 9 * * *",
      providerId: "codex",
      prompt: "样本规则",
    });
    const active = db.upsertScheduledTask({
      name: "已启用",
      projectId: project.id,
      enabled: true,
      cron: "0 10 * * *",
      providerId: "codex",
      prompt: "另一个样本",
    });
    db.createSession(project.id, "codex", "不在配置备份范围的本机会话");
    await seedLegacyLoomDb(src, project.id, "本机样本");
    await writeFile(join(src, "looms", project.id, "docs", "legacy.md"), "# 证据样本\n正文文本", "utf8");
    await store(src).setAppPreferences({ theme: "dark" });
    const { buffer } = await exportSanitizedBackupBuffer({ dataDir: src });
    const zip = await JSZip.loadAsync(buffer);
    assert.equal(Object.keys(zip.files).filter((x) => /^looms?2?\//.test(x)).length, 0);
    assert.doesNotMatch(await zip.file("state/workspace.json")!.async("string"), /不在配置备份范围/);

    const conflict = join(root, "conflict");
    const localDb = new VeloomDatabase(join(conflict, "veloom.sqlite"));
    await seedLegacyLoomDb(conflict, project.id, "原身份卡");
    try {
      const currentProject = localDb.upsertProject("本机现有映射", project.path);
      await store(conflict).setAppPreferences({ theme: "light" });
      const rejected = await restore(buffer, conflict);
      assert.equal(rejected.ok, false);
      assert.equal((await store(conflict).getAppPreferences()).theme, "light");
      assert.equal(localDb.listProjects()[0].id, currentProject.id);
      assert.deepEqual(await readdir(join(conflict, "looms", project.id, "docs")), []);
    } finally {
      localDb.close();
    }
    const result = await restore(buffer, dst);
    assert.equal(result.ok, true, result.error);
    const target = new VeloomDatabase(join(dst, "veloom.sqlite"));
    try {
      assert.equal(target.getProject(project.id)?.path, project.path);
      assert.equal(target.getScheduledTask(task.id)?.enabled, false);
      // Unsigned ZIP restores must quarantine newly imported scheduled tasks as disabled until explicitly enabled by the user.
      assert.equal(target.getScheduledTask(active.id)?.enabled, false);
      assert.equal(target.getScheduledTask(active.id)?.name, "已启用");
      await assert.rejects(stat(join(dst, "looms")), { code: "ENOENT" });
      const retained = target.upsertProject("本机其他空间", join(root, "local-project"));
      const session = target.createSession(project.id, "codex", "本地会话");
      const repeated = await restore(buffer, dst);
      assert.equal(repeated.ok, true, repeated.error);
      assert.ok(target.getProject(retained.id));
      assert.ok(target.getSession(session.id));
      assert.equal(target.listScheduledTasks(project.id).length, 2);
    } finally {
      target.close();
    }
  } finally {
    db.close();
  }
});

test("mixed backups omit legacy databases, old directories and queued Loom tasks without disturbing preferences", async (t) => {
  const root = await temp(t);
  for (const schema of ["veloom-backup-v2", "veloom-backup-v1"]) {
    const dir = join(root, schema);
    const zip = new JSZip();
    const entries = {
      "config/preferences.json": JSON.stringify({ theme: "dark" }),
      "config/looms.json": "not valid JSON and must never be read",
      "loom2/old/doc.md": "legacy",
      "looms/global/records.json": "incompatible",
      "looms/global/docs/old.md": "legacy",
      "state/workspace.json": JSON.stringify({
        tables: { projects: [], scheduled_tasks: [{ loom_json: "{}", enabled: 1 }] },
      }),
    };
    for (const [name, body] of Object.entries(entries)) zip.file(name, body);
    zip.file(
      "manifest.json",
      JSON.stringify({ schema, files: Object.keys(entries), fileCount: Object.keys(entries).length })
    );
    const res = await restore(await zip.generateAsync({ type: "nodebuffer" }), dir);
    assert.equal(res.ok, true, res.error);
    assert.match(res.notice!, /跳过旧版/);
    if (schema.endsWith("v2")) assert.match(res.notice!, /1 个任务/);
    assert.equal((await store(dir).getAppPreferences()).theme, "dark");
    for (const name of ["looms", "loom2", "config/looms.json"])
      await assert.rejects(stat(join(dir, name)), { code: "ENOENT" });
  }
});

test("credential-free export preserves locally bound API, mail, MCP and private calendar values on restore", async (t) => {
  const root = await temp(t);
  const src = join(root, "source");
  const dst = join(root, "fresh");
  const origin = store(src);
  const target = store(dst);
  const api = {
    id: "a",
    name: "同名服务",
    protocol: "openai-compatible" as const,
    enabled: true,
    defaultModel: "example",
    models: ["example"],
    apiKey: "test-local-api-value",
    baseUrl: "https://api.example.invalid/v1",
    headers: { Foo: "test-local-header" },
  };
  await origin.upsertApiProfile(api);
  const mail = {
    id: "mail",
    name: "测试帐号",
    preset: "custom" as const,
    enabled: true,
    email: "sample@example.invalid",
    username: "sample",
    imapHost: "mail.example.invalid",
    imapPort: 993,
    imapTls: true,
    smtpHost: "mail.example.invalid",
    smtpPort: 465,
    smtpTls: true,
    password: "test-local-mail-value",
  };
  await origin.upsertMailAccount(mail);
  const calendar = {
    id: "feed",
    name: "私有日历",
    sourceKind: "ics_url" as const,
    enabled: true,
    location: "https://calendar.example.invalid/private/fixture.ics",
  };
  await origin.upsertCalendarFeed(calendar);
  await origin.upsertMcpServer({
    id: "fixture",
    name: "fixture",
    transport: "http",
    url: "https://mcp.example.invalid",
    enabled: true,
    env: { LOCAL: "test-local-env" },
    headers: { Foo: "test-mcp-header" },
  });
  await origin.setMcpAuthToken("fixture", "test-local-oauth-value");
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: src });
  const zip = await JSZip.loadAsync(buffer);
  for (const file of Object.values(zip.files).filter((item) => !item.dir)) {
    const contents = await file.async("string");
    for (const value of [
      api.apiKey,
      api.headers.Foo,
      mail.password,
      calendar.location,
      "test-mcp-header",
      "test-local-env",
      "test-local-oauth-value",
    ]) {
      assert.ok(!contents.includes(value), file.name);
    }
  }

  const self = await restore(buffer, src);
  assert.equal(self.ok, true, self.error);
  assert.equal((await origin.listApiProfiles())[0].apiKey, api.apiKey);
  assert.equal((await origin.listMailAccountsWithSecrets())[0].password, mail.password);
  assert.equal((await origin.listCalendarFeeds())[0].location, calendar.location);
  assert.equal(
    (await origin.listMcpServersWithAuth())[0].headers?.Authorization,
    "Bearer test-local-oauth-value"
  );
  assert.equal((await origin.listMcpServersWithAuth())[0].env?.LOCAL, "test-local-env");

  await target.upsertApiProfile({ ...api, id: "different", apiKey: "other-account-value" });
  const fresh = await restore(buffer, dst);
  assert.equal(fresh.ok, true, fresh.error);
  const profiles = await target.listApiProfiles();
  assert.equal(profiles.find((p) => p.id === api.id)?.apiKey, "");
  assert.equal(profiles.find((p) => p.id === "different")?.apiKey, "other-account-value");
  assert.equal((await target.listMailAccounts())[0].hasPassword, false);
  assert.equal((await target.listMcpServers())[0].hasAuthToken, false);
  const feed = (await target.listCalendarFeeds())[0];
  assert.deepEqual([feed.location, feed.enabled], ["", false]);
  assert.match(feed.lastError ?? "", /重新填写/);

  await target.upsertApiProfile({
    ...api,
    baseUrl: "https://other.example.invalid",
    apiKey: "different-endpoint",
  });
  const changed = await restore(buffer, dst);
  assert.equal(changed.ok, false);
  assert.match(changed.error ?? "", /标识冲突/);
  assert.equal((await target.listApiProfiles()).find((p) => p.id === api.id)?.apiKey, "different-endpoint");
});

test("all 402 portable skill files round-trip including large and executable assets, with explicit credential exclusions", async (t) => {
  const root = await temp(t);
  const fixture = join(root, "sample-skill");
  await mkdir(fixture);
  await writeFile(join(fixture, "SKILL.md"), "# 本地技能");
  await writeFile(
    join(fixture, "Account.json"),
    JSON.stringify({ apiKey: "fixture-key-local", profile: "样本" })
  );
  for (let i = 0; i < 398; i++) await writeFile(join(fixture, `ref-${i}.md`), `样本 ${i}`);
  await writeFile(join(fixture, "run.sh"), "#!/bin/sh\necho sample\n");
  await chmod(join(fixture, "run.sh"), 0o700);
  await writeFile(join(fixture, "large.dat"), Buffer.alloc(15 * 1024 * 1024 + 1, 0xff));
  await writeFile(join(fixture, ".env"), "TOKEN=private-env-value");
  const src = join(root, "source");
  await store(src).importSkillFromDir(fixture);
  assert.equal((await readdir(join(src, "config", "skills", "sample-skill"))).length, 403);
  const { buffer, omittedCount } = await exportSanitizedBackupBuffer({ dataDir: src });
  assert.equal(omittedCount, 1);
  const zip = await JSZip.loadAsync(buffer);
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
  assert.equal(manifest.files.length, 402);
  assert.deepEqual(manifest.omitted, ["config/skills/sample-skill/.env"]);
  assert.equal(zip.file("config/skills/sample-skill/.env"), null);
  assert.doesNotMatch(
    await zip.file("config/skills/sample-skill/Account.json")!.async("string"),
    /fixture-key-local/
  );
  const dst = join(root, "restored");
  const result = await restore(buffer, dst);
  assert.equal(result.ok, true, result.error);
  const skill = join(dst, "config", "skills", "sample-skill");
  assert.equal((await readdir(skill)).length, 402);
  assert.equal((await stat(join(skill, "large.dat"))).size, 15 * 1024 * 1024 + 1);
  assert.equal(await readFile(join(skill, "run.sh"), "utf8"), "#!/bin/sh\necho sample\n");
  if (process.platform !== "win32") {
    assert.ok((await stat(join(skill, "run.sh"))).mode & 0o100);
  }
  assert.deepEqual(JSON.parse(await readFile(join(skill, "Account.json"), "utf8")), {
    apiKey: "",
    profile: "样本",
  });
});

test("invalid archives, path conflicts and existing links preserve every target and allow a later valid restore", async (t) => {
  const root = await temp(t);
  const src = join(root, "source");
  const dst = join(root, "target");
  await store(src).setAppPreferences({ theme: "dark" });
  await store(dst).setAppPreferences({ theme: "light" });
  const skill = join(src, "config", "skills", "sample");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "# 测试技能");
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: src });
  const targetFile = join(dst, "config", "preferences.json");
  const before = await readFile(targetFile);
  const truncated = await restore(buffer.subarray(0, 12), dst);
  assert.deepEqual([truncated.ok, truncated.restoredFiles], [false, 0]);
  assert.match(truncated.error ?? "", /恢复失败/);

  const targetSkills = join(dst, "config", "skills");
  await writeFile(targetSkills, "占位文件");
  const failed = await restore(buffer, dst);
  assert.deepEqual([failed.ok, failed.restoredFiles], [false, 0]);
  assert.deepEqual(await readFile(targetFile), before);
  assert.equal(await readFile(targetSkills, "utf8"), "占位文件");
  await rename(targetSkills, join(root, "placeholder"));
  const outside = join(root, "outside");
  await mkdir(outside);
  let dirLinkCreated = false;
  try {
    await symlink(outside, targetSkills, "dir");
    dirLinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  if (dirLinkCreated) {
    assert.equal((await restore(buffer, dst)).ok, false);
    assert.deepEqual(await readFile(targetFile), before);
    assert.deepEqual(await readdir(outside), []);
    await rename(targetSkills, join(root, "linked-directory"));
  }
  await mkdir(join(targetSkills, "sample"), { recursive: true });
  const local = join(root, "local-file");
  await writeFile(local, "本机内容");
  const link = join(targetSkills, "sample", "SKILL.md");
  let fileLinkCreated = false;
  try {
    await symlink(local, link, "file");
    fileLinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  if (fileLinkCreated) {
    assert.equal((await restore(buffer, dst)).ok, false);
    assert.equal(await readFile(local, "utf8"), "本机内容");
    await rename(link, join(root, "linked-file"));
  }
  const zip = await JSZip.loadAsync(buffer);
  zip.file("config/unlisted.json", "{}");
  const valid = await restore(await zip.generateAsync({ type: "nodebuffer" }), dst);
  assert.equal(valid.ok, true, valid.error);
  assert.equal((await store(dst).getAppPreferences()).theme, "dark");
  assert.equal((await readdir(join(dst, "config"))).includes("unlisted.json"), false);
});

test("v1 restores only documented configuration, re-sanitizing archived credentials and private calendar locations", async (t) => {
  const root = await temp(t);
  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify({ schema: "veloom-backup-v1", sanitized: true, fileCount: 2 }));
  zip.file(
    "config/calendar-feeds.json",
    JSON.stringify([
      { id: "sample", sourceKind: "ics_url", location: "https://fixture.invalid/private", enabled: true },
    ])
  );
  zip.file("config/private.json", JSON.stringify({ unrelated: true }));
  const result = await restore(await zip.generateAsync({ type: "nodebuffer" }), root);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.restoredFiles, 1);
  assert.equal((await store(root).listCalendarFeeds())[0].location, "");
  assert.deepEqual(await readdir(join(root, "config")), ["calendar-feeds.json"]);
});

test("backup restore preserves damaged preferences byte for byte and refuses unreadable account bindings", async (t) => {
  const root = await temp(t);
  await store(root).setAppPreferences({ theme: "dark" });
  const dir = join(root, "config");
  const providers = join(dir, "api-providers.json");
  await writeFile(providers, JSON.stringify({ profiles: [] }));
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: root });
  const prefs = join(dir, "preferences.json");
  const damaged = Buffer.from('{"theme":');
  await writeFile(prefs, damaged);
  await writeFile(providers, "{");
  assert.equal((await restore(buffer, root)).ok, false);
  assert.deepEqual(await readFile(prefs), damaged);
  assert.equal(
    (await readdir(dir)).some((name) => name.includes(".damaged-")),
    false
  );

  await writeFile(providers, JSON.stringify({ profiles: [] }));
  assert.equal((await restore(buffer, root)).ok, true);
  assert.equal((await store(root).getAppPreferences()).theme, "dark");
  const originals = (await readdir(dir)).filter((name) => name.startsWith("preferences.json.damaged-"));
  assert.equal(originals.length, 1);
  assert.deepEqual(await readFile(join(dir, originals[0])), damaged);
});

test("repeat merge preserves complete local messages, tool output, attachments and FTS, while a new device gets only redacted data", async (t) => {
  const root = await temp(t),
    dataDir = join(root, "local"),
    other = join(root, "fresh");
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Review", join(root, "Work"));
  const chat = db.createSession(project.id, "api:fixture", "Review");
  db.updateSessionConfig(chat.id, { loomReferenceEnabled: true });
  const url = "https://example.invalid/catalog?key=Q4Launch&locale=cn";
  const msg = db.addMessage({
    sessionId: chat.id,
    role: "user",
    content: url,
    attachments: [{ id: "p", kind: "pasted_text", name: "Link", previewText: url }],
    toolCalls: [
      { toolCallId: "read", title: "catalog", kind: "read", status: "completed", outputPreview: url },
    ],
    thought: url,
  });
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir, conversationScope: "loom_only" });
  db.addMessage({ sessionId: chat.id, role: "user", content: "local-only" });
  const local = db.listMessages(chat.id);
  for (const dir of [dataDir, other]) {
    for (let i = 0; i < 2; i++) {
      const result = await restore(buffer, dir);
      assert.ok(result.ok, JSON.stringify(result));
    }
  }
  assert.deepEqual(db.listMessages(chat.id), local);
  assert.deepEqual(
    db.searchMessages("Q4Launch").map((x) => x.messageId),
    [msg.id]
  );
  const fresh = new VeloomDatabase(join(other, "veloom.sqlite"));
  t.after(() => fresh.close());
  const copy = fresh.listMessages(chat.id);
  assert.equal(fresh.getSession(chat.id)?.loomReferenceEnabled, true);
  assert.equal(copy.length, 1);
  assert.equal(copy[0]!.id, msg.id);
  assert.doesNotMatch(JSON.stringify(copy), /Q4Launch|local-only/);
  for (const text of [
    copy[0]!.content,
    copy[0]!.thought,
    copy[0]!.attachments?.[0]?.previewText,
    copy[0]!.toolCalls?.[0]?.outputPreview,
  ]) {
    assert.match(text ?? "", /\[REDACTED\]/);
  }
  assert.equal(fresh.searchMessages("Q4Launch").length, 0);
});

test("empty and partial task restores leave unrelated local scheduling cursors and summaries intact", async (t) => {
  const dataDir = await temp(t);
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Work", join(dataDir, "Work"));
  const save = async () => (await exportSanitizedBackupBuffer({ dataDir, conversationScope: "none" })).buffer;
  const task = (name: string) =>
    db.upsertScheduledTask({
      name,
      projectId: project.id,
      enabled: true,
      cron: "* * * * *",
      providerId: "api:fixture",
      prompt: "counter",
    });
  const empty = await save();
  const imported = task("imported");
  const partial = await save();
  const local = task("local");
  const past = new Date(Date.now() - 180_000).toISOString();
  db.getRawDatabase().prepare("UPDATE scheduled_tasks SET schedule_since = ?").run(past);
  const before = db.getScheduledTask(local.id);
  for (const buffer of [empty, partial]) {
    assert.ok((await restore(buffer, dataDir)).ok);
    assert.deepEqual(db.getScheduledTask(local.id), before);
  }
  assert.ok(db.getScheduledTask(imported.id)!.scheduleSince! > past);
});
