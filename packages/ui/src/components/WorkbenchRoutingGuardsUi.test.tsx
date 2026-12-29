import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { FileEntry, ProjectRecord } from "@veloom/shared/Types.js";
import type { WorkbenchStateUpdatePayload } from "@veloom/shared/WorkbenchWindowTypes.js";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppNavTab } from "../app/AppTypes.js";
import { type UseAppNavigationParams, useAppNavigation } from "../app/UseAppNavigation.js";
import { useSyncedState } from "../app/UseRightPaneState.js";
import { type UseWorkspaceBootstrapParams, useWorkspaceBootstrap } from "../app/UseWorkspaceBootstrap.js";
import { patchPersistedWorkspace } from "../app/WorkspaceSessionStorage.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { RightWorkbenchPane } from "./RightWorkbenchPane.js";
import type { RightTabItem, WorkbenchTabs } from "./RightWorkbenchTypes.js";

const projectA: ProjectRecord = {
  id: "proj-a",
  name: "Alpha",
  path: "/workspace/alpha",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};
const projectB: ProjectRecord = {
  id: "proj-b",
  name: "Beta",
  path: "/workspace/beta",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOpenedAt: "2026-01-01T00:00:00.000Z",
};
const FILES_TAB: RightTabItem = { id: "files", kind: "files", title: "Files" };
const fill = (keys: string, value: unknown) => Object.fromEntries(keys.split(" ").map((k) => [k, value]));

function makePreviewTab(root: string, name: string): Extract<RightTabItem, { kind: "preview" }> {
  const entry: FileEntry = {
    name,
    path: `${root}/${name}`,
    relativePath: name,
    isDirectory: false,
    size: 128,
    ext: ".md",
  };
  return { id: `preview:${entry.path}`, kind: "preview", title: name, entry, initialMode: "preview" };
}

