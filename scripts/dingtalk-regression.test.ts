import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { VeloomDatabase } from "../apps/desktop/src/database.js";
import { TaskScheduler } from "../apps/desktop/src/scheduler.js";
import type { ScheduledTaskRunRecord } from "../packages/shared/src/types.js";
import { collectDingtalk, createDwsReader, type DwsRead } from "../apps/desktop/src/dingtalk.js";
import { clearDingtalkDigest, digestDingtalkWindow } from "../apps/desktop/src/dingtalk-digest.js";

const source = { profile: "corp:user", groupId: "cid-test" };
const window = { from: "2026-12-01T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z" };
const account = { authenticated: true, corp_id: "corp", user_id: "user", token_valid: true };

async function stateDirectory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "veloom-dingtalk-digest-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("DWS collects numbered and cursor pages, scopes each source and deduplicates stable IDs", async () => {
  const commands: string[][] = [];
  const read: DwsRead = async (args) => {
    commands.push(args);
    switch (args[0] + " " + args[1]) {
      case "auth status": return account;
      case "todo +get-my-tasks":
        return args.includes("2")
          ? { page: 2, hasMore: false, todos: [{ taskId: "t1" }, { taskId: "t2" }] }
          : { page: 1, hasMore: true, todos: [{ taskId: "t1" }] };
      case "minutes +search":
        if (args.includes("shared")) return { complete: true, minutes: [{ taskUuid: "m2" }, { taskUuid: "m3" }] };
        assert.ok(args.includes("mine"));
        return args.includes("--cursor")
          ? { complete: true, minutes: [{ taskUuid: "m1" }, { taskUuid: "m2" }] }
          : { complete: false, nextPageToken: "minute-token", minutes: [{ taskUuid: "m1" }] };
      case "minutes get": return { fullSummary: "decision" };
      case "chat +chat-messages":
        return args.includes("--page-token")
          ? { complete: true, messages: [{ messageId: "g2" }] }
          : { complete: false, hasMore: true, nextPageToken: "chat-token", messages: [{ messageId: "g1" }] };
      default: throw new Error("unexpected fixture command");
    }
  };
  const evidence = await collectDingtalk(read, source, window);
  assert.deepEqual(evidence.pendingTodos.map(row => row.id), ["t1", "t2"]);
  assert.deepEqual(evidence.minuteSummaries.map(row => row.id), ["m1", "m2", "m3"]);
  assert.deepEqual(evidence.groupMessages?.map(row => row.id), ["g1", "g2"]);
  assert.equal(commands.filter(args => args[1] === "get").length, 3);
  assert.ok(commands.every(args => args[args.indexOf("--profile") + 1] === source.profile));
  assert.ok(commands.filter(args => args[1] === "+search" || args[0] === "chat")
    .every(args => args.includes(window.from) && args.includes(window.until)));
  assert.ok(commands.filter(args => args[0] === "chat").every(args => args.includes(source.groupId)));
  assert.ok(commands.filter(args => args[0] === "todo").every(args => !args.includes("--start")));

  await assert.rejects(collectDingtalk(async args => args[0] === "minutes"
    ? { complete: false, nextPageToken: "same", minutes: [] } : read(args), source, window), /分页游标重复/);
  await assert.rejects(collectDingtalk(async args => args[0] === "chat"
    ? { complete: false, messages: [], failures: ["page"], nextPageToken: "unused" } : read(args),
  source, window), /返回不完整/);
});

test("CLI reader carries opaque pagination tokens from the public DWS response envelope", async (t) => {
  const path = join(await stateDirectory(t), "fake-dws");
  const envelope = {
    outcome: "success", data: { complete: false, minutes: [] },
    meta: { pagination: { endpoint_exhausted: false, next_token: "opaque" } },
  };
  await writeFile(path, `#!/bin/sh\nprintf '%s' '${JSON.stringify(envelope)}'\n`, { mode: 0o700 });
  assert.deepEqual(await createDwsReader(path)(["minutes", "+search"]), { ...envelope.data, nextPageToken: "opaque" });
});

