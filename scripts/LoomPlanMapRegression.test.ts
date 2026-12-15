import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreDocument, CoreProposal, CoreRevision } from "../packages/shared/src/LoomCoreTypes.js";
import { hash, key } from "../packages/context-loom/src/core/Contracts.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import {
  CorePlanMap,
  editorText,
  planBranches,
  replaceEditorText,
} from "../packages/ui/src/components/CoreLearningMap.js";
import { CoreProposalCard } from "../packages/ui/src/components/CoreProposalCard.js";
import { matchingEdits, previewUndo } from "../packages/ui/src/components/CoreReprepare.js";
import { letter, names, setUp, task } from "./fixtures/CoreHarness.js";
import { mailbox, noon, workspace } from "./fixtures/CoreSamples.js";

const body =
  "目标　核对📒。\r\n路径　核对📒。；核对📒。；- 2.5 万；第四步\n需决定　由谁核验？\r风险　注意范围。";
const plan: CoreProposal = {
  id: "plan",
  title: "月度盘点",
  request: "owner",
  kind: "plan",
  priority: "normal",
  why: "核对口径",
  risk: "仅限内部",
  due: "",
  options: [],
  target: "",
  state: "preview",
  refs: ["request"],
  edited: true,
  body,
  previousRevision: 4,
};
const doc: CoreDocument = {
  id: "matter",
  title: "盘点",
  body: "本人另行维护的事项正文",
  domain: "work",
  status: "current",
  revision: 4,
  author: "human",
  createdAt: noon,
  period: "本月",
  topic: "核对",
  note: "",
  group: "甲组",
  links: [],
  proposals: [plan],
  reasons: [],
  decisions: [],
  unknowns: [],
  conclusion: "核对本月",
  evidence: [
    {
      id: "request",
      source: "mailbox",
      locator: "mail",
      version: "a",
      origin: "m",
      when: noon,
      actor: "甲",
      title: "请求",
      quote: "请核对",
      start: 0,
      end: 3,
      positions: [],
      type: "request",
      subject: "本人",
      attribute: "",
      value: "",
      effective: "",
    },
  ],
};
const edit = { id: plan.id, title: plan.title, target: "", body, before: "手改前的方案" };
const latest: CoreRevision = { ...doc, editedPreview: edit };

test("T5 plan branches point to exact textarea ranges even for repeated text, emoji and mixed line endings", () => {
  const normalized = editorText(body);
  const branches = planBranches(body);
  assert.deepEqual(
    branches.map((b) => b.key),
    ["decision", "risk", "goal", "path"]
  );
  const paths = branches[3].items;
  assert.deepEqual(
    paths.map((p) => p.text),
    ["核对📒。", "核对📒。", "- 2.5 万", "第四步"]
  );
  for (const range of branches.flatMap((g) => g.items)) {
    assert.equal(normalized.slice(range.start, range.end), range.text);
  }
  const desired = paths[1];
  assert.equal(desired.start, normalized.lastIndexOf("核对📒。"));
  const typed = normalized.slice(0, desired.start) + "改这一处。" + normalized.slice(desired.end);
  const revised = replaceEditorText(body, typed);
  assert.equal(revised, body.replace("；核对📒。", "；改这一处。"));
  assert.equal(replaceEditorText(body, normalized), body);
  assert.equal(replaceEditorText("甲\r\n乙", "甲\n丙\n乙"), "甲\r\n丙\r\n乙");
  assert.equal(planBranches(revised)[3].items[1].text, "改这一处。");
});

test("Free prose, common headings, repeated group values and long edits preserve the original under selection", () => {
  const text =
    "随手记：待核实\n## 目标\n- 复盘本月。\n**路径：** 先拆分。风险：复核。\n【需决定】 用哪份？\n需决定: 还有一处？";
  const tree = planBranches(text);
  assert.deepEqual(
    tree.map((row) => row.items.map((item) => item.text)),
    [["用哪份？", "还有一处？"], ["复核。"], ["复盘本月。"], ["先拆分。"], ["随手记：待核实"]]
  );
  for (const range of tree.flatMap((group) => group.items))
    assert.equal(text.slice(range.start, range.end), range.text);
  const content = "甲📒".repeat(300) + "末尾<script>";
  const free = planBranches(content);
  assert.deepEqual(free[0].items, [{ text: content, start: 0, end: content.length }]);
  assert.equal(free[0].key, "points");
  const render = (revision: number) =>
    renderToStaticMarkup(
      createElement(CorePlanMap, {
        doc,
        proposal: plan,
        draft: { revision, body: content },
        locate() {},
      })
    );
  const active = render(4);
  assert.match(active, /编辑中.*末尾&lt;script&gt;/);
  assert.doesNotMatch(active, /核对📒|<script>|本人另行维护/);
  assert.equal(render(3), "");
  assert.equal(render(5), "");
  assert.equal(
    renderToStaticMarkup(
      createElement(CorePlanMap, {
        doc,
        proposal: { ...plan, targetRef: "different" },
        locate() {},
      })
    ),
    ""
  );
});

