import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { CanvasDraftRecord } from "@veloom/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const confirmActionMock = vi.fn<() => Promise<boolean>>();
const applyDraftMock = vi.fn();
const resolveDraftMock = vi.fn();

vi.mock("./ConfirmDialog.js", () => ({
  confirmAction: (...args: unknown[]) => confirmActionMock(...(args as [])),
}));

vi.mock("../services/VeloomClient.js", () => ({
  getVeloomClient: () => ({
    files: {
      applyDraft: (...args: unknown[]) => applyDraftMock(...args),
      resolveDraft: (...args: unknown[]) => resolveDraftMock(...args),
    },
    git: {
      status: vi.fn().mockResolvedValue({ isRepo: false, branch: null, ahead: 0, behind: 0, files: [] }),
    },
  }),
  tryGetVeloomClient: () => null,
}));

vi.mock("./FloatingToast.js", () => ({
  useFloatingToast: () => ({ show: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn() }),
  pushFloatingToast: vi.fn(),
}));

import { buildTitlebarBreadcrumbs } from "../app/AppTitlebarBreadcrumbs.js";
import { applyWorkbenchDraft } from "./ApplyWorkbenchDraft.js";
import { buildWelcomeLaunchpadCards } from "./ChatWelcomeLaunchpadModel.js";
import { publishFileChanged, subscribeFileChanged } from "./FileChangeBus.js";
import { buildLoomiComposerMenuItems } from "./LoomiComposerMenu.js";
import { OfficeDraftBanner } from "./OfficeDraftBanner.js";
import { RightChangesTab } from "./RightChangesTab.js";
import { computeDraftStripState } from "./RightWorkbenchTabActions.js";
import { buildFileEntryFromPath } from "./RightWorkbenchTypes.js";
import { useWorkbenchFocusBridge } from "./UseWorkbenchFocus.js";
import { publishWorkbenchFocus } from "./WorkbenchFocusEvents.js";
import { getAncestorDirs, getParentDir } from "./WorkspaceFileTreeParts.js";

