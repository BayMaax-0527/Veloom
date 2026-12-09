import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  flushAllAutoSaves,
  registerAutoSaveFlush,
  trackPendingAutoSaveFlush,
} from "../packages/ui/src/components/AutoSaveRegistry.js";
import { applyTextReplacement } from "../packages/shared/src/TextDrafts.js";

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

test("DocumentPreviewTab syncs revisionRef/lastSelfSaveAtRef on AI draft accept and guards reload from disk", () => {
  const src = readSource("packages/ui/src/components/DocumentPreviewTab.tsx");
  assert.match(src, /reloadingRef\.current\s*=\s*true/);
  assert.match(src, /clearEditorDraft\(entry\.path,\s*isMap\s*\?\s*"map"\s*:\s*"md"\)/);
  assert.match(src, /if\s*\(\s*reloadingRef\.current\s*\)\s*throw\s+new\s+DOMException\(/);
  assert.match(src, /lineSeq=\{lineSeq\}/);
  // Ensure load + all 3 save + all 3 AI draft acceptance handlers update revisionRef
  const revisionRefMatches = src.match(/revisionRef\.current\s*=\s*(?:res|saved)\.revision/g) ?? [];
  assert.ok(
    revisionRefMatches.length >= 7,
    `Expected >= 7 revisionRef.current updates (load + 3 save + 3 AI accept), got ${revisionRefMatches.length}`
  );
  // Ensure "从磁盘重新读取" clears draft via loadContent(true)
  assert.match(src, /await loadContent\(true\)/);
});

test("SpaceViewEditorStage clears local draft before reload and updates revisionRef on AI draft accept", () => {
  const src = readSource("packages/ui/src/components/SpaceViewEditorStage.tsx");
  const clearIdx = src.indexOf("clearEditorDraft(");
  const reloadIdx = src.indexOf("await onReloadFromDisk()");
  assert.ok(clearIdx > 0 && reloadIdx > clearIdx, "clearEditorDraft must run BEFORE await onReloadFromDisk()");
  assert.match(src, /finally\s*\{\s*reloading\.current\s*=\s*false/);
});

test("AI draft accept-all uses snapshot + ref-backed latest buffer across RevisionReviewLayer, MarkdownEditor, and CodeFileEditor", () => {
  const layerSrc = readSource("packages/ui/src/components/markdown/RevisionReviewLayer.tsx");
  const mdSrc = readSource("packages/ui/src/components/MarkdownEditor.tsx");
  const codeSrc = readSource("packages/ui/src/components/CodeFileEditor.tsx");

  assert.match(layerSrc, /for\s*\(\s*const d of \[\.\.\.aiDrafts\]\s*\)/);
  assert.match(mdSrc, /currentDraft\.current\s*=\s*nextContent/);
  assert.match(mdSrc, /lineSeq\?:/);
  assert.match(codeSrc, /useEditorDraft\(filePath,\s*"md",\s*value\)/);
  assert.match(codeSrc, /const latestText\s*=\s*draftRef\.current/);
  assert.match(codeSrc, /onSelectionChangeRef\.current\?\.\(/);
  assert.match(codeSrc, /lineSeq\?:/);

  // Behavioral check: chained replacements against latest buffer succeed sequentially
  const initial = "alpha\nbeta\ngamma";
  const step1 = applyTextReplacement(initial, "alpha", "ALPHA");
  const step2 = applyTextReplacement(step1, "gamma", "GAMMA");
  assert.equal(step2, "ALPHA\nbeta\nGAMMA");
});

test("UseLoomState flushes loom autosaves directly without dead loomDirtyRef gate and focuses Todo by real category", () => {
  const src = readSource("packages/ui/src/app/UseLoomState.ts");
  assert.doesNotMatch(src, /if\s*\(\s*!loomDirtyRef\.current\s*\)/);
  assert.match(src, /flushAllAutoSaves\("loom"\)/);
  assert.match(src, /const focusTodoAction\s*=\s*useCallback/);
  assert.match(src, /setTodoCategory\("closed"\)/);
  assert.match(src, /setTodoCategory\("snoozed"\)/);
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
  // Must not call setActiveTabId inside setTabs updater in handleFileRenamed
  const renameSection = paneSrc.slice(
    paneSrc.indexOf("const handleFileRenamed"),
    paneSrc.indexOf("const handleFileDeleted")
  );
  const setTabsIdx = renameSection.indexOf("setTabs((prev) =>");
  const setActiveIdx = renameSection.indexOf("setActiveTabId(");
  assert.ok(setActiveIdx > setTabsIdx && setActiveIdx > renameSection.lastIndexOf(");") - 60);
});

test("LoomWorkbenchV2DocDetail, RightLoomV2Tab, UseWorkspaceBootstrap, RightBrowserTab, PdfPreview, RightTerminalTab, AppModalsHost & UseAppNavigation guards", () => {
  const docDetail = readSource("packages/ui/src/components/LoomWorkbenchV2DocDetail.tsx");
  assert.match(docDetail, /activeDocIdRef\.current\s*!==\s*targetDocId/);
  assert.match(docDetail, /rewriteSeqRef\.current\s*!==\s*seq/);

  const rightLoom = readSource("packages/ui/src/components/RightLoomV2Tab.tsx");
  assert.match(rightLoom, /loadSeqRef\.current\s*!==\s*seq/);

  const bootstrap = readSource("packages/ui/src/app/UseWorkspaceBootstrap.ts");
  assert.match(bootstrap, /let cancelled\s*=\s*false;[\s\S]*window\.veloom\.schedules/);
  assert.match(bootstrap, /if\s*\(\s*!projectChanged\s*&&\s*filteringByQuery\s*&&\s*cur\s*\)\s*return\s+cur/);

  const browser = readSource("packages/ui/src/components/RightBrowserTab.tsx");
  assert.match(browser, /onTitleChangeRef\.current\?\.\(/);
  assert.match(browser, /onUrlChangeRef\.current\?\.\(/);
  assert.match(browser, /\},\s*\[committedUrl\]\);/);

  const pdf = readSource("packages/ui/src/components/PdfPreview.tsx");
  assert.match(pdf, /try\s*\{\s*const bytes\s*=\s*base64ToUint8Array\(pdfBase64\)/);
  assert.match(pdf, /window\.addEventListener\("mouseup",\s*onWindowUp\)/);

  const term = readSource("packages/ui/src/components/RightTerminalTab.tsx");
  assert.match(term, /\.catch\(\(err\)\s*=>\s*\{\s*releaseEvents\(\);/);

  const modals = readSource("packages/ui/src/app/AppModalsHost.tsx");
  assert.match(modals, /nav\.openSpaceFileInProject\(rec\.targetId,\s*rec\.projectId\)/);
  assert.match(modals, /loom\.focusTodoAction\(rec\.targetId\)/);
  assert.match(modals, /if\s*\(\s*isStreaming\s*\)/);

  const nav = readSource("packages/ui/src/app/UseAppNavigation.ts");
  assert.match(nav, /openSpaceFileInProject/);
  assert.match(nav, /resizeCleanupRef\.current\?\.\(\)/);
  assert.match(nav, /setLoomSubView\(destination\.loomSubView\)/);
  assert.match(nav, /setTodoCategory\(destination\.todoCategory\)/);
  assert.doesNotMatch(nav, /setInput\(saved\?\.input\s*\?\?\s*""\)/);
});
