import type { Stats } from "node:fs";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import { transferProjectFileIdentity } from "@veloom/shared/ProjectFiles.js";
import type {
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
} from "@veloom/shared/Types.js";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type UseAppNavigationParams, useAppNavigation } from "../app/UseAppNavigation.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { flushAllAutoSaves, registerAutoSaveFlush, useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { CodeFileEditor } from "./CodeFileEditor.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { saveSpaceEditors } from "./LoomEditorSaves.js";
import { SpaceView } from "./SpaceView.js";
import { SpaceViewEditorStage } from "./SpaceViewEditorStage.js";

const projectA: ProjectRecord = {
  id: "proj-a",
  name: "Project A",
  path: "/work/a",
  createdAt: "",
  lastOpenedAt: "",
};

const projectB: ProjectRecord = {
  id: "proj-b",
  name: "Project B",
  path: "/work/b",
  createdAt: "",
  lastOpenedAt: "",
};

function makeEntry(root: string, name: string, ext: string): FileEntry {
  return {
    name,
    relativePath: name,
    path: `${root}/${name}`,
    isDirectory: false,
    size: 64,
    ext,
  };
}

function makeSheet(cellValue: string): SpreadsheetPreviewData {
  return {
    truncated: false,
    sheets: [
      {
        name: "Sheet1",
        rows: [
          ["Name", "Value"],
          ["Item", cellValue],
        ],
        totalRows: 2,
        totalCols: 2,
      },
    ],
  };
}

