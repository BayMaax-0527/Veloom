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
  const expectedWelcomeAttachment = { ...libraryAttachment(doc), sourceLabel: "Loomi 文档" };
  assert.deepEqual(welcomeReference(row), expectedWelcomeAttachment);
  assert.deepEqual(verifiedWelcomeReference(row, state), expectedWelcomeAttachment);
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
  "Project welcome never imports proactive cards or history. Existing draft citations remain removable, session-bound and version-checked",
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
    import { verifiedWelcomeReference } from "./packages/ui/src/components/ChatWelcomeLaunchpadModel";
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
    const row = ${JSON.stringify(rows(state)[0])};
    let snapshot = toSnapshot(state), current = "a", reads = 0, inserts = 0;
    let selected, prompt, attach;
    const activeSessionRef = { current };
    window.veloom = {
      extensions: { listMailAccounts: async () => [] },
      loom2: { core: { overview: async () => { reads++; return state; } } }
    };
    function Host() {
      const drafts = useMatterDrafts("p", current, snapshot);
      selected = drafts.attachments;
      prompt = drafts.suggestion;
      attach = () => {
        const ref = verifiedWelcomeReference(row, state);
        if (ref) drafts.setAttachments(list => addReference(list, ref), row.chatPrompt);
      };
      const app = {
        activeProjectId: "p", activeSessionId: current, activeSessionRef,
        nav: {}, input: prompt || "", stream: {}, ext: {},
        loom: { loom2Snapshot: snapshot, loom2Actions: [{ title: "跨域待办", id: "other" }] },
        insertChatPrompt: () => { inserts++; }
      };
      const rail = <ComposerAttachmentRail attachments={selected} onRemove={() => drafts.setAttachments([])}/>;
      return <ChatWelcomeHero app={app} composerSlot={rail} onOpenAuthTarget={()=>{}}/>;
    }
    async function render() { activeSessionRef.current = current; root.render(<Host/>); await tick(); }
    window.exercise = async () => {
      await render();
      const hidden = () => !find(".vl-welcome-card") && !find(".vl-welcome-row-ask")
        && !["住宿", "旧判断", "跨域待办"].some(word => document.body.innerText.includes(word));
      const initialClean = !selected.length && !prompt && hidden();
      attach(); await tick();
      const attached = selected[0], generic = !!prompt && !prompt.includes("住宿");
      current = "b"; await render();
      const isolated = !selected.length && !prompt && hidden();
      current = "a"; await render();
      await click('[aria-label^="移除Loomi 引用"]');
      const removed = !selected.length && !prompt;
      attach(); await tick();
      const live = structuredClone(state);
      live.library[0].revision++;
      snapshot = toSnapshot(live); await render();
      const refused = !selected.length && !prompt && !verifiedWelcomeReference(row, live);
      snapshot = toSnapshot(state); await render();
      const notReinstated = !selected.length && !prompt;
      attach(); await tick();
      const restricted = structuredClone(state);
      restricted.options.sources = [];
      snapshot = toSnapshot(restricted); await render();
      const revoked = !selected.length && !prompt && !verifiedWelcomeReference(row, restricted);
      snapshot = toSnapshot({ ...state, coverage: [{ ...state.coverage[0], paused: true }] }); await render();
      return { initialClean, attached, generic, removed, refused, isolated, notReinstated, revoked, hidden: hidden(), reads, inserts };
    };
  `
    );
    assert.deepEqual(result, {
      initialClean: true,
      attached: libraryAttachment(doc),
      generic: true,
      removed: true,
      refused: true,
      isolated: true,
      notReinstated: true,
      revoked: true,
      hidden: true,
      reads: 0,
      inserts: 0,
    });
  }
);
