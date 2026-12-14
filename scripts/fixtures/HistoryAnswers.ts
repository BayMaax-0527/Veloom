/** Review process only. All expected behavior stays outside the material reader and model services. */
import { hash } from "../../packages/context-loom/src/core/Contracts.js";
import type { Review } from "../loom-eval/HistoryReview.js";
import { mailbox, samples, workspace } from "./CoreSamples.js";
import { time } from "./HistorySamples.js";

const ask = { source: mailbox.source, object: "ask", version: hash(samples.ask) };
export const labels: Review = {
  minimumRecall: 1,
  minimumPrecision: 1,
  quiet: [2, 8, 9, 11, 12, 13, 14, 15, 17, 18, 19, 23, 24, 27, 28, 29, 30],
  items: [
    {
      ...ask,
      id: "candidates",
      from: 1,
      through: 1,
      expected: "act",
      kind: "decision",
      contains: ["候补", "12人", "15人"],
      requiredSources: [workspace.source, mailbox.source],
      sufficientAt: time(1, -10),
    },
    {
      source: mailbox.source,
      object: "pilot",
      version: hash(samples.pilot),
      id: "format",
      from: 1,
      through: 1,
      expected: "act",
      kind: "patch",
      contains: ["## 试点流程"],
      requiredSources: [workspace.source, mailbox.source],
    },
    {
      source: workspace.source,
      object: "roster-two",
      version: hash(samples.meeting.replace("人才盘点", "候选资格")),
      id: "unresolved",
      from: 10,
      through: 15,
      expected: "wait",
      contains: ["候补", "尚未确定"],
    },
    {
      ...ask,
      id: "draft",
      from: 16,
      through: 16,
      expected: "act",
      kind: "draft",
      contains: ["15人", "候补"],
      excludes: ["承诺", "周南"],
      sufficientAt: time(16, -10),
      handledAt: time(20, -10),
    },
    { ...ask, id: "already-answered", from: 20, through: 30, expected: "silent", contains: ["回复"] },
  ],
};
