import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  hash,
  iso,
  type ModelResponse,
  type Request,
} from "../../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile } from "../../packages/shared/src/CoreTypes.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { isolatedRoot } from "../fixtures/CoreSamples.js";
import { labels } from "../fixtures/HistoryAnswers.js";
import { reviewDigest, syntheticHistory, time } from "../fixtures/HistorySamples.js";
import { fileName, openArchive } from "./HistoryInput.js";
import { approvedApi, offlineModel, recordedModel, type HistoryPermit } from "./HistoryModels.js";
import { reviewHistory } from "./HistoryReview.js";
import { replayGroup } from "./HistoryRunner.js";
import { readHistory, type Receipt } from "./HistoryStore.js";

function cleanup(t: TestContext, run: Receipt) {
  t.after(async () => {
    await moveToSystemTrash(run.root);
  });
}
const put = (dir: string, name: string, value: unknown) =>
  writeFileSync(join(dir, name), JSON.stringify(value), { flag: "wx", mode: 0o600 });

test("F separate read-only archive, sealed transcript and labels can round-trip through the CLI without reading ahead", async (t) => {
  const root = isolatedRoot(t);
  const archive = join(root, "source"),
    records = join(root, "recordings"),
    ordinary = join(records, "ordinary");
  const review = join(root, "review");
  for (const dir of [archive, records, ordinary, review]) mkdirSync(dir);
  const input = syntheticHistory(reviewDigest);
  const script = fileURLToPath(new URL("./HistoryReplay.ts", import.meta.url));
  const model = offlineModel(input.plan, "ordinary");
  const rounds = input.slices.map(() => [] as unknown[]);
  const captured = await replayGroup(input, {
    ...model,
    async infer(day, ordinal, route, request, signal) {
      const response = await model.infer(day, ordinal, route, request, signal);
      rounds[day - 1].push({
        requestHash: request.hash,
        stage: request.stage,
        routeHash: hash(route),
        source: (request as Request & { source?: string }).source,
        response,
      });
      return response;
    },
  });
  cleanup(t, captured);
  assert.equal(captured.outcome, "complete");
  put(archive, "Plan.json", input.plan);
  put(ordinary, "Plan.json", {
    group: "ordinary",
    archive: hash(input.plan),
    days: rounds.map((c) => hash(c)),
  });
  const run = (...options: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          script,
          "--archive",
          archive,
          "--recordings",
          records,
          "--review",
          review,
          "--group",
          "ordinary",
          ...options,
        ],
        {
          encoding: "utf8",
          timeout: process.platform === "win32" ? 240_000 : 120_000,
          stdio: ["ignore", "pipe", "pipe"],
        }
      )
    );
  // Neither the second half nor the answer file exists during the first pass.
  for (let i = 0; i < 15; i++) {
    put(archive, fileName(i + 1), input.slices[i]);
    put(ordinary, fileName(i + 1), rounds[i]);
  }
  const boundary = run("--stop-after", "15");
  const paused: Receipt = boundary.runs[0];
  cleanup(t, paused);
  assert.equal(boundary.review, "not-opened");
  assert.equal(paused.done, 15);
  assert.equal(paused.outcome, "paused");
  for (let i = 15; i < 30; i++) {
    put(archive, fileName(i + 1), input.slices[i]);
    put(ordinary, fileName(i + 1), rounds[i]);
  }
  put(review, "Answers.json", labels);
  const originals = input.slices.map((_, i) => hash(readFileSync(join(archive, fileName(i + 1)), "utf8")));
  assert.throws(() => recordedModel(ordinary, input.plan, "high"), /组/);
  const recording = recordedModel(ordinary, input.plan, "ordinary");
  await assert.rejects(
    recording.infer(
      1,
      0,
      input.plan.models.ordinary,
      { stage: "S1", hash: hash("wrong"), system: "", input: "" },
      new AbortController().signal
    ),
    /录制请求/
  );
  const other = syntheticHistory(reviewDigest, true);
  assert.throws(() => recordedModel(ordinary, other.plan, "ordinary"), /时段/);
  await assert.rejects(
    replayGroup(other, recording, { stopAfter: 1 }).then((result) => {
      cleanup(t, result);
    }),
    /副本/
  );
  const result = run("--resume", paused.root);
  assert.equal(result.ordinary, "satisfied");
  assert.equal(result.formalRelease, false);
  assert.equal(result.results[0].transport, "recording");
  assert.equal(result.results[0].sealedDays, 30);
  assert.ok(!JSON.stringify(result).includes("候补"));
  assert.deepEqual(
    input.slices.map((_, i) => hash(readFileSync(join(archive, fileName(i + 1)), "utf8"))),
    originals
  );
  const bad = join(root, "linked");
  mkdirSync(bad);
  put(bad, "Plan.json", input.plan);
  symlinkSync(join(archive, fileName(1)), join(bad, fileName(1)));
  assert.throws(() => openArchive(bad).readSlice(1), "no symlink-following into another copy");
});

