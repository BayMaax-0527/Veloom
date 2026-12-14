import assert from "node:assert/strict";
import test from "node:test";
import { libraryAttachment } from "../packages/shared/src/LibraryAccess.js";
import type { CoreState } from "../packages/shared/src/LoomCoreTypes.js";
import {
  buildFallbackWelcomeGreetings,
  buildWelcomeContextSnapshot,
} from "../packages/shared/src/WelcomeGreetingHelpers.js";
import { toSnapshot } from "../packages/ui/src/components/CoreOverview.js";
import {
  buildWelcomeLaunchpadCards,
  verifiedWelcomeReference,
  welcomeDocuments,
  welcomeReference,
} from "../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import { accessSample } from "./fixtures/LibraryAccessSample.js";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

function sample() {
  const { state, doc, matter } = accessSample();
  state.documents = [
    { ...doc, id: "judgment", title: "旧判断不应入库", createdAt: "2026-12-10T05:00:00.000Z" },
  ];
  state.matters = [matter];
  doc.title = "境内差旅住宿标准";
  doc.revision = 2;
  return { state, doc, matter };
}

function rows(state: CoreState) {
  const docs = welcomeDocuments(toSnapshot(state));
  return buildWelcomeLaunchpadCards({ actions: [], docs, recentFiles: [], recentRuns: [] })[0]?.rows ?? [];
}

test("Welcome cards and greeting use the visible document title and its pinned head, with no judgment, path or body", () => {
  const { state, doc } = sample();
  const docs = welcomeDocuments(toSnapshot(state));
  const context = buildWelcomeContextSnapshot({ docs, now: new Date(doc.createdAt) });
  assert.deepEqual(
    context.recentDocs.map((d) => [d.docId, d.title]),
    [[doc.id, doc.title]]
  );
  assert.ok(buildFallbackWelcomeGreetings(context).some((line) => line.includes(doc.title)));
  const [row] = rows(state);
  assert.equal(row.title, doc.title);
  assert.deepEqual(row.target, { kind: "loom_doc", docId: doc.id });
  assert.deepEqual(welcomeReference(row), libraryAttachment(doc));
  assert.deepEqual(verifiedWelcomeReference(row, state), libraryAttachment(doc));
  assert.doesNotMatch(row.chatPrompt!, /差旅|旧判断/);
  assert.doesNotMatch(JSON.stringify([docs, context, row]), /旧判断|私有定位|原件路径|候补|东楼/);
  doc.title = "住宿标准修订版";
  doc.revision++;
  doc.risk = "仅内部传阅";
  const [next] = rows(state);
  assert.equal(next.badge, "可能含敏感信息");
  assert.equal(next.title, doc.title);
  assert.deepEqual(verifiedWelcomeReference(next, state), libraryAttachment(doc));
  assert.equal(verifiedWelcomeReference(row, state), undefined);
});

test("Empty, withdrawn, historic, pending, ambiguous or blank libraries never fall back to a judgment", () => {
  const { state, doc } = sample();
  for (const status of ["pending", "history", "restricted"] as const) {
    assert.deepEqual(rows({ ...state, library: [{ ...doc, status }] }), []);
  }
  for (const library of [undefined, [], [doc, doc], [{ ...doc, body: "", paragraphs: [] }]]) {
    assert.deepEqual(rows({ ...state, library }), []);
  }
  assert.deepEqual(rows({ ...state, options: { ...state.options, sources: [] } }), []);
  assert.deepEqual(rows({ ...state, options: { ...state.options, enabled: false } }), []);
  assert.deepEqual(welcomeDocuments(null), []);
  const legacy = { ...state, library: undefined, matters: undefined };
  const [row] = rows(legacy);
  assert.deepEqual(welcomeReference(row), {
    kind: "loom_note",
    id: "loom2:judgment",
    name: state.documents[0].title,
  });
  legacy.coverage[0].paused = true;
  assert.deepEqual(rows(legacy), []);
});

test("Readable paused and partial sources stay local. Stale scope, version, sensitivity and synthetic handles are refused", () => {
  const { state, doc, matter } = sample();
  const [row] = rows(state);
  for (const coverage of [
    { ...state.coverage[0], paused: true },
    { ...state.coverage[0], processed: 0 },
  ]) {
    const local = { ...state, coverage: [coverage] };
    const [localRow] = rows(local);
    assert.equal(localRow.title, doc.title);
    assert.equal(localRow.chatPrompt, undefined);
    assert.equal(welcomeReference(localRow), undefined);
    assert.equal(verifiedWelcomeReference(row, local), undefined);
  }
  for (const change of [
    { title: "其他标题" },
    { revision: doc.revision + 1 },
    { risk: "限制" },
    { status: "history" as const },
  ]) {
    assert.equal(verifiedWelcomeReference(row, { ...state, library: [{ ...doc, ...change }] }), undefined);
  }
  assert.equal(
    verifiedWelcomeReference(row, { ...state, options: { ...state.options, sources: [] } }),
    undefined
  );
  assert.equal(
    verifiedWelcomeReference(row, { ...state, options: { ...state.options, revision: 42 } }),
    undefined
  );
  for (const docId of [doc.id, "doc:malformed", matter.id]) {
    assert.equal(
      welcomeReference({ ...row, citation: undefined, target: { kind: "loom_doc", docId } }),
      undefined
    );
  }
  const [card] = buildWelcomeLaunchpadCards({
    actions: [],
    docs: toSnapshot(state).libraryCards,
    recentFiles: [],
    recentRuns: [],
  });
  assert.equal(card.rows[0].chatPrompt, undefined);
});