function makeWordData(text: string): OfficePreviewData {
  return {
    kind: "word",
    warnings: [],
    wordBlocks: [{ id: "p-0", index: 0, type: "paragraph", text }],
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const noop = () => {};
let restoreClient = noop;

beforeEach(() => {
  setActiveLocale("en-US");
});

afterEach(() => {
  cleanup();
  restoreClient();
  restoreClient = noop;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  setActiveLocale("zh-CN");
});

describe("R2-P1-17: saveBeforeProjectChange flushes space autosaves", () => {
  function useNavHarness(initialTab: UseAppNavigationParams["navTab"] = "chat") {
    const [navTab, selectTab] = useState<UseAppNavigationParams["navTab"]>(initialTab);
    const [activeProjectId, setActiveProjectId] = useState<string | null>(projectA.id);
    const activeProject = activeProjectId === projectA.id ? projectA : projectB;
    const nav = useAppNavigation({
      navTab,
      selectTab,
      projects: [projectA, projectB],
      activeProject,
      activeProjectId,
      setActiveProjectId,
      setSearchQuery: noop,
      activeSessionId: "s-1",
      setActiveSessionId: noop,
      setMessages: noop,
      setErrorText: noop,
      setSessionToast: noop,
      setMessageTarget: noop,
      confirmDiscardLoomDirty: async () => true,
      scheduleView: "all",
      setScheduleView: noop,
      selectedScheduleTaskId: null,
      setSelectedScheduleTaskId: noop,
      pendingJumpScheduleTaskIdRef: { current: null },
      catalog: { refresh: async () => {} } as unknown as UseAppNavigationParams["catalog"],
      marketplaceQuery: "",
      showRightPane: false,
      setShowRightPane: noop,
      setRequestedFilePath: noop,
      clearRequestedWebUrls: noop,
      input: "",
      setInput: noop,
      attachments: [],
      setAttachments: noop,
      quickInput: "",
      setQuickInput: noop,
      quickAttachments: [],
      setQuickAttachments: noop,
      quickSources: [],
      setQuickSources: noop,
      quickOpen: false,
      setQuickOpen: noop,
      quickShowTranscript: false,
      setQuickShowTranscript: noop,
      quickPinned: false,
      setQuickPinned: noop,
      setInlineAiTasksByFile: noop,
      flashSessionToast: noop,
    });
    return { nav, activeProjectId };
  }

  it("flushes space scope before switching or removing active project and blocks on failure", async () => {
    render(<FloatingToastViewport scope="app" />);
    let spaceShouldSucceed = false;
    const spaceFlush = vi.fn(async () => spaceShouldSucceed);
    const unregister = registerAutoSaveFlush(spaceFlush, "space");
    try {
      const { result } = renderHook(() => useNavHarness("chat"));

      // Removing a different inactive project should NOT flush active project's space editors
      let allowed = false;
      await act(async () => {
        allowed = await result.current.nav.saveBeforeProjectChange(projectB.id);
      });
      expect(allowed).toBe(true);
      expect(spaceFlush).not.toHaveBeenCalled();

      // Switching away from active project must flush "space" even when currently on chat tab
      await act(async () => {
        allowed = await result.current.nav.selectProject(projectB.id);
      });
      expect(spaceFlush).toHaveBeenCalledTimes(1);
      expect(allowed).toBe(false);
      expect(result.current.activeProjectId).toBe(projectA.id);
      expect(screen.getByText(t("lc.scope.unsavedEditors"))).toBeTruthy();

      // Removing active project also flushes "space" and succeeds once save passes
      spaceShouldSucceed = true;
      await act(async () => {
        allowed = await result.current.nav.saveBeforeProjectChange(projectA.id);
      });
      expect(spaceFlush).toHaveBeenCalledTimes(2);
      expect(allowed).toBe(true);

      await act(async () => {
        allowed = await result.current.nav.selectProject(projectB.id);
      });
      expect(allowed).toBe(true);
      expect(result.current.activeProjectId).toBe(projectB.id);
    } finally {
      unregister();
    }
  });

  it("saveSpaceEditors returns false and surfaces toast on failure", async () => {
    render(<FloatingToastViewport scope="app" />);
    const unregister = registerAutoSaveFlush(async () => false, "space");
    try {
      expect(await saveSpaceEditors()).toBe(false);
      expect(screen.getByText(t("lc.scope.unsavedEditors"))).toBeTruthy();
    } finally {
      unregister();
    }
  });
});

describe("R2-P1-18: AutoSaveRegistry & CodeFileEditor preserve trailing edits and block failed exits", () => {
  it("useDebouncedAutoSave reads synchronous ref edits made during in-flight save and fails if enabled flips false", async () => {
    const firstSave = createDeferred<void>();
    const savedValues: string[] = [];

    function useRefSaveHarness() {
      const savedRef = useRef("v0");
      const draftRef = useRef("v1");
      const [enabled, setEnabled] = useState(true);
      const save = useDebouncedAutoSave({
        dirty: draftRef.current !== savedRef.current,
        changeKey: draftRef.current,
        isDirty: () => draftRef.current !== savedRef.current,
        getChangeKey: () => draftRef.current,
        enabled,
        autoEnabled: false,
        scope: "space",
        onSave: async () => {
          const target = draftRef.current;
          savedValues.push(target);
          if (target === "v1") await firstSave.promise;
          savedRef.current = target;
        },
      });
      return { save, draftRef, savedRef, setEnabled };
    }

    const { result } = renderHook(() => useRefSaveHarness());
    let flushPromise!: Promise<boolean>;
    act(() => {
      flushPromise = result.current.save.flushNow();
    });
    await waitFor(() => expect(savedValues).toEqual(["v1"]));

    // Synchronously update ref without React re-render while v1 save is in-flight
    result.current.draftRef.current = "v2";
    await act(async () => {
      firstSave.resolve();
      const ok = await flushPromise;
      expect(ok).toBe(true);
    });
    expect(savedValues).toEqual(["v1", "v2"]);
    expect(result.current.savedRef.current).toBe("v2");

    // If enabled turns false mid-flight while trailing edits exist, flushNow must return false
    const secondSave = createDeferred<void>();
    const trailingSaved: string[] = [];
    const { result: blocked } = renderHook(() => {
      const savedRef = useRef("a0");
      const draftRef = useRef("a1");
      const [enabled, setEnabled] = useState(true);
      const save = useDebouncedAutoSave({
        dirty: true,
        changeKey: draftRef.current,
        isDirty: () => draftRef.current !== savedRef.current,
        getChangeKey: () => draftRef.current,
        enabled,
        autoEnabled: false,
        onSave: async () => {
          const target = draftRef.current;
          trailingSaved.push(target);
          await secondSave.promise;
          savedRef.current = target;
        },
      });
      return { save, draftRef, setEnabled };
    });

    let blockedFlush!: Promise<boolean>;
    act(() => {
      blockedFlush = blocked.current.save.flushNow();
    });
    await waitFor(() => expect(trailingSaved).toEqual(["a1"]));
    act(() => {
      blocked.current.draftRef.current = "a2";
      blocked.current.setEnabled(false);
    });
    await act(async () => {
      secondSave.resolve();
      const ok = await blockedFlush;
      expect(ok).toBe(false);
    });
  });

  it("CodeFileEditor awaits in-flight + trailing edits before exiting and blocks exit/mode-switch on save failure", async () => {
    const firstSave = createDeferred<void>();
    const onSave = vi.fn(async (next: string) => {
      if (next.includes("v1") && !next.includes("v2")) {
        await firstSave.promise;
      }
      if (next.includes("CONFLICT")) {
        throw new Error("disk conflict");
      }
    });

    const { container } = render(
      <>
        <FloatingToastViewport scope="app" />
        <CodeFileEditor
          value={'{"k":"v0"}'}
          fileName="config.json"
          relativePath="config.json"
          filePath="/work/a/config.json"
          projectRoot="/work/a"
          ext=".json"
          initialMode="edit"
          autoSaveScope="space"
          onSave={onSave}
        />
      </>
    );

    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    expect(cmContent).toBeTruthy();

    // Dispatch text edits directly through CodeMirror's EditorView
    const replaceDoc = (text: string) => {
      const view = EditorView.findFromDOM(cmContent);
      expect(view).toBeTruthy();
      act(() => {
        view!.dispatch({ changes: { from: 0, to: view!.state.doc.length, insert: text } });
      });
    };

    // Start saving v1 via flushAllAutoSaves, enter trailing edit v2, and click Done
    replaceDoc('{"k":"v1"}');
    let inflight!: Promise<boolean>;
    act(() => {
      inflight = flushAllAutoSaves("space");
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('{"k":"v1"}'));

    replaceDoc('{"k":"v1-v2"}');
    const doneBtn = screen.getByTitle(t("sf.code.finishEditTitle"));
    fireEvent.click(doneBtn);

    // Must still be in edit mode while v1 is pending
    expect(screen.getByTitle(t("sf.code.exitEdit"))).toBeTruthy();

    await act(async () => {
      firstSave.resolve();
      expect(await inflight).toBe(true);
    });

    await waitFor(() => expect(onSave).toHaveBeenCalledWith('{"k":"v1-v2"}'));
    await waitFor(() => expect(screen.queryByTitle(t("sf.code.exitEdit"))).toBeNull());

    // Re-enter edit mode, enter a failing edit, attempt Tree switch + Done + flushAllAutoSaves
    fireEvent.click(screen.getByTitle(t("sf.code.editSourceTitle")));
    replaceDoc('{"k":"CONFLICT"}');

    fireEvent.click(screen.getByRole("button", { name: t("sf.code.treeTab") }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('{"k":"CONFLICT"}'));

    // Save failed: must remain in edit/source mode and flushAllAutoSaves("space") must return false
    expect(screen.getByTitle(t("sf.code.exitEdit"))).toBeTruthy();
    expect(container.querySelector(".cm-content")).toBeTruthy();
    expect(await flushAllAutoSaves("space")).toBe(false);
  });
});

describe("R2-P1-22: SpaceView atomic inode reload, live watcher cancellation & ProjectFiles identity transfer", () => {
  it("transferProjectFileIdentity chains logical identity across atomic replacements", () => {
    const s1 = { dev: 7, ino: 101, birthtimeMs: 1000 } as Stats;
    const s2 = { dev: 7, ino: 202, birthtimeMs: 2000 } as Stats;
    const s3 = { dev: 7, ino: 303, birthtimeMs: 3000 } as Stats;
    const id1 = transferProjectFileIdentity(s1, s2);
    const id2 = transferProjectFileIdentity(s2, s3);
    expect(id1).toBe(id2);
  });

  it("reloads live watch updates after external atomic inode replacement and cancels late watchFile on project change", async () => {
    const note = makeEntry(projectA.path, "note.ts", ".ts");
    let currentIdentity = "inode-1";
    let diskText = "const a = 1;";
    let diskRev = "rev-1";
    const watchDeferred = createDeferred<{ ok: boolean }>();
    const unwatchFile = vi.fn(async () => ({ ok: true }));
    const watchFile = vi.fn(() => watchDeferred.promise);
    const readText = vi.fn(async () => ({ content: diskText, revision: diskRev, size: diskText.length }));

    restoreClient = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => currentIdentity,
        list: async () => [note],
        listProjectFiles: async () => [note],
        readText,
        watchFile,
        unwatchFile,
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const props = {
      project: projectA,
      projects: [projectA, projectB],
      category: "all" as const,
      onSelectProject: noop,
      onPickProject: noop,
      onAskAiInChat: noop,
    };

    const { rerender } = render(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...props} />
      </>
    );

    fireEvent.click(await screen.findByText("note.ts"));
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(watchFile).toHaveBeenCalledWith(note.path, projectA.path));

    // Simulate external atomic save (new inode + new content + new revision)
    currentIdentity = "inode-2";
    diskText = "const a = 2;";
    diskRev = "rev-2";
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...props} fileChangedSignal={{ filePath: note.path, seq: 1 }} />
      </>
    );

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText(t("sf.space.syncedExternal"))).toBeTruthy());

    // Switch project BEFORE watchFile resolves: late resolution must immediately call unwatchFile
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...props} project={projectB} fileChangedSignal={{ filePath: note.path, seq: 1 }} />
      </>
    );
    const unwatchBeforeResolve = unwatchFile.mock.calls.length;
    await act(async () => {
      watchDeferred.resolve({ ok: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(unwatchFile.mock.calls.length).toBeGreaterThan(unwatchBeforeResolve));
    expect(unwatchFile).toHaveBeenLastCalledWith(note.path, projectA.path);
  });
});

