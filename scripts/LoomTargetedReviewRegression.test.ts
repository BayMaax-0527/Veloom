import assert from "node:assert/strict";
import test from "node:test";
import { captureBinding } from "../apps/desktop/src/CoreCaptures.js";
import { hash, key, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { projectLookbacks } from "../packages/context-loom/src/core/Lookback.js";
import { currentText } from "../packages/context-loom/src/core/HistoricalCitation.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, original, owner, samples, workspace } from "./fixtures/CoreSamples.js";

const earlier = samples.approved.replace("四季度", "三季度") + "本次作为例外办理。";
const question = "运营组 2026年四季度 人才盘点。陈澈，上期批准的例外条款是否仍适用，本期尚未决定。";
const day = (age: number) => new Date(Date.parse(noon) - age * dayMs).toISOString();

test("Only a verified non-sensitive historical reference may inform the current reasoning, never an approval", async (t) => {
  const h = setUp(t, [workspace], day(62));
  h.set(workspace, original(earlier, "例外.md", { when: day(63) }));
  let calls = 0,
    reasoning = 0;
  const service: Services = {
    ...h.service,
    async lookback(b, target) {
      calls++;
      assert.equal(b.source, workspace.source);
      assert.equal(target.object, "例外.md");
      return { origin: target.origin, quote: earlier };
    },
    async infer(request, signal) {
      const input = JSON.parse(request.input);
      const answer = await h.service.infer(request, signal);
      if (input.historyCheck) {
        reasoning++;
        const { reference: r } = input.historyCheck;
        assert.equal(r.period, "2026年三季度");
        assert.equal(r.when, day(63));
        assert.equal(r.quote, earlier);
        assert.equal(input.facts.length, 1);
        assert.ok(!JSON.stringify(input.facts).includes("15人"));
        if (request.stage === "S2") {
          const data = JSON.parse(answer.text);
          data.summary = r.citation + "。本期尚未核实是否适用。";
          answer.text = JSON.stringify(data);
        }
      }
      return answer;
    },
  };
  assert.equal((await h.run(service)).status, "completed");
  h.advance(dayMs * 62);
  h.set(workspace, original(question, "本期.md"));
  const result = await h.run(service);
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(calls, 1);
  assert.equal(reasoning, 2);
  const current = h.docs.list().find((doc) => doc.status === "current")!;
  assert.ok(current.body.includes("历史记录（2026年三季度）"));
  assert.equal(current.evidence.length, 1);
  assert.equal(current.proposals.length, 0);
  const ctx = { historyCheck: { fact: 1, status: "matched", kind: "decision" } } as Parameters<
    typeof currentText
  >[0];
  assert.throws(() => currentText(ctx, "本期已获批准。", []), /历史原件/);
  assert.throws(() => currentText(ctx, "上期批复适用于本期。", []), /历史原件/);
  assert.doesNotThrow(() => currentText(ctx, "上期批复不能证明本期已获批准。", []));
  assert.equal((await h.run(service)).calls.length, 0);
  assert.equal(calls, 1);
});

test("An owner can identify one workspace and period without leaking its answer into a different scope", async (t) => {
  const capture = captureBinding("work");
  const h = setUp(t, [workspace, capture], day(62));
  h.configure([workspace, capture], { ...owner, captures: true, projectIds: ["one"] });
  h.set(workspace, original(earlier, "旧口径.md", { when: day(63) }));
  assert.equal((await h.run()).status, "completed");
  h.advance(62 * dayMs);
  h.set(workspace);
  let calls = 0;
  const service: Services = {
    ...h.service,
    async lookback(b, target) {
      calls++;
      assert.equal(b.source, workspace.source);
      return { origin: target.origin, quote: earlier };
    },
  };
  const object = "cap_0123456789ab";
  const when = day(1);
  const source = capture.source;
  const row = (text: string, actor = "本人记录") =>
    original(text, object, {
      when,
      actor,
      title: when.slice(0, 10) + " 速记",
      origin: key(source, object),
      locator: when.slice(0, 10) + "#" + object,
      version: hash(text, when),
    });
  const named = question.replace("上期", "项目资料中2026年三季度");
  for (const current of [row(question), row(named + "（摘录）", "收集附件")]) {
    h.set(capture, current);
    await h.run(service);
    assert.equal(calls, 0);
  }
  h.service.calls.length = 0;
  h.set(capture, row(named));
  const result = await h.run(service);
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(calls, 1);
  assert.ok(h.service.calls.every((c) => !c.input.includes(earlier)));
  const docs = h.docs.list();
  projectLookbacks(h.journal, docs);
  assert.ok(docs.some((d) => d.lookback?.quote === earlier));
  h.configure([capture], { ...owner, captures: true });
  const remaining = h.docs.list();
  projectLookbacks(h.journal, remaining);
  assert.ok(remaining.every((d) => !d.lookback?.quote));
});

test("A reopened current period deepens only its unique ten-day-old overview and keeps its actual date", async (t) => {
  const h = setUp(t, [workspace]);
  const prior = original(samples.meeting, "待决.md", { when: day(10) });
  const other = original(samples.meeting.replace("运营组", "销售组"), "其他.md", { when: day(11) });
  h.set(workspace, prior, other);
  assert.equal((await h.run()).status, "completed");
  assert.ok(
    h.service.calls
      .filter((c) => c.stage === "S1")
      .every((c) => JSON.parse(c.input).blocks.every((b: { depth: string }) => b.depth === "overview"))
  );
  const next = original("运营组 2026年四季度 人才盘点。恢复推进周三评审。", "新进展.md", { when: day(0) });
  h.service.calls.length = 0;
  h.set(workspace, prior, other, next);
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  const s1 = h.service.calls.filter((c) => c.stage === "S1").map((c) => JSON.parse(c.input).blocks);
  assert.equal(s1.length, 2);
  assert.equal(s1[1].length, 1);
  assert.equal(s1[1][0].content, samples.meeting);
  assert.equal(s1[1][0].depth, "full");
  assert.equal(s1[1][0].when, day(10));
  h.service.calls.length = 0;
  await h.run();
  assert.ok(!h.service.calls.some((c) => c.stage === "S1"));
});

test("A failed optional review cannot erase its earlier validated overview or repeat automatically", async (t) => {
  const h = setUp(t, [workspace]);
  const prior = original(samples.meeting, "待决.md", { when: day(10) });
  const next = original("运营组 2026年四季度 人才盘点。重新启动本期工作。", "新通知.md", { when: noon });
  h.set(workspace, prior);
  await h.run();
  const raw = () =>
    h.db.sql
      .prepare("SELECT b.result FROM blocks b JOIN originals o ON b.parent=o.id WHERE o.object=?")
      .get(prior.object)?.result;
  const before = raw();
  let attempts = 0;
  h.set(workspace, prior, next);
  const service: Services = {
    ...h.service,
    async infer(request, signal) {
      const response = await h.service.infer(request, signal);
      if (request.stage === "S1" && request.input.includes(prior.text)) {
        attempts++;
        response.text = "{}";
      }
      return response;
    },
  };
  const first = await h.run(service);
  assert.ok(first.issues.some((i) => i.includes("旧记录复核")));
  assert.equal(raw(), before);
  await h.run(service);
  assert.equal(attempts, 1);
  assert.equal(raw(), before);
});
