import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { moveProjectItems } from "../apps/desktop/src/ProjectMoves.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { createTextFile, readEditableText, saveEditableText } from "../packages/shared/src/ProjectFiles.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-files-plugins-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI creation keeps the existing plugin and detects normalized non-Latin names", async (t) => {
  const dir = await fixture(t);
  const store = new ConfigStore(join(dir, "config"), join(dir, "bundled"));
  const first = { name: "Daily CLI", description: "", command: "first", instructions: "original guide" };
  const [plugin] = await store.createOrUpdateCliPlugin(first);
  await store.togglePlugin(plugin.id, false);
  await assert.rejects(store.createOrUpdateCliPlugin({ ...first, command: "replacement" }), /已存在/);
  const [intact] = await store.listPlugins();
  assert.equal(intact.cli?.command, "first");
  assert.equal(intact.enabled, false);
  const guidePath = intact.skills![0].path;
  assert.match(await readFile(guidePath, "utf8"), /original guide/);

  const chinese = { ...first, name: "团队 Ａ" };
  const parallel = await Promise.allSettled([
    store.createOrUpdateCliPlugin(chinese),
    new ConfigStore(join(dir, "config"), join(dir, "bundled")).createOrUpdateCliPlugin({
      ...chinese,
      name: "团队 A",
      command: "second",
    }),
  ]);
  assert.equal(parallel.filter((item) => item.status === "fulfilled").length, 1);
  const plugins = await store.createOrUpdateCliPlugin({ ...chinese, name: "其他 A" });
  assert.equal(new Set(plugins.map((item) => item.id)).size, 3);

  await writeFile(join(dirname(guidePath), "notes.md"), "local notes");
  const edited = (
    await store.createOrUpdateCliPlugin({
      ...first,
      id: plugin.id,
      name: "Renamed CLI",
      instructions: "",
      command: "new-command",
    })
  ).find((item) => item.id === plugin.id)!;
  assert.equal(edited.name, "Renamed CLI");
  assert.equal(edited.cli?.command, "new-command");
  assert.equal(edited.enabled, false);
  assert.deepEqual(edited.skills, []);
  assert.deepEqual(await readdir(dirname(guidePath)), ["notes.md"]);
});

test("an old CLI manifest can replace or clear its generated guide without re-enabling", async (t) => {
  const dir = await fixture(t);
  const fixtureHome = t.mock.method(os, "homedir", () => dir);
  syncBuiltinESMExports();
  t.after(() => {
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
  });
  const config = join(dir, "config");
  const id = "local.cli.legacy";
  const pluginDir = join(config, "plugins", id);
  const old = join(pluginDir, "skills", "legacy", "SKILL.md");
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, "old instructions");
  await writeFile(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      id,
      name: "旧工具",
      description: "",
      category: "connector",
      version: "1.0.0",
      defaultEnabled: true,
      cli: { command: "old-cli", hint: "本机 CLI（old-cli）" },
      skills: ["skills/legacy"],
      mcpServers: [],
    })
  );
  const store = new ConfigStore(config, join(dir, "bundled"));
  await store.togglePlugin(id, false);
  const input = {
    id,
    name: "旧工具",
    description: "",
    command: "new-cli",
    instructions: "updated instructions",
  };
  const [updated] = await store.createOrUpdateCliPlugin(input);
  assert.equal(updated.enabled, false);
  assert.match(await readFile(updated.skills![0].path, "utf8"), /updated instructions/);
  await assert.rejects(readFile(old), { code: "ENOENT" });
  await store.togglePlugin(id, true);
  const activePath = updated.skills![0].path;
  assert.ok((await store.listSkills()).some((skill) => skill.path === activePath));
  const [cleared] = await store.createOrUpdateCliPlugin({ ...input, instructions: "" });
  assert.equal(cleared.skillsCount, 0);
  assert.ok(!(await store.listSkills()).some((skill) => skill.path === activePath));
  await assert.rejects(readFile(activePath), { code: "ENOENT" });
});

test("a predictable invalid move or overlapping source selection leaves all sources intact", async (t) => {
  const root = await fixture(t);
  const target = join(root, "target");
  const file = join(root, "first.md");
  const parent = join(root, "folder");
  const child = join(parent, "child.md");
  await Promise.all([mkdir(target), mkdir(parent), writeFile(file, "first")]);
  await writeFile(child, "child");
  for (const paths of [
    [file, target],
    [file, root],
    [file, join(root, "missing")],
    [file, parent, child],
    [file, child, parent],
  ]) {
    await assert.rejects(moveProjectItems(root, paths, target));
    assert.equal(await readFile(file, "utf8"), "first");
    assert.equal(await readFile(child, "utf8"), "child");
    assert.deepEqual(await readdir(target), []);
  }
});

test("concurrent moves keep every same-name file and directory under a distinct path", async (t) => {
  const root = await fixture(t);
  const [a, b, target] = ["a", "b", "target"].map((part) => join(root, part));
  await Promise.all([mkdir(a), mkdir(b), mkdir(target)]);
  for (const [index, dir] of [a, b, target].entries()) {
    await mkdir(join(dir, "album"));
    await writeFile(join(dir, "album", "contents"), String(index));
    await writeFile(join(dir, "note.md"), String(index));
  }
  const [first, second] = await Promise.all(
    [a, b].map((dir) =>
      moveProjectItems(root, [join(dir, "note.md"), join(dir, "note.md"), join(dir, "album")], target)
    )
  );
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.equal(new Set([...first.moved, ...second.moved].map((item) => item.to)).size, 4);
  for (const [index, result] of [first, second].entries()) {
    for (const { from, to } of result.moved) {
      assert.equal(
        await readFile(basename(from) === "album" ? join(to, "contents") : to, "utf8"),
        String(index)
      );
    }
  }
  assert.equal(await readFile(join(target, "note.md"), "utf8"), "2");
  assert.equal(await readFile(join(target, "album", "contents"), "utf8"), "2");
});

test("an I/O failure during a valid batch returns the exact completed paths", async (t) => {
  const root = await fixture(t);
  const target = join(root, "target");
  const first = join(root, "first.md");
  const second = join(root, "second.md");
  await Promise.all([mkdir(target), writeFile(first, "first"), writeFile(second, "second")]);
  const linkSync = fs.linkSync;
  const failing = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (from === second) throw Object.assign(new Error("fixture I/O failure"), { code: "EIO" });
    return linkSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    const result = await moveProjectItems(root, [first, second], target);
    assert.deepEqual(result.moved, [{ from: first, to: join(target, "first.md") }]);
    assert.match(result.error ?? "", /second.md.*fixture I\/O failure/);
    assert.equal(await readFile(second, "utf8"), "second");
    assert.deepEqual(await readdir(target), ["first.md"]);
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Loom can opt into larger snapshots while project editors keep their size limit", async (t) => {
  const root = await fixture(t);
  const path = join(root, "large.md");
  const body = "a".repeat(8 * 1024 * 1024 + 1);
  await assert.rejects(createTextFile(path, body), /上限/);
  await createTextFile(path, body, Infinity);
  await assert.rejects(readEditableText(path), /上限/);
  const snapshot = await readEditableText(path, Infinity);
  await saveEditableText(root, path, body + "b", snapshot.revision, Infinity);
  await assert.rejects(saveEditableText(root, path, "stale", snapshot.revision, Infinity), /磁盘文件已变更/);
  assert.equal((await readEditableText(path, Infinity)).content, body + "b");
});
