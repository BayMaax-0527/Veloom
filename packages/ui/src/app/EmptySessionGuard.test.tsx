import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NEW_SESSION_TITLE, type SessionRecord } from "@veloom/shared/CoreTypes.js";
import { UnifiedSidebar } from "../components/UnifiedSidebar.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { DEFAULT_ORG, DEFAULT_PREFERENCES } from "./AppTypes.js";
import {
  formatDraftPreviewTitle,
  isPureEmptyDefaultSession,
  makeChatDraftScopeKey,
  partitionPrunableEmptySessions,
} from "./EmptySessionGuard.js";
import { useChatActions, type UseChatActionsParams } from "./UseChatActions.js";

const noop = () => {};
const noopAsync = async () => {};
let restore = noop;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "sess-1",
    projectId: "proj-1",
    providerId: "codex",
    modelId: null,
    thoughtLevel: null,
    acpSessionId: null,
    title: DEFAULT_NEW_SESSION_TITLE,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    messageCount: 0,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  restore();
});

describe("Empty new-chat suppression and draft/history preservation", () => {
  it("classifies pure empty default sessions as prunable while preserving drafts, errors/history, and customized chats", () => {
    const pureEmpty = makeSession({ id: "empty", messageCount: 0 });
    expect(isPureEmptyDefaultSession(pureEmpty, { hasDraft: false, isActiveTurn: false })).toBe(true);
    // Preserved when user typed draft or attached files
    expect(isPureEmptyDefaultSession(pureEmpty, { hasDraft: true, isActiveTurn: false })).toBe(false);
    // Preserved while turn is running
    expect(isPureEmptyDefaultSession(pureEmpty, { hasDraft: false, isActiveTurn: true })).toBe(false);
    // Preserved when ANY message exists (including failed turn / execution error)
    expect(
      isPureEmptyDefaultSession(makeSession({ id: "failed-turn", messageCount: 1 }), {
        hasDraft: false,
        isActiveTurn: false,
      })
    ).toBe(false);
    // Preserved when user renamed, pinned, grouped, archived, branched, or linked to action
    expect(
      isPureEmptyDefaultSession(makeSession({ title: "自定义名称" }), {
        hasDraft: false,
        isActiveTurn: false,
      })
    ).toBe(false);
    expect(
      isPureEmptyDefaultSession(makeSession({ pinned: true }), { hasDraft: false, isActiveTurn: false })
    ).toBe(false);
    expect(
      isPureEmptyDefaultSession(makeSession({ groupId: "g1" }), { hasDraft: false, isActiveTurn: false })
    ).toBe(false);
    expect(
      isPureEmptyDefaultSession(makeSession({ archived: true }), { hasDraft: false, isActiveTurn: false })
    ).toBe(false);
    expect(
      isPureEmptyDefaultSession(makeSession({ parentSessionId: "p0" }), {
        hasDraft: false,
        isActiveTurn: false,
      })
    ).toBe(false);
    expect(
      isPureEmptyDefaultSession(makeSession({ linkedActionId: "act-1" }), {
        hasDraft: false,
        isActiveTurn: false,
      })
    ).toBe(false);
  });

  it("partitions prunable empty sessions while keeping sessions with text or attachment drafts", () => {
    const pure = makeSession({ id: "s-pure", messageCount: 0 });
    const withText = makeSession({ id: "s-text", messageCount: 0 });
    const withFile = makeSession({ id: "s-file", messageCount: 0 });
    const withHistory = makeSession({ id: "s-hist", messageCount: 2 });

    const drafts = new Map<string, string>([[makeChatDraftScopeKey("proj-1", "s-text"), "草稿内容"]]);
    const { kept, prunable } = partitionPrunableEmptySessions(
      "proj-1",
      [pure, withText, withFile, withHistory],
      {
        readDraftText: (k) => drafts.get(k) ?? "",
        hasDraftAttachments: (_pid, sid) => sid === "s-file",
      }
    );

    expect(prunable.map((s) => s.id)).toEqual(["s-pure"]);
    expect(kept.map((s) => s.id)).toEqual(["s-text", "s-file", "s-hist"]);
    expect(formatDraftPreviewTitle("\n  第一行草稿内容  \n第二行")).toBe("第一行草稿内容");
  });

  it("handleNewSession enters clean draft state (activeSessionId = null) without creating an empty DB session", async () => {
    const createSession = vi.fn(async () => makeSession({ id: "should-not-create" }));
    restore = installMockVeloomClient({ sessions: { create: createSession } }).restore;

    const setActiveSessionId = vi.fn();
    const setDraftProviderId = vi.fn();
    const setDraftModelId = vi.fn();
    const setDraftThoughtLevel = vi.fn();
    const setDraftModeId = vi.fn();
    const setDraftLoomRef = vi.fn();
    const setErrorText = vi.fn();
    const recordVisit = vi.fn();

    const { result } = renderHook(() =>
      useChatActions({
        navTab: "chat",
        activeProjectId: "proj-1",
        displayedProjectId: { current: "proj-1" },
        activeSessionId: "existing-session",
        activeSessionRef: { current: "existing-session" },
        setNavTab: async () => true,
        preferences: DEFAULT_PREFERENCES,
        providers: [],
        currentProviderId: "codex",
        currentModelId: "gpt-5",
        currentThoughtLevel: "medium",
        currentModeId: null,
        setDraftProviderId,
        setDraftModelId,
        setDraftThoughtLevel,
        setDraftModeId,
        setDraftLoomRef,
        setErrorText,
        setMessageTarget: noop,
        setSessions: noop,
        setActiveSessionId,
        recordVisit,
      } as unknown as UseChatActionsParams)
    );

    await act(async () => {
      await result.current.handleNewSession();
    });

    expect(createSession).not.toHaveBeenCalled();
    expect(recordVisit).toHaveBeenCalledTimes(1);
    expect(setActiveSessionId).toHaveBeenCalledWith(null);
    expect(setDraftProviderId).toHaveBeenCalledWith("codex");
    expect(setErrorText).toHaveBeenCalledWith(null);
  });

  it("UnifiedSidebar omits blank new chats and displays an unsent draft row only when draft content exists", () => {
    const onSelectDraft = vi.fn();
    const onDiscardDraft = vi.fn();
    const baseProps = {
      navTab: "chat" as const,
      pendingTodoCount: 0,
      loomRunningCycle: false,
      theme: "light" as const,
      settingsOpen: false,
      projects: [{ id: "proj-1", name: "测试项目", path: "/demo", createdAt: "", lastOpenedAt: "" }],
      activeProject: { id: "proj-1", name: "测试项目", path: "/demo", createdAt: "", lastOpenedAt: "" },
      sessions: [makeSession({ id: "real-1", title: "已有对话", messageCount: 2 })],
      activeSessionId: null,
      streamingSessionId: null,
      organization: DEFAULT_ORG,
      searchQuery: "",
      onSelectNavTab: noop,
      onSearchQueryChange: noop,
      onSelectProject: noop,
      onPickProject: noop,
      onRemoveProject: noop,
      onNewSession: noop,
      onSelectSession: noop,
      onRenameSession: noopAsync,
      onTogglePin: noopAsync,
      onToggleArchive: noopAsync,
      onMoveToGroup: noopAsync,
      onDeleteSession: noopAsync,
      onReorderSession: noopAsync,
      onUpdateOrganization: noopAsync,
      onCreateGroup: noopAsync,
      onRenameGroup: noopAsync,
      onRemoveGroup: noopAsync,
      onToggleTheme: noop,
      onOpenUsage: noop,
      onOpenSettings: noop,
      onSelectDraftSession: onSelectDraft,
      onDiscardDraftSession: onDiscardDraft,
    };

    const { rerender } = render(<UnifiedSidebar {...baseProps} unsentDraftTitle={null} />);
    expect(screen.getByText("已有对话")).toBeTruthy();
    expect(screen.queryByText("草稿标题")).toBeNull();
    expect(document.querySelectorAll(".vl-session-row").length).toBe(1);

    rerender(<UnifiedSidebar {...baseProps} unsentDraftTitle="草稿标题" />);
    expect(document.querySelectorAll(".vl-session-row").length).toBe(2);
    fireEvent.click(screen.getByText("草稿标题"));
    expect(onSelectDraft).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "删除对话" }));
    expect(onDiscardDraft).toHaveBeenCalledTimes(1);
  });
});
