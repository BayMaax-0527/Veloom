import { hash, type Services } from "@veloom/context-loom/core/Contracts";
import { CoreDatabase } from "@veloom/context-loom/core/Database";
import { Documents } from "@veloom/context-loom/core/Documents";
import { Journal, windowStart } from "@veloom/context-loom/core/Journal";
import { Pipeline } from "@veloom/context-loom/core/Pipeline";
import { listTasks } from "@veloom/context-loom/core/Tasks";
import { page } from "../fixtures/CoreSamples.js";
import { bindings, manager, type Observation } from "./LiteAcceptanceData.js";
import { runAcceptance } from "./LiteAcceptanceLive.js";

runAcceptance("baseline", async ({ dir, provider, model, batches, log, infer }) => {
  const db = new CoreDatabase(dir);
  const observations: Observation[] = [];
  let now = Date.parse(batches[0].at);
  const journal = new Journal(db, () => now);
  const docs = new Documents(journal);
  try {
    journal.configure({ revision: 0, selection: manager, engine: hash(provider, model), bindings }, 0);
    for (const [index, batch] of batches.entries()) {
      now = Date.parse(batch.at);
      observations.push(...batch.input);
      log("batch", { index, now: batch.at, input: batch.input, gap: batch.gap });
      const services: Services = {
        async *read(binding, { until, known, signal }) {
          signal.throwIfAborted();
          const unchanged: string[] = [];
          const items = observations
            .filter((e) => e.source === binding.source)
            .map((e) => e.original)
            .filter((o) => o.when >= windowStart(until) && o.when <= until)
            .filter((o) => {
              const seen = known.find((k) => o.object === k.object && o.version === k.version);
              if (seen) unchanged.push(seen.id);
              return !seen;
            });
          const gaps = binding.category === "cli" && batch.gap ? [batch.gap] : [];
          yield page(binding, items, until, { unchanged, gaps, complete: !gaps.length });
        },
        infer,
        async check(signal) {
          signal.throwIfAborted();
        },
        progress() {},
      };
      const grant = journal.start(model, db.auth.revision, batch.at, { provider, maxConcurrency: 1 });
      const result = await new Pipeline(journal, grant, services, new AbortController().signal).execute();
      const states = docs.list();
      log("snapshot", {
        index,
        status: result.status,
        issues: result.issues,
        requests: result.calls.map(({ stage, attempt, reported, error }) => ({
          stage,
          attempt,
          reported,
          error,
        })),
        coverage: journal
          .coverage()
          .map(({ category, received, processed, gaps }) => ({ category, received, processed, gaps })),
        tasks: listTasks(journal, states).map((t) => ({ title: t.title })),
        contexts: states.map(({ title, status, conclusion, insights, proposals }) => ({
          title,
          status,
          conclusion,
          insights,
          proposals: proposals.map(({ kind, title, state, body }) => ({ kind, title, state, body })),
        })),
        library: docs
          .library()
          .map(({ title, status, body, observations }) => ({ title, status, body, observations })),
      });
    }
  } finally {
    db.close();
  }
});
