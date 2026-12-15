import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LoomDocumentMap } from "../packages/ui/src/components/LoomDocumentMap.js";
import type { CoreState, LibraryDocument, LibraryObservation } from "../packages/shared/src/LoomCoreTypes.js";
import {
  buildLoomCatalog,
  paragraphTarget,
  selectedParagraph,
} from "../packages/ui/src/components/LoomCatalog.js";
import { projectLoomStars, type StarNode } from "../packages/ui/src/components/LoomStarProjection.js";
import {
  nodePositions,
  primaryConnections,
  starLayout,
} from "../packages/ui/src/components/LoomStarLayout.js";
import { citation, libraryCase } from "./fixtures/LibraryCatalogCases.js";

type Graph = ReturnType<typeof projectLoomStars>;
const project = (state: CoreState, focus?: string | null) => projectLoomStars(buildLoomCatalog(state), focus);
const ofKind = (graph: Graph, kind: StarNode["kind"]) => graph.nodes.filter((n) => n.kind === kind);
const named = (graph: Graph, kind: StarNode["kind"]) =>
  ofKind(graph, kind)
    .map((n) => n.label)
    .sort();
const empty = { nodes: [], edges: [], focusId: null, omitted: 0 };

function check(graph: Graph) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  assert.equal(ids.size, graph.nodes.length);
  assert.ok(graph.nodes.length <= 80 && graph.omitted >= 0);
  if (graph.focusId)
    assert.deepEqual(
      graph.nodes.filter((n) => n.effectiveTier === "core").map((n) => n.id),
      [graph.focusId]
    );
  const connections = new Set<string>();
  for (const edge of graph.edges) {
    assert.ok(ids.has(edge.source) && ids.has(edge.target) && edge.source !== edge.target);
    connections.add(JSON.stringify([edge.source, edge.target, edge.edgeKind]));
  }
  assert.equal(connections.size, graph.edges.length);
  for (const n of graph.nodes) {
    assert.ok(n.label && n.shortLabel && n.focusId && n.openId);
    assert.equal(n.locator, undefined);
    assert.equal(n.quote, undefined);
  }
}

test("One independent policy expands into its real paragraphs and original without inventing a duty or tracked matter", () => {
  const { state, policy } = libraryCase();
  state.documents = [];
  state.actions = [];
  state.matters = [];
  state.library = [policy];
  const g = project(state);
  check(g);
  assert.deepEqual(named(g, "document"), [policy.title]);
  assert.equal(g.nodes.length, 4);
  assert.equal(ofKind(g, "paragraph").length, 2);
  assert.equal(ofKind(g, "evidence").length, 1);
  assert.equal(g.edges.filter((e) => e.edgeKind === "evidenced_by").length, 2);
  for (const [index] of policy.paragraphs.entries()) {
    const target = paragraphTarget(citation(policy, index));
    const link = g.edges.find((e) => e.edgeKind === "evidenced_by" && e.target === target);
    assert.deepEqual(link?.passages, ["fact" + index]);
  }
  const second = paragraphTarget(citation(policy, 1));
  const selected = project(state, second);
  check(selected);
  assert.equal(selected.focusId, second);
  assert.equal(ofKind(selected, "evidence")[0].anchor, "fact1");
  assert.equal(ofKind(selected, "paragraph").length, 1);
  policy.paragraphs[1].revision++;
  assert.deepEqual(project(state, second), empty);
  policy.status = "history";
  const archived = project(state, policy.id);
  assert.equal(archived.nodes[0].status, "历史");
  assert.equal(archived.nodes[0].docTemperature, "cold");
});

