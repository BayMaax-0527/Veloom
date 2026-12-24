import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildFallbackWelcomeGreetings,
  buildWelcomeContextSnapshot,
} from "../packages/shared/src/WelcomeGreetingHelpers.js";
import { addReference, syncMatterReferences } from "../packages/ui/src/app/AppTypes.js";
import { useAppNavigation, type UseAppNavigationParams } from "../packages/ui/src/app/UseAppNavigation.js";
import { useChatActions, type UseChatActionsParams } from "../packages/ui/src/app/UseChatActions.js";
import {
  recordRecentPaletteItem,
  loadRecentPaletteItems,
} from "../packages/ui/src/app/WorkspaceSessionStorage.js";
import { ChatWelcomeLaunchpad } from "../packages/ui/src/components/ChatWelcomeLaunchpad.js";
import { saveBeforeLoomScopeChange } from "../packages/ui/src/components/LoomEditorSaves.js";
import { useTodoAutoSave } from "../packages/ui/src/components/UseTodoAutoSave.js";
import { flushAllAutoSaves, registerAutoSaveFlush } from "../packages/ui/src/components/AutoSaveRegistry.js";
import { LoomStarMapCanvas } from "../packages/ui/src/components/LoomStarMapCanvas.js";
import { CoreProposalCard } from "../packages/ui/src/components/CoreProposalCard.js";
import { Versions } from "../packages/ui/src/components/LoomWorkbenchV2DocDetail.js";
import { ComposerContextBar } from "../packages/ui/src/components/ComposerMenus.js";
import { ComposerAttachmentRail } from "../packages/ui/src/components/ChatAttachments.js";
import { TodoCatalogList } from "../packages/ui/src/components/TodoCatalogList.js";
import {
  buildWelcomeLaunchpadCards,
  insertWelcomePrompt,
  welcomeReference,
} from "../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import {
  currentSuggestions,
  editablePreview,
  pendingJudgment,
  previewChange,
  progressWarning,
  requestFor,
  toSnapshot,
  type RequestTicket,
} from "../packages/ui/src/components/CoreOverview.js";
import type {
  CoreDocument,
  CoreProgress,
  CoreProposal,
  CoreRevision,
  SourceCoverage,
} from "../packages/shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../packages/shared/src/Types.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import { registerHooks } from "node:module";
import { RightContentCatalog } from "../packages/ui/src/components/RightContentCatalog.js";
import {
  mailAccountStatus,
  OfficeConnectorsPanel,
  type OfficeConnectorsPanelProps,
} from "../packages/ui/src/components/OfficeConnectorsPanel.js";
import { noon, owner } from "./fixtures/CoreSamples.js";

function fakeWindow(t: TestContext, props: object = {}) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      innerWidth: 1200,
      setTimeout: () => 1,
      clearTimeout: () => {},
      ...props,
    },
  });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "window", before);
    else Reflect.deleteProperty(globalThis, "window");
  });
}
const proposal: CoreProposal = {
  id: "request",
  request: "ask",
  title: "核对交付范围",
  target: "原邮件",
  kind: "draft",
  due: "周三前",
  priority: "high",
  refs: ["ask"],
  risk: "仅发指定对象",
  options: [],
  body: "待审正文",
  edited: false,
  state: "preview",
  why: "在本人职责内",
};
const doc: CoreDocument = {
  id: "a",
  title: "人员盘点",
  body: "日期有调整",
  domain: "work",
  status: "current",
  revision: 2,
  author: "model",
  createdAt: noon,
  note: "",
  period: "本期",
  group: "渠道组",
  topic: "任务",
  evidence: [
    {
      id: "ask",
      source: "sent",
      locator: "inbox/1",
      version: "v1",
      origin: "original",
      when: noon,
      title: "核对交付范围",
      actor: "王明",
      quote: "陈澈，请核对交付范围。",
      start: 0,
      end: "陈澈，请核对交付范围。".length,
      type: "request",
      subject: "陈澈",
      value: "核对交付范围",
      attribute: "交付范围",
      effective: "",
      positions: [],
    },
  ],
  links: [],
  conclusion: "时间调整到周五",
  unknowns: [],
  reasons: [],
  proposals: [proposal],
  decisions: [],
};
const complete: SourceCoverage = {
  source: "sent",
  category: "sent",
  status: "complete",
  label: "样本邮箱 · 已发送",
  from: noon,
  until: noon,
  received: 2,
  blocks: 2,
  processed: 2,
  gaps: [],
};
const progress: CoreProgress = {
  runId: "active",
  startedAt: noon,
  stage: "S3",
  status: "completed",
  issues: [],
  calls: [],
};
function renderMap(...documents: CoreDocument[]) {
  return renderToStaticMarkup(
    createElement(LoomStarMapCanvas, { documents, sources: [complete], open() {}, focus() {} })
  );
}