function makeDraft(overrides: Partial<CanvasDraftRecord> = {}): CanvasDraftRecord {
  return {
    draftId: "draft-1",
    projectRoot: "/proj",
    filePath: "/proj/notes.md",
    targetId: "notes.md",
    kind: "text",
    status: "pending",
    originalText: "old line",
    replacement: "new line",
    rationale: "Improve wording",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as CanvasDraftRecord;
}

describe("Wave 5B Workbench Remediation", () => {
  beforeEach(() => {
    confirmActionMock.mockReset();
    applyDraftMock.mockReset();
    resolveDraftMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("P2-R1-D-P0-1: applyWorkbenchDraft guards unsaved non-Office edits", async () => {
    const textDraft = makeDraft({ kind: "text" });
    confirmActionMock.mockResolvedValueOnce(false);
    const cancelled = await applyWorkbenchDraft(textDraft, "/proj", true);
    expect(cancelled).toBeNull();
    expect(confirmActionMock).toHaveBeenCalledTimes(1);
    expect(applyDraftMock).not.toHaveBeenCalled();

    confirmActionMock.mockResolvedValueOnce(true);
    applyDraftMock.mockResolvedValueOnce({ ok: true });
    const confirmed = await applyWorkbenchDraft(textDraft, "/proj", true);
    expect(confirmed).toEqual({ ok: true });
    expect(applyDraftMock).toHaveBeenCalledWith("draft-1", "/proj");
  });

  it("P2-R1-D-P0-2: useWorkbenchFocusBridge respects shouldHandleFile gate", () => {
    const openFileInTab = vi.fn();
    const openOrFocusChanges = vi.fn();
    renderHook(() =>
      useWorkbenchFocusBridge({
        projectRoot: "/proj",
        openOrFocusChanges,
        openFileInTab,
        shouldHandleFile: (p) => p === "/proj/hosted.md",
      })
    );
    act(() => {
      publishWorkbenchFocus({ projectRoot: "/proj", view: "file", path: "/proj/other.md" });
    });
    expect(openFileInTab).not.toHaveBeenCalled();
    act(() => {
      publishWorkbenchFocus({ projectRoot: "/proj", view: "file", path: "/proj/hosted.md" });
    });
    expect(openFileInTab).toHaveBeenCalledTimes(1);
  });

  it("P2-R1-D-P1-1: RightChangesTab locks sibling drafts on the same file while applying", async () => {
    let finishFirst!: () => void;
    const onApplyDraft = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        })
    );
    const drafts = [
      makeDraft({ draftId: "d1", filePath: "C:\\Proj\\notes.md" }),
      makeDraft({ draftId: "d2", filePath: "c:/proj/notes.md" }),
      makeDraft({ draftId: "d3", filePath: "C:\\Proj\\other.md" }),
    ];
    render(
      <RightChangesTab
        projectRoot="C:\\Proj"
        active
        initialSubTab="drafts"
        drafts={drafts}
        onOpenFile={vi.fn()}
        onApplyDraft={onApplyDraft}
        onRejectDraft={vi.fn().mockResolvedValue(undefined)}
      />
    );
    const cards = screen.getAllByTestId("right-draft-card");
    expect(cards).toHaveLength(3);
    const firstAccept = cards[0]!.querySelector("button.vl-rev-btn-accept") as HTMLButtonElement;
    const siblingAccept = cards[1]!.querySelector("button.vl-rev-btn-accept") as HTMLButtonElement;
    const otherAccept = cards[2]!.querySelector("button.vl-rev-btn-accept") as HTMLButtonElement;
    fireEvent.click(firstAccept);
    await waitFor(() => {
      expect(firstAccept.disabled).toBe(true);
      expect(siblingAccept.disabled).toBe(true);
      expect(otherAccept.disabled).toBe(false);
    });
    await act(async () => {
      finishFirst();
    });
    await waitFor(() => {
      expect(firstAccept.disabled).toBe(false);
      expect(siblingAccept.disabled).toBe(false);
    });
  });

  it("P2-R1-D-P1-6: FileChangeBus delivers simultaneous multi-file events", () => {
    const received: string[] = [];
    const unsub = subscribeFileChanged((p) => received.push(p));
    publishFileChanged("/proj/a.md");
    publishFileChanged("/proj/b.md");
    publishFileChanged("/proj/c.md");
    unsub();
    expect(received).toEqual(["/proj/a.md", "/proj/b.md", "/proj/c.md"]);
  });

  it("P2-R1-D-P1-8 & P2-R1-D-P2-3: computeDraftStripState handles Office and CSV/TSV drafts", () => {
    const docxEntry = buildFileEntryFromPath("/proj/report.docx", "/proj");
    const csvEntry = buildFileEntryFromPath("/proj/data.csv", "/proj");
    const officeDraft = makeDraft({
      draftId: "od1",
      filePath: "/proj/report.docx",
      kind: "office",
      officeMeta: {
        format: "docx",
        stagedPath: "/tmp/staged.docx",
        opsSummary: "1 edit",
        diffRows: [],
        addedCount: 1,
        removedCount: 0,
        modifiedCount: 0,
        totalChanges: 1,
        baseRevision: "r1",
        ops: [],
        truncated: false,
      },
    });
    const otherDraft = makeDraft({ draftId: "ot1", filePath: "/proj/other.md", kind: "text" });
    const docxState = computeDraftStripState(
      {
        id: "preview:/proj/report.docx",
        kind: "preview",
        title: "report.docx",
        entry: docxEntry,
        initialMode: "preview",
      },
      [officeDraft, otherDraft]
    );
    expect(docxState.activeTabHasOwnDrafts).toBe(true);
    expect(docxState.externalDrafts).toEqual([otherDraft]);

    const csvDraft = makeDraft({ draftId: "cd1", filePath: "/proj/data.csv", kind: "text" });
    const csvState = computeDraftStripState(
      {
        id: "preview:/proj/data.csv",
        kind: "preview",
        title: "data.csv",
        entry: csvEntry,
        initialMode: "preview",
      },
      [csvDraft, otherDraft]
    );
    expect(csvState.activeTabHasOwnDrafts).toBe(true);

    const onSwitchToSource = vi.fn();
    render(
      <OfficeDraftBanner
        projectRoot="/proj"
        drafts={[csvDraft]}
        includeTextDrafts
        onSwitchToSource={onSwitchToSource}
        onApplyDraft={vi.fn().mockResolvedValue(undefined)}
        onRejectDraft={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.getByTestId("office-draft-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("office-draft-switch-source"));
    expect(onSwitchToSource).toHaveBeenCalledTimes(1);
  });

  it("P2-R3-D-P1-1 & P2-R3-D-P2-8: UI path consumers normalize Windows backslash paths", () => {
    const bc = buildTitlebarBreadcrumbs({
      navTab: "space",
      locale: "en-US",
      activeProject: { name: "Proj", path: "C:\\Proj" },
      spaceCategory: "all",
      spaceLocation: { path: "docs\\specs\\plan.md", file: true } as never,
      pluginsNavView: { kind: "home" } as never,
      installedPluginEntries: [],
      marketplaceCatalog: null,
      onBrowseSpaceBreadcrumb: vi.fn(),
      onOpenPluginHome: vi.fn(),
    });
    expect(bc.items.map((i) => i.label)).toEqual(["Space", "docs", "specs", "plan.md"]);

    const cards = buildWelcomeLaunchpadCards({
      actions: [],
      docs: [],
      recentRuns: [],
      recentFiles: [
        {
          name: "secret.json",
          path: "C:\\Proj\\.veloom\\secret.json",
          relativePath: ".veloom\\secret.json",
          isDirectory: false,
          size: 10,
          ext: ".json",
        },
        {
          name: "notes.md",
          path: "C:\\Proj\\docs\\notes.md",
          relativePath: "docs\\notes.md",
          isDirectory: false,
          size: 10,
          ext: ".md",
        },
      ],
    });
    const fileCard = cards.find((c) => c.id === "files");
    expect(fileCard?.rows.map((r) => r.title)).toEqual(["notes.md"]);

    const menuItems = buildLoomiComposerMenuItems({
      atTrigger: { start: 0, query: "" },
      slashTrigger: null,
      projectFiles: [{ name: "plan.md", relativePath: "docs\\specs\\plan.md" }],
      compatibleSkills: [],
      promptTemplates: [],
      conflictKeys: new Set(),
      locale: "en-US",
    });
    expect(menuItems[0]?.insertText).toBe("@docs/specs/plan.md ");
    expect(getParentDir("C:\\Proj\\docs\\notes.md")).toBe("C:\\Proj\\docs");
    expect(getAncestorDirs("C:\\Proj\\a\\b\\notes.md", "C:\\Proj")).toEqual([
      "C:\\Proj\\a",
      "C:\\Proj\\a\\b",
    ]);
  });
});