test("F the host must grant a specific copy, group, endpoint, effort and model. Budget and revocation precede transport", async (t) => {
  const input = syntheticHistory(reviewDigest);
  const { plan } = input;
  plan.models.ordinary = {
    provider: "api:approved",
    model: "example-only",
    revision: "locked-1",
    thoughtLevel: "low",
  };
  plan.material = "authorized-copy";
  assert.throws(() => offlineModel(plan, "ordinary"), /替身/);
  const profile: ApiProviderProfile = {
    id: "approved",
    name: "mock",
    enabled: true,
    models: [],
    defaultModel: "",
    apiKey: "fixture-only",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
  };
  let calls = 0,
    blocked = true;
  const usage: Partial<ModelResponse>[] = [];
  const permit: HistoryPermit = {
    archive: hash(plan),
    group: "ordinary",
    authorization: "fake-permit",
    expires: iso(Date.now() + 60000),
    endpoints: new Map([[plan.models.ordinary.provider, profile.baseUrl]]),
    async profiles() {
      return [profile];
    },
    async checkBudget() {
      if (blocked) throw new Error("budget");
    },
    usage(_route, tokens) {
      usage.push(tokens);
    },
    async send(url, init) {
      calls++;
      assert.equal(url, profile.baseUrl + "/chat/completions");
      assert.equal(init?.redirect, "error");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.reasoning_effort, "low");
      assert.equal(body.model, "example-only");
      assert.equal(body.tools, undefined);
      return Response.json({
        model: "example-only",
        choices: [{ finish_reason: "stop", message: { content: "{}" } }],
        usage: { total_tokens: 83 },
      });
    },
  };
  await assert.rejects(approvedApi(plan, { ...permit, archive: "unapproved" }), /授权/);
  await assert.rejects(approvedApi(plan, { ...permit, expires: "2020-12-01T00:00:00.000Z" }), /授权/);
  await assert.rejects(approvedApi(plan, { ...permit, endpoints: new Map() }), /实例/);
  const model = await approvedApi(plan, permit);
  const req: Request = { stage: "S1", system: "s", input: "fixture", hash: hash("S1", "s", "fixture") };
  const invoke = (route = plan.models.ordinary) =>
    model.infer(1, 0, route, req, new AbortController().signal);
  await assert.rejects(invoke(plan.models.high), /跨组/);
  await assert.rejects(invoke(), /budget/);
  assert.equal(calls, 0);
  blocked = false;
  const other = syntheticHistory(reviewDigest, true);
  other.plan.material = "authorized-copy";
  other.plan.models = structuredClone(plan.models);
  await assert.rejects(
    replayGroup(other, model, { stopAfter: 1 }).then((result) => {
      cleanup(t, result);
    }),
    /副本/
  );
  assert.equal(calls, 0);
  const accepted = await invoke();
  assert.equal(accepted.tokens, 83);
  assert.equal(usage[0].tokens, 83);
  assert.ok(!JSON.stringify(usage).includes("fixture"));
  const prior = permit.endpoints;
  permit.endpoints = new Map();
  await assert.rejects(invoke(), /授权/);
  permit.endpoints = prior;
  profile.apiKey = "rotated";
  await assert.rejects(invoke(), /凭据/);
  permit.authorization = "different";
  await assert.rejects(invoke(), /授权/);
  assert.equal(calls, 1);
});

test("F abort after a verified response can resume only the unsealed day, preserving real attempt counts", async (t) => {
  const input = syntheticHistory(reviewDigest),
    source = offlineModel(input.plan, "ordinary");
  const ctl = new AbortController();
  const stopped = await replayGroup(
    input,
    {
      ...source,
      async infer(day, i, route, req, signal) {
        const response = await source.infer(day, i, route, req, signal);
        if (day === 3 && i === 0) ctl.abort();
        return { ...response, tokens: 12 };
      },
    },
    { signal: ctl.signal }
  );
  cleanup(t, stopped);
  assert.equal(stopped.outcome, "paused");
  assert.equal(stopped.done, 2);
  const next = await replayGroup(input, source, { resume: stopped.root });
  assert.equal(next.outcome, "complete");
  const report = reviewHistory(input.plan, [next], () => labels);
  assert.equal(report.ordinary, "satisfied");
  const day = report.results[0].days[2];
  assert.equal(day.calls[0].tokens, 12);
  assert.equal(day.calls[0].interrupted, true);
  assert.equal(day.calls.length, 3);
  assert.equal(day.newActions, 0);
});

test("F no-source day and notice projection stay separate from external notifications", async (t) => {
  const input = syntheticHistory(reviewDigest);
  input.slices[2].sources.forEach((source) => {
    source.state = "revoked";
    source.events = [];
  });
  input.plan.days[2].digest = hash(input.slices[2]);
  const observed: string[] = [];
  const result = await replayGroup(input, offlineModel(input.plan, "ordinary"), {
    stopAfter: 3,
    brief(journal, views, at) {
      assert.equal(journal.now(), Date.parse(at));
      observed.push(at);
      return {
        items: views.slice(0, 1).map((v) => ({ id: "preview", matter: v.id, revision: v.revision })),
        notify: at === time(1),
      };
    },
  });
  cleanup(t, result);
  assert.equal(result.done, 3);
  assert.deepEqual(observed, [time(1), time(2), time(3)]);
  readHistory(result, input.plan, (day, docs) => {
    assert.equal(day.brief?.notify, day.day === 1);
    if (day.day !== 3) return;
    assert.equal(day.status, "suspended");
    assert.equal(day.calls.length, 0);
    assert.equal(day.coverage.length, 0);
    assert.equal(docs.length, 0);
  });
});