test("Loom overview and detail distinguish incomplete stages, interrupted reads, missing blocks and obsolete previews", () => {
  const state = { coverage: [complete], progress, documents: [doc] };
  assert.equal(progressWarning(state), "");
  const options = { scopeIssue: "原工作区已移除，请重新核对范围" };
  assert.equal(
    progressWarning({
      ...state,
      options,
      progress: { ...progress, status: "partial", issues: ["来源未核实"] },
    }),
    options.scopeIssue
  );
  assert.match(
    progressWarning({ ...state, options, coverage: [{ ...complete, status: "failed" }] }),
    /已发送未完整读取.*原工作区已移除/
  );
  const missing = {
    ...state,
    coverage: [{ ...complete, status: "failed" as const, received: 0, blocks: 0, processed: 0 }],
  };
  assert.match(progressWarning(missing), /已发送未完整读取/);
  assert.match(progressWarning({ ...state, coverage: [{ ...complete, processed: 1 }] }), /1 段未归纳/);
  assert.match(progressWarning({ ...state, progress: { ...progress, status: "interrupted" } }), /中断/);
  assert.match(
    progressWarning({ ...state, progress: { ...progress, status: "failed", issues: ["授权改变"] } }),
    /授权改变/
  );
  const noConclusion = { ...doc, conclusion: "", proposals: [] };
  const draftPending = { ...doc, proposals: [{ ...proposal, state: "pending" as const }] };
  assert.match(progressWarning({ ...state, documents: [noConclusion, draftPending] }), /2 个事项/);
  const recheck = { ...doc, pendingStage: "S3" as const };
  const incompletePreview = { ...doc, pendingStage: "S4" as const };
  assert.match(pendingJudgment(recheck), /判断尚未完成/);
  assert.match(pendingJudgment(incompletePreview), /预览尚未完成/);
  assert.match(renderMap(noConclusion), /判断尚未完成/);
  assert.doesNotMatch(renderMap(noConclusion), /暂无行动建议|无需本人处理/);
  assert.match(renderMap(draftPending), /预览尚未完成/);
  assert.match(renderMap({ ...doc, proposals: [{ ...proposal, state: "changed" }] }), /旧预览已失效/);
  assert.equal(
    pendingJudgment({ ...doc, proposals: [{ ...proposal, state: "pending", kind: "decision" }] }),
    ""
  );
  assert.equal(currentSuggestions({ ...doc, status: "pending" }).length, 0);
  assert.equal(editablePreview(proposal), true);
  assert.equal(editablePreview({ ...proposal, kind: "patch" }), false);
  assert.equal(editablePreview({ ...proposal, state: "changed" }), false);
});

test("Loom panorama retains six urgent recommendations, ranks priorities, marks sensitive content and hides stale actions", () => {
  const urgent = Array.from({ length: 6 }, (_, i) => ({
    ...proposal,
    id: "urgent" + i,
    title: "尽快办理" + i,
    priority: "critical" as const,
  }));
  const other = { ...doc, id: "b", title: "普通事项", proposals: [] };
  const rows = renderMap(other, {
    ...doc,
    proposals: [proposal, ...urgent, { ...proposal, id: "changed", state: "changed", title: "失效建议" }],
  });
  assert.equal(rows.match(/尽快办理/g)?.length, urgent.length);
  assert.ok(rows.indexOf(doc.title) < rows.indexOf(other.title));
  assert.ok(rows.indexOf("尽快办理") < rows.indexOf(proposal.title));
  assert.match(rows, /周三前/);
  assert.match(rows, /可能含敏感信息/);
  assert.doesNotMatch(rows, /失效建议/);
});

