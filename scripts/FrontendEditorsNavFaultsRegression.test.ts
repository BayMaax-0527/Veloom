import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyTextReplacement } from "../packages/shared/src/TextDrafts.js";
import { DEFAULT_PREFERENCES } from "../packages/ui/src/app/AppTypes.js";
import { type UseAppNavigationParams, useAppNavigation } from "../packages/ui/src/app/UseAppNavigation.js";
import { type UseChatActionsParams, useChatActions } from "../packages/ui/src/app/UseChatActions.js";
import {
  flushAllAutoSaves,
  registerAutoSaveFlush,
  trackPendingAutoSaveFlush,
} from "../packages/ui/src/components/AutoSaveRegistry.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

test("AutoSaveRegistry.flushAllAutoSaves awaits unmount-triggered pending flushes after unregister", async () => {
  let finished = false;
  let resolveWork!: (ok: boolean) => void;
  const inflight = new Promise<boolean>((resolve) => {
    resolveWork = (ok) => {
      finished = true;
      resolve(ok);
    };
  });

  // Simulate component mounting, registering, then unmounting (unregister + fire-and-forget flush)
  const unregister = registerAutoSaveFlush(async () => true, "workbench");
  unregister();
  trackPendingAutoSaveFlush(inflight, "workbench");

  const flushPromise = flushAllAutoSaves("workbench");
  assert.equal(finished, false, "flushAllAutoSaves must still be pending while unmount flush runs");

  // Unrelated scope should not wait for workbench flush
  const otherOk = await flushAllAutoSaves("todo");
  assert.equal(otherOk, true);
  assert.equal(finished, false);

  resolveWork(true);
  const workbenchOk = await flushPromise;
  assert.equal(finished, true);
  assert.equal(workbenchOk, true);
});

test("AutoSaveRegistry.flushAllAutoSaves propagates failed unmount flush result", async () => {
  const failing = Promise.resolve(false);
  trackPendingAutoSaveFlush(failing, "loom");
  const ok = await flushAllAutoSaves("loom");
  assert.equal(ok, false);
});

