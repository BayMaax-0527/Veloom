import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { utimes, writeFile } from "node:fs/promises";
import { hash, iso, key, type Services, type Original } from "../packages/context-loom/src/core/Contracts.js";
import { reviewOriginal } from "../apps/desktop/src/CoreLookback.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import {
  lookupLimit,
  projectLookbacks,
  type LookbackTarget,
} from "../packages/context-loom/src/core/Lookback.js";
import { clearMemory } from "../packages/context-loom/src/core/Memory.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { dayMs } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import { isolatedRoot, original, owner, samples, workspace, capture, noon } from "./fixtures/CoreSamples.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";

const at = "2026-10-08T04:00:00.000Z";
const oldTime = "2026-10-07T04:00:00.000Z";
const past = samples.approved.replace("四季度", "三季度") + "仅限内部。";
const question = "运营组 2026年四季度 人才盘点。陈澈，请核对上次批准的口径，本批尚未决定。";
async function pages<T>(stream: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const row of stream) result.push(row);
  return result;
}
const host = {} as Parameters<typeof reviewOriginal>[0];
const ok = async () => {};

async function sample(t: TestContext, howMany = 1) {
  const h = setUp(t, [workspace, capture], at);
  const entries = Array.from({ length: howMany }, (_, i) =>
    original(past.replace("运营组", "运营" + (i || "") + "组"), "历史" + i + ".md", { when: oldTime })
  );
  h.set(workspace, ...entries);
  const calls: LookbackTarget[] = [];
  const service: Services = {
    ...h.service,
    async lookback(b, target) {
      calls.push(target);
      return { origin: target.origin, quote: entries.find((e) => e.object === target.object)!.text };
    },
  };
  let prior = await h.run(service);
  for (let i = 0; howMany > 16 && prior.status === "partial" && i < 3; i++) prior = await h.run(service);
  assert.equal(prior.status, "completed", prior.issues.join());
  assert.equal(calls.length, 0);
  h.advance(Date.parse(noon) - Date.parse(at));
  h.set(
    workspace,
    ...entries.map((_, i) =>
      original(question.replace("运营组", "运营" + (i || "") + "组"), "当前" + i + ".md")
    )
  );
  const view = () => {
    const docs = h.docs.list();
    projectLookbacks(h.journal, docs);
    return docs.filter((d) => d.status === "current");
  };
  const stored = (kind = "") =>
    h.db.sql.prepare("SELECT value FROM meta WHERE id GLOB ?").all("lookback:v1:" + kind + "*");
  return { ...h, service, calls, view, stored, entries, sent: h.service.calls };
}

test("Prior approvals are addressed exactly once. Only a short confirmed quote reaches the reader", async (t) => {
  const s = await sample(t);
  assert.equal(s.stored("pin").length, 1);
  assert.ok(!JSON.stringify(s.stored("pin")).includes("15人"));
  const previous = s.sent.length;
  const order: string[] = [];
  const first = await s.run({
    ...s.service,
    async lookback(binding, target, at, signal) {
      assert.ok(
        s.docs.library().some((p) => p.status === "current" && p.evidence.some((e) => e.quote === question))
      );
      order.push("check");
      return s.service.lookback!(binding, target, at, signal);
    },
    async infer(request, signal) {
      if (request.stage === "S2" || request.stage === "S3") {
        const data = JSON.parse(request.input);
        if (data.facts) {
          order.push(request.stage);
          assert.deepEqual(data.historyCheck, { fact: 1, kind: "decision", status: "matched" });
          assert.ok(!request.input.includes(past));
        }
      }
      return s.service.infer(request, signal);
    },
  });
  assert.deepEqual(order, ["check", "S2", "S3"]);
  assert.equal(first.status, "completed", first.issues.join());
  assert.equal(s.calls.length, 1);
  const [target] = s.calls;
  assert.equal(target.object, s.entries[0].object);
  assert.equal(target.version, s.entries[0].version);
  assert.equal(target.digest, hash(past));
  assert.equal(JSON.stringify(target).includes("15人"), false);
  const [doc] = s.view();
  assert.equal(doc.lookback?.status, "matched");
  assert.equal(doc.lookback?.quote, past);
  assert.match(doc.lookback?.risk ?? "", /核对/);
  assert.equal(doc.lookback?.request, doc.evidence[0].id);
  assert.equal(doc.evidence.length, 1);
  assert.equal(listTasks(s.journal, [doc]).length, 0);
  assert.equal(briefProjection(s.journal, [doc], noon).brief.items.length, 0);
  assert.ok(!doc.body.includes("15人"));
  assert.ok(s.sent.slice(previous).every((req) => !req.input.includes("15人")));
  assert.ok(!JSON.stringify(makeSnapshot(s.db)).includes("lookback:v1:"));
  assert.equal(s.db.sql.prepare("SELECT count(*) n FROM originals WHERE id=?").get(target.origin)?.n, 0);
  assert.equal(s.journal.coverage().find((c) => c.source === workspace.source)?.received, 1);
  const repeat = await s.run(s.service);
  assert.equal(repeat.calls.length, 0);
  assert.equal(s.calls.length, 1);
  s.advance(8 * dayMs);
  await s.run(s.service);
  assert.equal(s.calls.length, 1);
  assert.equal(s.view()[0].lookback, undefined);
  assert.ok(!JSON.stringify(s.stored()).includes("15人"));
  s.db.tx(() => clearMemory(s.db));
  assert.equal(s.stored().length, 0);
});