describe("R2-P1-23: SpaceView self-save echo suppression & CSV source-mode external sync", () => {
  it("suppresses own save watcher echo and syncs real external updates in CSV source mode", async () => {
    const csv = makeEntry(projectA.path, "data.csv", ".csv");
    let diskText = "a,b\n1,2";
    let diskRev = "csv-rev-1";
    const readText = vi.fn(async () => ({ content: diskText, revision: diskRev, size: diskText.length }));
    const readSpreadsheet = vi.fn(async () => makeSheet(diskText));
    const writeText = vi.fn(async (_p: string, _r: string, content: string, expectedRev: string) => {
      if (expectedRev !== diskRev) throw new Error(`stale revision ${expectedRev} !== ${diskRev}`);
      diskText = content;
      diskRev = `csv-rev-${writeText.mock.calls.length + 1}`;
      return { ok: true as const, revision: diskRev };
    });

    restoreClient = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => "csv-inode",
        list: async () => [csv],
        listProjectFiles: async () => [csv],
        readText,
        readSpreadsheet,
        writeText,
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const baseProps = {
      project: projectA,
      projects: [projectA],
      category: "all" as const,
      onSelectProject: noop,
      onPickProject: noop,
      onAskAiInChat: noop,
    };

    const { container, rerender } = render(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} />
      </>
    );

    fireEvent.click(await screen.findByText("data.csv"));
    await waitFor(() => expect(readSpreadsheet).toHaveBeenCalledTimes(1));

    // Enter CSV source mode
    fireEvent.click(await screen.findByRole("button", { name: t("sf.stage.sourceEdit") }));
    await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());

    // Edit and save inside CSV source mode
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const getView = () => EditorView.findFromDOM(cmContent)!;
    act(() => {
      const view = getView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "a,b\n1,99" } });
    });

    await act(async () => {
      expect(await flushAllAutoSaves("space")).toBe(true);
    });
    expect(writeText).toHaveBeenCalledWith(csv.path, projectA.path, "a,b\n1,99", "csv-rev-1");

    const readsAfterSelfSave = readText.mock.calls.length;

    // Immediate watcher echo within 1600ms must be suppressed (no reload, no conflict banner)
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} fileChangedSignal={{ filePath: csv.path, seq: 10 }} />
      </>
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(readText.mock.calls.length).toBe(readsAfterSelfSave);
    expect(screen.queryByText(t("sf.stage.externalConflict"))).toBeNull();

    // Advance Date.now beyond 1600ms window and simulate a genuine external CSV edit
    const futureNow = Date.now() + 2500;
    vi.spyOn(Date, "now").mockReturnValue(futureNow);
    diskText = "a,b\n1,EXTERNAL";
    diskRev = "csv-rev-ext";

    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} fileChangedSignal={{ filePath: csv.path, seq: 11 }} />
      </>
    );

    await waitFor(() => expect(readText.mock.calls.length).toBe(readsAfterSelfSave + 1));
    await waitFor(() => {
      expect(getView().state.doc.toString()).toBe("a,b\n1,EXTERNAL");
    });

    // Subsequent save must carry the refreshed external revision (csv-rev-ext), not stale rev
    act(() => {
      const view = getView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "a,b\n1,EXTERNAL2" } });
    });
    await act(async () => {
      expect(await flushAllAutoSaves("space")).toBe(true);
    });
    expect(writeText).toHaveBeenLastCalledWith(csv.path, projectA.path, "a,b\n1,EXTERNAL2", "csv-rev-ext");
  });

  it("suppresses watcher echo arriving while writeText is in-flight and shows conflict banner on real external atomic change when dirty", async () => {
    const file = makeEntry(projectA.path, "draft.ts", ".ts");
    let inode = "inode-v1";
    let diskText = "export const x = 1;";
    let diskRev = "rev-1";
    const pendingWrite = createDeferred<{ ok: true; revision: string }>();
    const readText = vi.fn(async () => ({ content: diskText, revision: diskRev, size: diskText.length }));
    const writeText = vi.fn(() => pendingWrite.promise);

    restoreClient = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => inode,
        list: async () => [file],
        listProjectFiles: async () => [file],
        readText,
        writeText,
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const baseProps = {
      project: projectA,
      projects: [projectA],
      category: "all" as const,
      onSelectProject: noop,
      onPickProject: noop,
      onAskAiInChat: noop,
    };

    const { container, rerender } = render(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} />
      </>
    );

    fireEvent.click(await screen.findByText("draft.ts"));
    await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
    fireEvent.click(screen.getByTitle(t("sf.code.editSourceTitle")));

    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    const getView = () => EditorView.findFromDOM(cmContent)!;
    act(() => {
      const view = getView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "export const x = 2;" } });
    });

    // Start save without resolving yet; emit watcher echo while IPC writeText is still in flight
    let savePromise!: Promise<boolean>;
    act(() => {
      savePromise = flushAllAutoSaves("space");
    });
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    const readsBeforeEcho = readText.mock.calls.length;
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} fileChangedSignal={{ filePath: file.path, seq: 20 }} />
      </>
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(readText.mock.calls.length).toBe(readsBeforeEcho);
    expect(screen.queryByText(t("sf.stage.externalConflict"))).toBeNull();

    await act(async () => {
      diskText = "export const x = 2;";
      diskRev = "rev-2";
      pendingWrite.resolve({ ok: true, revision: diskRev });
      expect(await savePromise).toBe(true);
    });

    // Now make a local unsaved edit, advance clock past self-save window, and simulate an external atomic edit
    act(() => {
      const view = getView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "export const x = 3;" } });
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3000);
    inode = "inode-external-atomic";
    diskText = "export const x = 999;";
    diskRev = "rev-ext";

    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <SpaceView {...baseProps} fileChangedSignal={{ filePath: file.path, seq: 21 }} />
      </>
    );

    // Must show external conflict banner (not fileUnavailable error) and preserve local draft
    await waitFor(() => expect(screen.getByText(t("sf.stage.externalConflict"))).toBeTruthy());
    expect(getView().state.doc.toString()).toBe("export const x = 3;");
  });
});

