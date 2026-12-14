import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreDocument, CoreState } from "../packages/shared/src/LoomCoreTypes.js";
import type { LoomActionItem, PromptAttachment } from "../packages/shared/src/Types.js";
import type { AppState } from "../packages/ui/src/app/UseAppState.js";
import {
  ChatCorrection,
  MatterCorrectionProvider,
  TodoCorrection,
} from "../packages/ui/src/components/MatterCorrection.js";
import {
  correctionTargets,
  ownCorrection,
  referenceKey,
  sameTarget,
  todoKey,
} from "../packages/ui/src/components/CorrectionTargets.js";
import { changeMemory, memoryView } from "../packages/context-loom/src/core/Memory.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";

const proposal = { title: "同名建议", id: "proposal", state: "pending", priority: "normal" };
const doc = {
  title: "同名事项",
  id: "first",
  revision: 8,
  status: "current",
  proposals: [proposal],
} as CoreDocument;
const other = { ...doc, id: "second", revision: 2 };
const item = {
  title: proposal.title,
  actionId: proposal.id,
  threadKey: doc.id,
  fingerprint: "rev8",
  origin: "ai",
  status: "pending",
} as LoomActionItem;
const pin = { position: 3, signal: "signal", scope: 7, revision: doc.revision };
const state = {
  documents: [doc, other],
  actions: [item],
  options: { enabled: true, revision: 7 },
  brief: { scope: 7, items: [{ id: pin.signal, matter: doc.id, revision: doc.revision }] },
} as CoreState;
const file: PromptAttachment = { kind: "loom_note", id: "loom2:" + doc.id, name: doc.title };
const second = { ...file, id: "loom2:" + other.id };
const brief = { ...file, name: "第3项 · " + doc.title, brief: pin };
const owner = { project: "work", session: "session", tab: "chat", chatEnabled: true, quick: false };
const todo = { ...owner, tab: "todo", chatEnabled: false };

test("D40 explicit visible handles only, with no history or ordinary message processing", () => {
  const valid = correctionTargets(state, owner, [file, second]);
  assert.equal(valid.get(referenceKey(file))?.id, "first");
  assert.equal(valid.get(referenceKey(second))?.revision, 2);
  const held = valid.get(referenceKey(file))!;
  for (const patch of [{ chatEnabled: false }, { project: null }, { tab: "space" }]) {
    assert.equal(correctionTargets(state, { ...owner, ...patch }, [file]).size, 0);
  }
  for (const patch of [{ session: "new" }, { project: "another" }]) {
    const updated = correctionTargets(state, { ...owner, ...patch }, [file]);
    assert.equal(sameTarget(held, updated.get(held.key)), false);
  }
  for (const snapshot of [
    null,
    { ...state, options: { ...state.options, enabled: false } },
    { ...state, options: { ...state.options, revision: 8 } },
    { ...state, documents: [other] },
    { ...state, documents: [{ ...doc, revision: 9 }] },
    { ...state, documents: [{ ...doc, title: "更新标题" }] },
  ]) {
    assert.equal(sameTarget(held, correctionTargets(snapshot, owner, [file]).get(held.key)), false);
  }
  for (const status of ["pending", "restricted", "history"] as const) {
    assert.equal(correctionTargets({ ...state, documents: [{ ...doc, status }] }, owner, [file]).size, 0);
  }
  const quick = { ...owner, tab: "space", quick: true };
  const source = { kind: "loom" as const, label: doc.title, text: "仅仅是引用" };
  assert.equal(
    correctionTargets(state, quick, [], [source, { ...source, kind: "todo", reference: file }]).size,
    0
  );
  assert.equal(correctionTargets(state, quick, [], [{ ...source, reference: file }]).size, 1);
  assert.equal(
    correctionTargets(state, owner, [
      { ...file, name: "脉络事项" },
      { ...file, kind: "conversation" },
    ]).size,
    0
  );
  assert.equal(correctionTargets(state, owner, [], [{ ...source, reference: file }]).size, 0);
});

