import { act, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AppNavTab } from "./AppTypes.js";
import {
  resolveChatRightPaneScopeKey,
  resolveRightPaneScopeKey,
  useRightPaneHandlers,
  useRightPaneState,
} from "./UseRightPaneState.js";

interface HarnessProps {
  navTab: AppNavTab;
  activeProjectId: string | null;
  activeSessionId: string | null;
}

function useRightPaneHarness({ navTab, activeProjectId, activeSessionId }: HarnessProps) {
  const navTabRef = useRef<AppNavTab>(navTab);
  navTabRef.current = navTab;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const activeSessionRef = useRef<string | null>(activeSessionId);
  activeSessionRef.current = activeSessionId;

  const state = useRightPaneState({
    navTab,
    activeProjectId,
    activeSessionId,
    navTabRef,
    activeProjectIdRef,
    activeSessionRef,
  });

  return { state, navTabRef, activeProjectIdRef, activeSessionRef };
}

describe("UseRightPaneState per-conversation & Loomi isolation", () => {
  it("resolves distinct scope keys for saved sessions, per-project drafts, Loomi, and non-right-pane tabs", () => {
    expect(resolveRightPaneScopeKey("chat", "proj-1", "sess-a")).toBe("chat:session:sess-a");
    expect(resolveRightPaneScopeKey("chat", "proj-1", null)).toBe("chat:draft:proj-1");
    expect(resolveRightPaneScopeKey("chat", "proj-2", null)).toBe("chat:draft:proj-2");
    expect(resolveRightPaneScopeKey("loom", "proj-1", "sess-a")).toBe("loomi");
    expect(resolveRightPaneScopeKey("todo", "proj-1", "sess-a")).toBe("loomi");
    expect(resolveRightPaneScopeKey("space", "proj-1", "sess-a")).toBeNull();
    expect(resolveRightPaneScopeKey("schedules", "proj-1", "sess-a")).toBeNull();
    expect(resolveRightPaneScopeKey("plugins", "proj-1", "sess-a")).toBeNull();
    expect(resolveChatRightPaneScopeKey(null, null)).toBe("chat:draft:__none__");
  });

  it("isolates open/closed state across conversations and Loomi in both directions", () => {
    const { result, rerender } = renderHook((props: HarnessProps) => useRightPaneHarness(props), {
      initialProps: { navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-a" },
    });

    expect(result.current.state.showRightPane).toBe(false);

    // Open right pane in Conversation A
    act(() => {
      result.current.state.setShowRightPane(true);
    });
    expect(result.current.state.showRightPane).toBe(true);

    // Switch to Conversation B -> must NOT auto-open
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(false);

    // Switch to New Chat draft -> must NOT auto-open
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: null });
    expect(result.current.state.showRightPane).toBe(false);

    // Switch to Loomi -> must NOT auto-open
    rerender({ navTab: "loom", activeProjectId: "proj-1", activeSessionId: "sess-a" });
    expect(result.current.state.showRightPane).toBe(false);

    // Open right pane in Loomi
    act(() => {
      result.current.state.setShowRightPane(true);
    });
    expect(result.current.state.showRightPane).toBe(true);

    // Switch to Conversation B -> STILL closed (Loomi open did not leak to Chat)
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(false);

    // Open in Conversation B as well, then close in Conversation A -> B and Loomi remain unaffected
    act(() => {
      result.current.state.setShowRightPane(true);
    });
    expect(result.current.state.showRightPane).toBe(true);

    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-a" });
    expect(result.current.state.showRightPane).toBe(true);

    act(() => {
      result.current.state.setShowRightPane(false);
    });
    expect(result.current.state.showRightPane).toBe(false);

    // Conversation B is still open
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(true);

    // Loomi is still open; closing Loomi leaves Conversation B open
    rerender({ navTab: "loom", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(true);
    act(() => {
      result.current.state.setShowRightPane(false);
    });
    expect(result.current.state.showRightPane).toBe(false);

    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(true);
  });

  it("promotes New Chat draft right-pane state to the created session and resets future New Chats", () => {
    const { result, rerender } = renderHook((props: HarnessProps) => useRightPaneHarness(props), {
      initialProps: { navTab: "chat", activeProjectId: "proj-1", activeSessionId: null },
    });

    // Open right pane in New Chat draft
    act(() => {
      result.current.state.setShowRightPane(true);
    });
    expect(result.current.state.showRightPane).toBe(true);

    // Promote draft -> newly created session "sess-new"
    act(() => {
      result.current.state.promoteDraftRightPane("proj-1", "sess-new");
    });
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-new" });
    expect(result.current.state.showRightPane).toBe(true);

    // Next New Chat starts cleanly closed
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: null });
    expect(result.current.state.showRightPane).toBe(false);

    // Discarding an open draft resets it; deleting a session cleans up its entry without touching others
    act(() => {
      result.current.state.setShowRightPane(true);
    });
    expect(result.current.state.showRightPane).toBe(true);
    act(() => {
      result.current.state.clearDraftRightPane("proj-1");
    });
    expect(result.current.state.showRightPane).toBe(false);

    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-new" });
    expect(result.current.state.showRightPane).toBe(true);
    act(() => {
      result.current.state.clearSessionRightPane("sess-new");
    });
    expect(result.current.state.showRightPane).toBe(false);
  });

  it("honors synchronous ref updates and explicit target scopes so cross-tab/async opens never leak", async () => {
    const { result, rerender } = renderHook(
      (props: HarnessProps) => {
        const harness = useRightPaneHarness(props);
        const setNavTab = vi.fn(async (tab: AppNavTab) => {
          harness.navTabRef.current = tab;
          return true;
        });
        const handlers = useRightPaneHandlers({
          activeProject: null,
          setNavTab,
          openSpaceFile: vi.fn(),
          setShowRightPane: harness.state.setShowRightPane,
          setChatRightPaneOpen: harness.state.setChatRightPaneOpen,
          setRequestedFilePath: harness.state.setRequestedFilePath,
          setRequestedFileLine: harness.state.setRequestedFileLine,
          setRequestedFileLocation: harness.state.setRequestedFileLocation,
          enqueueWebUrl: harness.state.enqueueWebUrl,
          setRequestedArtifact: harness.state.setRequestedArtifact,
          setRequestedPlanReview: harness.state.setRequestedPlanReview,
          setRequestedSidechat: harness.state.setRequestedSidechat,
          setRequestedSubagent: harness.state.setRequestedSubagent,
        });
        return { ...harness, handlers, setNavTab };
      },
      {
        initialProps: { navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-a" },
      }
    );

    // Simulate switching synchronously from Chat A -> Loomi and opening right pane before React re-renders
    act(() => {
      result.current.navTabRef.current = "loom";
      result.current.state.setShowRightPane(true);
    });
    // Chat A must remain CLOSED
    expect(result.current.state.showRightPane).toBe(false);
    // Loomi must be OPEN
    rerender({ navTab: "loom", activeProjectId: "proj-1", activeSessionId: "sess-a" });
    expect(result.current.state.showRightPane).toBe(true);

    // While viewing Loomi, an async sidechat open targeting "sess-b" must ONLY open "sess-b"
    act(() => {
      result.current.handlers.handleOpenSidechatTab("side-1", "Sidechat", "sess-b");
    });
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-a" });
    expect(result.current.state.showRightPane).toBe(false);
    rerender({ navTab: "chat", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(true);

    // Functional toggle affects only current scope ("sess-b"), leaving Loomi untouched
    act(() => {
      result.current.state.setShowRightPane((prev) => !prev);
    });
    expect(result.current.state.showRightPane).toBe(false);
    rerender({ navTab: "loom", activeProjectId: "proj-1", activeSessionId: "sess-b" });
    expect(result.current.state.showRightPane).toBe(true);
  });
});