describe("Workbench routing guards (bootstrap New Chat, stale Space dock-back, remembered tab seeding)", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("en-US");
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    restoreClient?.();
    restoreClient = null;
    localStorage.clear();
  });

  it("consumes pendingNewChatProjectIdRef atomically in populated and empty projects without clobbering new sessions (P1 #4)", async () => {
    const noopFn = vi.fn();
    const sessionsByProj: Record<string, Array<{ id: string; projectId: string; title: string }>> = {
      "proj-a": [{ id: "sess-old", projectId: "proj-a", title: "Old" }],
      "proj-b": [],
    };
    patchPersistedWorkspace({ projectSession: { projectId: "proj-a", sessionId: "sess-old" } });
    ({ restore: restoreClient } = installMockVeloomClient({
      projects: { list: async () => [projectA, projectB] },
      sessions: {
        list: async (pid: string) => (sessionsByProj[pid] ?? []) as never,
        getOrganization: async () => ({ folders: [], sessionFolders: {}, pinnedIds: [] }) as never,
      },
      schedules: { list: async () => [] },
    }));

    const newChatRef = { current: "proj-a" as string | null };
    const bootHook = renderHook(
      ({ pid }: { pid: string }) => {
        const [activeSessionId, setActiveSessionId, activeSessionRef] = useSyncedState<string | null>(null);
        useWorkspaceBootstrap({
          activeProjectId: pid,
          activeProjectPath: undefined,
          searchQuery: "",
          activeSessionId,
          activeSessionRef,
          pendingJumpSessionIdRef: useRef<string | null>(null),
          pendingNewChatProjectIdRef: newChatRef,
          stickToBottomRef: { current: true },
          providers: [],
          currentProviderId: "antigravity",
          refreshDrafts: async () => {},
          ...fill(
            "setOnboardingOpen setPreferences setProviders setDraftProviderId setDraftModelId setDraftThoughtLevel setProjects setActiveProjectId setScheduleTasks setSelectedScheduleTaskId setDrafts setErrorText setProviderConfigs setLoadingConfig setSessions setOrganization setMessages setShowJumpBottom",
            noopFn
          ),
          setActiveSessionId,
        } as unknown as UseWorkspaceBootstrapParams);
        return { activeSessionId, setActiveSessionId };
      },
      { initialProps: { pid: "proj-a" } }
    );

    // Populated project with persisted lastSession stays on New Chat draft (null) and consumes the ref
    await waitFor(() => expect(newChatRef.current).toBeNull());
    expect(bootHook.result.current.activeSessionId).toBeNull();

    // Empty project also consumes the ref atomically, so creating/selecting a session immediately is never clobbered
    newChatRef.current = "proj-b";
    bootHook.rerender({ pid: "proj-b" });
    await waitFor(() => expect(newChatRef.current).toBeNull());
    expect(bootHook.result.current.activeSessionId).toBeNull();
    act(() => bootHook.result.current.setActiveSessionId("sess-created"));
    expect(bootHook.result.current.activeSessionId).toBe("sess-created");
  });

  it("always sets requestedSpaceFilePath in openSpaceFile even when spaceLocation is stale after background detach (P1 #6)", async () => {
    const noopFn = vi.fn();
    const navHook = renderHook(() => {
      const [navTab, selectTab] = useState<AppNavTab>("space");
      return {
        navTab,
        nav: useAppNavigation({
          navTab,
          selectTab,
          projects: [projectA],
          activeProject: projectA,
          activeProjectId: projectA.id,
          activeSessionId: null,
          confirmDiscardLoomDirty: async () => true,
          scheduleView: "all",
          selectedScheduleTaskId: null,
          pendingJumpScheduleTaskIdRef: { current: null },
          catalog: { refresh: async () => {} } as never,
          ...fill("marketplaceQuery input quickInput", ""),
          ...fill("showRightPane quickOpen quickShowTranscript quickPinned", false),
          ...fill("attachments quickAttachments quickSources", []),
          ...fill(
            "setActiveProjectId setSearchQuery setActiveSessionId setMessages setErrorText setSessionToast setMessageTarget setScheduleView setSelectedScheduleTaskId setShowRightPane setRequestedFilePath clearRequestedWebUrls setInput setAttachments setQuickInput setQuickAttachments setQuickSources setQuickOpen setQuickShowTranscript setQuickPinned setInlineAiTasksByFile flashSessionToast",
            noopFn
          ),
        } as unknown as UseAppNavigationParams),
      };
    });

    // User opens notes.md in Space, then switches away to Chat while spaceLocation still records notes.md
    act(() => navHook.result.current.nav.handleSpaceLocation("notes.md", false));
    expect(navHook.result.current.nav.spaceLocation).toEqual({ path: "notes.md", directory: false });
    await act(async () => {
      await navHook.result.current.nav.setNavTab("chat");
    });
    expect(navHook.result.current.navTab).toBe("chat");

    // Docking notes.md back to Space must still emit requestedSpaceFilePath so SpaceView re-opens the file
    await act(async () => {
      await navHook.result.current.nav.openSpaceFile(`${projectA.path}/notes.md`);
    });
    expect(navHook.result.current.navTab).toBe("space");
    expect(navHook.result.current.nav.requestedSpaceFilePath).toBe(`${projectA.path}/notes.md`);
  });

  it("seeds activeTabBySessionRef on same-project dock to a different targetSessionId so docked tab is not reverted to files (P2 #7)", () => {
    const noopFn = vi.fn();
    let paneStateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    ({ restore: restoreClient } = installMockVeloomClient({
      workbench: {
        onStateUpdated: (cb) => {
          paneStateListener = cb;
          return () => {
            paneStateListener = null;
          };
        },
      },
    }));

    const dockedTab = makePreviewTab(projectA.path, "docked.md");
    let latestActiveTabId = "";
    const paneProps = {
      visible: true,
      projectId: projectA.id,
      projectRoot: projectA.path,
      projectName: projectA.name,
      initialState: { tabs: [FILES_TAB, makePreviewTab(projectA.path, "old.md")], activeTabId: "files" },
      onTabsChange: (s: WorkbenchTabs) => {
        latestActiveTabId = s.activeTabId;
      },
      fullscreen: false,
      onToggleFullscreen: noopFn,
      onCollapse: noopFn,
      drafts: [],
      onRefreshDrafts: async () => {},
      onAskAiForSelection: noopFn,
    };

    const pane = render(<RightWorkbenchPane {...paneProps} activeSessionId="sess-1" />);
    expect(latestActiveTabId).toBe("files");

    pane.rerender(<RightWorkbenchPane {...paneProps} activeSessionId="sess-2" />);
    act(() =>
      paneStateListener?.({
        windowId: "main",
        group: {
          windowId: "main",
          projectId: projectA.id,
          projectRoot: projectA.path,
          projectName: projectA.name,
          activeSessionId: "sess-2",
          tabs: [FILES_TAB, dockedTab],
          activeTabId: dockedTab.id,
          revision: 9,
        },
        windows: [],
        dropTarget: null,
        maxDetachedWindows: 4,
        reason: "dock",
        expandMainPane: true,
        dockTargetSessionId: "sess-1",
      })
    );
    pane.rerender(<RightWorkbenchPane {...paneProps} activeSessionId="sess-1" />);
    expect(latestActiveTabId).toBe(dockedTab.id);
  });
});