test("D40 numbered brief references fail closed without silently changing the selected position", () => {
  const targets = correctionTargets(state, owner, [brief]);
  assert.equal(targets.size, 1);
  for (const patch of [
    { scope: 6 },
    { signal: "other" },
    { revision: 9 },
    { position: 4 },
    { position: 0 },
  ]) {
    assert.equal(correctionTargets(state, owner, [{ ...brief, brief: { ...pin, ...patch } }]).size, 0);
  }
  assert.equal(correctionTargets({ ...state, brief: undefined }, owner, [brief]).size, 0);
  const wrong = { ...state.brief!, items: [{ ...state.brief!.items[0], matter: other.id }] };
  assert.equal(correctionTargets({ ...state, brief: wrong }, owner, [brief]).size, 0);
});

test("D40 active AI suggestion only, pinned to its original document, revision and fingerprint", () => {
  const original = correctionTargets(state, todo, []).get(todoKey(item))!;
  assert.equal(original.id, doc.id);
  for (const patch of [
    { threadKey: null },
    { origin: "user" },
    { actionId: "missing" },
    { status: "completed_manually" },
    { staleNeedsRefresh: true },
    { title: "其他建议" },
  ] as const) {
    assert.equal(correctionTargets({ ...state, actions: [{ ...item, ...patch }] }, todo, []).size, 0);
  }
  const changed = { ...doc, proposals: [{ ...doc.proposals[0], state: "changed" as const }] };
  assert.equal(correctionTargets({ ...state, documents: [changed] }, todo, []).size, 0);
  for (const patch of [{ fingerprint: "next" }, { threadKey: other.id }]) {
    const next = correctionTargets({ ...state, actions: [{ ...item, ...patch }] }, todo, []);
    assert.equal(sameTarget(original, next.get(original.key)), false);
  }
});

test("D40 surface visibility checks the session itself and never reads the conversation", () => {
  const app = {
    navTab: "chat",
    activeProjectId: owner.project,
    activeSessionId: owner.session,
    draftLoomRef: true,
    nav: { quickVisible: false },
    loom: { loom2Snapshot: state },
    attachments: [file],
    quickSources: [],
    get messages() {
      throw Error("read conversation");
    },
    get input() {
      throw Error("read draft");
    },
  };
  const controls = h(Fragment, {}, h(ChatCorrection, { item: file }), h(TodoCorrection, { item }));
  const render = (patch: object) =>
    renderToStaticMarkup(
      h(MatterCorrectionProvider, {
        app: Object.assign(Object.create(app), patch) as AppState,
        children: controls,
      })
    );
  const active = { id: owner.session, projectId: owner.project, loomReferenceEnabled: true };
  assert.equal(render({}), "");
  assert.equal(render({ activeSession: { ...active, loomReferenceEnabled: false } }), "");
  assert.equal(render({ activeSession: { ...active, projectId: "other" } }), "");
  assert.match(render({ activeSession: active }), /纠正「同名事项」/);
  assert.match(render({ activeSessionId: null }), /纠正「同名事项」/);
  assert.equal(render({ activeSessionId: null, draftLoomRef: false }), "");
  assert.match(render({ navTab: "todo" }), /纠正「同名建议」/);
  assert.equal(renderToStaticMarkup(controls), "");
});

test("D40 save retracts the originating suggestion, and undo remains tied to that specific entry", async (t) => {
  const core = setUp(t);
  core.seed();
  await core.run();
  const documents = core.docs.list();
  const actions = listTasks(core.journal, documents);
  const before = correctionTargets({ ...state, documents, actions }, todo, []).get(todoKey(actions[0]))!;
  const text = "本人只负责最后的确认。";
  changeMemory(core.journal, { ...task(before.id, before.revision), kind: "correction", text });
  const read = () => {
    const d = core.docs.list().find((d) => d.id === before.id)!;
    return { ...d, memory: memoryView(core.journal, d) };
  };
  const saved = read();
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(listTasks(core.journal, [saved]).length, 0);
  const entry = ownCorrection(saved, text)!.id;
  assert.equal(ownCorrection(saved, "其他"), undefined);
  changeMemory(core.journal, { ...task(before.id, saved.revision), kind: "undo", entry });
  assert.equal(ownCorrection(read(), text), undefined);
  changeMemory(core.journal, { ...task(before.id, read().revision), kind: "correction", text });
  assert.equal(ownCorrection(read(), text, entry), undefined);
  assert.notEqual(ownCorrection(read(), text)!.id, entry);
  for (const patch of [{ canUndo: false }, { fromPeriod: "上月" }, { kind: "goal" as const }]) {
    assert.equal(ownCorrection({ ...saved, memory: [{ ...saved.memory[0], ...patch }] }, text), undefined);
  }
});