describe("R2-P1-24: DocumentPreviewTab CSV source mode avoids double reload and honors flush failure", () => {
  it("switches to CSV source without redundant reload, blocks return on flush failure, and reloads once on success", async () => {
    const csv = makeEntry(projectA.path, "table.csv", ".csv");
    let diskText = "col1,col2\nA,1";
    let diskRev = "t-rev-1";
    let failWrite = true;

    const readSpreadsheet = vi.fn(async () => makeSheet(diskText));
    const readText = vi.fn(async () => ({ content: diskText, revision: diskRev, size: diskText.length }));
    const writeText = vi.fn(async (_p: string, _r: string, content: string) => {
      if (failWrite) throw new Error("write conflict");
      diskText = content;
      diskRev = "t-rev-2";
      return { ok: true as const, revision: diskRev };
    });

    restoreClient = installMockVeloomClient({
      files: {
        readSpreadsheet,
        readText,
        writeText,
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const { container } = render(
      <>
        <FloatingToastViewport scope="app" />
        <DocumentPreviewTab projectRoot={projectA.path} entry={csv} active onAskAiForSelection={noop} />
      </>
    );

    await waitFor(() => expect(readSpreadsheet).toHaveBeenCalledTimes(1));
    const initialTextReads = readText.mock.calls.length;

    // Switch to CSV source mode: readText called once, readSpreadsheet NOT re-called
    fireEvent.click(await screen.findByRole("button", { name: t("cm.doc.sourceEdit") }));
    await waitFor(() => expect(container.querySelector(".cm-content")).toBeTruthy());
    expect(readSpreadsheet).toHaveBeenCalledTimes(1);
    expect(readText).toHaveBeenCalledTimes(initialTextReads + 1);

    // Edit in CSV source mode while write fails
    const cmContent = container.querySelector(".cm-content") as HTMLElement;
    act(() => {
      const view = EditorView.findFromDOM(cmContent)!;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "col1,col2\nA,999" } });
    });

    // Exit edit mode fails because writeText throws; CodeFileEditor stays in edit mode
    fireEvent.click(screen.getByTitle(t("sf.code.exitEdit")));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(container.querySelector(".cm-content")).toBeTruthy();
    expect(readSpreadsheet).toHaveBeenCalledTimes(1);

    // Allow write to succeed, exit edit mode, then click Back to Table
    failWrite = false;
    fireEvent.click(screen.getByTitle(t("sf.code.exitEdit")));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));

    // Now simulate another registered failing workbench save blocking return to table
    const blocker = registerAutoSaveFlush(async () => false, "workbench");
    try {
      const backBtn = await screen.findByTitle(t("cm.doc.backToTable"));
      fireEvent.click(backBtn);
      await act(async () => {
        await Promise.resolve();
      });
      // Must still stay in CSV source view and NOT reload spreadsheet
      expect(container.querySelector(".cm-content")).toBeTruthy();
      expect(readSpreadsheet).toHaveBeenCalledTimes(1);
    } finally {
      blocker();
    }

    // With workbench flush succeeding, clicking Back to Table reloads spreadsheet ONCE
    fireEvent.click(screen.getByTitle(t("cm.doc.backToTable")));
    await waitFor(() => expect(readSpreadsheet).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector(".cm-content")).toBeNull());
    // Ensure no trailing redundant reload happens
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(readSpreadsheet).toHaveBeenCalledTimes(2);
  });
});

