import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { WorkbenchSessionBrief } from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DetachedSendToAiTargetProps,
  RightWorkbenchSendToAiPill,
} from "./RightWorkbenchSendToAiPill.js";
import { RightWorkbenchTabStrip, type StripTab } from "./RightWorkbenchTabStrip.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import { WorkbenchDockActionMenu, type WorkbenchDockContext } from "./WorkbenchDockActionMenu.js";

function makeRecentSessions(count: number): WorkbenchSessionBrief[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `sess-${idx + 1}`,
    title: `会话 ${idx + 1}`,
    updatedAt: 1_700_000_000_000 - idx * 60_000,
  }));
}

function makePreviewTab(
  path = "/proj/alpha/spec.md",
  name = "spec.md"
): Extract<RightTabItem, { kind: "preview" }> {
  return {
    id: `preview:${path}`,
    kind: "preview",
    title: name,
    initialMode: "preview",
    entry: {
      name,
      path,
      relativePath: name,
      isDirectory: false,
      size: 256,
      ext: ".md",
    },
  };
}

function makeBaseDockContext(overrides: Partial<WorkbenchDockContext> = {}): WorkbenchDockContext {
  return {
    mainNavTab: "chat",
    mainProjectId: "proj-1",
    mainActiveSessionId: "sess-1",
    mainActiveSessionTitle: "架构评审",
    originKind: "chat",
    originSessionId: "sess-1",
    recentSessions: makeRecentSessions(3),
    activePreviewFilePath: "/proj/alpha/spec.md",
    isSinglePreviewTab: true,
    ...overrides,
  };
}