test("An answered request removes a clean preview while the live draft keeps its sensitivity warning and editor", (t) => {
  fakeWindow(t, { veloom: { loom2: { core: {} } } });
  const props = { doc, proposal, busy: false, editing: true, open() {}, setEditor() {}, async run() {} };
  const live = renderToStaticMarkup(createElement(CoreProposalCard, props));
  assert.match(live, /可能含敏感信息，请核对外发范围/);
  assert.match(live, /<textarea[^>]*>待审正文/);
  const withdrawn = renderToStaticMarkup(
    createElement(CoreProposalCard, {
      ...props,
      withdrawn: true,
      proposal: { ...proposal, state: "changed" },
    })
  );
  assert.equal(withdrawn, "");
});

test("T5 preview history compares the actual edit even when the document body did not change", () => {
  const edit = { id: "mail", title: "回复原信", target: "原收件人", before: "人工修改前", body: "本人新稿" };
  const latest: CoreRevision = { ...doc, author: "human", editedPreview: edit };
  const entries: CoreRevision[] = [{ ...doc, revision: 1 }, latest];
  const html = renderToStaticMarkup(createElement(Versions, { entries, head: latest, onClose() {} }));
  assert.match(html, /<del[^>]*>人工修改前/);
  assert.match(html, /<ins[^>]*>本人新稿/);
  assert.match(html, /历史预览可能含敏感信息/);
  assert.match(html, /事项标题和正文未变化/);
  assert.doesNotMatch(html, /签发结果仍待核实/);
  const pending = renderToStaticMarkup(
    createElement(Versions, {
      entries: [entries[0], { ...latest, unresolvedDelivery: true }],
      head: latest,
      onClose() {},
    })
  );
  assert.match(pending, /<option[^>]*>v2[^<]*签发结果待核实[^<]*<\/option>/);
  assert.match(pending, /当时的签发结果仍待核实.*旧签发已失效.*不会重新执行/);
  assert.doesNotMatch(pending, /<button[^>]*>[^<]*(?:签发|重试|核实)/);
  const withoutBefore = { id: "mail", title: "回复原信", target: "其他收件人", body: "另一封信" };
  entries.push({ ...latest, revision: 3, editedPreview: withoutBefore });
  assert.equal(previewChange(entries, 2)?.before, undefined, "different target cannot become previous text");
  entries.push({ ...latest, revision: 4, editedPreview: { ...withoutBefore, body: "又改一次" } });
  assert.equal(previewChange(entries, 3)?.before, "另一封信");
});

test("T5 retries preserve identity only for the same document, version, proposal and text", () => {
  const ticket: { current: RequestTicket | null } = { current: null };
  const attempt = { id: "a", revision: 1, proposal: "proposal", body: "第一版" };
  const first = requestFor(ticket, attempt);
  assert.deepEqual(requestFor(ticket, { ...attempt }), first);
  for (const change of [{ id: "b" }, { revision: 2 }, { proposal: "other" }, { body: "第二版" }]) {
    const old = requestFor(ticket, attempt);
    assert.notEqual(requestFor(ticket, { ...attempt, ...change }).requestId, old.requestId);
  }
});

test("T5 leaving a document waits for a successful save and superseded navigation cannot change the tab", async (t) => {
  fakeWindow(t);
  let nav!: ReturnType<typeof useAppNavigation>;
  const tabs: string[] = [];
  const finishes: Array<(ok: boolean) => void> = [];
  t.after(registerAutoSaveFlush(() => new Promise((resolve) => finishes.push(resolve)), "loom"));
  function Host() {
    const params: Partial<UseAppNavigationParams> = {
      navTab: "loom",
      setQuickOpen: () => {},
      selectTab: (tab) => tabs.push(typeof tab === "string" ? tab : tab("loom")),
      confirmDiscardLoomDirty: () => flushAllAutoSaves("loom"),
      setMessageTarget: () => {},
    };
    nav = useAppNavigation(params as UseAppNavigationParams);
    return null;
  }
  renderToStaticMarkup(createElement(Host));
  const blocked = nav.setNavTab("chat");
  assert.deepEqual(tabs, []);
  finishes.shift()!(false);
  assert.equal(await blocked, false);
  const stale = nav.setNavTab("todo");
  const latest = nav.setNavTab("chat");
  finishes.shift()!(true);
  finishes.shift()!(true);
  assert.equal(await stale, false);
  assert.equal(await latest, true);
  assert.deepEqual(tabs, ["chat"]);
});