test("Panorama keeps distinct outcomes of one duty. Every visible focus resolves and opens the saved object", () => {
  const { state, review, meeting } = libraryCase();
  const before = structuredClone(state);
  const catalog = buildLoomCatalog(state);
  const graph = projectLoomStars(catalog);
  check(graph);
  assert.deepEqual(named(graph, "task"), state.actions.map((a) => a.title).sort());
  assert.deepEqual(
    ofKind(graph, "draft")
      .map((n) => n.anchor)
      .sort(),
    ["accept", "north", "south", "west"]
  );
  assert.deepEqual(named(graph, "plan"), ["汇总方案"]);
  assert.equal(ofKind(graph, "matter").length, 3);
  assert.equal(ofKind(graph, "document").length, 5);
  const duty = ofKind(graph, "task").find((n) => n.anchor === "primary")!;
  assert.equal(graph.edges.filter((e) => e.source === duty.id && e.edgeKind === "drives").length, 4);
  assert.equal(project(state, review.id).focusId, duty.id);
  assert.equal(project(state, review.proposals[0].taskId).focusId, duty.id);
  assert.equal(project(state, meeting.id).focusId, project(state, "accept").focusId);
  for (const node of graph.nodes) {
    const focused = projectLoomStars(catalog, node.focusId);
    check(focused);
    assert.equal(focused.focusId, node.id);
    for (const n of focused.nodes) {
      if (n.kind === "paragraph") assert.ok(selectedParagraph(catalog.library.get(n.openId)!, n.anchor));
      if (n.kind === "evidence")
        assert.ok(catalog.library.get(n.openId)?.evidence.some((e) => e.id === n.anchor));
      if (["task", "draft", "plan"].includes(n.kind)) {
        assert.ok(catalog.contexts.get(n.openId)?.proposals.some((p) => p.id === n.anchor));
      }
    }
  }
  assert.deepEqual(graph, projectLoomStars(catalog));
  assert.deepEqual(state, before);
});

test("The renderer can follow just the cited paragraph, not its neighbors, a same-title document or a sibling manuscript", () => {
  const { state, roster, next, budget, shared, operations, review } = libraryCase();
  next.title = roster.title;
  const onDoc = project(state, roster.id);
  assert.deepEqual(named(onDoc, "draft"), ["北区催办", "南区催办"].sort());
  assert.deepEqual(named(onDoc, "matter"), ["年度经营预算", "人员成本测算"].sort());
  const onPart = project(state, paragraphTarget(shared));
  assert.equal(ofKind(onPart, "paragraph").length, 1);
  assert.equal(ofKind(onPart, "task").length, 2);
  const west = project(state, "west");
  assert.deepEqual(named(west, "document"), [budget.title]);
  assert.deepEqual(named(west, "draft"), ["西区核对"]);
  assert.equal(ofKind(west, "task").length, 1);
  assert.deepEqual(named(project(state, operations.id), "document"), [roster.title, budget.title].sort());
  state.actions = [];
  const oldContext = project(state, review.id);
  assert.equal(ofKind(oldContext, "paragraph").length, 2);
  assert.doesNotMatch(JSON.stringify(oldContext), /会议地点改到/);
});

test("Stale task, withdrawn proposal, missing document or authority never makes a partial or substitute reference", () => {
  const { state, roster, shared, review, operations } = libraryCase();
  state.actions[1].status = "completed";
  review.proposals[1].state = "changed";
  review.proposals[2].state = "pending";
  assert.deepEqual(project(state, "north"), empty);
  assert.deepEqual(project(state, "south"), empty);
  assert.deepEqual(project(state, "verify"), empty);
  const before = project(state, operations.id);
  assert.deepEqual(named(before, "draft"), ["西区核对"]);
  state.actions[0].staleNeedsRefresh = true;
  assert.deepEqual(project(state, "primary"), empty);
  state.actions[0].staleNeedsRefresh = false;
  roster.paragraphs[1].revision++;
  assert.deepEqual(project(state, paragraphTarget(shared)), empty);
  assert.deepEqual(project(state, operations.id), empty);
  assert.deepEqual(project(state, "primary"), empty);
  roster.status = "restricted";
  assert.deepEqual(project(state, roster.id), empty);
  state.options.sources = [];
  assert.deepEqual(project(state), empty);
  state.options.enabled = false;
  assert.deepEqual(project(state), empty);
});

function observationCase() {
  const sample = libraryCase();
  const { roster, policy, budget } = sample;
  const risk: LibraryObservation = {
    id: "r",
    note: "已读样本中多次延迟",
    limit: "实际原因仍待核实",
    status: "reduced",
    refs: [citation(roster, 1), citation(budget, 0)],
    counter: [citation(policy, 1)],
  };
  roster.observations = [risk];
  policy.observations = [structuredClone(risk)];
  budget.observations = [structuredClone(risk)];
  return { ...sample, risk };
}