describe("WorkbenchDockActionMenu & RightWorkbenchTabStrip detached dock controls", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("Case A: renders single Back to Space button when Main is on space with a single preview tab", () => {
    const onDockToMain = vi.fn();
    render(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "space",
          mainProjectId: "proj-1",
          isSinglePreviewTab: true,
          activePreviewFilePath: "/proj/alpha/spec.md",
        })}
        projectId="proj-1"
        onDockToMain={onDockToMain}
      />
    );

    const btn = screen.getByTestId("detached-dock-to-main-btn");
    expect(btn.textContent).toContain("回到空间");
    expect(btn.getAttribute("data-tooltip")).toBe("回到主窗口空间中打开此文件");
    expect(btn.getAttribute("title")).toBe("回到主窗口空间中打开此文件");
    expect(btn.getAttribute("data-dock-mode")).toBe("space_file");
    expect(screen.queryByTestId("detached-dock-menu-trigger")).toBeNull();

    fireEvent.click(btn);
    expect(onDockToMain).toHaveBeenCalledTimes(1);
    expect(onDockToMain).toHaveBeenCalledWith({
      dockMode: "space_file",
      spaceFilePath: "/proj/alpha/spec.md",
    });
  });

  it("Case A falls back to Case C split menu on cross-project space dock", () => {
    const onDockToMain = vi.fn();
    render(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "space",
          mainProjectId: "proj-other",
          isSinglePreviewTab: true,
          activePreviewFilePath: "/proj/alpha/spec.md",
        })}
        projectId="proj-1"
        onDockToMain={onDockToMain}
      />
    );

    expect(screen.getByTestId("detached-dock-to-main-btn").textContent).toContain("移入对话右栏");
    expect(screen.getByTestId("detached-dock-menu-trigger")).toBeTruthy();
  });

  it("Case B: renders single Dock to Main button when Main is on chat or dockContext is omitted", () => {
    const onDockToMain = vi.fn();
    const { rerender } = render(<WorkbenchDockActionMenu onDockToMain={onDockToMain} />);

    let btn = screen.getByTestId("detached-dock-to-main-btn");
    expect(btn.textContent).toContain("合并回主窗口");
    expect(btn.getAttribute("data-tooltip")).toBe("将当前窗口所有标签合并回主窗口右栏");
    expect(screen.queryByTestId("detached-dock-menu-trigger")).toBeNull();
    fireEvent.click(btn);
    expect(onDockToMain).toHaveBeenCalledWith();

    onDockToMain.mockClear();
    rerender(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "chat",
          mainActiveSessionTitle: "架构评审",
        })}
        onDockToMain={onDockToMain}
      />
    );
    btn = screen.getByTestId("detached-dock-to-main-btn");
    expect(btn.textContent).toContain("合并回主窗口");
    expect(btn.getAttribute("data-tooltip")).toBe("移入「架构评审」右栏");
    fireEvent.click(btn);
    expect(onDockToMain).toHaveBeenCalledWith();

    rerender(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "chat",
          mainActiveSessionId: "sess-1",
          mainActiveSessionTitle: null,
        })}
        onDockToMain={onDockToMain}
      />
    );
    expect(screen.getByTestId("detached-dock-to-main-btn").getAttribute("data-tooltip")).toBe(
      "移入「会话 1」右栏"
    );

    rerender(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "chat",
          mainActiveSessionId: null,
          mainActiveSessionTitle: null,
        })}
        onDockToMain={onDockToMain}
      />
    );
    expect(screen.getByTestId("detached-dock-to-main-btn").getAttribute("data-tooltip")).toBe(
      "移入「新对话」右栏"
    );
  });

  it("Case B falls back to Case C split menu on cross-project chat dock without leaking other project's active session title", () => {
    const onDockToMain = vi.fn();
    const { rerender } = render(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "chat",
          mainProjectId: "proj-other",
          mainActiveSessionId: "sess-other",
          mainActiveSessionTitle: "Project B Secret",
          originKind: "chat",
          originSessionId: "sess-2",
          recentSessions: makeRecentSessions(3),
          activePreviewFilePath: "/proj/alpha/spec.md",
          isSinglePreviewTab: true,
        })}
        projectId="proj-1"
        onDockToMain={onDockToMain}
      />
    );

    expect(screen.getByTestId("detached-dock-split-group")).toBeTruthy();
    const primaryBtn = screen.getByTestId("detached-dock-to-main-btn");
    const trigger = screen.getByTestId("detached-dock-menu-trigger");
    expect(primaryBtn.textContent).toContain("移入对话右栏");
    expect(primaryBtn.getAttribute("data-tooltip")).toBe("移入「会话 2」右栏");
    expect(primaryBtn.getAttribute("title")).toBe("移入「会话 2」右栏");
    expect(document.body.innerHTML).not.toContain("Project B Secret");

    fireEvent.click(primaryBtn);
    expect(onDockToMain).toHaveBeenCalledWith({ dockMode: "chat_pane" });

    fireEvent.click(trigger);
    expect(screen.getByTestId("detached-dock-menu")).toBeTruthy();
    expect(screen.getByTestId("detached-dock-menu-new-chat").textContent).toContain("移入新对话右栏");
    expect(screen.getByTestId("detached-dock-menu-session-sess-1").textContent).toContain("会话 1");
    expect(screen.getByTestId("detached-dock-menu-open-space").textContent).toContain("仅在空间打开当前文件");
    expect(document.body.innerHTML).not.toContain("Project B Secret");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("detached-dock-menu")).toBeNull();

    // Space-origin detached window with Main on another project's Chat also uses split mode with New Chat tooltip
    rerender(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "chat",
          mainProjectId: "proj-other",
          mainActiveSessionId: "sess-other",
          mainActiveSessionTitle: "Project B Secret",
          originKind: "space",
          originSessionId: null,
          recentSessions: makeRecentSessions(3),
          activePreviewFilePath: "/proj/alpha/spec.md",
          isSinglePreviewTab: true,
        })}
        projectId="proj-1"
        onDockToMain={onDockToMain}
      />
    );

    expect(screen.getByTestId("detached-dock-split-group")).toBeTruthy();
    expect(screen.getByTestId("detached-dock-menu-trigger")).toBeTruthy();
    expect(screen.getByTestId("detached-dock-to-main-btn").getAttribute("data-tooltip")).toBe(
      "移入「新对话」右栏"
    );
    expect(document.body.innerHTML).not.toContain("Project B Secret");
  });

  it("Case C: renders Move to Chat Pane split button with keyboard-accessible portal menu, capped 5 recent sessions, and Open in Space item", () => {
    const onDockToMain = vi.fn();
    const sessions = makeRecentSessions(7);
    const { rerender } = render(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "space",
          isSinglePreviewTab: false,
          originKind: "chat",
          originSessionId: "sess-2",
          recentSessions: sessions,
          activePreviewFilePath: "/proj/alpha/notes.md",
        })}
        projectId="proj-1"
        onDockToMain={onDockToMain}
      />
    );

    const mainBtn = screen.getByTestId("detached-dock-to-main-btn");
    const trigger = screen.getByTestId("detached-dock-menu-trigger");
    expect(mainBtn.textContent).toContain("移入对话右栏");
    expect(mainBtn.getAttribute("data-tooltip")).toBe("移入「会话 2」右栏");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Clicking primary split button auto-routes to chat_pane
    fireEvent.click(mainBtn);
    expect(onDockToMain).toHaveBeenCalledWith({ dockMode: "chat_pane" });
    onDockToMain.mockClear();

    // Open dropdown menu
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByTestId("detached-dock-menu");
    expect(menu.getAttribute("role")).toBe("menu");

    // New chat + 5 recent sessions (capped from 7) + Open in Space = 7 items
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(7);
    expect(items[0]?.textContent).toContain("移入新对话右栏");
    expect(screen.getByTestId("detached-dock-menu-session-sess-5")).toBeTruthy();
    expect(screen.queryByTestId("detached-dock-menu-session-sess-6")).toBeNull();
    expect(items[6]?.textContent).toContain("仅在空间打开当前文件");

    // Keyboard navigation: first item auto-focused -> ArrowDown -> End -> Home -> ArrowUp -> Escape restores focus
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[6]);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[6]);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByTestId("detached-dock-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Selecting New Chat
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("detached-dock-menu-new-chat"));
    expect(onDockToMain).toHaveBeenCalledWith({ dockMode: "chat_pane", targetSessionId: null });
    expect(screen.queryByTestId("detached-dock-menu")).toBeNull();

    // Selecting a recent session
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("detached-dock-menu-session-sess-3"));
    expect(onDockToMain).toHaveBeenCalledWith({ dockMode: "chat_pane", targetSessionId: "sess-3" });

    // Selecting Open current file in Space
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("detached-dock-menu-open-space"));
    expect(onDockToMain).toHaveBeenCalledWith({
      dockMode: "space_file",
      spaceFilePath: "/proj/alpha/notes.md",
    });

    // Outside pointerdown dismisses menu
    fireEvent.click(trigger);
    expect(screen.getByTestId("detached-dock-menu")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("detached-dock-menu")).toBeNull();

    // When origin is space and activePreviewFilePath is null, tooltip falls back to New Chat and Space option hides
    rerender(
      <WorkbenchDockActionMenu
        dockContext={makeBaseDockContext({
          mainNavTab: "loom",
          isSinglePreviewTab: false,
          originKind: "space",
          originSessionId: null,
          recentSessions: sessions,
          activePreviewFilePath: null,
        })}
        onDockToMain={onDockToMain}
      />
    );
    expect(screen.getByTestId("detached-dock-to-main-btn").getAttribute("data-tooltip")).toBe(
      "移入「新对话」右栏"
    );
    fireEvent.click(screen.getByTestId("detached-dock-menu-trigger"));
    expect(screen.queryByTestId("detached-dock-menu-open-space")).toBeNull();
  });

  it("integrates WorkbenchDockActionMenu cleanly inside RightWorkbenchTabStrip in detached mode", () => {
    setActiveLocale("en-US");
    const onDockToMain = vi.fn();
    const tab: StripTab = makePreviewTab("/proj/alpha/spec.md", "spec.md");
    render(
      <RightWorkbenchTabStrip
        windowId="det-space"
        detached
        detachedProjectId="proj-1"
        detachedProjectName="Alpha"
        tabs={[tab]}
        activeTabId={tab.id}
        visible
        fullscreen={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onCollapse={vi.fn()}
        dockContext={makeBaseDockContext({
          mainNavTab: "space",
          mainProjectId: "proj-1",
          isSinglePreviewTab: true,
          activePreviewFilePath: "/proj/alpha/spec.md",
        })}
        onDockToMain={onDockToMain}
      />
    );

    const dockBtn = screen.getByTestId("detached-dock-to-main-btn");
    expect(dockBtn.textContent).toContain("Back to Space");
    fireEvent.click(dockBtn);
    expect(onDockToMain).toHaveBeenCalledWith({
      dockMode: "space_file",
      spaceFilePath: "/proj/alpha/spec.md",
    });
  });
});

