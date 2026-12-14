import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { citation, libraryCase } from "./fixtures/LibraryCatalogCases.js";
import { progressWarning, toSnapshot } from "../packages/ui/src/components/CoreOverview.js";
import {
  buildLoomCatalog,
  findDocuments,
  findMatters,
  paragraphTarget,
  selectedParagraph,
  targetFor,
} from "../packages/ui/src/components/LoomCatalog.js";
import { MatterDetail, TaskCitations, taskOutputs } from "../packages/ui/src/components/LoomCatalogViews.js";
import { LoomLibraryReader, MemoryParagraph } from "../packages/ui/src/components/LoomLibraryReader.js";
import { LoomStarMapCanvas } from "../packages/ui/src/components/LoomStarMapCanvas.js";
import { RightContentCatalog } from "../packages/ui/src/components/RightContentCatalog.js";

test("Independent library summaries and body search never reuse judgment or action records as documents", () => {
  const { state, policy, review } = libraryCase();
  state.coverage = [];
  state.documents = [];
  state.matters = [];
  state.actions = [];
  state.library = [policy];
  const snapshot = toSnapshot(state);
  const catalog = buildLoomCatalog(snapshot);
  assert.equal(catalog.matters.size, 0);
  assert.equal(catalog.tasks.size, 0);
  assert.equal(catalog.contexts.size, 0);
  assert.equal(catalog.chatDocuments.size, 0);
  assert.deepEqual(
    snapshot.libraryCards.map((d) => [d.docId, d.role]),
    [[policy.id, "domain"]]
  );
  assert.deepEqual(findDocuments(catalog, review.title), []);
  assert.deepEqual(
    findDocuments(catalog, "报销").map((r) => r.doc),
    [policy]
  );
  assert.equal(findDocuments(catalog, "  交通补贴  ")[0].anchor, paragraphTarget(citation(policy, 1)));
  const html = renderToStaticMarkup(
    createElement(LoomStarMapCanvas, {
      catalog,
      documents: [],
      sources: [],
      open() {},
      focus() {},
    })
  );
  assert.match(html, /费用报销制度/);
  assert.doesNotMatch(html, /当前事项|暂无行动建议|事项脉络/);
});

test("A single request can own four drafts and coexist with another obligation in one judgment", () => {
  const { state, operations, headcount, future } = libraryCase();
  const catalog = buildLoomCatalog(state);
  assert.deepEqual([...catalog.tasks.keys()], ["primary", "verify", "accept"]);
  assert.deepEqual(
    catalog.matterTasks(operations).map((t) => t.item.actionId),
    ["primary", "verify"]
  );
  assert.deepEqual(
    catalog.matterTasks(headcount).map((t) => t.item.actionId),
    ["primary", "verify"]
  );
  assert.deepEqual(catalog.matterTasks(future), []);
  assert.equal(taskOutputs(catalog.tasks.get("primary")!).length, 4);
  assert.equal(taskOutputs(catalog.tasks.get("verify")!).length, 0);
  assert.deepEqual(findMatters(catalog, "是否另计成本"), [operations, headcount]);
  const html = renderToStaticMarkup(createElement(MatterDetail, { catalog, matter: operations, open() {} }));
  assert.match(html, /年度经营预算.*9 份可用.*按正式名单预汇总。.*待核实.*候补人员是否另计成本/s);
  assert.doesNotMatch(
    html,
    /相关待办|相关判断|进展记录|北区催办|南区催办|西区核对|汇总方案|确认候补成本|第 2 段/
  );
  assert.deepEqual(
    catalog.matterTasks(operations).map((t) => [t.primary.title, ...taskOutputs(t).map((p) => p.title)]),
    [["完成本季度预算汇总", "北区催办", "南区催办", "西区核对", "汇总方案"], ["确认候补成本"]]
  );
  assert.deepEqual(
    catalog.citations(operations.documentRefs, operations.domain).map((c) => [c.doc.title, c.number]),
    [
      ["年度预算人员口径", 2],
      ["部门预算汇总办法", 1],
    ]
  );
  assert.doesNotMatch(html, /下期预算人员口径|回复参会邀请|doc:|track:/);
});

