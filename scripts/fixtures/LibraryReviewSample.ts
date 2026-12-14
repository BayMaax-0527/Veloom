import type { Services, Request } from "../../packages/context-loom/src/core/Contracts.js";
import { dayMs, windowStart } from "../../packages/context-loom/src/core/Journal.js";
import { fixtureModel } from "./CoreReplay.js";
import { page } from "./CoreSamples.js";
import type { setUp } from "./CoreHarness.js";
import { extractSignal, signalFiles, signalTimes } from "./LibrarySignalsSample.js";

export const reviewStart = "2026-07-28T04:00:00.000Z";
type Stage = keyof typeof signalTimes;
type Session = Pick<ReturnType<typeof setUp>, "run" | "advance" | "service">;
export type Compare = (req: Request, signal: AbortSignal) => Promise<string>;
export const compare: Compare = async (req) => {
  const { segments } = JSON.parse(req.input).comparison;
  const reduced = segments.some((s: { counter: boolean }) => s.counter);
  return JSON.stringify({
    status: reduced ? "reduced" : "risk",
    refs: segments.map((s: { n: number }) => s.n),
    note: reduced
      ? "专项招聘预算获批可能缓解扩张压力，但审批延期风险仍在。"
      : "招聘审批反复延期，业务扩张目标可能承压。",
    limit: "尚不清楚核心岗位的实际到岗时间，不能确定影响幅度。",
  });
};

// Feed a rolling 30-day reader. Only the bounded comparison request may
// be delegated to an opt-in provider. All extraction and routine judgments
// use the offline reader, which never receives the expected totals.
export function reviewSeries(h: Session, answer: Compare = compare, files = signalFiles("filled")) {
  let previous = Date.parse(reviewStart);
  const inputs: Request[] = [];
  const runs: Awaited<ReturnType<Session["run"]>>[] = [];
  const services: Services = {
    ...h.service,
    async *read(binding, { until, signal, known }) {
      signal.throwIfAborted();
      const from = windowStart(until);
      const visible = files.filter((o) => o.when >= from && o.when <= until);
      const unchanged: string[] = [];
      const items = visible.filter((o) => {
        const prior = known.find((row) => row.object === o.object && row.version === o.version);
        if (prior) unchanged.push(prior.id);
        return !prior;
      });
      const gaps = gap && previous === Date.parse("2026-09-20T04:00:00.000Z") ? ["本月索引缺页"] : [];
      yield page(binding, items, until, { unchanged, gaps, complete: !gaps.length });
    },
    async infer(request, signal) {
      signal.throwIfAborted();
      if (request.stage === "S1") {
        const results = JSON.parse(request.input).blocks.map(extractSignal);
        return { text: JSON.stringify({ results }), reported: fixtureModel };
      }
      if (request.stage === "S2" && JSON.parse(request.input).comparison) {
        inputs.push(request);
        return { text: await answer(request, signal), reported: fixtureModel };
      }
      return h.service.infer(request, signal);
    },
  };
  let gap = false;
  async function next(stage: Stage = "base", incomplete = false) {
    gap = incomplete;
    const end = Date.parse(signalTimes[stage]);
    if (end < previous) throw Error("不能倒退验收时钟");
    do {
      const at = Math.min(end, previous + (!runs.length ? 0 : 27 * dayMs));
      h.advance(at - previous);
      previous = at;
      const run = await h.run(services);
      runs.push(run);
    } while (previous < end);
    return runs.at(-1)!;
  }
  return { next, inputs, runs };
}
