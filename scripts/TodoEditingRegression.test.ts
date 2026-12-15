import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GLOBAL_LOOM_ID,
  type LoomActionItem,
  type LoomExecutionPlanSpec,
} from "../packages/shared/src/Types.js";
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

function makeManualTodo(opts: {
  title: string;
  notes: string;
  domainScope: "work" | "personal";
  dueAt?: string | null;
}): LoomActionItem {
  return {
    actionId: "manual-todo-1",
    projectId: GLOBAL_LOOM_ID,
    actionKind: "todo",
    origin: "user",
    domainScope: opts.domainScope,
    status: "pending",
    dueAt: opts.dueAt ?? null,
    snoozedUntil: null,
    title: opts.title,
    shortLabel: "",
    ownerPrincipal: "owner",
    reasoningView: {
      origin: "用户自建",
      goal: opts.notes,
      considerations: "",
      appliedRules: [],
      risks: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: "manual-1",
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    updatedAt: "2026-12-10T01:00:00.000Z",
  };
}

test("manual notes, plan handoff and snooze views preserve the actual action data", () => {
  const todo = makeManualTodo({ title: "同一文字", notes: "同一文字", domainScope: "personal" });
  assert.equal(extractUserTodoNotes(todo), todo.title);
  const renamed: LoomActionItem = {
    ...todo,
    title: "新标题",
    reasoningView: { ...todo.reasoningView, goal: extractUserTodoNotes(todo) },
  };
  assert.equal(renamed.reasoningView.goal, "同一文字");

  const start = Date.parse("2026-12-11T08:00:00Z");
  const snoozed: LoomActionItem = { ...todo, snoozedUntil: new Date(start + 500).toISOString() };
  assert.equal(computeTodoCategoryCounts([snoozed], start).snoozed, 1);
  assert.equal(computeTodoCategoryCounts([snoozed], start + 500).personal, 1);
  assert.deepEqual(filterTodosByCategory([snoozed], "snoozed", "", start + 500), []);
  assert.equal(isActionSnoozed({ ...snoozed, status: "completed_manually" }, start), false);

  const plan: LoomExecutionPlanSpec = {
    category: "document",
    summary: "保存的摘要",
    steps: ["核对引文"],
    deliverables: [{ path: "报告.md", description: "整理实测记录" }],
    acceptanceCriteria: ["可追溯"],
  };
  const original = { ...plan, summary: "原方案" };
  const action = { ...todo, actionKind: "plan" as const, executionPlan: plan, aiExecutionPlan: original };
  const prompt = buildTodoQuickContext(action).text;
  for (const text of [plan.summary, "核对引文", "报告.md", "整理实测记录", "可追溯"]) {
    assert.ok(prompt.includes(text));
  }
  assert.ok(!prompt.includes(original.summary));
  assert.ok(buildTodoQuickContext({ ...action, executionPlan: null }).text.includes(original.summary));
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
  const dueAt = "2026-12-10T23:59:59.123+08:00";
  let current = makeManualTodo({ title: "原题", domainScope: "work", dueAt, notes: "原备注" });
  let rejectWrite = false;
  type UpdatePayload = {
    actionId: string;
    title: string;
    domainScope: "work" | "personal";
    dueAt?: string | null;
    notes?: string;
  };
  const writes: UpdatePayload[] = [];
  const errors: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: () => 0,
      clearTimeout: () => {},
      veloom: {
        loom2: {
          updateManualTodo: async (input: UpdatePayload) => {
            writes.push(input);
            if (rejectWrite) throw new Error("写入失败");
            current = {
              ...current,
              title: input.title,
              domainScope: input.domainScope,
              dueAt: input.dueAt === undefined ? current.dueAt : input.dueAt,
              reasoningView: { ...current.reasoningView, goal: input.notes ?? "" },
            };
            return current;
          },
        },
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  await import("../packages/ui/src/components/EditorDrafts.js");
  const flushBeforeQuit = window.veloomFlushEditorDrafts!;
  let flush!: () => Promise<boolean>;
  function Editor({ title, date }: { title: string; date: string }) {
    flush = useTodoAutoSave({
      action: current,
      targetProjectId: GLOBAL_LOOM_ID,
      isClosed: false,
      isUserEditableTodo: true,
      userEditDirty: true,
      editTitle: title,
      editDomain: "personal",
      editDueDate: date,
      editNotes: "新备注",
      onRefresh: async () => {},
      onError: (msg) => errors.push(msg),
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
  assert.equal(current.reasoningView.goal, "原备注");
  rejectWrite = false;
  assert.equal(await flushBeforeQuit(), true);
  assert.equal(current.reasoningView.goal, "新备注");
  assert.equal(current.dueAt, dueAt);
  assert.equal(current.domainScope, "personal");
  renderToStaticMarkup(createElement(Editor, { title: "改题", date: "2026-12-12" }));
  assert.equal(await flush(), true);
  assert.equal(current.dueAt, "2026-12-12T18:00:00");
  renderToStaticMarkup(createElement(Editor, { title: "改题", date: "" }));
  assert.equal(await flush(), true);
  assert.equal(current.dueAt, null);
});
