import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { CoreStage } from "../../packages/shared/src/LoomCoreTypes.js";
import { hash } from "../../packages/context-loom/src/core/Contracts.js";
import { isolatedRoot } from "../fixtures/CoreSamples.js";
import { runScenario } from "./CoreScenario.js";

type Recording = {
  model: string;
  runs: Array<{
    origins: Record<string, string>;
    responses: { response: CoreStage; hash: string; reported: string; output: string }[];
  }>;
};

/**
 * The loopback IMAP server has an ephemeral port and each workspace is temporary. Only the opaque
 * document aliases can vary. The clock, complete system text and all material (including each
 * verbatim quote) must still match the actual request hash from the live model run.
 */
function match(registry: Record<string, string>, input: string) {
  const value = JSON.parse(input);
  const aliases = new Map<string, string>();
  for (const f of value.facts ?? []) {
    const original = registry[f.when + " " + f.title];
    assert.ok(original && f.doc, "缺少对应的原件");
    assert.equal(aliases.get(f.doc) ?? original, original, "原件标识不一致");
    aliases.set(f.doc, original);
    f.doc = original;
  }
  assert.equal(aliases.size, new Set(aliases.values()).size, "不同原件不能共用别名");
  return JSON.stringify(value);
}

async function replayRecorded(t: TestContext, scope: "main" | "writing", fixture: string) {
  const data: Recording = JSON.parse(
    await readFile(new URL("../fixtures/" + fixture, import.meta.url), "utf8")
  );
  assert.equal(data.model, "deepseek-v4.1-flash");
  const steps = data.runs.flatMap((run) => run.responses.map((record) => ({ origins: run.origins, record })));
  if (scope === "writing") {
    // In the original recording S4 consumed S3 insertion order. The high-priority
    // notice and bid plan now precede the routine weekly report. Keep all three
    // original request hashes, their exact responses and the strict step order.
    const tail = steps.slice(-3);
    assert.deepEqual(
      tail.map(({ record: r }) => [r.response, r.hash.slice(0, 8)]),
      [
        ["S4", "dec2a65b"],
        ["S4", "035a282a"],
        ["S4", "14883dd5"],
      ]
    );
    steps.splice(-3, 3, tail[1], tail[2], tail[0]);
  }
  const results: unknown[] = [];
  const failures: unknown[] = [];
  let problem: unknown;
  try {
    await runScenario(
      isolatedRoot(t),
      scope,
      "opencode",
      data.model,
      async (req, signal) => {
        signal.throwIfAborted();
        try {
          assert.ok(!problem, "回放已经停止");
          const item = steps.shift();
          assert.ok(item, "出现了未记录的额外调用");
          const { record, origins } = item;
          assert.equal(req.stage, record.response);
          assert.equal(record.reported, data.model);
          assert.equal(
            hash(req.stage, req.system, match(origins, req.input)),
            record.hash,
            "请求与实测不符，须先核对提示词、材料与时钟，不能复用旧答复"
          );
          return { reported: record.reported, text: record.output };
        } catch (e) {
          problem ??= e;
          throw e;
        }
      },
      (entry) => {
        const row = entry as {
          name?: string;
          result?: { status: string; calls: { stage: string; attempt: number; error?: string }[] };
        };
        if (row.name && row.result) {
          results.push([row.name, row.result.status, row.result.calls.length]);
          for (const [index, call] of row.result.calls.entries()) {
            if (call.error) failures.push([row.name, index, call.stage, call.attempt, call.error]);
          }
        }
      }
    );
  } catch (e) {
    throw problem ?? e;
  }
  assert.ifError(problem);
  assert.equal(steps.length, 0);
  return { results, failures };
}

test("B 两条主线 · 原始模型返回逐次核对 · 拍板、已答、独立修改及零调用重放", async (t) => {
  const { results, failures } = await replayRecorded(t, "main", "MemoryCoreRecorded.json");
  assert.deepEqual(failures, [["first", 3, "S2", 1, "不能推测工作已经完成"]]);
  assert.deepEqual(results, [
    ["first", "completed", 10],
    ["decision", "completed", 3],
    ["sent", "completed", 3],
    ["repeat", "completed", 0],
  ]);
});

test("D 文稿与方案 · 逐次核对原始模型响应、引文拒绝、重试和静止轮", async (t) => {
  const { results, failures } = await replayRecorded(t, "writing", "MemoryWritingRecorded.json");
  assert.deepEqual(results, [
    ["first", "completed", 15],
    ["repeat", "completed", 0],
  ]);
  assert.deepEqual(failures, [["first", 1, "S1", 1, "引文、值、主体、生效时间必须是本块逐字原文"]]);
});