test("Welcome inserts a removable, id-scoped reference without a document body or service credentials", () => {
  const options = {
    projects: [],
    mail: [],
    selection: owner,
    revision: 1,
    provider: "test",
    model: "fixture",
    enabled: true,
  };
  const docs = toSnapshot({
    documents: [doc, { ...doc, id: "b", title: "其他资料" }],
    coverage: [complete],
    actions: [],
    options,
  }).docs;
  const [card] = buildWelcomeLaunchpadCards({ actions: [], docs, recentFiles: [], recentRuns: [] });
  const [first, second] = card.rows.map(welcomeReference);
  const [a, b] = card.rows.map((r) => r.chatPrompt!);
  const composed = insertWelcomePrompt("我的问题", a);
  assert.equal(insertWelcomePrompt(insertWelcomePrompt(composed, a), b), composed);
  assert.equal(composed, "我的问题\n\n" + a);
  assert.doesNotMatch(composed, /人员盘点|其他资料/);
  assert.ok(first && second);
  assert.deepEqual(first, { id: "loom2:a", kind: "loom_note", name: doc.title });
  const [current] = syncMatterReferences([{ ...first, name: "旧标题", previewText: "旧文" }], [doc]);
  assert.deepEqual(current, { ...first, sourceLabel: "可能含敏感信息" });
  const sensitive = renderToStaticMarkup(
    createElement(ComposerAttachmentRail, { attachments: [current], onRemove() {} })
  );
  assert.match(sensitive, /可能含敏感信息/);
  assert.deepEqual(syncMatterReferences([first, second], [{ ...doc, status: "history" }]), []);
  assert.deepEqual(syncMatterReferences([first, second], []), []);
  const one = addReference(addReference([], first), first);
  const both = addReference(one, second);
  assert.equal(one.length, 1);
  assert.equal(both.length, 2);
  const rail = renderToStaticMarkup(
    createElement(ComposerAttachmentRail, { attachments: both, onRemove() {} })
  );
  assert.match(rail, /移除Loomi 引用 人员盘点/);
  assert.match(rail, /移除Loomi 引用 其他资料/);
  assert.doesNotMatch(rail, /日期有调整/);
  const menu = renderToStaticMarkup(
    createElement(ComposerContextBar, {
      variant: "hero",
      projectRoot: "/project",
      projectName: "样本",
      open: true,
      isStreaming: false,
      attachments: one,
      onChangeAttachments() {},
      onOpenChange() {},
      onBeforeOpen() {},
      allFileCandidates: [],
      allLoomCandidates: docs.map((d) => ({
        id: "loom2:" + d.docId,
        kind: "loom_note" as const,
        name: d.title,
        subtitle: "",
      })),
    })
  );
  assert.equal(menu.match(/role="menuitemcheckbox" aria-checked="true"/g)?.length, 1);
  assert.equal(menu.match(/role="menuitemcheckbox" aria-checked="false"/g)?.length, 1);
});

