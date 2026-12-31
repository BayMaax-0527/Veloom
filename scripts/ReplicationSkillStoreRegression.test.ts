import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConfigStore } from "@veloom/config-store";
import {
  personalSkillsRegistryPath,
  readPersonalSkillShard,
  readPersonalSkillsRegistry,
  sanitizePersonalSkillsRegistryForRestore,
} from "@veloom/config-store/StorePersonalSkills.js";
import { scanSkillsDir } from "@veloom/config-store/StorePluginFs.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { loadSkillContext, readSkillInstructions } from "../apps/desktop/src/SkillContext.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(os.tmpdir(), "ReplicationStore")));
  const home = t.mock.method(os, "homedir", () => root);
  syncBuiltinESMExports();
  t.after(async () => {
    home.mock.restore();
    syncBuiltinESMExports();
    await moveToSystemTrash(root);
  });
  const config = join(root, "config");
  const reopen = () => new ConfigStore(config, join(root, "bundled"));
  return { root, config, reopen, store: reopen() };
}

const brief = {
  name: "华北 Q1",
  description: "核对各部门损益和合计",
  body: "按期读取明细，核对本期与上期差额。",
};
const shards = [
  { name: "dept", title: "部门", contentMarkdown: "财务部、研发部、运营部" },
  { name: "dept_pnl", title: "损益", contentMarkdown: "  科目 6602\r\n税率 13%，折算系数 1.1。\n" },
  { name: "checks", title: "检查", contentMarkdown: "分部合计等于合并结果" },
  { name: "palette", title: "配色", contentMarkdown: "主色 #163143" },
];
const draft = { ...brief, kind: "replication" as const, targetFormat: "xlsx" as const, shards };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("a parameter reference is Markdown data, visible to replay but absent from ordinary skill scans", async (t) => {
  const { root, config, store, reopen } = await fixture(t);
  const general = await store.savePersonalSkill({ ...brief, name: "general" });
  const body = "# 对照表\n\n| 项目 | 来源 |\n| --- | --- |\n| 费用 | 发生额 |";
  const reference = await store.savePersonalSkill({ ...draft, body });
  const folder = dirname(reference.path);
  assert.equal(reference.path, join(config, "skills", reference.slug, "REFERENCE.md"));
  assert.deepEqual((await readdir(folder)).sort(), ["REFERENCE.md", "shards"]);
  assert.equal(
    await readFile(reference.path, "utf8"),
    '---\nname: "华北 Q1"\ndescription: "核对各部门损益和合计"\n---\n\n' + body + "\n"
  );
  assert.equal(general.path, join(config, "skills", general.slug, "SKILL.md"));
  const scan = await scanSkillsDir(join(config, "skills"), "global");
  assert.deepEqual(
    scan.map((item) => item.path),
    [general.path]
  );
  const catalog = (await readPersonalSkillsRegistry(config)).skills;
  assert.equal(catalog.find((s) => s.id === reference.id)?.entryFile, "REFERENCE.md");
  assert.equal(catalog.find((s) => s.id === general.id)?.entryFile, undefined);
  const other = join(root, ".agents", "skills", "same-name");
  await mkdir(other, { recursive: true });
  await writeFile(join(other, "SKILL.md"), "---\nname: " + brief.name + "\n---\nGlobal instructions\n");
  const listed = await reopen().listSkills();
  assert.equal(listed.filter((s) => s.name === brief.name).length, 2);
  assert.equal(listed.find((s) => s.kind === "replication")?.managedPersonalId, reference.id);
  assert.equal(
    listed.find((s) => s.name === brief.name && s.kind !== "replication")?.path,
    join(other, "SKILL.md")
  );
  assert.equal((await reopen().readPersonalSkill(reference.id)).body, body);
  // A stray old file cannot replace the registered reference, even if the reference disappears.
  await writeFile(join(folder, "SKILL.md"), "Not a reference");
  await rename(reference.path, join(root, "missing.md"));
  assert.ok(!(await reopen().listSkills()).some((s) => dirname(s.path) === folder));
  await assert.rejects(reopen().readPersonalSkill(reference.id));
});

