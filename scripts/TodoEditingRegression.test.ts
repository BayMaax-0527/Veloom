import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LoomKernel } from "../packages/context-loom/src/Kernel.js";
import { GLOBAL_LOOM_ID, type LoomExecutionPlanSpec } from "../packages/shared/src/Types.js";
import { flushAllAutoSaves, registerAutoSaveFlush } from "../packages/ui/src/components/AutoSaveRegistry.js";
import { useTodoAutoSave } from "../packages/ui/src/components/UseTodoAutoSave.js";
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

test("leaving or quitting waits for valid manual edits and preserves the original deadline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-todo-flush-"));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
  t.after(() => { kernel.close(); rmSync(dir, { recursive: true, force: true }); });
  const dueAt = "2026-12-10T23:59:59.123+08:00";
  const todo = kernel.createManualTodo({ title: "原题", domainScope: "work", dueAt, notes: "原备注" });
  let rejectWrite = false;
  const writes: Array<Parameters<LoomKernel["updateManualTodo"]>[0]> = [];
  const errors: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setTimeout: () => 0,
    clearTimeout: () => {},
    veloom: { loom2: { updateManualTodo: async (input: typeof writes[number]) => {
      writes.push(input);
      if (rejectWrite) throw new Error("写入失败");
      return kernel.updateManualTodo(input);
    } } },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  await import("../packages/ui/src/components/EditorDrafts.js");
  const flushBeforeQuit = window.veloomFlushEditorDrafts!;
  let flush!: () => Promise<boolean>;
  function Editor({ title, date }: { title: string; date: string }) {
    flush = useTodoAutoSave({
      action: kernel.getAction(todo.actionId), targetProjectId: GLOBAL_LOOM_ID, isClosed: false,
      isUserEditableTodo: true, userEditDirty: true, editTitle: title, editDomain: "personal",
      editDueDate: date, editNotes: "新备注", isDraftAction: false, draftDirty: false,
      senderChanged: false, draftBuffer: "", isMailDraft: false, mailAccountId: "", onClearDraftDirty: () => {},
      isPlanAction: false, planDirty: false, planChangeKey: "", buildPlanSpec: () => null,
      onClearPlanDirty: () => {}, onRefresh: async () => {}, onError: (msg) => errors.push(msg),
    }).flushUserTodo;
    return null;
  }
  t.after(registerAutoSaveFlush(() => flush(), "todo"));
  const date = dueAt.slice(0, 10);
  renderToStaticMarkup(createElement(Editor, { title: " ", date }));
  assert.equal(await flushAllAutoSaves("todo"), false);
  assert.equal(writes.length, 0);
  assert.deepEqual(errors, ["待办标题不能为空"]);

  renderToStaticMarkup(createElement(Editor, { title: "改题", date }));
  rejectWrite = true;
  assert.equal(await flushBeforeQuit(), false);
  assert.equal(kernel.getAction(todo.actionId)?.reasoningView.goal, "原备注");
  rejectWrite = false;
  assert.equal(await flushBeforeQuit(), true);
  const saved = kernel.getAction(todo.actionId)!;
  assert.equal(saved.reasoningView.goal, "新备注");
  assert.equal(saved.dueAt, dueAt);
  assert.equal(saved.domainScope, "personal");
  renderToStaticMarkup(createElement(Editor, { title: "改题", date: "2026-12-12" }));
  assert.equal(await flush(), true);
  assert.equal(kernel.getAction(todo.actionId)?.dueAt, "2026-12-12T18:00:00");
  renderToStaticMarkup(createElement(Editor, { title: "改题", date: "" }));
  assert.equal(await flush(), true);
  assert.equal(kernel.getAction(todo.actionId)?.dueAt, null);
});