test("Incomplete identity or an unrelated event cannot widen a lookup", async (t) => {
  const s = await sample(t);
  const focus = s.journal.start(fixtureModel, s.db.auth.revision, undefined, {
    trigger: "event",
    focus: [capture.source],
  });
  await new Pipeline(s.journal, focus, s.service, new AbortController().signal).execute();
  assert.equal(s.calls.length, 0);
  for (const text of [
    question.replace("运营组", "销售组"),
    question.replace("人才盘点", "人才招聘"),
    question.replace("请核对", "不必核对"),
    question.replace("上次", "所有"),
    question.replace("上次", "2025年第二季度"),
    question.replace("核对上次批准的口径", "留意本期动态"),
  ]) {
    s.set(workspace, original(text, "当前.md"));
    await s.run(s.service);
    assert.equal(s.calls.length, 0, text);
  }
  s.set(workspace, original(question, "当前.md", { actor: "同名同事" }));
  await s.run(s.service);
  assert.equal(s.calls.length, 0);
});

test("A changed historical result stays unverified, cannot renew automatically, and can be retried only once", async (t) => {
  const s = await sample(t);
  const fail: Services = {
    ...s.service,
    async lookback(_, target) {
      s.calls.push(target);
      return { origin: target.origin, quote: "改过的材料" };
    },
  };
  await s.run(fail);
  assert.equal(s.view()[0].lookback?.status, "unavailable");
  assert.equal(s.view()[0].lookback?.quote, undefined);
  await s.run(fail);
  assert.equal(s.calls.length, 1);
  s.advance(2 * dayMs);
  const focus = s.journal.start(fixtureModel, s.db.auth.revision, undefined, { trigger: "periodic" });
  await new Pipeline(s.journal, focus, fail, new AbortController().signal).execute();
  assert.equal(s.calls.length, 1);
  await s.run(fail);
  assert.equal(s.calls.length, 2);
  s.advance(2 * dayMs);
  await s.run(s.service);
  assert.equal(s.calls.length, 2);
  assert.equal(s.view()[0].lookback?.status, "unavailable");
  assert.ok(!JSON.stringify(s.stored()).includes("改过"));
});

test("No read after pause or loss of an account and no publication if permission changes in flight", async (t) => {
  const s = await sample(t);
  s.configure([workspace, capture], { ...owner, paused: [workspace.source] });
  await s.run(s.service);
  assert.equal(s.calls.length, 0);
  s.configure([workspace, capture]);
  const service: Services = {
    ...s.service,
    async lookback(_, target) {
      s.calls.push(target);
      s.configure([capture]);
      return { origin: target.origin, quote: past };
    },
  };
  const result = await s.run(service);
  assert.equal(result.status, "cancelled");
  assert.equal(s.calls.length, 1);
  assert.equal(s.stored().length, 0);
  assert.equal(s.view().length, 0);
  s.configure([workspace, capture]);
  await s.run(s.service);
  assert.equal(s.calls.length, 1);
});

test("A single run has a hard lookup budget. Remaining unique requests can resume without re-reading matched ones", async (t) => {
  const s = await sample(t, lookupLimit + 2);
  const result = await s.run(s.service);
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(s.calls.length, lookupLimit);
  assert.equal(s.view().filter((d) => d.lookback?.quote).length, lookupLimit);
  await s.run(s.service);
  assert.equal(s.calls.length, lookupLimit + 2);
  assert.equal(new Set(s.calls.map((c) => c.origin)).size, s.calls.length);
});

test("Two historical candidates are not a reason to search. A precise period selects only the requested item", async (t) => {
  const h = setUp(t, [workspace], at);
  const old = original(past, "三季度.md", { when: oldTime });
  h.set(workspace, old, original(past.replace("三季度", "二季度"), "二季度.md", { when: oldTime }));
  const calls: string[] = [];
  const service: Services = {
    ...h.service,
    async lookback(_, target) {
      calls.push(target.object);
      return { origin: target.origin, quote: past };
    },
  };
  await h.run(service);
  h.advance(Date.parse(noon) - Date.parse(at));
  h.set(workspace, original(question));
  await h.run(service);
  assert.equal(calls.length, 0);
  h.set(workspace, original(question.replace("上次", "2026年三季度")));
  await h.run(service);
  assert.deepEqual(calls, ["三季度.md"]);
});