test("a pre-reference replication record stays readable and editable in place with its original ID", async (t) => {
  const { config, reopen } = await fixture(t);
  const dir = join(config, "skills", "old");
  await mkdir(join(dir, "shards"), { recursive: true });
  const raw = '---\nname: "华北 Q1"\ndescription: "核对各部门损益和合计"\n---\n\n' + brief.body + "\n";
  await writeFile(join(dir, "SKILL.md"), raw);
  const part = shards[0];
  await writeFile(join(dir, "shards", "dept.md"), part.contentMarkdown);
  const id = "ps:old";
  const registry = {
    version: 1,
    skills: [
      {
        id,
        slug: "old",
        kind: "replication",
        name: brief.name,
        description: brief.description,
        enabled: true,
        targetFormat: "xlsx",
        contentSha256: digest(raw),
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
        shards: [
          {
            name: part.name,
            title: part.title,
            sizeBytes: Buffer.byteLength(part.contentMarkdown),
            sha256: digest(part.contentMarkdown),
          },
        ],
      },
    ],
  };
  await writeFile(personalSkillsRegistryPath(config), JSON.stringify(registry));
  const store = reopen();
  assert.deepEqual((await store.readPersonalSkill(id)).shards, [part]);
  const listed = await store.listSkills();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].kind, "replication");
  assert.equal(listed[0].managedPersonalId, id);
  const ordinary = await store.savePersonalSkill({ ...brief, body: "普通技能" });
  assert.notEqual(ordinary.slug, "old");
  await store.savePersonalSkill({ ...brief, body: "普通技能更新", overwriteManagedId: ordinary.id });
  assert.equal((await store.readPersonalSkill(ordinary.id)).body, "普通技能更新");
  const edited = await store.savePersonalSkill({ ...brief, overwriteManagedId: id, shards: [shards[1]] });
  assert.equal(edited.id, id);
  assert.equal(edited.path, join(dir, "SKILL.md"));
  assert.deepEqual((await readdir(dir)).sort(), ["SKILL.md", "shards"]);
  assert.equal(await readFile(edited.path, "utf8"), raw);
  assert.deepEqual((await reopen().readPersonalSkill(id)).shards, [part, shards[1]]);
});