test("A live plan card offers selection, old previews are read-only and the restricted card reveals nothing", (t) => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { veloom: { loom2: { core: {} } } },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "window", old);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const render = (p: CoreProposal, current = doc, editing = false) =>
    renderToStaticMarkup(
      createElement(CoreProposalCard, {
        doc: current,
        proposal: p,
        busy: false,
        open() {},
        editing,
        setEditor() {},
        async run() {},
      })
    );
  const view = render(plan);
  assert.match(view, /编辑正文中的路径 · 第 2 项/);
  assert.match(view, /再看 1 项/);
  assert.match(view, /可能含敏感信息/);
  assert.match(view, /对比手改记录/);
  assert.doesNotMatch(view, /撤销这次手改并存为新版|手改前的方案/);
  assert.match(render(plan, doc, true), /方案导图.*编辑中[\s\S]+<textarea/);
  assert.doesNotMatch(render(plan, doc, true), /对比手改记录/);
  for (const status of ["history", "pending"] as const) {
    assert.doesNotMatch(render(plan, { ...doc, status }, true), /编辑预览|方案导图|<textarea|撤销这次/);
  }
  assert.equal(render(plan, { ...doc, status: "restricted" }, true), "");
  assert.equal(render({ ...plan, request: "other" }), "");
  assert.equal(render({ ...plan, target: "another" }), "");
  const invalid = { ...plan, state: "changed" as const };
  assert.doesNotMatch(render(invalid, { ...doc, proposals: [invalid] }), /方案导图|<textarea|撤销这次/);
});

test("Undo uses an explicit before image of the latest readable human edit only, never a comparison fallback", () => {
  const earlier: CoreRevision = { ...latest, revision: 3, editedPreview: { ...edit, body: "早期结果" } };
  const unknown: CoreRevision = { ...latest, editedPreview: { ...edit, before: undefined } };
  assert.equal(matchingEdits(doc, plan, [earlier, unknown])[0].preview.before, "早期结果");
  assert.equal(previewUndo(doc, plan, [earlier, unknown]), undefined);
  assert.deepEqual(previewUndo(doc, plan, [earlier, latest]), { revision: 4, before: edit.before });
  for (const input of [
    { ...latest, id: "other" },
    { ...latest, author: "model" as const },
    { ...latest, revision: 3 },
    { ...latest, editedPreview: undefined },
    { ...latest, editedPreview: { ...edit, body: "不同" } },
    { ...latest, editedPreview: { ...edit, before: edit.body } },
    { ...latest, editedPreview: { ...edit, before: "a".repeat(30001) } },
    { ...latest, editedPreview: { ...edit, title: "另一版" } },
    { ...latest, editedPreview: { ...edit, target: "另一对象" } },
    { ...latest, editedPreview: { ...edit, id: "other" } },
  ])
    assert.equal(previewUndo(doc, plan, [input]), undefined);
  for (const status of ["restricted", "history", "pending"] as const) {
    assert.equal(previewUndo({ ...doc, status }, plan, [latest]), undefined);
  }
  assert.equal(previewUndo({ ...doc, pendingStage: "S4" }, plan, [latest]), undefined);
  assert.equal(previewUndo({ ...doc, evidence: [] }, plan, [latest]), undefined);
  for (const changes of [
    { kind: "patch" },
    { kind: "draft" },
    { kind: "todo" },
    { state: "changed" },
    { state: "pending" },
    { previousRevision: 3 },
    { edited: false },
    { replacement: "新的待核稿" },
    { request: "" },
    { refs: [] },
  ] as const) {
    const p = { ...plan, ...changes } as CoreProposal;
    assert.equal(previewUndo({ ...doc, proposals: [p] }, p, [latest]), undefined);
  }
  const document: CoreProposal = { ...plan, kind: "document" as CoreProposal["kind"] };
  assert.equal(previewUndo({ ...doc, proposals: [document] }, document, [latest])?.before, edit.before);
  assert.equal(previewUndo(doc, { ...plan, request: "another" }, [latest]), undefined);
  assert.equal(previewUndo(doc, plan, [latest, latest]), undefined);
});