test("Todo list highlights urgent and sensitive previews, manual editing reaches the real strict command with exact notes", async (t) => {
  const h = setUp(t);
  const task = changeTask(h.journal, {
    op: "create",
    title: "初稿",
    domainScope: "work",
    dueAt: "2026-12-10T23:59:59+08:00",
  });
  const actions = listTasks(h.journal, [doc]);
  assert.deepEqual(
    listTasks(h.journal, [{ ...doc, evidence: [] }]).filter((a) => a.origin === "ai"),
    []
  );
  const snapshot = buildWelcomeContextSnapshot({
    actions: actions.slice(0, 1),
    docs: [],
    now: new Date(noon),
  });
  assert.equal(snapshot.topTodos[0].title, "核对交付范围");
  const greetings = buildFallbackWelcomeGreetings(snapshot);
  assert.ok(greetings.some((s) => s.includes("「核对交付范围」") && s.includes("草稿")));
  assert.ok(!greetings.some((s) => s.includes("周三前」")));
  const html = renderToStaticMarkup(
    createElement(TodoCatalogList, {
      actions,
      documents: [doc],
      activeCategory: "open",
      nowMs: Date.parse(noon),
      searchQuery: "",
      runningCycle: false,
      onSearchQueryChange() {},
      onSelectAction() {},
      onStartCreate() {},
      onRefresh() {},
      async onRunFastCycle() {},
      onOpenLoomPanorama() {},
      async onCompleteTodo() {},
      async onDeleteTodo() {},
    })
  );
  assert.match(html, /可能含敏感信息/);
  assert.match(html, /重要/);
  assert.match(html, /周三前/);
  assert.doesNotMatch(html, /标记「核对交付范围」为已完成|删除「核对交付范围」/);
  assert.match(html, /标记「初稿」为已完成/);
  let saved!: LoomActionItem;
  let flush!: () => Promise<boolean>;
  const input = "  缩进保留\n\n  第二段";
  fakeWindow(t, {
    veloom: {
      loom2: {
        updateManualTodo: async (data: object) => {
          saved = changeTask(h.journal, { ...data, op: "update" });
          return saved;
        },
      },
    },
  });
  function Form() {
    flush = useTodoAutoSave({
      targetProjectId: task.projectId,
      action: task,
      isUserEditableTodo: true,
      isClosed: false,
      editDomain: "personal",
      editTitle: "终稿",
      editNotes: input,
      editDueDate: "2026-12-10",
      userEditDirty: true,
      async onRefresh() {},
      onError(msg) {
        assert.fail(msg);
      },
    }).flushUserTodo;
    return null;
  }
  renderToStaticMarkup(createElement(Form));
  assert.ok(await flush());
  assert.equal(saved.title, "终稿");
  assert.equal(saved.domainScope, "personal");
  assert.equal(saved.dueAt, task.dueAt);
  assert.equal(saved.reasoningView.goal, input);
});

test("Welcome AI recommendations stay reviewable without turning their titles into unsent text", (t) => {
  const h = setUp(t);
  changeTask(h.journal, { op: "create", domainScope: "work", title: "本人工作笔记" });
  const actions = listTasks(h.journal, [doc]);
  const cards = buildWelcomeLaunchpadCards({
    actions,
    docs: [],
    recentFiles: [],
    recentRuns: [],
    now: new Date(noon),
  });
  const ai = cards[0].rows.find((row) => row.id === proposal.id)!;
  assert.deepEqual(ai.target, { kind: "todo", actionId: proposal.id });
  assert.equal(ai.badge, "可能含敏感信息");
  assert.equal(ai.chatPrompt, undefined);
  const markup = renderToStaticMarkup(
    createElement(ChatWelcomeLaunchpad, {
      cards,
      onOpenHeader() {},
      onOpenRow() {},
      onInsertPrompt() {},
    })
  );
  assert.match(markup, /核对交付范围/);
  assert.doesNotMatch(markup, /将「核对交付范围」带入当前对话/);
  assert.match(markup, /将「本人工作笔记」带入当前对话/);
});

