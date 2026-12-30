import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import type { HostQuery } from "../apps/desktop/src/CoreReadSession.js";
import type { ModelResponse } from "../packages/context-loom/src/core/Contracts.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { workspace } from "./fixtures/CoreSamples.js";

import {
  completion,
  deferred,
  findAccess,
  net,
  type Pull,
  profile,
  ReadSession,
  request,
  runtime,
  signal,
} from "./LoomCoreWorkerTestHarness.js";

test("T7 principal, binding, model, key rotation, budget and stop are enforced at the host, before networking", async (t) => {
  const { rt, prefs, selection, settings, usage } = await runtime(t);
  const selected = await findAccess(rt, selection, 0, true);
  assert.equal(selected.thoughtLevel, null);
  assert.equal(selected.options.model, fixtureModel);
  assert.ok(!JSON.stringify(selected.auth).includes(profile.apiKey));
  assert.ok(!JSON.stringify(selected.options).includes(profile.apiKey));
  await assert.rejects(findAccess(rt, { ...selection, projectIds: ["unavailable"] }, 0, true), /不可用/);
  let session = new ReadSession(rt, selected);
  let sent = 0;
  net.fetch = async (_url, init) => {
    sent++;
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, fixtureModel);
    assert.ok(!("reasoning_effort" in payload));
    return completion("{}", { choices: [{ message: {}, finish_reason: "length" }] });
  };
  const perform = (query: HostQuery, token: string = session.token) =>
    session.handle({ type: "request", token, query, id: 1 }, signal());
  const infer: HostQuery = {
    kind: "infer",
    request: { ...request, source: selected.auth.bindings[0].source },
  };
  try {
    await assert.rejects(perform(infer, "other"), /授权/);
    const read: Pull = {
      kind: "pull",
      binding: selected.auth.bindings[0],
      until: new Date().toISOString(),
      cursor: "",
    };
    await assert.rejects(perform({ ...read, binding: workspace }), /授权/);
    await assert.rejects(perform({ ...read, until: "2100-01-01T00:00:00Z" }), /时点/);
    settings.enabled = false;
    await assert.rejects(perform(infer), /授权/);
    settings.enabled = true;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    settings.apiKey = "rotated";
    await assert.rejects(perform(infer), /授权/);
    settings.apiKey = profile.apiKey;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    prefs.loomBackgroundModelId = "changed";
    await assert.rejects(perform(infer), /授权/);
    prefs.loomBackgroundModelId = fixtureModel;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    await assert.rejects(perform({ kind: "infer", request: { ...request, input: "changed" } }), /请求/);
    await assert.rejects(perform({ kind: "dispatch", request } as unknown as HostQuery), /请求/);
    await assert.rejects(perform({ kind: "infer", request }), /来源/);
    await assert.rejects(perform({ kind: "infer", request: { ...request, source: "other" } }), /来源/);
    settings.cost = 6;
    await assert.rejects(perform(infer), /预算/);
    assert.equal(sent, 0);
    settings.cost = 0;
    const result = (await perform(infer)) as ModelResponse;
    assert.match(result.rejected ?? "", /截断/);
    assert.equal(sent, 1);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokensReported, true);
    assert.equal(usage[0].totalTokens, 43);
    assert.equal(usage[0].modelId, fixtureModel);
    assert.equal(usage[0].source, "loom_manual");
    assert.ok(!JSON.stringify(usage).includes(profile.apiKey));
  } finally {
    session.close();
  }
  await assert.rejects(perform(infer), /abort/i);
  assert.equal(sent, 1);
});
test("T7 model request is scoped to one configured endpoint, model and effort, with measured usage only", async () => {
  const attempts: string[] = [],
    measured: ModelResponse[] = [];
  const body = '{"results":[]}';
  const outcome = await coreCompletion(
    profile,
    fixtureModel,
    request,
    signal(),
    async (target, init) => {
      attempts.push(String(target));
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + profile.apiKey);
      assert.equal(new Headers(init?.headers).get("X-Demo"), "one");
      const input = JSON.parse(String(init?.body));
      assert.deepEqual(input.messages, [
        { role: "system", content: request.system },
        { role: "user", content: request.input },
      ]);
      assert.equal(input.model, fixtureModel);
      assert.equal(input.reasoning_effort, "medium");
      assert.equal(input.stream, false);
      assert.equal(input.max_tokens, undefined);
      assert.equal(input.max_completion_tokens, undefined);
      assert.ok(!input.tools && !input.functions);
      return completion(body);
    },
    (result) => measured.push(result),
    "medium"
  );
  assert.deepEqual(attempts, [profile.baseUrl + "/chat/completions"]);
  assert.equal(measured.length, 1);
  assert.equal(outcome.reported, fixtureModel);
  assert.equal(outcome.text, body);
  assert.equal(outcome.inputTokens, 31);
  assert.equal(outcome.outputTokens, 12);
  assert.equal(outcome.tokens, 43);
  const invalid = await coreCompletion(profile, fixtureModel, request, signal(), async () =>
    completion(body, { usage: { prompt_tokens: -3, completion_tokens: 9 } })
  );
  assert.equal(invalid.tokens, undefined);
  const unknown = await coreCompletion(profile, fixtureModel, request, signal(), async () =>
    completion(body, { usage: null })
  );
  assert.equal(unknown.tokens, undefined);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    coreCompletion(profile, fixtureModel, request, controller.signal, async () =>
      assert.fail("aborted calls must not start")
    ),
    /abort/i
  );
});

