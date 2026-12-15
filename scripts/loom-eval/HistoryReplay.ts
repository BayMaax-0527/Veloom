/** Offline command. There is deliberately no switch that discovers credentials or starts a live model. */
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { check } from "../../packages/context-loom/src/core/Contracts.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { reviewDigest, syntheticHistory } from "../fixtures/HistorySamples.js";
import { groups, openArchive, readJsonFile, type Group } from "./HistoryInput.js";
import { offlineModel, recordedModel } from "./HistoryModels.js";
import { reviewHistory } from "./HistoryReview.js";
import { buildBrief } from "../../packages/context-loom/src/core/Brief.js";
import { replayGroup } from "./HistoryRunner.js";
import type { Receipt } from "./HistoryStore.js";

function separate(a: string, b: string) {
  return [relative(a, b), relative(b, a)].every(
    (s) => s === ".." || s.startsWith(".." + sep) || isAbsolute(s)
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      group: { type: "string" },
      archive: { type: "string" },
      recordings: { type: "string" },
      review: { type: "string" },
      resume: { type: "string" },
      "stop-after": { type: "string" },
      notifications: { type: "string", default: "enabled" },
      details: { type: "boolean" },
      keep: { type: "boolean" },
      help: { type: "boolean" },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    console.log(
      "HistoryReplay.ts [--group ordinary|mixed|high] [--archive DIR --recordings DIR --review DIR] " +
        "[--notifications enabled|disabled] [--stop-after N] [--resume ISOLATED_DIR] [--keep] [--details]"
    );
    return;
  }
  const { notifications } = values;
  check(notifications === "enabled" || notifications === "disabled", "未知通知回放设置");
  const selected: readonly Group[] = values.group !== undefined ? [values.group as Group] : groups;
  check(
    selected.every((g) => groups.includes(g)),
    "未知测试组"
  );
  check(values.resume === undefined || values.resume.trim().length > 0, "缺少续跑目录");
  check(
    (values.resume === undefined && values["stop-after"] === undefined) || selected.length === 1,
    "按组独立续跑"
  );
  const paths = [values.archive, values.recordings, values.review].filter(
    (v): v is string => v !== undefined
  );
  check(
    !paths.length || (paths.length === 3 && paths.every((path) => path.trim())),
    "缺少原件、录制或答案目录"
  );
  const input = paths.map((p) => realpathSync(p));
  check(
    input.every((a, i) => input.every((b, j) => i === j || separate(a, b))),
    "原件、录制与答案目录必须分离"
  );
  const archive = input.length ? openArchive(input[0]) : syntheticHistory(reviewDigest);
  const plan = archive.plan;
  const stopAfter = values["stop-after"] === undefined ? undefined : Number(values["stop-after"]);
  const runs: Receipt[] = [];
  const keep = !!values.keep || process.platform !== "darwin" || !!values.resume || stopAfter !== undefined;
  try {
    for (const group of selected) {
      const model = input.length
        ? recordedModel(join(input[1], group), plan, group)
        : offlineModel(plan, group);
      runs.push(
        await replayGroup(archive, model, {
          brief: buildBrief,
          notifications,
          resume: values.resume,
          stopAfter,
        })
      );
    }
    const work = keep ? runs.map(({ root, group }) => ({ root, group })) : undefined;
    if (runs.some((run) => run.outcome === "paused")) {
      console.log(JSON.stringify({ formalRelease: false, review: "not-opened", runs }, null, 2));
      return;
    }
    const fixture = input.length ? null : await import("../fixtures/HistoryAnswers.js");
    const result = reviewHistory(plan, runs, () =>
      fixture ? fixture.labels : readJsonFile(input[2], "Answers.json")
    );
    console.log(
      JSON.stringify(
        {
          ...result,
          work,
          results: result.results.map(({ days, ...report }) => ({
            ...report,
            sealedDays: days.length,
            ...(values.details ? { days } : {}),
          })),
        },
        null,
        2
      )
    );
    if (result.results.some((r) => r.check !== "satisfied")) process.exitCode = 2;
  } finally {
    if (!keep && runs.length) {
      for (const run of runs) await moveToSystemTrash(run.root);
    }
  }
}

void main().catch(() => {
  console.error("历史回放未完成。请核对材料与评审摘要、分组模型、隔离目录和断点。没有签发放行。");
  process.exitCode = 1;
});