test("A one-off reply links straight to a real task and draft while leaving tracked matters empty", () => {
  const { state, mail, meeting } = libraryCase();
  state.matters = [];
  state.documents = [meeting];
  state.actions = state.actions.slice(-1);
  state.library = [mail];
  const catalog = buildLoomCatalog(state);
  const entry = catalog.lookup(citation(mail, 0), "work")!;
  assert.equal(entry.matters.length, 0);
  assert.equal(entry.tasks.size, 1);
  assert.deepEqual(
    entry.tasks.get("accept")!.proposals.map((p) => p.id),
    ["accept"]
  );
  const html = renderToStaticMarkup(
    createElement(LoomLibraryReader, { doc: mail, catalog, open() {}, inspect() {} })
  );
  assert.doesNotMatch(html, /1 项待办|1 份稿件|回复参会邀请|lc-adoptions/);
  assert.doesNotMatch(html, /事项|人员成本/);
});

test("A shared paragraph resolves only the exact referring matters, obligations and manuscripts", () => {
  const { state, roster, next, shared } = libraryCase();
  const catalog = buildLoomCatalog(state);
  const entry = catalog.lookup(shared, "work")!;
  assert.equal(entry.number, 2);
  assert.equal(entry.matters.length, 2);
  assert.equal(entry.tasks.size, 2);
  assert.deepEqual(
    entry.tasks.get("primary")!.proposals.map((p) => p.id),
    ["north", "south", "plan"]
  );
  assert.equal(catalog.lookup(citation(roster, 2), "work")?.tasks.size, 0);
  assert.equal(catalog.lookup(citation(next, 0), "work")?.tasks.size, 0);
  assert.equal(catalog.lookup(shared, "personal"), undefined);
  assert.equal(catalog.lookup({ ...shared, digest: "other" }, "work"), undefined);
  assert.equal(catalog.lookup({ ...shared, revision: shared.revision + 1 }, "work"), undefined);
  assert.equal(catalog.lookup({ ...shared, refs: ["foreign-source"] }, "work"), undefined);
  const target = paragraphTarget(shared);
  assert.equal(selectedParagraph(roster, target)?.text, roster.paragraphs[1].text);
  assert.equal(selectedParagraph(roster, shared.anchor), undefined);
  assert.equal(selectedParagraph(next, target), undefined);
  const html = renderToStaticMarkup(
    createElement(LoomLibraryReader, { doc: roster, catalog, target, open() {}, inspect() {} })
  );
  assert.match(html, /第 2 段.*aria-current/s);
  assert.doesNotMatch(html, /2 个事项|2 项待办|3 份稿件|北区催办|南区催办|汇总方案|lc-adoptions/);
  assert.doesNotMatch(html, /西区核对|下期规划|doc:|track:/);
  roster.paragraphs.reverse();
  roster.body = roster.paragraphs.map((p) => p.text).join("\n\n");
  assert.equal(buildLoomCatalog(state).lookup(shared, "work")?.paragraph.id, shared.anchor);
  roster.paragraphs[1].revision++;
  const changed = buildLoomCatalog(state);
  const current = changed.paragraphs.get(targetFor(roster.id, roster.paragraphs[1]))!;
  assert.equal(current.tasks.size, 0);
  assert.equal(current.matters.length, 0);
  assert.equal(selectedParagraph(roster, target), undefined);
});

test("Revoked, duplicate, cross-domain or changed data cannot lend an adoption or disclose old content", () => {
  const { state, roster, review, shared, operations } = libraryCase();
  state.actions.push({ ...state.actions[1], actionId: "manual", origin: "user" });
  review.proposals[1].state = "changed";
  operations.domain = "personal";
  const entry = buildLoomCatalog(state).lookup(shared, "work")!;
  assert.deepEqual([...entry.tasks.keys()], ["primary", "verify"]);
  assert.equal(entry.matters.length, 1);
  assert.equal(
    entry.tasks.get("primary")!.proposals.some((p) => p.id === "north"),
    false
  );
  roster.paragraphs[0].id = roster.paragraphs[1].id;
  assert.equal(buildLoomCatalog(state).lookup(shared, "work"), undefined);
  roster.status = "restricted";
  assert.equal(buildLoomCatalog(state).library.has(roster.id), false);
  assert.equal(
    toSnapshot(state).libraryCards.some((c) => c.docId === roster.id),
    false
  );
  state.options.enabled = false;
  const off = buildLoomCatalog(state);
  assert.equal(off.library.size + off.matters.size + off.tasks.size + off.contexts.size, 0);
  assert.deepEqual(toSnapshot(state).matters, []);
});

