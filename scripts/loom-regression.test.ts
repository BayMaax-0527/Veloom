import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ensureLoomInitialized, readLoomFile, readLoomOverview, updateLoomNoteMetadata,
  upsertLoomNote, writeLoomFile,
} from "../packages/context-loom/src/loom.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-loom-regression-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await ensureLoomInitialized(dir);
  return dir;
}

test("distillation appends facts and retains metadata, exclusive creation and revision-bound replacements", async (t) => {
  const dir = await fixture(t);
  const first = await upsertLoomNote(dir, {
    title: "Roadmap", content: "Decision A\n\nDecision B", summary: "Agreements", tags: ["decided"],
  });
  const before = await readLoomFile(dir, first.relativePath);
  const added = { title: "Roadmap", slug: first.slug, content: "Decision C" };
  await upsertLoomNote(dir, added);
  await upsertLoomNote(dir, added);
  const snapshot = await readLoomFile(dir, first.relativePath);
  assert.match(snapshot.content, /Decision A[\s\S]*Decision B[\s\S]*Decision C/);
  assert.equal(snapshot.content.split("Decision C").length, 2);
  assert.deepEqual((await readLoomOverview(dir)).notes.find((note) => note.slug === first.slug)?.tags, ["decided"]);
  assert.match(await readFile(join(dir, "INDEX.md"), "utf8"), /Agreements/);

  await assert.rejects(upsertLoomNote(dir, { ...added, mode: "create" }), /同名专题/);
  await assert.rejects(upsertLoomNote(dir, { ...added, mode: "replace" }), /版本/);
  await assert.rejects(upsertLoomNote(dir, { ...added, mode: "replace", expectedRevision: before.revision }), /变更/);
  await assert.rejects(writeLoomFile(dir, first.relativePath, "stale", before.revision), /变更/);
  assert.equal((await readLoomFile(dir, first.relativePath)).revision, snapshot.revision);
  await upsertLoomNote(dir, { ...added, mode: "replace", expectedRevision: snapshot.revision, content: "Reviewed correction" });
  const replaced = await readLoomFile(dir, first.relativePath);
  assert.match(replaced.content, /Reviewed correction/);
  assert.doesNotMatch(replaced.content, /Decision A/);
  assert.match(replaced.content, /Agreements/);
});

test("metadata writes preserve concurrent body edits and unknown frontmatter, and only conflict on edited fields", async (t) => {
  const dir = await fixture(t);
  const path = join(dir, "notes", "beta.md");
  const header = "---\r\ntitle: Beta\r\ntags: [old]\r\nsummary: Summary\r\nsourceId: evidence-42\r\n---\r\n";
  const body = "\r\n# Beta\r\n\r\nBackground supplied a new decision.  \r\n";
  await writeFile(path, header + "old body");
  const { title, tags, summary } = (await readLoomOverview(dir)).notes.find((note) => note.slug === "beta")!;
  const base = { title, tags, summary };
  await writeFile(path, header + body);
  const updated = await updateLoomNoteMetadata(dir, { slug: "beta", base, changes: { tags: ["changed"] } });
  assert.equal(updated.content.split("---\r\n").at(-1), body);
  assert.match(updated.content, /sourceId: evidence-42\r\n/);
  assert.equal(updated.content, await readFile(path, "utf8"));
  await updateLoomNoteMetadata(dir, { slug: "beta", base, changes: { summary: "New summary" } });
  await assert.rejects(updateLoomNoteMetadata(dir, { slug: "beta", base, changes: { tags: ["in conflict"] } }), /元信息已变更/);
  const note = (await readLoomOverview(dir)).notes.find((item) => item.slug === "beta");
  assert.deepEqual(note?.tags, ["changed"]);
  assert.equal(note?.summary, "New summary");
  assert.match(await readFile(join(dir, "INDEX.md"), "utf8"), /New summary/);
});

test("concurrent ACP and desktop writers preserve both topic updates and the generated index", async (t) => {
  const dir = await fixture(t);
  const client = new Client({ name: "loom-regression", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "packages/workspace-mcp/src/server.ts"],
    env: { VELOOM_LOOM_DIR: dir, VELOOM_LOOM_WRITES: "1" },
  }));
  t.after(() => client.close());
  const tool = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const text = (result: Awaited<ReturnType<typeof tool>>) => (result.content as Array<{ text: string }>)[0].text;
  const initial = await upsertLoomNote(dir, { title: "Daily", content: "Initial", tags: ["group"] });
  const snapshot = JSON.parse(text(await tool("veloom_loom_read_note", { relativePath: initial.relativePath })));
  assert.equal(snapshot.revision, (await readLoomFile(dir, initial.relativePath)).revision);
  const [added] = await Promise.all([
    tool("veloom_loom_upsert_note", { title: "Daily", content: "MCP decision" }),
    upsertLoomNote(dir, { title: "Daily", content: "Desktop decision" }),
    upsertLoomNote(dir, { title: "Other", content: "Another topic" }),
  ]);
  assert.notEqual(added.isError, true);
  const after = (await readLoomFile(dir, initial.relativePath)).content;
  for (const fact of ["Initial", "Desktop decision", "MCP decision"]) assert.ok(after.includes(fact));
  const index = await readFile(join(dir, "INDEX.md"), "utf8");
  assert.match(index, /notes\/daily\.md/);
  assert.match(index, /notes\/other\.md/);
  const stale = await tool("veloom_loom_upsert_note", { title: "Daily", mode: "replace", expectedRevision: snapshot.revision, content: "stale" });
  assert.equal(stale.isError, true);
  const summary = JSON.parse(text(await tool("veloom_loom_read_summary", {})));
  const change = { content: "New summary", expectedRevision: summary.summaryRevision };
  assert.notEqual((await tool("veloom_loom_update_summary", change)).isError, true);
  assert.equal((await tool("veloom_loom_update_summary", { ...change, content: "older" })).isError, true);
});

test("existing large Markdown with an external filename keeps its identity and formatting", async (t) => {
  const dir = await fixture(t);
  const slug = "External Note";
  const path = join(dir, "notes", slug + ".md");
  const body = "x".repeat(8 * 1024 * 1024) + "\n\nA hard break  \n";
  await writeFile(path, "---\ntitle: External Note\ntags: [old]\nsummary: External\n---\n\n" + body);
  const before = await readLoomFile(dir, "notes/" + slug + ".md");
  const note = await upsertLoomNote(dir, { title: slug, slug, content: "New fact", expectedRevision: before.revision });
  assert.equal(note.path, path);
  const saved = await updateLoomNoteMetadata(dir, {
    slug, base: { title: slug, tags: ["old"], summary: "External" }, changes: { tags: ["a,b", "quoted: tag"] },
  });
  assert.ok(saved.content.includes(body + "\nNew fact"));
  assert.deepEqual((await readLoomOverview(dir)).notes.find((item) => item.slug === slug)?.tags, ["a,b", "quoted: tag"]);
});