test("a failed meeting lookup resumes from completed materialized records and checks current source access", async (t) => {
  const stateDir = await stateDirectory(t);
  const calls: string[] = [];
  let interrupt = true;
  let authorized = true;
  let denyGroup = false;
  let snapshot = "first";
  const read: DwsRead = async (args) => {
    switch (args[0] + " " + args[1]) {
      case "auth status": return authorized ? account : { ...account, authenticated: false };
      case "todo +get-my-tasks": return { complete: true, todos: [{ taskId: "t", subject: snapshot }] };
      case "minutes +search": return { complete: true, minutes: [{ taskUuid: "m1" }, { taskUuid: "m2" }] };
      case "chat +chat-messages":
        if (denyGroup) throw new Error("group access revoked");
        return { complete: true, messages: [] };
      case "minutes get": {
        const id = args[args.indexOf("--id") + 1];
        calls.push(id);
        if (id === "m2" && interrupt) throw new Error("meeting interrupted");
        return { fullSummary: id };
      }
      default: throw new Error("unexpected fixture command");
    }
  };
  const inputs: string[] = [];
  const options = { stateDir, taskId: "one", binding: "loom/model", read, source, window,
    signal: new AbortController().signal,
    summarize: async (payload: string) => { inputs.push(payload); return "approved result"; },
  };
  await assert.rejects(digestDingtalkWindow(options), /meeting interrupted/);
  assert.deepEqual(inputs, []);
  interrupt = false;
  authorized = false;
  await assert.rejects(digestDingtalkWindow(options), /账号/);
  authorized = true;
  denyGroup = true;
  await assert.rejects(digestDingtalkWindow(options), /group access revoked/);
  assert.deepEqual(inputs, []);
  denyGroup = false;
  snapshot = "updated";
  assert.equal(await digestDingtalkWindow(options), "approved result");
  assert.equal(JSON.parse(inputs[0]).pendingTodos[0].title, "first");
  assert.deepEqual(calls, ["m1", "m2", "m2"]);
  assert.equal(await digestDingtalkWindow(options), "approved result");
  assert.equal(inputs.length, 1);
  await digestDingtalkWindow({ ...options, binding: "another loom" });
  assert.equal(JSON.parse(inputs[1]).pendingTodos[0].title, "updated");
  await clearDingtalkDigest(stateDir, "one");
  assert.deepEqual(await readdir(stateDir), []);
});

test("oversized snapshots and single records fit each batch and resume past an interrupted model turn", async (t) => {
  const stateDir = await stateDirectory(t);
  const original = ('会议结论😀"\\\n').repeat(38_000);
  const todoIds = Array.from({ length: 60 }, (_, i) => String(i));
  const read: DwsRead = async (args) => {
    switch (args[0] + " " + args[1]) {
      case "auth status": return account;
      case "todo +get-my-tasks":
        return { complete: true, todos: todoIds.map(taskId => ({ taskId, description: "x".repeat(3_000) })) };
      case "minutes +search": return { complete: true, minutes: [{ taskUuid: "big-minute", title: "Meeting" }] };
      case "minutes get": return { fullSummary: original };
      default: throw new Error("unapproved source in fixture");
    }
  };
  const submissions: string[] = [];
  const complete: string[] = [];
  const stopped = new AbortController();
  const options = {
    stateDir, taskId: "many", binding: "binding", read, source: { ...source, groupId: null }, window, signal: stopped.signal,
    summarize: async (payload: string) => {
      submissions.push(payload);
      if (submissions.length === 2) {
        stopped.abort(new Error("scheduler deadline"));
        stopped.signal.throwIfAborted();
      }
      complete.push(payload);
      return "digest-" + complete.length;
    },
  };
  await assert.rejects(digestDingtalkWindow(options), /scheduler deadline/);
  assert.equal(complete.length, 1);
  const note = await digestDingtalkWindow({ ...options, signal: new AbortController().signal });
  assert.equal(submissions[1], submissions[2]);
  assert.equal(submissions.filter(payload => payload === complete[0]).length, 1);
  assert.ok(complete.length > 3 && complete.every(payload => payload.length <= 120_000));
  assert.deepEqual(note.match(/digest-\d+/g), complete.map((_payload, i) => "digest-" + (i + 1)));
  const batches = complete.map(payload => JSON.parse(payload));
  assert.ok(batches.every(batch => batch.groupMessages === null && batch.window.until === window.until));
  assert.deepEqual(batches.flatMap(batch => batch.pendingTodos.map((row: { id: string }) => row.id)), todoIds);
  const pieces: Array<{ id: string; offset: number; jsonFragment: string }> = batches.flatMap(batch => batch.minuteSummaries);
  let restored = "";
  for (const part of pieces) {
    assert.equal(part.id, "big-minute");
    assert.equal(part.offset, restored.length);
    restored += part.jsonFragment;
  }
  assert.equal(JSON.parse(restored).summary, original);
});

