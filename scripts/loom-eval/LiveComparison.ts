import assert from "node:assert/strict";
import { hash, type Services } from "../../packages/context-loom/src/core/Contracts.js";
import type { CoreDatabase } from "../../packages/context-loom/src/core/Database.js";
import { Documents } from "../../packages/context-loom/src/core/Documents.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../../packages/context-loom/src/core/Pipeline.js";
import { listTasks } from "../../packages/context-loom/src/core/Tasks.js";
import { fixtureModel, offline } from "../fixtures/CoreReplay.js";
import { owner, workspace } from "../fixtures/CoreSamples.js";
import { reviewSeries, reviewStart } from "../fixtures/LibraryReviewSample.js";

/** A hybrid test. Only S2 comparisons receive live inference. All other
 * stages have deterministic offline responses. No real connector is present. */
export async function liveComparison(
  db: CoreDatabase,
  provider: string,
  model: string,
  infer: Services["infer"],
  log: (entry: Record<string, unknown>) => void
) {
  let at = Date.parse(reviewStart);
  const journal = new Journal(db, () => at);
  const docs = new Documents(journal);
  const service = offline(new Map());
  journal.configure(
    { revision: 0, selection: owner, engine: hash(fixtureModel, provider, model), bindings: [workspace] },
    0
  );
  const h = {
    service,
    advance: (ms: number) => {
      at += ms;
    },
    async run(services: Services = service, signal = new AbortController().signal) {
      const grant = journal.start(fixtureModel, db.auth.revision);
      return new Pipeline(journal, grant, services, signal).execute();
    },
  };
  let calls = 0;
  const sample = reviewSeries(h, async (request, signal) => {
    assert.equal(request.stage, "S2");
    const { segments } = JSON.parse(request.input).comparison;
    assert.ok([4, 5].includes(segments.length) && request.input.length < 2200);
    assert.doesNotMatch(request.input, /AP-|\.md|example\.test|https?:|\/Users|工作区|原件定位/);
    assert.ok(++calls <= 4);
    log({ stage: "S2", scope: "仅跨篇核对", provider, model, segments });
    const reply = await infer(request, signal);
    assert.equal(reply.reported, model);
    assert.ok(!reply.rejected);
    return reply.text;
  });
  let ok = true,
    id = "",
    prior = 0;
  for (const step of ["base", "base", "funded", "filled"] as const) {
    const run = await sample.next(step);
    const library = docs.library();
    const notices = library.flatMap((d) => d.observations ?? []);
    const tasks = listTasks(journal, docs.list());
    const note = notices[0];
    const expected = step === "base" ? "risk" : step === "funded" ? "reduced" : undefined;
    const repeat = step === "base" && prior > 0;
    const accepted =
      run.status === "completed" &&
      tasks.length === 0 &&
      (!expected
        ? !notices.length
        : note?.status === expected &&
          note.refs.length === 4 &&
          note.refs[0].refs.length === 80 &&
          note.counter.length === (step === "base" ? 0 : 1) &&
          notices.length === (step === "base" ? 4 : 5) &&
          notices.every((n) => n.id === note.id) &&
          (!id || id === note.id)) &&
      (repeat || !expected ? prior === calls : prior < calls);
    const errors = run.calls
      .filter((c) => !!c.error)
      .map(
        (c) =>
          c.error?.match(/跨篇核对[^。，]{0,20}|需说明所列目标和实际约束|缓解判断必须说明反证/)?.[0] ||
          "响应未通过"
      );
    log({
      round: repeat ? "repeat" : step,
      status: run.status,
      calls: calls - prior,
      errors,
      accepted,
      tasks: tasks.length,
      observation: note?.note,
      limit: note?.limit,
      refs: note?.refs.length,
      counter: note?.counter.length,
    });
    if (!id && note) id = note.id;
    ok = ok && accepted;
    prior = calls;
  }
  ok = ok && sample.runs.every((r) => r.status === "completed");
  log({ scenario: "comparison", accepted: ok, calls, offline: "S1 及日常归纳、一般判断使用本机模拟" });
  return ok;
}
