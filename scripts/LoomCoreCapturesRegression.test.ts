import assert from "node:assert/strict";
import { link, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import { migrateQuickInbox } from "../apps/desktop/src/QuickInboxMigration.js";
import { resolveQuickInboxDir, saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import type { Binding, ReadIndex, ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";

test("T7 capture history revalidates unchanged days without loading duplicate text, domains stay separate", async (t) => {
  const dataDir = isolatedRoot(t);
  const save = (domainScope: Binding["domain"], text: string, now = new Date(noon)) =>
    saveQuickInboxCapture({ dataDir, projectId: GLOBAL_LOOM_ID, now, input: { text, domainScope } });
  const earlier = await save("work", "会议记录");
  await save("personal", "周末聚餐");
  await save("work", "未来记录", new Date(Date.parse(noon) + 60000));
  const hints = new Map();
  const reads = new Map();
  const scan = async (domain: Binding["domain"], known: ReadIndex = [], until = noon, shared = reads) => {
    const pages: ReadPage[] = [];
    for await (const p of readCaptures(
      captureBinding(domain),
      dataDir,
      until,
      new AbortController().signal,
      known,
      hints,
      shared
    ))
      pages.push(p);
    return {
      fresh: pages.flatMap((p) => p.items),
      reused: pages.flatMap((p) => p.unchanged ?? []),
      gaps: pages.flatMap((p) => p.gaps),
    };
  };
  const work = await scan("work");
  const personal = await scan("personal");
  assert.deepEqual(
    work.fresh.map((i) => i.text),
    ["会议记录"]
  );
  assert.deepEqual(
    personal.fresh.map((i) => i.text),
    ["周末聚餐"]
  );
  const known = work.fresh.map(({ object, version }) => ({ object, version, id: "verified" }));
  const second = await scan("work", known, noon, new Map());
  assert.deepEqual(second.fresh, []);
  assert.deepEqual(second.reused, ["verified"]);
  assert.doesNotMatch(JSON.stringify([...hints]), /会议记录|周末聚餐|未来记录/);
  assert.equal(reads.size, 1);
  const future = await scan("work", known, new Date(Date.parse(noon) + 60000).toISOString(), new Map());
  assert.deepEqual(
    future.fresh.map((i) => i.text),
    ["未来记录"]
  );
  assert.deepEqual(future.reused, ["verified"]);
  await save("work", "新任务");
  const changed = await scan("work", known, noon, new Map());
  assert.deepEqual(
    changed.fresh.map((i) => i.text),
    ["新任务"]
  );
  assert.deepEqual(changed.reused, ["verified"]);
  const file = earlier.result.rawFilePath;
  assert.ok(file);
  await link(file, join(dataDir, "link.md"));
  const linked = await scan("work", known, noon, new Map());
  assert.equal(linked.fresh.length + linked.reused.length, 0);
  assert.ok(linked.gaps.length);
  await rename(file, join(dataDir, "moved.md"));
  const deleted = await scan("work", known, noon, new Map());
  assert.deepEqual(deleted, { fresh: [], reused: [], gaps: [] });
});
test("T7 cutoff within a single minute keeps later capture text out until its exact millisecond", async (t) => {
  const dataDir = isolatedRoot(t);
  const start = Date.parse(noon);
  const at = (delta: number) => new Date(start + delta);
  for (const delta of [0, 30000, 30001])
    await saveQuickInboxCapture({
      dataDir,
      projectId: GLOBAL_LOOM_ID,
      now: at(delta),
      input: { text: "进度 " + delta, domainScope: "work" },
    });
  const hints = new Map();
  const scan = async (delta: number, known: ReadIndex = []) => {
    const pages: ReadPage[] = [];
    for await (const p of readCaptures(
      captureBinding("work"),
      dataDir,
      at(delta).toISOString(),
      new AbortController().signal,
      known,
      hints
    ))
      pages.push(p);
    assert.ok(pages.at(-1)!.complete);
    return { items: pages.flatMap((p) => p.items), reused: pages.flatMap((p) => p.unchanged ?? []) };
  };
  const first = await scan(30000);
  assert.deepEqual(
    first.items.map((i) => i.text),
    ["进度 0", "进度 30000"]
  );
  assert.deepEqual(
    first.items.map((i) => i.when),
    [noon, at(30000).toISOString()]
  );
  const known = first.items.map(({ object, version }) => ({ object, version, id: object }));
  assert.deepEqual((await scan(30000, known)).items, []);
  const later = await scan(30001, known);
  assert.deepEqual(
    later.items.map((i) => i.text),
    ["进度 30001"]
  );
  assert.equal(later.items[0].when, at(30001).toISOString());
  assert.deepEqual(
    later.reused,
    known.map((i) => i.id)
  );
});

test("T7 cutoff defers a minute-only original only while it straddles a window boundary", async (t) => {
  const dataDir = isolatedRoot(t);
  const directory = resolveQuickInboxDir(dataDir, GLOBAL_LOOM_ID);
  await mkdir(directory, { recursive: true });
  const start = new Date(2026, 11, 8, 9, 30).getTime();
  const day = "2026-12-08";
  await writeFile(join(directory, day + ".md"), "### 09:30 <!-- cap_0123456789ab -->\n\n早期记录\n");
  await saveQuickInboxCapture({
    dataDir,
    projectId: GLOBAL_LOOM_ID,
    now: new Date(start + 15000),
    input: { text: "当次记录", domainScope: "work" },
  });
  const scan = async (delta: number) => {
    const pages: ReadPage[] = [];
    for await (const p of readCaptures(
      captureBinding("work"),
      dataDir,
      new Date(start + delta).toISOString(),
      new AbortController().signal
    ))
      pages.push(p);
    return { texts: pages.flatMap((p) => p.items.map((i) => i.text)), gaps: pages.flatMap((p) => p.gaps) };
  };
  const earlier = await scan(30000);
  assert.deepEqual(earlier.texts, ["当次记录"]);
  assert.ok(earlier.gaps.length);
  assert.deepEqual(await scan(60000), { texts: ["早期记录", "当次记录"], gaps: [] });
  const ending = await scan(30 * 86400000 + 30000);
  assert.deepEqual(ending.texts, []);
  assert.ok(ending.gaps.length);
  assert.deepEqual(await scan(30 * 86400000 + 60000), { texts: [], gaps: [] });
});
test("T7 cutoff includes the first eligible instant after moving a daily capture from a western timezone", async (t) => {
  const dataDir = isolatedRoot(t);
  const directory = resolveQuickInboxDir(dataDir, GLOBAL_LOOM_ID);
  await mkdir(directory, { recursive: true });
  const day = "2026-11-07";
  const raw = [
    "### 21:59 · 工作 <!-- cap_000000000001 --> <!-- at=2026-11-07T21:59:59.999-10:00 -->",
    "",
    "窗外",
    "",
    "### 22:00 · 工作 <!-- cap_000000000002 --> <!-- at=2026-11-07T22:00:00.000-10:00 -->",
    "",
    "起点",
    "",
  ];
  await writeFile(join(directory, day + ".md"), raw.join("\n"));
  const records = [];
  for await (const p of readCaptures(
    captureBinding("work"),
    dataDir,
    "2026-12-08T08:00:00.000Z",
    new AbortController().signal
  )) {
    assert.deepEqual(p.gaps, []);
    records.push(...p.items);
  }
  assert.deepEqual(
    records.map((i) => i.text),
    ["起点"]
  );
  assert.equal(records[0].when, "2026-11-08T08:00:00.000Z");
});

test("T7 cutoff cannot turn a pasted capture heading of either format into a separate personal record", async (t) => {
  const dataDir = isolatedRoot(t);
  const lines = [
    "示例，仅作引用",
    "### 09:30 · 个人 <!-- cap_000000000001 -->",
    "旧记录",
    "### 09:31 · 个人 <!-- cap_000000000002 --> <!-- at=2026-12-08T09:31:00.001+08:00 -->",
    "新记录",
    "### 14:12 · 工作 <!-- cap_000000000003 --> <!-- at=破损示例",
  ];
  await saveQuickInboxCapture({
    dataDir,
    projectId: GLOBAL_LOOM_ID,
    now: new Date(noon),
    input: { text: lines.join("\n"), domainScope: "work" },
  });
  for (const domain of ["work", "personal"] as const) {
    const records = [];
    for await (const p of readCaptures(captureBinding(domain), dataDir, noon, new AbortController().signal)) {
      assert.deepEqual(p.gaps, []);
      records.push(...p.items);
    }
    assert.equal(records.length, domain === "work" ? 1 : 0);
    if (domain === "work") assert.match(records[0].text, /旧记录[\s\S]*新记录/);
  }
});

async function scanBoth(dataDir: string) {
  const result: ReadPage[] = [];
  const hints = new Map(),
    reads = new Map();
  for (const domain of ["work", "personal"] as const) {
    for await (const page of readCaptures(
      captureBinding(domain),
      dataDir,
      noon,
      new AbortController().signal,
      [],
      hints,
      reads
    ))
      result.push(page);
  }
  assert.equal(result.length, 2);
  return result;
}

test("T7 broken capture boundaries must not move personal content into work or sign an empty personal day", async (t) => {
  const root = isolatedRoot(t);
  const dir = resolveQuickInboxDir(root, GLOBAL_LOOM_ID);
  await mkdir(dir, { recursive: true });
  const valid = "### 09:10 · 工作 <!-- cap_aaaaaaaaaaaa -->\n\n可用的记录\n";
  const broken =
    "### 09:20 · 个人 <!-- cap_bbbbbbbbbbbb --> <!-- at=2026-12-07T09:20:00.000+08:00 --\n\n私人记录\n";
  for (const raw of [valid + broken, broken + valid]) {
    const path = join(dir, "2026-12-07.md");
    await writeFile(path, raw);
    for (const p of await scanBoth(root)) {
      assert.equal(p.complete, false);
      assert.deepEqual(p.items, []);
      assert.match(p.gaps.join(), /2026-12-07/);
      assert.doesNotMatch(JSON.stringify(p), /私人记录/);
    }
    assert.equal(await readFile(path, "utf8"), raw);
  }
});

test("T7 a failed merge cannot certify empty capture scopes, healthy records and repaired sources remain usable", async (t) => {
  const root = isolatedRoot(t);
  const dir = resolveQuickInboxDir(root, "workspace");
  const day = "2026-12-07";
  const raw =
    "### 09:30 · 工作 <!-- cap_111111111111 -->\n\n待整理的速记\n\n![图](assets/" +
    day +
    "/093000-000000-1.png)\n";
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, day + ".md"), raw);
  await assert.rejects(migrateQuickInbox(root), /图片/);
  for (const p of await scanBoth(root)) {
    assert.equal(p.complete, false);
    assert.match(p.gaps.join(), /整理|合并/);
    assert.deepEqual(p.items, []);
  }
  await saveQuickInboxCapture({
    dataDir: root,
    projectId: GLOBAL_LOOM_ID,
    now: new Date(noon),
    input: { text: "已在全局收集箱", domainScope: "personal" },
  });
  const [work, personal] = await scanBoth(root);
  assert.equal(work.complete || personal.complete, false);
  assert.deepEqual(
    personal.items.map((i) => i.text),
    ["已在全局收集箱"]
  );
  assert.equal(await readFile(join(dir, day + ".md"), "utf8"), raw);
  await mkdir(join(dir, "assets", day), { recursive: true });
  await writeFile(join(dir, "assets", day, "093000-000000-1.png"), "fixture");
  await migrateQuickInbox(root);
  const [recovered, other] = await scanBoth(root);
  assert.deepEqual(
    recovered.items.map((i) => i.text),
    ["待整理的速记"]
  );
  assert.match(recovered.gaps.join(), /附件/);
  assert.doesNotMatch(recovered.gaps.join(), /合并/);
  assert.equal(other.complete, true);
  assert.deepEqual(
    other.items.map((i) => i.text),
    ["已在全局收集箱"]
  );
});

test("T7 a damaged day cannot acquire a merge marker by dropping its broken entry", async (t) => {
  const root = isolatedRoot(t);
  const dir = resolveQuickInboxDir(root, "project");
  const day = "2026-12-07";
  await mkdir(dir, { recursive: true });
  const global = resolveQuickInboxDir(root, GLOBAL_LOOM_ID);
  await mkdir(global, { recursive: true });
  const local = "### 09:30 · 个人 <!-- cap_aaaaaaaaaaaa -->\n\n原有速记\n";
  await writeFile(join(global, day + ".md"), local);
  const raw = "### 10:01 · 工作 <!-- cap_bbbbbbbbbbbb --> <!-- at=损坏\n\n工作范围\n";
  await writeFile(join(dir, day + ".md"), raw);
  await assert.rejects(migrateQuickInbox(root), /分隔/);
  await assert.rejects(readFile(join(dir, ".merged-to-global-v1")), { code: "ENOENT" });
  assert.equal(await readFile(join(global, day + ".md"), "utf8"), local);
  const pages = await scanBoth(root);
  assert.deepEqual(
    pages[1].items.map((i) => i.text),
    ["原有速记"]
  );
  assert.ok(pages.every((p) => !p.complete && p.gaps.some((g) => g.includes("合并"))));
  await rename(join(dir, day + ".md"), join(dir, "2025-01-01.md"));
  assert.ok((await scanBoth(root)).every((p) => p.complete));
});