test("Only current duties appear on the map and related manuscript inputs are attributed separately", () => {
  const { state, review, roster, operations, next } = libraryCase();
  state.actions[1].status = "completed";
  review.proposals[0].documentRefs = [];
  review.proposals[1].state = "changed";
  review.proposals[2].documentRefs = [citation(next, 0)];
  const catalog = buildLoomCatalog(state);
  assert.equal(catalog.matterTasks(operations).length, 1);
  assert.match(progressWarning(state, "判断"), /1 项判断待核实或重试/);
  const html = renderToStaticMarkup(
    createElement(TaskCitations, { catalog, task: catalog.tasks.get("primary")!, open() {} })
  );
  assert.match(html, /关联稿件采用的段落.*下期预算人员口径.*部门预算汇总办法.*年度预算人员口径/s);
  state.actions[0].staleNeedsRefresh = true;
  assert.deepEqual(buildLoomCatalog(state).matterTasks(operations), []);
  roster.risk = "仅限本人";
  assert.equal(buildLoomCatalog(state).privateMatter(operations), true);
  assert.equal(findDocuments(buildLoomCatalog(state), "本批名单")[0].snippet, "");
  state.options.sources = [];
  const revoked = toSnapshot(state);
  assert.deepEqual([revoked.libraryCards, revoked.matters, revoked.library], [[], [], []]);
});

test("Search results never leak duplicate titles or show a current adoption for an outdated paragraph", () => {
  const { state, roster, shared } = libraryCase();
  roster.paragraphs[1].revision++;
  const catalog = buildLoomCatalog(state);
  const html = renderToStaticMarkup(
    createElement(LoomLibraryReader, {
      doc: roster,
      catalog,
      target: paragraphTarget(shared),
      open() {},
      inspect() {},
    })
  );
  assert.match(html, /原引用的段落已更改或无法定位/);
  assert.doesNotMatch(html, /aria-current|南区催办/);
  state.library!.push({ ...roster, title: "重复文档" });
  assert.equal(
    toSnapshot(state).libraryCards.some((c) => c.docId === roster.id),
    false
  );
  assert.equal(buildLoomCatalog(state).library.has(roster.id), false);
});

test("The right catalog distinguishes documents, tracked matters and tasks without workspace files", () => {
  const { state } = libraryCase();
  const catalog = buildLoomCatalog(state);
  const html = renderToStaticMarkup(
    createElement(RightContentCatalog, {
      projectRoot: null,
      loomCatalog: catalog,
      loom2Docs: toSnapshot(state).libraryCards,
      loom2Actions: state.actions,
      onOpenFile() {},
    })
  );
  assert.match(html, /待办与草稿.*回复参会邀请.*脉络事项.*人员成本测算.*脉络文档.*费用报销制度/s);
});

test("The Markdown reader preserves basic formatting and renders links and embedded assets passively", () => {
  const text =
    "## 说明\n**正式** <u>下划线</u> <mark>重点</mark>\n\n[资料](https://fixture.invalid/) ![图片](https://fixture.invalid/img)\n\n" +
    "<img src='https://fixture.invalid/x'>\n\n|正式|候补|\n|---|---|\n|12|3|";
  const html = renderToStaticMarkup(createElement(MemoryParagraph, { text }));
  assert.match(html, /<h2>说明<\/h2>.*<strong>正式<\/strong>.*<table\b/s);
  assert.match(html, /<u>下划线<\/u>.*<mark class="md-highlight">重点<\/mark>/s);
  assert.match(html, /资料.*fixture\.invalid.*\[图片\] 图片/s);
  assert.doesNotMatch(html, /<img\b|<a\b|<script\b/);
});
