import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreDocument, CoreProposal, CoreRevision } from "../packages/shared/src/LoomCoreTypes.js";
import { CoreProposalCard } from "../packages/ui/src/components/CoreProposalCard.js";
import { CoreReprepare, matchingEdits } from "../packages/ui/src/components/CoreReprepare.js";
import { candidates } from "../packages/ui/src/components/CoreDeliveryReviewParts.js";

const proposal: CoreProposal = {
  id: "preview",
  kind: "draft",
  request: "ask",
  priority: "high",
  refs: ["r"],
  targetRef: "r",
  target: "原收件人",
  title: "本期确认",
  why: "本人回复",
  due: "",
  options: [],
  risk: "涉及内部材料",
  body: "手改旧稿",
  edited: true,
  state: "changed",
  previousRevision: 2,
  replacement: "按当前证据准备的新稿",
};
const doc: CoreDocument = {
  id: "matter",
  title: "汇报",
  period: "本期",
  group: "运营组",
  topic: "复盘",
  revision: 4,
  author: "model",
  domain: "work",
  createdAt: "2026-12-07T03:00:00Z",
  status: "current",
  body: "",
  conclusion: "",
  note: "",
  evidence: [],
  links: [],
  unknowns: [],
  reasons: [],
  decisions: [],
  proposals: [proposal],
};
const base = { doc, proposal, disabled: false, run: async () => {} };
const render = (current: CoreDocument, p: CoreProposal) =>
  renderToStaticMarkup(createElement(CoreReprepare, { ...base, doc: current, proposal: p }));

test("Reprepare offers a review first. History, unverified stages, file patches and different targets never offer an apply action", () => {
  const html = render(doc, proposal);
  assert.match(html, /比较并重新准备/);
  assert.match(html, /对比手改记录/);
  assert.doesNotMatch(html, /使用新预览|按当前证据准备的新稿|发送邮件|签发|手改旧稿/);
  assert.deepEqual(candidates(doc, []), []);
  const pending = render({ ...doc, status: "pending" }, proposal);
  assert.doesNotMatch(pending, /比较并重新准备/);
  assert.match(pending, /更新依据并重新准备/);
  for (const status of ["history", "restricted"] as const) {
    assert.doesNotMatch(render({ ...doc, status }, proposal), /重新准备|使用新预览|手改旧稿/);
  }
  assert.doesNotMatch(render({ ...doc, pendingStage: "S4" }, proposal), /比较并重新准备/);
  const patch = { ...proposal, kind: "patch" as const, edited: false, previousRevision: undefined };
  assert.doesNotMatch(
    render({ ...doc, proposals: [patch] }, patch),
    /比较并重新准备|使用新预览|对比手改记录/
  );
  for (const item of [
    { ...proposal, request: "other" },
    { ...proposal, target: "不同的收件人" },
    { ...proposal, targetRef: "other" },
    { ...proposal, body: "不同内容" },
    { ...proposal, id: "detached" },
  ]) {
    assert.equal(render(doc, item), "");
  }
});

test("Version comparison uses only matching human edits and suppresses the entire panel if its selected history was withdrawn", () => {
  const edit = {
    id: proposal.id,
    title: proposal.title,
    target: proposal.target,
    body: proposal.body,
    before: "原稿",
  };
  const record: CoreRevision = { ...doc, revision: 2, author: "human", editedPreview: edit };
  const wrong: CoreRevision[] = [
    { ...record, id: "another-matter" },
    { ...record, revision: 7 },
    { ...record, editedPreview: { ...edit, target: "另一收件人" } },
    { ...record, editedPreview: { ...edit, id: "another-period" } },
    { ...record, author: "model" },
  ];
  assert.deepEqual(matchingEdits(doc, proposal, wrong), []);
  assert.deepEqual(matchingEdits(doc, proposal, [...wrong, record]), [{ revision: 2, preview: edit }]);
  assert.deepEqual(matchingEdits({ ...doc, status: "restricted" }, proposal, [record]), []);
  assert.deepEqual(matchingEdits(doc, { ...proposal, previousRevision: 3 }, [record]), []);
});

test("Restricted cards cannot expose prior text, addresses or newly prepared text even in editing mode", (t) => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { veloom: { loom2: { core: {} } } },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "window", old);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const props = { ...base, busy: false, open() {}, editing: false, setEditor() {} };
  for (const editing of [true, false]) {
    assert.equal(
      renderToStaticMarkup(
        createElement(CoreProposalCard, {
          ...props,
          editing,
          doc: { ...doc, status: "restricted" },
        })
      ),
      ""
    );
  }
  const html = renderToStaticMarkup(createElement(CoreProposalCard, props));
  assert.match(html, /旧稿 · 依据已变/);
  assert.match(html, /可能含敏感信息，请核对外发范围/);
  assert.match(html, /手改旧稿/);
  assert.doesNotMatch(html, /按当前证据准备的新稿|编辑预览|<textarea/);
});