test("the scheduler advances a large window only after the final note is saved", async (t) => {
  const stateDir = await stateDirectory(t);
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("review", stateDir);
  const dingtalk = { ...source, groupId: null };
  const task = db.upsertScheduledTask({
    name: "digest", projectId: project.id, cron: "0 9 * * *", enabled: true,
    providerId: "api:fixture", prompt: "summarize", dingtalk,
  }, { id: "loom", dir: stateDir });
  const read: DwsRead = async (args) => {
    if (args[0] === "auth") return account;
    if (args[0] === "minutes") return { complete: true, minutes: [] };
    if (args[0] === "todo") {
      return { complete: true, todos: [1, 2, 3].map(id => ({ taskId: id, subject: "x".repeat(65_000) })) };
    }
    throw new Error("unexpected fixture command");
  };
  const captured = new Set<string>();
  let modelCalls = 0;
  let saveFails = true;
  let finished: (run: ScheduledTaskRunRecord) => void;
  const scheduler = new TaskScheduler({
    db, onRunUpdated: (_id, run) => { if (run.status !== "running") finished(run); },
    execute: async (context) => {
      assert.ok(context.window);
      captured.add(JSON.stringify(context.window));
      const result = await digestDingtalkWindow({
        stateDir: join(stateDir, "checkpoints"), taskId: task.id, source: dingtalk,
        window: context.window, binding: "loom/model", signal: context.signal, read,
        summarize: async payload => {
          if (++modelCalls === 2) throw new Error("model timeout");
          return "decision-" + JSON.parse(payload).pendingTodos[0].id;
        },
      });
      if (saveFails) throw new Error("note write failed");
      await writeFile(join(stateDir, "note.md"), result, { flag: "wx" });
    },
  });
  const start = Date.parse(task.scheduleSince);
  const runAt = async (offset: number) => {
    const completed = new Promise<ScheduledTaskRunRecord>(resolve => { finished = resolve; });
    assert.ok(scheduler.runTask(task.id, null, new Date(start + offset)).ok);
    const run = await completed;
    await nextTurn();
    return run;
  };
  assert.equal((await runAt(60_000)).error, "model timeout");
  const pendingUntil = db.getScheduledTask(task.id)!.collectionPendingUntil;
  assert.ok(pendingUntil);
  assert.equal(db.getScheduledTask(task.id)!.collectionCursor, task.collectionCursor);
  assert.equal((await runAt(600_000)).error, "note write failed");
  assert.equal(db.getScheduledTask(task.id)!.collectionCursor, task.collectionCursor);
  const priorCalls = modelCalls;
  saveFails = false;
  assert.equal((await runAt(1_200_000)).status, "succeeded");
  assert.equal(modelCalls, priorCalls);
  assert.equal(captured.size, 1);
  assert.equal(db.getScheduledTask(task.id)!.collectionCursor, pendingUntil);
  assert.equal(db.getScheduledTask(task.id)!.collectionPendingUntil, null);
  const note = await readFile(join(stateDir, "note.md"), "utf8");
  assert.deepEqual(note.match(/decision-\d+/g), ["decision-1", "decision-2", "decision-3"]);
});
