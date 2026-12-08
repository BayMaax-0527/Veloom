import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LoomKernel } from "../packages/context-loom/src/Kernel.js";
import { GLOBAL_LOOM_ID, type LoomExecutionPlanSpec } from "../packages/shared/src/Types.js";
import {
  buildTodoQuickContext,
  computeTodoCategoryCounts,
  extractUserTodoNotes,
  filterTodosByCategory,
  isActionSnoozed,
  nextFridayIso,
} from "../packages/ui/src/components/TodoReviewHubHelpers.js";

test("manual notes, plan handoff and snooze views preserve the actual action data", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-todo-editor-"));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
  try {
    const todo = kernel.createManualTodo({ title: "同一文字", notes: "同一文字", domainScope: "personal" });
    assert.equal(extractUserTodoNotes(todo), todo.title);
    const renamed = kernel.updateManualTodo({
      actionId: todo.actionId, title: "新标题", notes: extractUserTodoNotes(todo), domainScope: "personal",
    });
    assert.equal(renamed.reasoningView.goal, "同一文字");

    const start = Date.parse("2026-12-11T08:00:00Z");
    const snoozed = kernel.snoozeAction(todo.actionId, new Date(start + 500).toISOString());
    assert.equal(computeTodoCategoryCounts([snoozed], start).snoozed, 1);
    assert.equal(computeTodoCategoryCounts([snoozed], start + 500).personal, 1);
    assert.deepEqual(filterTodosByCategory([snoozed], "snoozed", "", start + 500), []);
    assert.equal(isActionSnoozed({ ...snoozed, status: "completed_manually" }, start), false);

    const plan: LoomExecutionPlanSpec = {
      category: "document", summary: "保存的摘要", steps: ["核对引文"],
      deliverables: [{ path: "报告.md", description: "整理实测记录" }], acceptanceCriteria: ["可追溯"],
    };
    const original = { ...plan, summary: "原方案" };
    const action = { ...todo, actionKind: "plan" as const, executionPlan: plan, aiExecutionPlan: original };
    const prompt = buildTodoQuickContext(action).text;
    for (const text of [plan.summary, "核对引文", "报告.md", "整理实测记录", "可追溯"]) {
      assert.ok(prompt.includes(text));
    }
    assert.ok(!prompt.includes(original.summary));
    assert.ok(buildTodoQuickContext({ ...action, executionPlan: null }).text.includes(original.summary));
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("本周五 stays on this Friday Mon-Fri and moves to upcoming Friday on Sat-Sun", (t) => {
  const monday = new Date(2026, 11, 7, 12);
  t.mock.timers.enable({ apis: ["Date"], now: monday.getTime() });
  for (let day = 0; day < 7; day += 1) {
    t.mock.timers.setTime(new Date(2026, 11, 7 + day, 12).getTime());
    assert.equal(nextFridayIso(), day <= 4 ? "2026-12-11" : "2026-12-18");
  }
});