test("Leaving Todo only creates a chat or changes project after the latest save succeeds", async (t) => {
  const effects: string[] = [];
  let finishSave!: (ok: boolean) => void;
  const unregister = registerAutoSaveFlush(
    () =>
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    "todo"
  );
  t.after(unregister);
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const create = async () => {
    effects.push("create");
    return { id: "new" };
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { innerWidth: 1280, veloom: { sessions: { create } } },
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  let newSession!: () => Promise<void>;
  let selectProject!: (id: string) => Promise<boolean>;
  function Harness() {
    const navigationParams: Partial<UseAppNavigationParams> = {
      navTab: "todo",
      activeProjectId: "first",
      setQuickOpen: () => {},
      setSearchQuery: () => {},
      selectTab: (tab) => effects.push("tab:" + tab),
      setActiveProjectId: (id) => effects.push("project:" + id),
    };
    const nav = useAppNavigation(navigationParams as UseAppNavigationParams);
    selectProject = nav.selectProject;
    const chatParams: Partial<UseChatActionsParams> = {
      navTab: "todo",
      activeProjectId: "first",
      displayedProjectId: nav.displayedProjectId,
      setNavTab: nav.setNavTab,
      preferences: DEFAULT_PREFERENCES,
      providers: [],
      currentProviderId: "codex",
      setMessageTarget: () => {},
      setSessions: () => {},
      setActiveSessionId: (id) => effects.push("session:" + id),
    };
    newSession = useChatActions(chatParams as UseChatActionsParams).handleNewSession;
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  const blocked = newSession();
  assert.deepEqual(effects, []);
  finishSave(false);
  await blocked;
  assert.deepEqual(effects, []);

  const superseded = newSession();
  const finishFirst = finishSave;
  const latest = selectProject("other");
  finishFirst(true);
  finishSave(true);
  await superseded;
  assert.equal(await latest, true);
  assert.deepEqual(effects, ["project:other"]);

  renderToStaticMarkup(createElement(Harness));
  const retry = newSession();
  finishSave(true);
  await retry;
  assert.deepEqual(effects, ["project:other", "tab:chat", "session:null"]);
});

test("DocumentPreviewTab syncs revisionRef/lastSelfSaveAtRef on AI draft accept and guards reload from disk", () => {
  const src = readSource("packages/ui/src/components/DocumentPreviewTab.tsx");
  const stageSrc = readSource("packages/ui/src/components/DocumentPreviewStage.tsx");
  assert.match(src, /reloadingRef\.current\s*=\s*true/);
  assert.match(src, /clearEditorDraft\(entry\.path,\s*isMap\s*\?\s*"map"\s*:\s*"md"\)/);
  assert.match(src, /if \(retiredOrReloading\(\)\) throw new DOMException\(/);
  assert.match(src, /lineSeq=\{lineSeq\}/);
  assert.match(stageSrc, /lineSeq=\{lineSeq\}/);
  // Ensure load, MindMap resolve, shared handleSaveText, and shared handleAcceptAiDraft all update revisionRef
  const revisionRefMatches = src.match(/revisionRef\.current\s*=\s*(?:res|saved|snap)\.revision/g) ?? [];
  assert.ok(
    revisionRefMatches.length >= 4,
    `Expected >= 4 revisionRef.current updates (load + MindMap resolve + handleSaveText + handleAcceptAiDraft), got ${revisionRefMatches.length}`
  );
  assert.match(src, /onSaveText=\{handleSaveText\}/);
  assert.match(src, /onAcceptAiDraft=\{handleAcceptAiDraft\}/);
  assert.ok((stageSrc.match(/onSave=\{onSaveText\}/g) ?? []).length >= 4);
  assert.ok((stageSrc.match(/onAcceptAiDraft=\{onAcceptAiDraft\}/g) ?? []).length >= 3);
  // Ensure "从磁盘重新读取" clears draft via loadContent(true)
  assert.match(src, /await loadContent\(true\)/);
});

test("Space only discards a draft after accepting the current disk snapshot", () => {
  const stage = readSource("packages/ui/src/components/SpaceViewEditorStage.tsx");
  const space = readSource("packages/ui/src/components/SpaceView.tsx");
  assert.match(space, /const isStale = \(\) =>\s*sequence !== readSequence\.current/);
  const snapshotIdx = space.indexOf("const snapshot = text");
  const acceptIdx = space.indexOf("if (isStale()) return false;", snapshotIdx);
  const clearIdx = space.indexOf("if (snapshot) clearEditorDraft(");
  assert.ok(
    snapshotIdx > 0 &&
      acceptIdx > snapshotIdx &&
      clearIdx > acceptIdx &&
      clearIdx < space.indexOf("setDiskReloadVersion((v)")
  );
  assert.doesNotMatch(stage, /clearEditorDraft/);
  assert.match(stage, /if \(!replaced\) \{\s*reloading\.current = false/);
});

test("AI draft accept-all uses snapshot + ref-backed latest buffer across RevisionReviewLayer, MarkdownEditor, and CodeFileEditor", () => {
  const layerSrc = readSource("packages/ui/src/components/markdown/RevisionReviewLayer.tsx");
  const mdSrc = readSource("packages/ui/src/components/MarkdownEditor.tsx");
  const codeSrc = readSource("packages/ui/src/components/CodeFileEditor.tsx");

  assert.match(layerSrc, /for\s*\(\s*const d of \[\.\.\.aiDrafts\]\s*\)/);
  assert.match(mdSrc, /currentDraft\.current\s*=\s*nextContent/);
  assert.match(mdSrc, /lineSeq\?:/);
  assert.match(codeSrc, /useEditorDraft\(isSensitiveDraft \? undefined : filePath,\s*"md",\s*value\)/);
  assert.match(codeSrc, /const latestText\s*=\s*draftRef\.current/);
  assert.match(codeSrc, /onSelectionChangeRef\.current\?\.\(/);
  assert.match(codeSrc, /lineSeq\?:/);

  // Behavioral check: chained replacements against latest buffer succeed sequentially
  const initial = "alpha\nbeta\ngamma";
  const step1 = applyTextReplacement(initial, "alpha", "ALPHA");
  const step2 = applyTextReplacement(step1, "gamma", "GAMMA");
  assert.equal(step2, "ALPHA\nbeta\nGAMMA");
});

test("UseLoomState flushes loom autosaves directly without dead loomDirtyRef gate", () => {
  const src = readSource("packages/ui/src/app/UseLoomState.ts");
  assert.doesNotMatch(src, /if\s*\(\s*!loomDirtyRef\.current\s*\)/);
  assert.match(src, /flushAllAutoSaves\("loom"\)/);
});

test("SpaceView notifies onNavigationCancelled on open failure/cancel and RightWorkbenchPane flushes before rename", () => {
  const spaceSrc = readSource("packages/ui/src/components/SpaceView.tsx");
  const paneSrc = readSource("packages/ui/src/components/RightWorkbenchPane.tsx");
  const treeSrc = readSource("packages/ui/src/components/WorkspaceFileTree.tsx");

  const cancelCalls = spaceSrc.match(/onNavigationCancelled\?\.\(\)/g) ?? [];
  assert.ok(cancelCalls.length >= 4, `Expected >= 4 onNavigationCancelled calls, got ${cancelCalls.length}`);

  assert.match(treeSrc, /await flushAllAutoSaves\("workbench"\)/);
  assert.match(paneSrc, /setTabs\(\(prev\)\s*=>\s*prev\.filter\(\(t\)\s*=>\s*t\.id\s*!==\s*tabId\)\)/);
  assert.match(paneSrc, /clearEditorDraft\(t\.entry\.path,\s*"md"\)/);
  // Must not call setActiveTabId inside setTabs updater in handleFileRenamed (refactored into UseRightWorkbenchPathEvents)
  const pathEventsSrc = readSource("packages/ui/src/components/UseRightWorkbenchPathEvents.ts");
  const renameSection = pathEventsSrc.slice(
    pathEventsSrc.indexOf("const handleFileRenamed"),
    pathEventsSrc.indexOf("const handleFileDeleted")
  );
  const setTabsIdx = renameSection.indexOf("setTabs((prev) =>");
  const setActiveIdx = renameSection.indexOf("setActiveTabId(");
  assert.ok(
    setTabsIdx !== -1 &&
      setActiveIdx > setTabsIdx &&
      renameSection.slice(setTabsIdx, setActiveIdx).includes(");")
  );
});

test("UseWorkspaceBootstrap, RightBrowserTab, PdfPreview, RightTerminalTab, AppModalsHost & UseAppNavigation guards", () => {
  const bootstrap = readSource("packages/ui/src/app/UseWorkspaceBootstrap.ts");
  assert.match(
    bootstrap,
    /let cancelled\s*=\s*false;[\s\S]*(?:window\.veloom|getVeloomClient\(\))\s*\.schedules/
  );
  assert.match(bootstrap, /if\s*\(\s*!projectChanged\s*\)\s*return\s+(?:cur|c)\s*;/);
  assert.match(
    bootstrap,
    /if\s*\(\s*!projectChanged\s*&&\s*filteringByQuery\s*\)\s*\{\s*debounceTimer\s*=\s*setTimeout\(runFetch,\s*\d+\);/
  );

  const browser = readSource("packages/ui/src/components/RightBrowserTab.tsx");
  assert.match(browser, /onTitleChangeRef\.current\?\.\(/);
  assert.match(browser, /onUrlChangeRef\.current\?\.\(/);
  assert.match(browser, /\},\s*\[committedUrl(?:,\s*recordHistoryVisit)?\]\);/);

  const pdf = readSource("packages/ui/src/components/PdfPreview.tsx");
  assert.match(pdf, /try\s*\{\s*const bytes\s*=\s*base64ToUint8Array\(pdfBase64\)/);
  const pdfCanvasItem = readSource("packages/ui/src/components/PdfPageCanvasItem.tsx");
  assert.match(pdfCanvasItem, /window\.addEventListener\("mouseup",\s*onWindowUp\)/);

  const term = readSource("packages/ui/src/components/RightTerminalTab.tsx");
  assert.match(term, /\.catch\(\(err\)\s*=>\s*\{\s*releaseEvents\(\);/);

  const modals = readSource("packages/ui/src/app/AppModalsHost.tsx");
  assert.match(modals, /nav\.openSpaceFileInProject\(rec\.targetId,\s*rec\.projectId\)/);
  assert.match(modals, /app\.agent\.focusWork\(rec\.targetId\)/);
  assert.match(modals, /if\s*\(\s*isStreaming\s*\)/);

  const nav = readSource("packages/ui/src/app/UseAppNavigation.ts");
  assert.match(nav, /openSpaceFileInProject/);
  assert.match(nav, /resizeCleanupRef\.current\?\.\(\)/);
  assert.doesNotMatch(nav, /setInput\(saved\?\.input\s*\?\?\s*""\)/);
});