test("replication store: the catalog has only digests, a fresh session reads one exact shard, renames keep identity", async (t) => {
  const { root, config, store, reopen } = await fixture(t);
  const project = join(root, "project");
  const local = join(project, ".agents", "skills", "other");
  await mkdir(local, { recursive: true });
  await writeFile(join(local, "SKILL.md"), "---\nname: " + brief.name + "\n---\nproject-only");
  const saved = await store.savePersonalSkill(draft);
  const expected = shards.map(({ name, title, contentMarkdown }) => ({
    name,
    title,
    sizeBytes: Buffer.byteLength(contentMarkdown),
    sha256: digest(contentMarkdown),
  }));
  assert.deepEqual(saved.shards, expected);
  assert.equal(saved.contentSha256, digest(await readFile(saved.path, "utf8")));
  assert.equal((await store.savePersonalSkill(draft)).id, saved.id);
  await assert.rejects(store.savePersonalSkill({ ...draft, shards: shards.slice(1) }), /同名/);
  const next = reopen();
  t.mock.method(next, "listPlugins", async () => [
    {
      enabled: true,
      skills: [
        { name: brief.name, description: "other", scope: "plugin", path: join(root, "plugin", "SKILL.md") },
      ],
    },
  ]);
  const list = (await next.listSkills(project)).filter((s) => s.name === brief.name);
  assert.ok(list.some((s) => s.scope === "project" && !s.managedPersonalId));
  assert.ok(list.some((s) => s.scope === "plugin" && !s.managedPersonalId));
  const skill = list.find((s) => s.managedPersonalId === saved.id)!;
  assert.equal(skill.kind, "replication");
  assert.equal(skill.targetFormat, "xlsx");
  assert.deepEqual(skill.shards, expected);
  assert.equal(await readPersonalSkillShard(config, saved.id, "dept_pnl"), shards[1].contentMarkdown);
  assert.deepEqual((await next.readPersonalSkill(saved.id)).shards, shards);

  const edit = { ...brief, overwriteManagedId: saved.id };
  const updated = await next.savePersonalSkill({
    ...edit,
    shards: [{ name: "dept_pnl", contentMarkdown: "改用税率 9%" }],
  });
  assert.equal(updated.contentSha256, saved.contentSha256);
  assert.equal(updated.shards?.[1].title, "损益");
  const renamed = await next.savePersonalSkill({ ...edit, name: "华北一季度 汇总", description: "修订版" });
  assert.equal(renamed.id, saved.id);
  assert.equal(renamed.path, saved.path);
  assert.equal(renamed.kind, "replication");
  assert.equal(renamed.targetFormat, "xlsx");
  for (const item of shards) {
    assert.equal(
      await store.readPersonalSkillShard(saved.id, item.name),
      item.name === "dept_pnl" ? "改用税率 9%" : item.contentMarkdown
    );
  }
  const south = await store.savePersonalSkill({ ...draft, name: "华南 Q1" });
  assert.notEqual(south.path, saved.path);
  await assert.rejects(store.savePersonalSkill({ ...edit, name: south.name }), /同名/);
  await store.savePersonalSkill({ ...edit, removeShards: ["checks"] });
  assert.deepEqual(
    (await store.readPersonalSkill(saved.id)).shards?.map((s) => s.name),
    ["dept", "dept_pnl", "palette"]
  );
  await assert.rejects(store.readPersonalSkillShard(saved.id, "checks"));
  await assert.rejects(readFile(join(dirname(saved.path), "shards", "checks.md")), { code: "ENOENT" });
  await store.savePersonalSkill({ ...edit, removeShards: ["dept", "dept_pnl", "palette"] });
  assert.deepEqual(await readdir(dirname(saved.path)), ["REFERENCE.md"]);
  assert.equal((await store.readPersonalSkill(saved.id)).shards, undefined);
});