test("Palette history cannot persist or redisplay sensitive matter and AI suggestion labels after revocation", (t) => {
  const storage = new Map<string, string>();
  fakeWindow(t, {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  recordRecentPaletteItem({ id: "session:p", kind: "session", targetId: "p", title: "保留个人对话" });
  recordRecentPaletteItem({
    id: "loom:a",
    kind: "loom",
    targetId: "a",
    title: doc.title,
    subtitle: doc.body,
  });
  recordRecentPaletteItem({
    id: "todo:request",
    kind: "todo",
    targetId: "request",
    title: proposal.title,
    subtitle: proposal.body,
  });
  assert.doesNotMatch([...storage.values()].join(), /人员盘点|日期有调整|核对交付范围|待审正文/);
  assert.deepEqual(
    loadRecentPaletteItems().map((item) => item.title),
    ["保留个人对话"]
  );
  const h = setUp(t);
  const manual = changeTask(h.journal, { op: "create", domainScope: "work", title: "手动待办" });
  recordRecentPaletteItem({
    id: "todo:" + manual.actionId,
    kind: "todo",
    targetId: manual.actionId,
    title: manual.title,
  });
  const actions = listTasks(h.journal, [doc]);
  const restored = loadRecentPaletteItems({ documents: [{ ...doc, title: "新版" }], actions });
  assert.deepEqual(
    restored.map((item) => item.title),
    ["手动待办", proposal.title, "新版", "保留个人对话"]
  );
  const disabled = loadRecentPaletteItems({ documents: [], actions: [manual] });
  assert.deepEqual(
    disabled.map((item) => item.title),
    ["手动待办", "保留个人对话"]
  );
  // Old cached display strings must disappear even before a new item is recorded.
  const [key, raw] = [...storage][0];
  storage.set(key, raw.replace('"title":""', '"title":"旧标题","subtitle":"旧的敏感摘要"'));
  assert.deepEqual(loadRecentPaletteItems({ documents: [], actions: [manual] }), disabled);
  assert.doesNotMatch(storage.get(key)!, /旧标题|旧的敏感摘要/);
});

function projectHarness(t: TestContext, tab: "chat" | "loom" = "chat", projectId: string | null = "old") {
  const changes: string[] = [];
  const next = { id: "next", name: "Other", path: "/other", createdAt: noon, lastOpenedAt: noon };
  const pendingJumpSessionIdRef = { current: null as string | null };
  fakeWindow(t, {
    veloom: {
      projects: {
        remove: async (id: string) => {
          changes.push("remove:" + id);
        },
        list: async () => [next],
        pickAndOpen: async () => next,
        ensureDefault: async () => {
          changes.push("create default");
          return next;
        },
      },
    },
  });
  let nav!: ReturnType<typeof useAppNavigation>;
  let actions!: ReturnType<typeof useChatActions>;
  function Host() {
    const data: Partial<UseAppNavigationParams> = {
      activeProjectId: projectId,
      projects: [next],
      navTab: tab,
      setQuickOpen() {},
      setSearchQuery() {},
      setMessageTarget() {},
      setActiveProjectId: (id) => changes.push("project:" + id),
      selectTab: (tab) => changes.push("nav:" + tab),
      confirmDiscardLoomDirty: () => flushAllAutoSaves("loom"),
    };
    nav = useAppNavigation(data as UseAppNavigationParams);
    const chat: Partial<UseChatActionsParams> = {
      ...data,
      ...nav,
      pendingJumpSessionIdRef,
      setProjects() {},
      rightTabsByProject: { current: new Map() },
      openSpaceFile: nav.openSpaceFileInProject,
      quickInput: "测试",
      quickSources: [],
      quickAttachments: [],
      quickPrompt: () => "测试",
      activeSessionId: null,
      activeSessionRef: { current: null },
      setErrorText() {},
    };
    actions = useChatActions(chat as UseChatActionsParams);
    return null;
  }
  renderToStaticMarkup(createElement(Host));
  return { nav, actions, changes, pendingJumpSessionIdRef };
}

test("A failed right-pane save blocks project switches from the sidebar, picker, search, file and project removal", async (t) => {
  const { nav, actions, changes, pendingJumpSessionIdRef } = projectHarness(t);
  t.after(registerAutoSaveFlush(async () => false, "workbench"));
  const result = await nav.selectProject("next");
  await nav.openSpaceFileInProject("/other/file.md", "next");
  await actions.handlePickProject();
  await actions.handleOpenSearchItem(
    { id: "s", kind: "session", title: "另一对话", subtitle: "", targetId: "s", projectId: "next" },
    ""
  );
  await actions.handleRemoveProject("old");
  assert.deepEqual(changes, []);
  assert.equal(result, false);
  assert.equal(pendingJumpSessionIdRef.current, null);
});

test("Removing a source from another project cannot discard a failed main Loom edit", async (t) => {
  const { actions, changes } = projectHarness(t, "loom");
  t.after(registerAutoSaveFlush(async () => false, "loom"));
  await actions.handleRemoveProject("next");
  assert.deepEqual(changes, []);
});

test("A delayed right Loom save only allows the latest cross-project jump to unmount it", async (t) => {
  const { nav, changes } = projectHarness(t);
  const finishes: Array<(saved: boolean) => void> = [];
  t.after(registerAutoSaveFlush(() => new Promise((resolve) => finishes.push(resolve)), "loomPane"));
  const stale = nav.selectProject("other");
  const latest = nav.selectProject("next");
  assert.deepEqual(changes, []);
  assert.equal(finishes.length, 2);
  finishes[1](true);
  assert.equal(await latest, true);
  finishes[0](true);
  assert.equal(await stale, false);
  assert.deepEqual(changes, ["project:next"]);
});

test("A hidden Loom draft blocks scope changes without interfering with unrelated files or ordinary navigation", async (t) => {
  const { nav, actions, changes } = projectHarness(t);
  let files = 0;
  let blocked = true;
  t.after(
    registerAutoSaveFlush(async () => {
      files++;
      return false;
    }, "workbench")
  );
  t.after(registerAutoSaveFlush(async () => !blocked, "loomPane"));
  assert.equal(await nav.setNavTab("chat", "old"), true);
  assert.equal(await nav.selectProject("old"), true);
  assert.equal(await saveBeforeLoomScopeChange(), false);
  await actions.handleRemoveProject("next");
  assert.deepEqual(changes, []);
  blocked = false;
  assert.equal(await saveBeforeLoomScopeChange(), true);
  assert.equal(files, 0);
  assert.equal(await nav.setNavTab("schedules", "next"), false);
  assert.equal(files, 1);
  assert.deepEqual(changes, []);
});

test("A saved right pane lets the search pick the other project and its pending session", async (t) => {
  const { actions, changes, pendingJumpSessionIdRef } = projectHarness(t);
  t.after(registerAutoSaveFlush(async () => true, "loomPane"));
  await actions.handleOpenSearchItem(
    { id: "s", kind: "session", title: "另一对话", subtitle: "", targetId: "s", projectId: "next" },
    ""
  );
  assert.deepEqual(changes, ["project:next"]);
  assert.equal(pendingJumpSessionIdRef.current, "s");
});

test("First Quick Chat cannot unmount an unsaved projectless Loom pane by creating a default workspace", async (t) => {
  const { actions, changes } = projectHarness(t, "loom", null);
  t.after(registerAutoSaveFlush(async () => false, "loomPane"));
  await actions.handleSend(true);
  assert.deepEqual(changes, []);
});
test("T1 no-card sensitive matter keeps a visible warning, question and original title across narrow references", (t) => {
  const h = setUp(t);
  const title = "运营组 · 2026年四季度 · 人才盘点";
  const topicFirst = "人才盘点 · 运营组 · 2026年四季度";
  const closed = { ...doc, title, proposals: [], risk: "限制披露的名册" };
  const clean = { ...closed, id: "clean", title: "手写标题 · 核对", risk: "" };
  const options = {
    projects: [],
    mail: [],
    selection: owner,
    revision: 1,
    provider: "test",
    model: "fixture",
    enabled: true,
  };
  const docs = toSnapshot({ documents: [closed, clean], coverage: [complete], actions: [], options }).docs;
  assert.deepEqual(
    docs.map((d) => d.sensitivity),
    ["confidential", "internal"]
  );
  assert.match(renderMap(closed), /可能含敏感信息/);
  const cards = buildWelcomeLaunchpadCards({ actions: [], docs, recentFiles: [], recentRuns: [] });
  const [one, two] = cards[0].rows;
  assert.equal(one.badge, "可能含敏感信息");
  assert.ok(!two.badge);
  assert.equal(one.title, title);
  const launch = renderToStaticMarkup(
    createElement(ChatWelcomeLaunchpad, { cards, onOpenHeader() {}, onOpenRow() {}, onInsertPrompt() {} })
  );
  assert.ok(launch.includes(topicFirst) && launch.includes("将「" + title + "」带入当前对话"));
  assert.ok(launch.includes(clean.title));
  const attachments = syncMatterReferences([welcomeReference(one)!, welcomeReference(two)!], [closed, clean]);
  const rail = renderToStaticMarkup(createElement(ComposerAttachmentRail, { attachments, onRemove() {} }));
  assert.ok(rail.includes(topicFirst) && rail.includes("移除Loomi 引用 " + title));
  assert.match(rail, /可能含敏感信息/);
  assert.doesNotMatch(rail, /个人脉络|限制披露的名册/);
  const question = "候补是否计入本批上报人数？";
  const actions = listTasks(h.journal, [
    { ...doc, proposals: [{ ...proposal, kind: "decision", title: question }] },
  ]);
  const snapshot = buildWelcomeContextSnapshot({ actions, docs: [], now: new Date(noon) });
  assert.ok(buildFallbackWelcomeGreetings(snapshot).includes(question));
  const recent = buildFallbackWelcomeGreetings(
    buildWelcomeContextSnapshot({ actions: [], docs, now: new Date(noon) })
  );
  assert.ok(recent.some((line) => line.includes("《人才盘点》")));
  assert.ok(recent.every((line) => !line.includes("202…")));
  const handwritten = buildFallbackWelcomeGreetings(
    buildWelcomeContextSnapshot({ docs: docs.slice(1), now: new Date(noon) })
  );
  assert.ok(handwritten.some((line) => line.includes(clean.title)));
  const obsolete = {
    ...doc,
    proposals: [{ ...proposal, kind: "patch" as const, state: "changed" as const }],
  };
  assert.match(renderMap(obsolete), /上次更新时的判断/);
  assert.match(pendingJudgment(obsolete), /旧预览已失效/);
});

test("T7 only manual tasks offer deadline notifications, even when legacy reminders were enabled", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith(".css"))
        return { url: "data:text/javascript,export default {};", shortCircuit: true };
      return next(specifier, context);
    },
  });
  const [{ SettingsNotificationsSection }, { SettingsLoomiSection }] = await Promise.all([
    import("../packages/ui/src/components/SettingsNotificationsSection.js"),
    import("../packages/ui/src/components/SettingsLoomiSection.js"),
  ]).finally(() => hooks.deregister());
  const preferences = {
    ...DEFAULT_APP_PREFERENCES,
    notifications: { ...DEFAULT_APP_PREFERENCES.notifications, loomDecisionReady: true },
  };
  const notifUi = renderToStaticMarkup(
    createElement(SettingsNotificationsSection, { preferences, onUpdatePreferences: async () => {} })
  );
  assert.match(notifUi, /待办临期提醒/);
  assert.match(notifUi, /手动创建/);
  assert.doesNotMatch(notifUi, /脉络提炼出|后台整理发现/);
  assert.doesNotMatch(notifUi, /脉络建议只在应用内显示/);

  const loomiUi = renderToStaticMarkup(
    createElement(SettingsLoomiSection, {
      preferences,
      providers: [],
      onUpdatePreferences: async () => {},
      onNotice: () => {},
    })
  );
  assert.match(loomiUi, /提醒节拍.*及时提醒.*每天汇总.*Loomi 桌面提醒.*仅展示重要变化数量/);
  assert.match(loomiUi, /aria-checked="false"[^>]*aria-label="Loomi 桌面提醒"/);
  assert.match(loomiUi, /至少间隔 3 小时.*24 小时内最多 2 次/);
});

