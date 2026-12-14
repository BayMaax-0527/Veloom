import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Binding, Original, Request, Services } from "../../packages/context-loom/src/core/Contracts.js";
import { hash, iso } from "../../packages/context-loom/src/core/Contracts.js";
import { matters } from "../../packages/context-loom/src/core/Evidence.js";
import {
  changeMemory,
  maintainMemory,
  memoryView,
  recallMemory,
} from "../../packages/context-loom/src/core/Memory.js";
import type { MemoryKind } from "../../packages/shared/src/LoomMemoryTypes.js";
import { composeReplay, libraryReplay } from "./LibraryReplay.js";
import { fixtureModel } from "./CoreReplay.js";
import { original, page, workspace } from "./CoreSamples.js";
import { setUp, task } from "./CoreHarness.js";

export const start = "2026-02-01T04:00:00.000Z";
export const period = "2026年一季度";

function extract(text: string, block: number) {
  const [, group, cycle, topic, sentence] = /^(\S+) (\S+) (\S+?)。([\s\S]+)$/u.exec(text)!;
  const person = sentence.match(/任命(\S{2,3}?)担任/)?.[1];
  const kind = person
    ? "appointment"
    : /考虑|讨论|提议/.test(sentence)
      ? "idea"
      : /正式批准/.test(sentence)
        ? "decision"
        : /更正/.test(sentence)
          ? "correction"
          : /反馈结果/.test(sentence)
            ? "result"
            : /请复核|请回复/.test(sentence)
              ? "request"
              : "fact";
  const attribute = person ? "项目负责人" : "安排";
  const value = person || (sentence.includes("月度轮值") ? "月度轮值" : sentence.slice(0, 60));
  return {
    block,
    status: "facts",
    reason: "",
    claims: [
      {
        topic,
        group,
        period: cycle,
        subject: person || "",
        kind,
        attribute,
        value,
        quote: sentence,
        effective: sentence.match(/明年生效|即日生效/)?.[0] ?? "",
      },
    ],
  };
}

export function memoryFlow(t: TestContext, sources: Binding[] = [workspace]) {
  const h = setUp(t, sources, start);
  const now = () => iso(h.journal.now());
  const material = (
    text: string,
    object = "记录",
    cycle = period,
    topic = "排班优化",
    group = "运营组",
    extra: Partial<Original> = {}
  ) =>
    original(group + " " + cycle + " " + topic + "。" + text, object, {
      when: now(),
      version: hash(text, cycle, topic, now()),
      ...extra,
    });
  const calls: Request[] = [];
  const service: Services = {
    ...h.service,
    async infer(request, signal) {
      signal.throwIfAborted();
      calls.push(request);
      const raw = JSON.parse(request.input);
      const refs = (raw.facts ?? []).map((f: { n: number }) => f.n);
      const text =
        request.stage === "S2" && raw.units
          ? (raw.composition ? composeReplay : libraryReplay)(raw.units)
          : request.stage === "S1"
            ? {
                results: raw.blocks.map((block: { block: number; content: string }) =>
                  extract(block.content, block.block)
                ),
              }
            : request.stage === "S2"
              ? {
                  refs,
                  summary: "本期项目有进展。",
                  unknowns: [],
                  calculations: [],
                  links: refs
                    .slice(1)
                    .map((right: number) => ({ left: 1, right, relation: "detail", why: "补充说明" })),
                }
              : { refs, conclusion: "本期暂无需要处理的行动。", reasons: [], actions: [] };
      return { reported: fixtureModel, text: JSON.stringify(text) };
    },
  };
  function tick() {
    // Exercise the finish hook at its exact transaction boundary, even in an isolated checkout
    // without desktop wiring. A second pass through the production hook must remain idempotent.
    const grant = h.journal.start(fixtureModel, h.db.auth.revision);
    for (const b of h.db.auth.bindings) {
      h.journal.receive(grant, page(b, h.sources.get(b.source) ?? [], grant.asOf), new Set(), "");
    }
    h.journal.advance(grant, "S1");
    h.journal.advance(grant, "S2");
    h.docs.retireAbsent(grant, new Set(matters(h.db, grant.asOf).map((x) => x.id)));
    h.journal.advance(grant, "S3");
    h.journal.advance(grant, "S4");
    h.db.tx(() => maintainMemory(h.journal, grant));
    const progress = h.journal.finish(grant, []);
    assert.equal(progress.status, "completed", progress.issues.join(" "));
  }
  async function read() {
    const progress = await h.run(service);
    assert.equal(progress.status, "completed", progress.issues.join(" "));
    tick();
    return progress;
  }
  const doc = (cycle = period, topic = "排班优化", group = "运营组") =>
    h.docs.list().find((v) => v.period === cycle && v.topic === topic && v.group === group)!;
  const scene = (cycle = period, topic = "排班优化", group = "运营组") =>
    matters(h.db, now()).find((v) => v.period === cycle && v.topic === topic && v.group === group)!;
  function add(kind: MemoryKind, text: string, cycle = period) {
    const d = doc(cycle);
    const input = { ...task(d.id, d.revision), kind, text };
    changeMemory(h.journal, input);
    return input;
  }
  const view = (cycle = period) => memoryView(h.journal, doc(cycle));
  const recall = (cycle = period) => recallMemory(h.journal, scene(cycle), now());
  function undo(entry: string, cycle = period) {
    const d = doc(cycle);
    const input = { ...task(d.id, d.revision), kind: "undo" as const, entry };
    changeMemory(h.journal, input);
    return input;
  }
  const days = (days: number) => h.advance(days * 86400000);
  return { ...h, calls, now, days, material, tick, read, doc, scene, add, view, recall, undo };
}