test("The simplified star map retains actual connections, direct links and counterevidence at every width", () => {
  const { state, review, risk } = observationCase();
  const catalog = buildLoomCatalog(state);
  let reduced = false,
    counter = false;
  for (const focus of [null, review.id, risk.id, "north"]) {
    const graph = projectLoomStars(catalog, focus);
    const original = structuredClone(graph);
    for (const width of [1060, 680, 360]) {
      const sim = starLayout(graph, width, 375);
      assert.deepEqual(starLayout(graph, width, 375).positions, sim.positions);
      const paths = primaryConnections(graph, sim.positions);
      if (paths.size < graph.edges.length) reduced = true;
      for (const link of paths) assert.ok(graph.edges.includes(link));
      const visible = new Set([...paths].flatMap((e) => [e.source, e.target]));
      const core = new Set(graph.nodes.filter((n) => n.effectiveTier === "core").map((n) => n.id));
      for (const edge of graph.edges) {
        assert.ok(visible.has(edge.source) && visible.has(edge.target));
        if (edge.edgeKind === "contradicts") counter = true;
        if (
          core.has(edge.source) ||
          core.has(edge.target) ||
          edge.edgeKind === "contradicts" ||
          edge.edgeKind === "constrains"
        ) {
          assert.ok(paths.has(edge));
        }
      }
      const points = nodePositions(graph.nodes, sim, null);
      assert.deepEqual(
        points.map((p) => p.node.id),
        graph.nodes.map((n) => n.id)
      );
      const boxes = [];
      for (const { x, y, radius, offset, left, w } of points) {
        const r = Math.max(15, radius);
        assert.ok(x >= r && x <= width - r && y >= r && y <= sim.height - r);
        if (offset === undefined) continue;
        const l = x + left,
          t = y + offset;
        assert.ok(l >= 0 && l + w <= width && t >= 0 && t + 21 <= sim.height);
        for (const box of boxes)
          assert.ok(l >= box.right || l + w <= box.left || t >= box.bottom || t + 21 <= box.top);
        boxes.push({ left: l, right: l + w, top: t, bottom: t + 21 });
      }
    }
    assert.deepEqual(graph, original);
  }
  assert.ok(reduced && counter);
});

test("A three-node chain keeps the passage between its document and original even with document focus", () => {
  const { state, policy } = libraryCase();
  policy.paragraphs = policy.paragraphs.slice(0, 1);
  policy.body = policy.paragraphs[0].text;
  const graph = project(state, policy.id);
  assert.equal(graph.nodes.length, 3);
  const sim = starLayout(graph, 920, 400);
  const y = (kind: StarNode["kind"]) => sim.positions.get(ofKind(graph, kind)[0].id)!.y;
  assert.ok((y("document") - y("paragraph")) * (y("evidence") - y("paragraph")) < 0);
});

test("One observation keeps its supporting and counter evidence, without becoming a task, and retracts atomically", () => {
  const { state, policy, risk, budget } = observationCase();
  const panorama = project(state);
  assert.equal(ofKind(panorama, "observation").length, 1);
  assert.equal(ofKind(panorama, "task").length, state.actions.length);
  const graph = project(state, risk.id);
  check(graph);
  assert.equal(graph.nodes[0].status, "风险减弱");
  assert.equal(ofKind(graph, "document").length, 3);
  assert.equal(ofKind(graph, "paragraph").length, 3);
  assert.equal(ofKind(graph, "task").length, 0);
  assert.equal(
    graph.edges.filter((e) => e.target === graph.focusId && e.edgeKind === "contradicts").length,
    1
  );
  budget.observations![0].note = "同 ID 冲突";
  assert.deepEqual(project(state, risk.id), empty);
  budget.observations = [];
  policy.paragraphs[1].revision++;
  assert.deepEqual(project(state, risk.id), empty);
  assert.equal(ofKind(project(state), "observation").length, 0);
});

test("Missing, malformed, paused or withdrawn evidence removes an observation from every graph entry", () => {
  for (const change of ["paused", "missing", "blank", "invalid", "malformed", "oneSide", "mixed"]) {
    const { state, roster, policy, risk, budget } = observationCase();
    if (change === "paused") state.options.selection.paused = ["mail"];
    if (change === "missing") policy.observations = [];
    if (change === "oneSide") budget.observations = undefined;
    if (change === "blank") for (const doc of [roster, policy, budget]) doc.observations![0].limit = " ";
    if (change === "invalid") policy.observations = [null as unknown as LibraryObservation];
    if (change === "malformed") policy.observations = {} as LibraryObservation[];
    if (change === "mixed") risk.counter = [risk.refs[0]];
    assert.deepEqual(project(state, risk.id), empty, change);
    assert.equal(ofKind(project(state), "observation").length, 0, change);
  }
});