test(
  "New chat opens the visible document and rechecks each explicit, removable citation in the original draft",
  desktopOptions,
  async (t) => {
    const { state, doc } = sample();
    doc.title = "运营组 · 2026年四季度 · 住宿标准";
    const result = await exerciseDesktop<Record<string, unknown>>(
      t,
      `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { ChatWelcomeHero } from "./packages/ui/src/components/ChatWelcomeHero";
    import { ComposerAttachmentRail } from "./packages/ui/src/components/ChatAttachments";
    import { FloatingToastViewport } from "./packages/ui/src/components/FloatingToast";
    import { toSnapshot } from "./packages/ui/src/components/CoreOverview";
    import { addReference } from "./packages/ui/src/app/AppTypes";
    import { useMatterDrafts } from "./packages/ui/src/app/UseMatterDrafts";
    import "./packages/ui/src/styles/Theme.css";
    const state = ${JSON.stringify(state)};
    const root = createRoot(document.getElementById("app"));
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const find = selector => document.querySelector(selector);
    async function click(selector) {
      const button = find(selector);
      if (!button) throw Error("missing " + selector + ": " + document.body.innerText);
      button.focus();
      await tick();
      const rect = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2))) {
        throw Error("unreachable " + selector);
      }
      button.click();
      await tick();
    }
    let live = structuredClone(state), snapshot = toSnapshot(state), current = "a";
    let selected, prompt, inserts = 0, refreshes = 0, reads = 0, release, blocked = false;
    const activeSessionRef = { current }, displayedProjectId = { current: "p" };
    const dest = {};
    const nav = { displayedProjectId, setNavTab: async tab => { dest.tab = tab; return true; } };
    window.veloom = {
      extensions: { listMailAccounts: async () => [] },
      loom2: { core: { overview: async () => {
        reads++;
        if (!live) throw Error("offline");
        if (blocked) await new Promise(resolve => { release = resolve; });
        return live;
      } } }
    };
    function Host() {
      const drafts = useMatterDrafts("p", current, snapshot);
      selected = drafts.attachments;
      prompt = drafts.suggestion;
      const app = {
        activeProjectId: "p", activeSessionId: current, activeSessionRef, nav, input: prompt || "", stream: {}, ext: {},
        loom: {
          loom2Snapshot: snapshot, loom2Actions: [],
          setLoomDocRoleFilter: value => { dest.role = value; }, setLoomDocSearchQuery: value => { dest.query = value; },
          setLoomSubView: value => { dest.view = value; }, setLoomDocReturnTarget: value => { dest.back = value; },
          setLoomSelectedDocId: value => { dest.doc = value; }, setLoomHighlightedAnchorId: value => { dest.anchor = value; },
          refreshLoom2State: async () => { refreshes++; },
        },
        insertChatPrompt: (text, ref) => {
          inserts++;
          drafts.setAttachments(list => addReference(list, ref), text);
        }
      };
      const rail = <ComposerAttachmentRail attachments={selected} onRemove={() => drafts.setAttachments([])}/>;
      return <><ChatWelcomeHero app={app} composerSlot={rail} onOpenAuthTarget={()=>{}}/><FloatingToastViewport scope="app"/></>;
    }
    async function render() { activeSessionRef.current = current; root.render(<Host/>); await tick(); }
    window.exercise = async () => {
      await render();
      const title = find(".vl-welcome-row-title").innerText;
      const initialClean = !selected.length && !reads && !document.body.innerText.includes("旧判断");
      await click(".vl-welcome-card-head");
      const openedList = { ...dest };
      await click(".vl-welcome-row");
      const openedDoc = { ...dest };
      const ask = ".vl-welcome-row-ask";
      await click(ask);
      const attached = selected[0], generic = !!prompt && !prompt.includes("住宿");
      await click('[aria-label^="移除脉络引用"]');
      const removed = !selected.length && !prompt;
      live.library[0].revision++;
      await click(ask);
      const refused = !selected.length && !prompt && document.body.innerText.includes("未带入对话");
      live = structuredClone(state);
      live.options.sources = [];
      await click(ask);
      live = null;
      await click(ask);
      live = structuredClone(state);
      blocked = true;
      await click(ask);
      current = "b"; await render();
      current = "a"; await render();
      release(); await tick();
      const isolated = !selected.length && !prompt && inserts === 1;
      live.coverage[0].paused = true;
      snapshot = toSnapshot(live); await render();
      const paused = !find(ask) && !!find(".vl-welcome-row");
      snapshot = toSnapshot({ ...live, library: [] }); await render();
      const hidden = !find(".vl-welcome-card") && !document.body.innerText.includes("住宿");
      return { title, initialClean, openedList, openedDoc, attached, generic, removed, refused, isolated, paused, hidden, reads, refreshes };
    };
  `
    );
    const list = { tab: "loom", view: "docs", back: "list", doc: null, anchor: null, role: "all", query: "" };
    assert.deepEqual(result, {
      title: doc.title,
      initialClean: true,
      openedList: list,
      openedDoc: { ...list, doc: doc.id },
      attached: libraryAttachment(doc),
      generic: true,
      removed: true,
      refused: true,
      isolated: true,
      paused: true,
      hidden: true,
      reads: 5,
      refreshes: 3,
    });
  }
);