test("replay checks the whole skill on selection, then reads and verifies just the requested file", async (t) => {
  const { root, store } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  const dir = join(dirname(path), "shards");
  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  function shardReads() {
    const paths = reads.mock.calls.map((call) => String(call.arguments[0]));
    reads.mock.resetCalls();
    return paths.filter((file) => dirname(file) === dir);
  }
  try {
    const select = () => loadSkillContext(store, root, "/replay " + brief.name, { allowCommands: false });
    const context = await select();
    assert.deepEqual(shardReads().sort(), shards.map((s) => join(dir, s.name + ".md")).sort());
    const read = (shard?: string) =>
      readSkillInstructions(context.skills, brief.name, {
        store,
        selectedSkillId: context.replication?.skillId,
        shard,
      });
    assert.ok((await read()).includes(brief.body));
    const trusted = await readFile(path);
    await writeFile(path, "用户在另一个窗口修改的正文");
    await assert.rejects(read(), /外部修改/);
    await writeFile(path, trusted);
    assert.ok((await read()).includes(brief.body));
    assert.deepEqual(shardReads(), []);
    const selected = join(dir, "dept_pnl.md");
    assert.equal(await read("dept_pnl"), shards[1].contentMarkdown);
    assert.deepEqual(shardReads(), [selected]);
    await writeFile(selected, shards[1].contentMarkdown.replace("13%", "18%"));
    await assert.rejects(read("dept_pnl"), /外部修改/);
    assert.deepEqual(shardReads(), [selected]);
    await assert.rejects(select());
    assert.equal((await store.readPersonalSkill(id)).skill.externallyModified, true);
    // A selection from an older catalog cannot vouch for a revised bundle.
    await store.savePersonalSkill({
      ...brief,
      overwriteManagedId: id,
      shards: [{ ...shards[1], contentMarkdown: "本期重新核对部门利润" }],
    });
    await writeFile(selected, "未认可的修改");
    await assert.rejects(read("palette"), /外部修改/);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("replication store: any changed byte suspends the package until reviewed, unsubmitted edits stay unapproved", async (t) => {
  const { store, config } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  const oldRegistry = await readPersonalSkillsRegistry(config);
  const dir = join(dirname(path), "shards");
  for (const shard of shards) {
    const part = join(dir, shard.name + ".md");
    const original = await readFile(part);
    const changed = Buffer.from(original);
    changed[changed.length - 1] ^= 1;
    await writeFile(part, changed);
    assert.equal((await store.listManagedPersonalSkills())[0].externallyModified, true);
    assert.ok(!(await store.listSkills()).some((s) => s.path === path));
    await assert.rejects(store.readPersonalSkillShard(id, "dept_pnl"), /外部修改/);
    await assert.rejects(store.togglePersonalSkill(id, true), /外部修改/);
    await writeFile(part, original);
  }
  const part = join(dir, "palette.md");
  await writeFile(part, "新色板");
  const edited = await store.readPersonalSkill(id);
  assert.equal(edited.shards?.at(-1)?.contentMarkdown, "新色板");
  assert.deepEqual(edited.changedShards, ["palette"]);
  await assert.rejects(store.savePersonalSkill({ ...brief, overwriteManagedId: id }), /外部修改/);
  await store.savePersonalSkill({
    ...brief,
    overwriteManagedId: id,
    shards: edited.shards?.filter((part) => edited.changedShards?.includes(part.name)),
  });
  assert.equal(await store.readPersonalSkillShard(id, "palette"), "新色板");
  const recent = await readPersonalSkillsRegistry(config);
  assert.equal(
    sanitizePersonalSkillsRegistryForRestore(recent, oldRegistry).skills[0].pendingRestoreApproval,
    true
  );
  assert.equal(sanitizePersonalSkillsRegistryForRestore(recent, recent).skills[0].enabled, true);
  await store.togglePersonalSkill(id, false);
  await assert.rejects(store.readPersonalSkillShard(id, "palette"));
  await store.togglePersonalSkill(id, true);
  await writeFile(part, "再次核对");
  await store.approveRestoredPersonalSkill(id);
  assert.equal(await store.readPersonalSkillShard(id, "palette"), "再次核对");
  const handEdited = (await readFile(path, "utf8")).replace("---\n", "---\n# reviewed header\n");
  await writeFile(path, handEdited);
  await assert.rejects(store.readPersonalSkillShard(id, "palette"), /外部修改/);
  await store.approveRestoredPersonalSkill(id);
  await store.savePersonalSkill({ ...brief, overwriteManagedId: id, shards: [shards[1]] });
  assert.equal(await readFile(path, "utf8"), handEdited);
  await rename(part, join(dir, "renamed.md"));
  assert.equal((await store.listManagedPersonalSkills())[0].externallyModified, true);
  await assert.rejects(store.approveRestoredPersonalSkill(id));
});

test("replication store: enforce UTF-8 capacity across incremental saves with a full 1,216 KiB package", async (t) => {
  const { store } = await fixture(t);
  const contentMarkdown = "文".repeat(16384);
  const body = "字".repeat(21845) + "!";
  const all = Array.from({ length: 24 }, (_, i) => ({ name: "part_" + i, contentMarkdown }));
  const base = { ...draft, body };
  const { id } = await store.savePersonalSkill({ ...base, shards: all.slice(0, 22) });
  const edit = { ...base, overwriteManagedId: id };
  await store.savePersonalSkill({ ...edit, shards: all.slice(22) });
  assert.deepEqual((await store.readPersonalSkill(id)).shards, all);
  await assert.rejects(store.savePersonalSkill({ ...edit, body: body + "a" }), /64 KiB/);
  await assert.rejects(
    store.savePersonalSkill({
      ...edit,
      shards: [{ name: "part_0", contentMarkdown: contentMarkdown + "a" }],
    }),
    /48 KiB/
  );
  await assert.rejects(
    store.savePersonalSkill({ ...edit, shards: [{ name: "extra", contentMarkdown }] }),
    /24/
  );
  assert.deepEqual((await store.readPersonalSkill(id)).shards, all);
});

test("replication store: reject credentials and local paths in every save path, retain ordinary skills", async (t) => {
  const { store } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  const edit = { ...brief, overwriteManagedId: id };
  for (const value of [
    "sk-1234567890abcdef0000",
    '{"token":"fixture"}',
    "Cookie: sid=demo",
    "SERVICE_API_KEY=fixture",
    "password=demo",
    "/Users/demo/work",
    "/home/demo/data",
    "C:\\Users\\demo\\data",
    "-----BEGIN PRIVATE KEY-----",
  ]) {
    await assert.rejects(store.savePersonalSkill({ ...edit, body: value }), /凭证/);
    await assert.rejects(
      store.savePersonalSkill({ ...edit, shards: [{ name: "dept", contentMarkdown: value }] }),
      /凭证/
    );
  }
  await assert.rejects(store.savePersonalSkill({ ...edit, description: '{"token":"fixture"}' }), /凭证/);
  await writeFile(join(dirname(path), "shards", "dept.md"), "Token=example");
  await assert.rejects(store.approveRestoredPersonalSkill(id), /凭证/);
  await store.savePersonalSkill({
    ...draft,
    name: "操作目录",
    body: "参考 https://example.invalid/home/report 和 https://example.invalid/users/team",
  });
  const general = await store.savePersonalSkill({ ...brief, name: "一般操作说明", body: "/Users/demo/data" });
  assert.equal((await store.readPersonalSkill(general.id)).body, "/Users/demo/data");
  assert.equal(general.kind, undefined);
  assert.equal(general.shards, undefined);
});

test("rehearsal storage separates business descriptions from credential assignments", async (t) => {
  const { store } = await fixture(t);
  const body = "Token: 按百万计费\nCookie: consent count\nToken: usage per customer";
  const item = await store.savePersonalSkill({ ...draft, body });
  assert.equal((await store.readPersonalSkill(item.id)).body, body);
  for (const text of [
    "Token: example123456789",
    "Cookie: id=test",
    'token: "a"',
    "access_token: demo",
    "password: sample",
  ]) {
    await assert.rejects(
      store.savePersonalSkill({ ...brief, overwriteManagedId: item.id, body: text }),
      /凭证/
    );
  }
});

test("replication store: traversal, unmanaged files, duplicate names and symbolic links cannot be used as shards", async (t) => {
  const { store } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  const dir = join(dirname(path), "shards");
  const edit = { ...brief, overwriteManagedId: id };
  await writeFile(join(dir, "notes.md"), "not a managed shard");
  await assert.rejects(store.readPersonalSkillShard(id, "notes"));
  for (const name of ["../evil.md", "..", "a/b", "dept.md", "x".repeat(49)]) {
    await assert.rejects(store.readPersonalSkillShard(id, name));
    await assert.rejects(store.savePersonalSkill({ ...edit, removeShards: [name] }));
    await assert.rejects(store.savePersonalSkill({ ...edit, shards: [{ name, contentMarkdown: "x" }] }));
  }
  await assert.rejects(store.savePersonalSkill({ ...edit, shards: [shards[0], shards[0]] }));
  await assert.rejects(store.savePersonalSkill({ ...edit, shards, removeShards: ["dept"] }));
  const alt = join(dirname(path), "alt");
  await rename(dir, alt);
  await symlink(alt, dir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(store.readPersonalSkillShard(id, "dept"));
  await assert.rejects(store.savePersonalSkill(edit));
  assert.equal((await store.listManagedPersonalSkills())[0].externallyModified, true);
  assert.ok(!(await store.listSkills()).some((s) => s.path === path));
});

test("replication store: a failed registry commit restores the original package and allows retry", async (t) => {
  const { store, config } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  const before = await store.readPersonalSkill(id);
  const registry = personalSkillsRegistryPath(config);
  const previous = await readFile(registry);
  const update = {
    ...brief,
    overwriteManagedId: id,
    shards: [{ name: "dept", contentMarkdown: "changed" }],
    removeShards: ["palette"],
  };
  const original = fs.rename;
  const fault = t.mock.method(fs, "rename", async (...[src, dest]: Parameters<typeof fs.rename>) => {
    if (dest === registry) {
      assert.equal(await readFile(join(dirname(path), "shards", "dept.md"), "utf8"), "changed");
      throw new Error("simulated registry failure");
    }
    return original(src, dest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.savePersonalSkill(update), /simulated registry failure/);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(registry), previous);
  assert.deepEqual(await store.readPersonalSkill(id), before);
  await store.savePersonalSkill(update);
  assert.equal(await store.readPersonalSkillShard(id, "dept"), "changed");
});

test("replication store: verify every staged part before replacing a working skill", async (t) => {
  const { store } = await fixture(t);
  const { id } = await store.savePersonalSkill(draft);
  const before = await store.readPersonalSkill(id);
  const original = fs.writeFile;
  const fault = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
    await original(...args);
    if (String(args[0]).endsWith("palette.md")) await original(args[0], "incomplete");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      store.savePersonalSkill({ ...brief, overwriteManagedId: id, body: "changed" }),
      /分片/
    );
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await store.readPersonalSkill(id), before);
});

test("replication store: a legacy single-file record remains editable with no replication fields", async (t) => {
  const { store, config } = await fixture(t);
  const dir = join(config, "skills", "legacy");
  const raw = "---\nname: old\ndescription: guide\n---\n\nOlder steps\n";
  const id = "ps:legacy";
  const record = {
    id,
    slug: "legacy",
    name: "old",
    description: "guide",
    enabled: true,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    contentSha256: digest(raw),
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), raw);
  await writeFile(personalSkillsRegistryPath(config), JSON.stringify({ version: 1, skills: [record] }));
  assert.equal((await store.readPersonalSkill(id)).body, "Older steps");
  const updated = await store.savePersonalSkill({
    name: "old",
    description: "revised",
    body: "New steps",
    overwriteManagedId: id,
  });
  assert.equal(updated.kind, undefined);
  assert.equal(updated.id, id);
  assert.equal((await store.readPersonalSkill(id)).shards, undefined);
  assert.deepEqual(await readdir(dir), ["SKILL.md"]);
});

test("updating the description of a disabled skill does not enable it", async (t) => {
  const { store } = await fixture(t);
  const { id, path } = await store.savePersonalSkill(draft);
  await store.togglePersonalSkill(id, false);
  const disabled = await store.savePersonalSkill({
    ...brief,
    overwriteManagedId: id,
    description: "仅改简介",
  });
  assert.equal(disabled.enabled, false);
  assert.ok(!(await store.listSkills()).some((s) => s.path === path));
  assert.equal((await store.readPersonalSkill(id)).skill.description, "仅改简介");
  await assert.rejects(store.readPersonalSkillShard(id, "palette"));
  await writeFile(join(dirname(path), "shards", "palette.md"), "外部更新色板");
  const preview = await store.readPersonalSkill(id);
  assert.deepEqual(preview.changedShards, ["palette"]);
  const reviewed = await store.savePersonalSkill({
    ...brief,
    overwriteManagedId: id,
    shards: preview.shards?.filter((part) => part.name === "palette"),
  });
  assert.equal(reviewed.enabled, true);
  assert.equal(await store.readPersonalSkillShard(id, "palette"), "外部更新色板");
});

test("name isolation: even explicit IDs cannot change kind", async (t) => {
  const { store } = await fixture(t);
  const ordinary = await store.savePersonalSkill(brief);
  await assert.rejects(store.savePersonalSkill({ ...draft, overwriteManagedId: ordinary.id }));
  assert.equal((await store.readPersonalSkill(ordinary.id)).skill.kind, undefined);
  const ref = await store.savePersonalSkill({ ...draft, name: "另一工作" });
  await assert.rejects(
    store.savePersonalSkill({ ...brief, name: ref.name, kind: "general", overwriteManagedId: ref.id })
  );
  assert.equal((await store.readPersonalSkill(ref.id)).skill.kind, "replication");
});

test("name isolation: identical display names stay independent for slash commands, replay, and shard reads", async (t) => {
  const { root, store, reopen } = await fixture(t);
  const name = "Month";
  const plain = { ...brief, name, body: "普通技能步骤" };
  const ref = { ...draft, name, body: "期末余额为本期入账余额" };
  const ordinary = await store.savePersonalSkill(plain);
  const table = await store.savePersonalSkill(ref);
  assert.notEqual(ordinary.slug, table.slug);
  assert.equal((await store.savePersonalSkill(plain)).id, ordinary.id);
  assert.equal((await store.savePersonalSkill(ref)).id, table.id);
  await assert.rejects(store.savePersonalSkill({ ...plain, name: "ＭＯＮＴＨ", body: "another" }), /同名/);
  await assert.rejects(store.savePersonalSkill({ ...ref, name: "month", body: "another" }), /同名/);
  const next = reopen();
  const active = (await next.listSkills()).filter((s) => s.name === name);
  assert.equal(active.length, 2);
  const ordinaryContext = await loadSkillContext(next, root, "/Month", { allowCommands: false });
  assert.match(ordinaryContext.selectedSkillPrompt!, /普通技能步骤/);
  assert.doesNotMatch(ordinaryContext.selectedSkillPrompt!, /期末余额/);
  for (const selectedSkillId of [undefined, table.id]) {
    const ctx = await loadSkillContext(next, root, "/replay Month", {
      allowCommands: false,
      selectedSkillId,
    });
    assert.equal(ctx.replication?.skillId, table.id);
    assert.match(ctx.selectedSkillPrompt!, /期末余额/);
    assert.doesNotMatch(ctx.selectedSkillPrompt!, /普通技能步骤/);
  }
  assert.equal(
    await readSkillInstructions(active, name, { selectedSkillId: table.id, store: next, shard: "dept" }),
    shards[0].contentMarkdown
  );
  await next.savePersonalSkill({ ...ref, name: "月结", overwriteManagedId: table.id });
  assert.equal((await next.readPersonalSkill(ordinary.id)).body, plain.body);
  const again = await next.savePersonalSkill(ref);
  assert.notEqual(again.id, table.id);
  assert.equal((await next.readPersonalSkill(table.id)).skill.name, "月结");
});

test("name isolation: an unmanaged SKILL.md keeps its name and path alongside a reference", async (t) => {
  const { config, store } = await fixture(t);
  const dir = join(config, "skills", "report");
  const original = "---\nname: Report\n---\noriginal";
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), original);
  const ref = await store.savePersonalSkill({ ...draft, name: "Report" });
  assert.notEqual(dirname(ref.path), dir);
  await assert.rejects(store.savePersonalSkill({ ...brief, name: "Report" }), /同名/);
  assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), original);
});