test("Risk marking follows exact derivations into matters, tasks, outputs and cross-document observations", () => {
  const { state, roster, review, operations, risk, next, future } = observationCase();
  roster.risk = "限制";
  roster.title = "甲方秘密";
  roster.evidence[1].title = "原件秘密";
  state.actions[0].title = "待办秘密";
  review.proposals[1].title = "稿件秘密";
  operations.title = "事项秘密";
  for (const focused of [null, roster.id, review.id, operations.id, "north", risk.id]) {
    const g = project(state, focused);
    check(g);
    assert.ok(g.nodes.some((n) => n.masked));
    // The next period independently uses the words 正式名单. Matching these words
    // must neither join its graph nor turn the public record into a private one.
    const affected = g.nodes.filter((n) => n.id !== next.id && n.id !== future.id);
    assert.doesNotMatch(
      JSON.stringify(affected),
      /秘密|正式名单|多次延迟|实际原因|候补成本|催办|人员成本测算/
    );
  }
  assert.match(project(state).nodes.find((n) => n.id === future.id)!.summary, /正式名单/);
  const independent = project(state).nodes.find((n) => n.label === "费用报销制度")!;
  assert.ok(independent && !independent.masked);
});

test("The cap preserves requested focus and still includes all kinds of evidence when one paragraph has hundreds of originals", () => {
  const { state, policy } = libraryCase();
  state.documents = [];
  state.actions = [];
  state.matters = [];
  state.library = [policy];
  for (let i = 0; i < 130; i++) {
    const id = "extra" + i;
    policy.evidence.push({ ...policy.evidence[0], id, origin: id });
    policy.paragraphs[0].refs.push(id);
  }
  const large = project(state, policy.id);
  check(large);
  assert.equal(large.nodes.length, 80);
  assert.equal(large.omitted, 1 + 2 + 131 - 80);
  assert.equal(ofKind(large, "paragraph").length, 2);
  const copies: LibraryDocument[] = Array.from({ length: 100 }, (_, i) => ({
    ...policy,
    id: "doc:" + i.toString(16).padStart(32, "0"),
    title: "独立" + i,
    paragraphs: [policy.paragraphs[1]],
    body: policy.paragraphs[1].text,
    evidence: [policy.evidence[1]],
  }));
  state.library = copies;
  const clipped = project(state);
  check(clipped);
  assert.equal(clipped.omitted, 300 - 80);
  assert.ok(!clipped.nodes.some((n) => n.id === copies[99].id));
  const late = project(state, copies[99].id);
  check(late);
  assert.equal(late.focusId, copies[99].id);
  assert.equal(late.nodes.length, 3);
});

test("The list under a focused manuscript only shows the sources of the exact cited paragraph", () => {
  const { state, roster, budget, review } = libraryCase();
  roster.evidence[0].title = "无关会议地点";
  roster.evidence[1].title = "本批口径依据";
  roster.evidence[2].title = "无关大楼位置";
  function list(focused: string) {
    const catalog = buildLoomCatalog(state);
    const graph = projectLoomStars(catalog, focused);
    return renderToStaticMarkup(
      createElement(LoomDocumentMap, { graph, catalog, focused, open() {}, focus() {}, inspect() {} })
    );
  }
  const north = list("north");
  assert.match(north, /本批口径依据/);
  assert.match(north, /第 2 段/);
  assert.doesNotMatch(
    north,
    /会议地点|大楼位置|候补 3 人|确认候补成本|部门预算汇总办法|人员成本测算|本人决定/
  );
  const west = list("west");
  assert.match(west, /部门预算汇总办法/);
  assert.doesNotMatch(west, /本批口径依据|名单|年度预算人员口径/);
  budget.risk = "仅限内部";
  state.actions[0].title = "敏感的汇总安排";
  assert.doesNotMatch(list("north"), /敏感的汇总安排|周五/);
  assert.match(list("north"), /查看待办/);
  review.proposals[1].state = "changed";
  assert.doesNotMatch(list("north"), /年度预算|口径依据/);
});