describe("R1-P1-13 (host side): Office/Spreadsheet dirty protection against external reload & navigation", () => {
  it("SpaceViewEditorStage exposes manual-dirty space flush guard and SpaceView blocks dirty Office watch clobber", async () => {
    const docx = makeEntry(projectA.path, "report.docx", ".docx");
    const onReloadFromDisk = vi.fn(async () => true);
    const onMarkSelfSave = vi.fn();
    const onDirtyChange = vi.fn();

    restoreClient = installMockVeloomClient({
      files: {
        inspectProjectFile: async () => "docx-inode-1",
        readOfficePreview: vi.fn(async () => makeWordData("Original paragraph")),
        watchFile: async () => ({ ok: true }),
        unwatchFile: async () => ({ ok: true }),
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const { unmount } = render(
      <>
        <ConfirmDialogHost />
        <SpaceViewEditorStage
          project={projectA}
          openFile={docx}
          active
          fileContent=""
          revision=""
          initialEditorMode="preview"
          spreadsheetData={null}
          officeData={makeWordData("Original paragraph")}
          mediaZoom={1}
          externalConflict={false}
          statusMessage={null}
          fileDrafts={[]}
          inlineAiStatus={null}
          getSelectedAnchor={() => undefined}
          onReturnToDirectory={noop}
          onReloadFromDisk={onReloadFromDisk}
          onMarkSelfSave={onMarkSelfSave}
          onDismissConflict={noop}
          onChangeMediaZoom={noop}
          onUpdateSavedContent={noop}
          onStatusMessage={noop}
          onDirtyChange={onDirtyChange}
          onRecordAnchor={noop}
          onHandleOfficeAnchor={noop}
          onOpenLocalEntry={noop}
          onRefreshFiles={async () => {}}
          onAskAiInChat={noop}
        />
      </>
    );

    // Clean Office editor allows space flush
    expect(await flushAllAutoSaves("space")).toBe(true);

    // R1-P1-13 wired: editing Word doc propagates dirty -> blocks space flush until saved/clean
    fireEvent.click(await screen.findByRole("button", { name: /^编辑$|^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("Original paragraph"), {
      target: { value: "Unsaved Space Word Edit" },
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(await flushAllAutoSaves("space")).toBe(false);
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    // Verify DocumentPreviewTab wires Office dirty guard & cancels late watchFile on unmount
    const watchDeferred = createDeferred<{ ok: boolean }>();
    const unwatchFile = vi.fn(async () => ({ ok: true }));
    const editOffice = vi.fn(async (input: { ops: unknown[] }) => ({
      ok: true,
      appliedOps: input.ops.length,
    }));
    const tableAndParaWord: OfficePreviewData = {
      kind: "word",
      wordBlocks: [
        { id: "t-0", index: 1, type: "table", text: "A | B", rows: [["A", "B"]] },
        { id: "p-1", index: 2, type: "paragraph", text: "Disk v1" },
      ],
    };
    const readOfficePreview = vi.fn(async () => tableAndParaWord);
    restoreClient();
    restoreClient = installMockVeloomClient({
      files: {
        readOfficePreview,
        editOffice,
        watchFile: () => watchDeferred.promise,
        unwatchFile,
        setActiveCanvas: async () => ({ ok: true }),
      },
    }).restore;

    const preview = render(
      <DocumentPreviewTab projectRoot={projectA.path} entry={docx} active onAskAiForSelection={noop} />
    );
    await waitFor(() => expect(readOfficePreview).toHaveBeenCalledTimes(1));
    expect(await flushAllAutoSaves("workbench")).toBe(true);

    // R1-P1-13 + R1-P1-14 wired: insert paragraph after table marks workbench dirty, then saves afterTableIndex: 0
    fireEvent.click(await screen.findByRole("button", { name: /^编辑$|^Edit$/i }));
    const gripBtns = screen.getAllByRole("button", { name: /段落操作|Block actions/i });
    fireEvent.click(gripBtns[0]!);
    fireEvent.click(screen.getByRole("menuitem", { name: /下方插段|Insert Below/i }));
    const insertedBox = screen
      .getAllByPlaceholderText(/输入段落内容|Enter paragraph text/i)
      .find((el) => (el as HTMLTextAreaElement).value === "");
    expect(insertedBox).toBeTruthy();
    fireEvent.change(insertedBox!, { target: { value: "Inserted After Table" } });
    expect(await flushAllAutoSaves("workbench")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/i }));
    await waitFor(() => expect(editOffice).toHaveBeenCalledTimes(1));
    expect(editOffice.mock.calls[0]![0]).toMatchObject({
      kind: "docx",
      ops: [{ op: "insert_paragraph_after", afterTableIndex: 0, text: "Inserted After Table" }],
    });
    await waitFor(() => expect(readOfficePreview).toHaveBeenCalledTimes(2));
    expect(await flushAllAutoSaves("workbench")).toBe(true);

    preview.unmount();
    const unwatchCount = unwatchFile.mock.calls.length;
    await act(async () => {
      watchDeferred.resolve({ ok: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(unwatchFile.mock.calls.length).toBeGreaterThan(unwatchCount));
  });
});
