import type { TestContext } from "node:test";
import type { Original, Services } from "../../packages/context-loom/src/core/Contracts.js";
import { dayMs, windowStart } from "../../packages/context-loom/src/core/Journal.js";
import { setUp } from "./CoreHarness.js";
import { fixtureModel } from "./CoreReplay.js";
import { original, page, workspace } from "./CoreSamples.js";

/** Entirely synthetic. The host and S1 see individual records, never totals or review labels. */
export interface MonthOptions {
  stepDays?: number;
  duplicate?: boolean;
  otherRule?: boolean;
  gap?: boolean;
  reverse?: boolean;
}

function approval(number: number, when: string, rule: string, outcome: string) {
  const serial = "AP-" + String(number).padStart(4, "0");
  const period = "2026年" + Number(when.slice(5, 7)) + "月";
  const text =
    "供应链组 " +
    period +
    " 采购审批。审批单号 " +
    serial +
    "，环节：财务复核，口径：" +
    rule +
    "，处理进度：" +
    outcome +
    "。";
  return original(text, "采购审批/" + serial + ".md", { when });
}

export function approvalFiles(options: MonthOptions = {}) {
  const files: Original[] = [];
  for (const [offset, size] of [14, 13, 13, 14, 13, 13].entries()) {
    const month = 6 + offset; // zero-based calendar month
    const days = new Date(Date.UTC(2026, month + 1, 0)).getUTCDate();
    for (let i = 0; i < size; i++) {
      const day = 1 + Math.floor((i * (days - 1)) / (size - 1));
      const when = new Date(Date.UTC(2026, month, day, 2)).toISOString(); // 10:00 in Shanghai
      const n = files.length;
      files.push(approval(n + 1, when, "V2", n % 5 < 2 ? "延期" : "正常"));
    }
  }
  if (options.duplicate) {
    // A later file with a different origin is not a byte-for-byte host mirror.
    // The business identifier, not the filename or a page cursor, must deduplicate it.
    files.push(original(files[0].text, "复核副本/七月首单.md", { when: "2026-12-28T03:00:00.000Z" }));
  }
  if (options.otherRule) {
    files.push(
      approval(901, "2026-12-20T02:00:00.000Z", "V1", "延期"),
      approval(902, "2026-12-23T02:00:00.000Z", "V1", "正常")
    );
  }
  return options.reverse ? files.reverse() : files;
}

// Extract only literal fields in the current block. Do not look at the file generator,
// future records, the expected outcome, or the contents of existing library documents.
function extract({ content, block }: { content: string; block: number }) {
  const match =
    /^([^ ]+) ([^ ]+) ([^。]+)。(审批单号 ([A-Z]+-\d+)，环节：[^，]+，口径：[^，]+，([^：]+)：([^。]+)。)$/u.exec(
      content
    );
  if (!match) throw new Error("审批原件缺少预期字段");
  const [, group, period, topic, quote, subject, attribute, value] = match;
  return {
    block,
    status: "facts",
    reason: "",
    claims: [{ group, period, topic, quote, subject, attribute, value, kind: "result", effective: "" }],
  };
}

export async function replayLibraryMonths(t: TestContext, options: MonthOptions = {}) {
  const step = options.stepDays ?? 27;
  if (!Number.isInteger(step) || step < 1 || step > 28) throw new RangeError("整理间隔应为 1 至 28 天");
  const files = approvalFiles(options);
  const start = Date.parse("2026-07-28T04:00:00.000Z");
  const end = Date.parse("2026-12-31T04:00:00.000Z");
  const h = setUp(t, [workspace], new Date(start).toISOString());
  let at = start,
    gap = false;
  const services: Services = {
    ...h.service,
    async *read(binding, { until, signal, known }) {
      signal.throwIfAborted();
      const from = windowStart(until);
      const visible = files.filter((o) => o.when >= from && o.when <= until);
      const unchanged: string[] = [];
      const items = visible.filter((o) => {
        const prior = known?.find((row) => row.object === o.object && row.version === o.version);
        if (prior) unchanged.push(prior.id);
        return !prior;
      });
      // The same observed records can be present even if the source cannot attest
      // that its listing was exhaustive. Do not manufacture an absent outcome.
      const gaps = gap ? ["归档索引缺页，无法核实当期审批记录是否齐全"] : [];
      yield page(binding, items, until, { unchanged, gaps, complete: !gap });
    },
    async infer(request, signal) {
      signal.throwIfAborted();
      if (request.stage !== "S1") return h.service.infer(request, signal);
      h.service.calls.push(request);
      const results = JSON.parse(request.input).blocks.map(extract);
      return { text: JSON.stringify({ results }), reported: fixtureModel, tokens: 1 };
    },
  };
  const runs = [];
  const interrupted = Date.parse("2026-09-18T04:00:00.000Z");
  let previous = start;
  for (;;) {
    h.advance(at - previous);
    gap = !!options.gap && previous < interrupted && at >= interrupted;
    runs.push(await h.run(services));
    if (at === end) break;
    previous = at;
    at = Math.min(end, at + step * dayMs);
  }
  return { ...h, files, runs, repeat: () => h.run(services) };
}