describe("RightWorkbenchSendToAiPill docked & detached split pill", () => {
  beforeEach(() => {
    setActiveLocale("zh-CN");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps docked mode unchanged when detachedSendTarget is omitted", async () => {
    const onAttach = vi.fn();
    const tab = makePreviewTab();
    render(
      <RightWorkbenchSendToAiPill
        activeTab={tab}
        activeTabId={tab.id}
        tabSendActionRef={{ current: null }}
        onAskAiForSelection={vi.fn()}
        onAttachFileToChat={onAttach}
      />
    );

    expect(screen.queryByTestId("detached-send-ai-pill")).toBeNull();
    expect(screen.queryByTestId("detached-send-ai-target-trigger")).toBeNull();
    const btn = screen.getByRole("button", { name: "将当前内容发给 AI" });
    expect(btn.className).toContain("rp-send-ai-btn");

    fireEvent.click(btn);
    expect(onAttach).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("已带入当前对话"));
  });

  it("renders detached split pill with target tooltip, upward menu, selection + immediate send, and targeted feedback", async () => {
    const onSelectTarget = vi.fn();
    const onSendWithTarget = vi.fn(async () => true);
    const sessions = makeRecentSessions(7);
    const tab = makePreviewTab();
    const targetProps: DetachedSendToAiTargetProps = {
      targetMode: "current",
      targetSessionId: "sess-1",
      targetLabel: "会话 1",
      mainActiveSessionId: "sess-1",
      mainSameProject: true,
      recentSessions: sessions,
      onSelectTarget,
      onSendWithTarget,
    };

    render(
      <RightWorkbenchSendToAiPill
        activeTab={tab}
        activeTabId={tab.id}
        tabSendActionRef={{ current: null }}
        onAskAiForSelection={vi.fn()}
        onAttachFileToChat={vi.fn()}
        detachedSendTarget={targetProps}
      />
    );

    expect(screen.getByTestId("detached-send-ai-pill")).toBeTruthy();
    const sendBtn = screen.getByTestId("detached-send-ai-btn");
    const trigger = screen.getByTestId("detached-send-ai-target-trigger");
    expect(sendBtn.getAttribute("aria-label")).toBe("发送到「会话 1」");
    expect(sendBtn.getAttribute("data-tooltip")).toBe("发送到「会话 1」");
    expect(trigger.getAttribute("aria-label")).toBe("选择发送给 AI 的目标对话");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Primary button click sends to current target and flashes targeted feedback
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(onSendWithTarget).toHaveBeenCalledWith({
        mode: "current",
        sessionId: "sess-1",
        label: "会话 1",
      })
    );
    await waitFor(() =>
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「会话 1」")
    );

    // Open target picker popover
    onSendWithTarget.mockClear();
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByTestId("detached-send-ai-target-menu");
    expect(menu.getAttribute("role")).toBe("menu");

    // New Chat + 5 capped recent sessions = 6 menuitemradio buttons
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios).toHaveLength(6);
    expect(screen.getByTestId("detached-send-ai-target-new-chat").getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("detached-send-ai-target-session-sess-1").getAttribute("aria-checked")).toBe(
      "true"
    );
    expect(screen.getByTestId("detached-send-ai-current-sess-1").textContent).toBe("当前对话");
    expect(screen.queryByTestId("detached-send-ai-target-session-sess-6")).toBeNull();

    // Keyboard navigation starts at checked item (sess-1), supports ArrowDown/Home/End/Escape
    expect(document.activeElement).toBe(screen.getByTestId("detached-send-ai-target-session-sess-1"));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("detached-send-ai-target-session-sess-2"));
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByTestId("detached-send-ai-target-new-chat"));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByTestId("detached-send-ai-target-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Choosing a different session calls onSelectTarget AND immediately sends + shows feedback
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("detached-send-ai-target-session-sess-3"));
    expect(onSelectTarget).toHaveBeenCalledWith({
      mode: "session",
      sessionId: "sess-3",
      label: "会话 3",
    });
    await waitFor(() =>
      expect(onSendWithTarget).toHaveBeenCalledWith({
        mode: "session",
        sessionId: "sess-3",
        label: "会话 3",
      })
    );
    await waitFor(() =>
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「会话 3」")
    );

    // Choosing New Chat selects new_chat and sends immediately
    onSelectTarget.mockClear();
    onSendWithTarget.mockClear();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("detached-send-ai-target-new-chat"));
    expect(onSelectTarget).toHaveBeenCalledWith({
      mode: "new_chat",
      sessionId: null,
      label: "新对话",
    });
    await waitFor(() =>
      expect(onSendWithTarget).toHaveBeenCalledWith({
        mode: "new_chat",
        sessionId: null,
        label: "新对话",
      })
    );
    await waitFor(() =>
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「新对话」")
    );
  });

  it("shows empty recent chats notice, hides Current Chat badge when mainSameProject is false, and supports fallback send without onSendWithTarget", async () => {
    vi.useFakeTimers();
    const callOrder: string[] = [];
    const onSelectTarget = vi.fn(() => {
      callOrder.push("select");
    });
    const onAttachFileToChat = vi.fn(() => {
      callOrder.push("attach");
    });
    const tab = makePreviewTab();

    const { rerender } = render(
      <RightWorkbenchSendToAiPill
        activeTab={tab}
        activeTabId={tab.id}
        tabSendActionRef={{ current: null }}
        onAskAiForSelection={vi.fn()}
        onAttachFileToChat={onAttachFileToChat}
        detachedSendTarget={{
          targetMode: "new_chat",
          targetSessionId: null,
          targetLabel: "新对话",
          mainActiveSessionId: "sess-1",
          mainSameProject: false,
          recentSessions: [],
          onSelectTarget,
        }}
      />
    );

    const trigger = screen.getByTestId("detached-send-ai-target-trigger");
    fireEvent.click(trigger);
    expect(screen.getByTestId("detached-send-ai-target-new-chat").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("detached-send-ai-no-recent").textContent).toBe("当前项目暂无历史对话");

    // Clicking New Chat calls onSelectTarget before fallback onAttachFileToChat and clears feedback after 1800ms
    await act(async () => {
      fireEvent.click(screen.getByTestId("detached-send-ai-target-new-chat"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callOrder).toEqual(["select", "attach"]);
    expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「新对话」");

    act(() => {
      vi.advanceTimersByTime(1850);
    });
    expect(screen.queryByTestId("detached-send-ai-feedback")).toBeNull();

    // When mainSameProject is false with non-empty sessions, Current Chat badge is NOT shown
    rerender(
      <RightWorkbenchSendToAiPill
        activeTab={tab}
        activeTabId={tab.id}
        tabSendActionRef={{ current: null }}
        onAskAiForSelection={vi.fn()}
        onAttachFileToChat={onAttachFileToChat}
        detachedSendTarget={{
          targetMode: "session",
          targetSessionId: "sess-1",
          targetLabel: "会话 1",
          mainActiveSessionId: "sess-1",
          mainSameProject: false,
          recentSessions: makeRecentSessions(2),
          onSelectTarget,
        }}
      />
    );
    fireEvent.click(screen.getByTestId("detached-send-ai-target-trigger"));
    expect(screen.queryByTestId("detached-send-ai-current-sess-1")).toBeNull();
    expect(screen.getByTestId("detached-send-ai-target-session-sess-1").getAttribute("aria-checked")).toBe(
      "true"
    );

    // Non-sendable artifact tab hides detached pill cleanly
    rerender(
      <RightWorkbenchSendToAiPill
        activeTab={{
          id: "art-ui",
          kind: "artifact",
          lang: "veloom-ui",
          code: "{}",
          title: "UI",
        }}
        activeTabId="art-ui"
        tabSendActionRef={{ current: null }}
        onAskAiForSelection={vi.fn()}
        detachedSendTarget={{
          targetMode: "new_chat",
          targetSessionId: null,
          targetLabel: "新对话",
          mainActiveSessionId: null,
          mainSameProject: false,
          recentSessions: [],
          onSelectTarget,
        }}
      />
    );
    expect(screen.queryByTestId("detached-send-ai-pill")).toBeNull();
  });
});