test("T7 no implicit endpoint, insecure remote, credentials in URL, redirected response or fallback", async () => {
  let attempts = 0;
  const send = async () => {
    ++attempts;
    return completion("{}");
  };
  for (const override of [
    { enabled: false },
    { protocol: "unsupported" as unknown as typeof profile.protocol },
    { baseUrl: "http://host.example.test/v1" },
    { baseUrl: "https://private:secret@example.test" },
    { baseUrl: "" },
    { baseUrl: " " },
  ]) {
    await assert.rejects(coreCompletion({ ...profile, ...override }, fixtureModel, request, signal(), send));
  }
  assert.equal(attempts, 0);
  for (const status of [302, 401, 403, 429, 500]) {
    await assert.rejects(
      coreCompletion(profile, fixtureModel, request, signal(), async () => {
        attempts++;
        return new Response("raw-secret", { status, headers: { Location: "https://other.example.test" } });
      }),
      (error) =>
        error instanceof Error &&
        error.message.includes(String(status)) &&
        !error.message.includes("raw-secret")
    );
  }
  assert.equal(attempts, 5);
  await assert.rejects(
    coreCompletion(profile, fixtureModel, request, signal(), async () =>
      Object.defineProperty(completion("{}"), "redirected", { value: true })
    )
  );
  await assert.rejects(
    coreCompletion(profile, fixtureModel, request, signal(), async () => new Response("raw-secret")),
    (error) => error instanceof Error && !error.message.includes("raw-secret")
  );
});

test("T7 truncated, missing, tool-bearing or mislabeled responses cannot supply text, but usage remains visible", async () => {
  for (const extra of [
    { choices: [{ finish_reason: "length", message: { content: "{}" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", tool_calls: [{ id: "never" }] } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", function_call: { name: "never" } } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}" } }, { finish_reason: "tool_calls" }] },
    { choices: [{ finish_reason: "stop", message: { role: "tool", content: "{}" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", refusal: "not available" } }] },
    { choices: [] },
    { model: "unrequested" },
    { model: "" },
  ]) {
    const usage: ModelResponse[] = [];
    const result = await coreCompletion(
      profile,
      fixtureModel,
      request,
      signal(),
      async () => completion("{}", extra),
      (r) => usage.push(r)
    );
    assert.equal(result.text, "");
    assert.ok(result.rejected);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokens, 43);
  }
});
test("T7 only the original scope, time and cursor may continue a listing, with no hints on later pages", async (t) => {
  const { rt, selection } = await runtime(t);
  const selected = await findAccess(rt, selection, 0, true);
  // File timestamps can have sub-millisecond precision. Keep every fixture strictly before the listing.
  const modified = new Date(Date.now() - 60_000);
  for (let n = 0; n < 17; n++) {
    const path = join(selected.options.projects[0].path, n + ".txt");
    await writeFile(path, "item " + n);
    await utimes(path, modified, modified);
  }
  const session = new ReadSession(rt, selected);
  const pull = (query: Pull) =>
    session.handle({ type: "request", token: session.token, id: 1, query }, signal());
  const read: Pull = {
    kind: "pull",
    binding: selected.auth.bindings[0],
    until: new Date().toISOString(),
    cursor: "",
  };
  try {
    await assert.rejects(pull({ ...read, cursor: "file:16" }), /起始页/);
    const first = await pull({ ...read, known: [] });
    assert.ok(first && "items" in first && first.next);
    const next = { ...read, cursor: first.next };
    await assert.rejects(pull({ ...next, binding: { ...read.binding, domain: "personal" } }), /授权/);
    await assert.rejects(pull({ ...next, cursor: "other" }), /分页/);
    await assert.rejects(
      pull({ ...next, until: new Date(Date.parse(next.until) - 1000).toISOString() }),
      /分页/
    );
    await assert.rejects(pull({ ...next, known: [] }), /分页/);
    const last = await pull(next);
    assert.ok(last && "items" in last && last.complete);
    assert.equal(first.items.length + last.items.length, 18);
  } finally {
    session.close();
  }
});

test("T7 interrupted or oversized model streams release the reader, reveal no response text and report no invented usage", async () => {
  const controller = new AbortController();
  const waiting = deferred();
  let cancelled = false;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>(
    {
      start(reader) {
        stream = reader;
      },
      pull() {
        waiting.done();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  const call = coreCompletion(
    profile,
    fixtureModel,
    request,
    controller.signal,
    async () => new Response(body),
    () => assert.fail("no response, no usage")
  );
  const rejected = assert.rejects(call, /abort/i);
  await waiting.ready;
  controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (!cancelled) stream.close();
  await rejected;
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  const huge = new ReadableStream<Uint8Array>({
    start(reader) {
      reader.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
      reader.close();
    },
  });
  await assert.rejects(
    coreCompletion(profile, fixtureModel, request, signal(), async () => new Response(huge)),
    /大小限制/
  );
  assert.equal(huge.locked, false);
});