function targetFor(b: typeof workspace, o: Original): LookbackTarget {
  return {
    source: b.source,
    object: o.object,
    version: o.version,
    stamp: o.stamp,
    when: o.when,
    start: 0,
    end: o.text.length,
    digest: hash(o.text),
    origin: key(b.source, b.fingerprint, o.object, o.version),
  };
}

test("An old workspace original is verified by its exact version, even with the original row already evicted", async (t) => {
  const project = { id: "project", name: "项目", path: isolatedRoot(t) };
  const b = await projectBinding(project);
  const path = join(project.path, "原件.md");
  await writeFile(path, past);
  await utimes(path, new Date(oldTime), new Date(oldTime));
  const signal = new AbortController().signal;
  const [page] = await pages(readProject(b, project, at, signal));
  const target = targetFor(b, page.items[0]);
  const access = {
    options: { projects: [project] },
    excludedRoot: "",
    auth: { bindings: [b], selection: { ...owner, projectIds: [project.id] }, revision: 1, engine: "test" },
  };
  const run = (input = target) => reviewOriginal(host, access, b, input, noon, signal, ok);
  assert.deepEqual(await run(), { origin: target.origin, quote: past });
  assert.equal(await run({ ...target, digest: hash("别的内容") }), null);
  await assert.rejects(run({ ...target, object: "../原件.md" }));
  await assert.rejects(run({ ...target, when: iso(Date.parse(noon) - dayMs) }));
  await writeFile(path, past + "修改");
  await assert.rejects(run());
});

test("IMAP checks one UID with EXAMINE and PEEK, without a range query or fallback", async (t) => {
  const mail = await mailboxServer();
  t.after(mail.close);
  const b = mailBinding(mail.account, "mail");
  mail.inbox.push({ id: "decision", body: past, title: "上期", when: oldTime });
  const signal = new AbortController().signal;
  const [page] = await pages(readMailbox(mail.account, b, at, signal));
  const target = targetFor(b, page.items[0]);
  const rt = {
    configStore: { listMailAccountsWithSecrets: async () => [mail.account] },
  } as unknown as typeof host;
  const access = {
    options: { projects: [] },
    excludedRoot: "",
    auth: { bindings: [b], selection: { ...owner, mailIds: [mail.account.id] }, revision: 1, engine: "test" },
  };
  const run = () => reviewOriginal(rt, access, b, target, noon, signal, ok);
  const n = mail.commands.length;
  assert.deepEqual(await run(), { origin: target.origin, quote: past });
  const commands = mail.commands.slice(n);
  assert.equal(commands.filter((s) => s.includes("FETCH")).length, 1);
  assert.match(commands.join(" "), /EXAMINE.*UID FETCH 1 \(UID BODY\.PEEK\[\]\)/);
  assert.ok(!commands.some((s) => s.includes("SEARCH")));
  mail.wrongUid.add(1);
  await assert.rejects(run());
  mail.wrongUid.clear();
  mail.bumpValidity();
  const before = mail.commands.length;
  await assert.rejects(run());
  assert.ok(!mail.commands.slice(before).some((s) => s.includes("FETCH")));
});

test("unrelated source changes and views do not force a second historical read; newer answers supersede it", async (t) => {
  const s = await sample(t);
  await s.run(s.service);
  assert.equal(s.calls.length, 1);
  assert.equal(s.view()[0].lookback?.status, "matched");
  s.configure([workspace]);
  assert.equal(s.view()[0].lookback?.status, "matched");
  await s.run(s.service);
  assert.equal(s.calls.length, 1);
  s.set(
    workspace,
    ...s.sources.get(workspace.source)!,
    original(samples.approved, "本期决定.md", { when: noon })
  );
  await s.run(s.service);
  assert.equal(s.view()[0].lookback, undefined);
  assert.equal(s.calls.length, 1);
  assert.ok(!JSON.stringify(s.stored("result")).includes("仅限内部"));
});

test("after quote eviction an unchanged request does not start another round of historical reads", async (t) => {
  const s = await sample(t, 33);
  for (let round = 0; round < 15; round++) {
    const result = await s.run(s.service);
    if (round > 3) assert.equal(result.status, "completed", result.issues.join());
    assert.ok(s.stored("result").length <= 32);
  }
  assert.equal(new Set(s.calls.map((t) => t.origin)).size, 33);
  assert.equal(s.calls.length, 33);
  assert.equal(s.stored("result").length, 32);
  assert.ok(!JSON.stringify(s.stored("pin")).includes("15人"));
});