test("Intervening independent human edits survive, a gap, another edit to this draft or an AI rewrite invalidates undo", () => {
  const next = { ...doc, revision: 5, title: "后来改过的标题" };
  assert.equal(previewUndo(next, plan, [latest, next])?.before, edit.before);
  assert.equal(
    previewUndo(next, plan, [latest, { ...next, editedPreview: { ...edit, id: "other" } }])?.before,
    edit.before
  );
  const gap = { ...next, revision: 6 };
  assert.equal(previewUndo(gap, plan, [latest, gap]), undefined);
  assert.equal(previewUndo(next, plan, [latest, { ...next, editedPreview: edit }]), undefined);
  const rewrite = { ...next, author: "model" as const };
  assert.equal(previewUndo(rewrite, plan, [latest, rewrite]), undefined);
  assert.equal(previewUndo(doc, plan, [latest, next]), undefined);
  assert.equal(previewUndo(doc, plan, [next, latest]), undefined);
});

test("Core preview undo writes exactly one new revision, keeps unrelated changes and never revives a signature", async (t) => {
  const h = setUp(t);
  const message = "<request@example.test>";
  const received = letter(undefined, "request@example.test");
  h.set(mailbox, { ...received, origin: key(mailbox.account, message) });
  h.set(workspace, ...names());
  await h.run();
  h.decision();
  await h.run();
  const [initial] = h.docs.list();
  const draft = initial.proposals[0];
  assert.equal(draft.kind, "draft");
  const item = { id: initial.id, revision: initial.revision, proposal: draft.id };
  const delivery = new DeliveryJournal(h.journal);
  const material = delivery.handle({ op: "review", item }).material!;
  const receipt = delivery.handle({
    op: "authorize",
    item,
    seal: material.seal,
    route: hash("local"),
    window: { notBefore: noon, expiresAt: new Date(Date.parse(noon) + 60000).toISOString() },
  }).receipt!;
  assert.equal(receipt.status, "authorized");
  const next = h.docs.change("preview", {
    ...task(initial.id, initial.revision),
    proposal: draft.id,
    body: "本人改写的预览",
  });
  const [current] = h.docs.list();
  const undo = previewUndo(current, current.proposals[0], h.docs.history(current.id));
  assert.deepEqual(undo, { revision: next.revision, before: draft.body });
  const input = { ...task(current.id, current.revision), proposal: draft.id, body: undo!.before };
  const result = h.docs.change("preview", input);
  assert.equal(result.revision, next.revision + 1);
  assert.equal(result.editedPreview?.before, next.editedPreview?.body);
  assert.equal(result.editedPreview?.body, draft.body);
  assert.deepEqual(h.docs.change("preview", input), result);
  assert.equal(delivery.handle({ op: "prepare", ticket: receipt.ticket }).receipt?.status, "changed");
  assert.equal(h.docs.list()[0].body, initial.body);
  assert.equal(h.docs.list()[0].proposals[0].edited, true);
  const saved = h.docs.change("preview", {
    ...task(initial.id, result.revision),
    proposal: draft.id,
    body: "又一次改写",
  });
  const [beforeRename] = h.docs.list();
  const title = "保留后续独立标题";
  h.docs.change("edit", { ...task(initial.id, saved.revision), title, body: initial.body });
  assert.throws(
    () =>
      h.docs.change("preview", { ...task(initial.id, saved.revision), proposal: draft.id, body: draft.body }),
    /更新/
  );
  assert.equal(previewUndo(beforeRename, beforeRename.proposals[0], h.docs.history(initial.id)), undefined);
  const [updated] = h.docs.list();
  const afterRename = previewUndo(updated, updated.proposals[0], h.docs.history(updated.id));
  assert.equal(afterRename?.before, draft.body);
  h.docs.change("preview", {
    ...task(initial.id, updated.revision),
    proposal: draft.id,
    body: afterRename!.before,
  });
  assert.equal(h.docs.list()[0].title, title);
  assert.equal(h.docs.list()[0].body, initial.body);
  h.configure([]);
  assert.throws(() => h.docs.history(initial.id), /无权/);
  assert.throws(
    () => h.docs.change("preview", { ...task(initial.id, updated.revision + 1), proposal: draft.id, body }),
    /撤回|授权/
  );
});