test("T7 mail configuration explains read scope and requires separate signature for a restricted reply", () => {
  const ui = renderToStaticMarkup(
    createElement<OfficeConnectorsPanelProps>(OfficeConnectorsPanel, { mode: "mail" })
  );
  assert.doesNotMatch(ui, /仅供预览|不会发送邮件|确认发信|零第三方|审批锁定/);
  assert.match(ui, /默认不采集.*核实并勾选.*IMAP.*所选模型/);
  assert.match(ui, /单独签发后.*SMTP.*原线程回复原发件人.*不支持群发/);
  assert.match(mailAccountStatus({ enabled: true, hasPassword: false }), /密码或授权码/);
  assert.equal(mailAccountStatus({ enabled: true, hasPassword: true }), "账号已启用");
  assert.equal(mailAccountStatus({ enabled: false, hasPassword: false }), "已停用");
});

test("T7 right catalog can show selected mail without a project and cannot propose the old directory", () => {
  const options = {
    projects: [],
    mail: [],
    selection: owner,
    revision: 1,
    provider: "test",
    model: "fixture",
    enabled: true,
  };
  const docs = toSnapshot({ documents: [doc], coverage: [complete], actions: [], options }).docs;
  const render = (props: object) =>
    renderToStaticMarkup(
      createElement(RightContentCatalog, { projectRoot: null, onOpenFile() {}, ...props })
    );
  assert.ok(render({ loom2Docs: docs }).includes(doc.title));
  assert.doesNotMatch(
    render({ projectRoot: "test", loomEnabled: true, loomOverview: { notes: [] } }),
    /SUMMARY\.md|INDEX\.md/
  );
  assert.match(render({}), /本地项目文件夹/);
});
