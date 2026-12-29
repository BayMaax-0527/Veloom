import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  WorkbenchDockRequest,
  WorkbenchForwardToChatPayload,
  WorkbenchSerializedTab,
  WorkbenchSessionBrief,
  WorkbenchStateUpdatePayload,
  WorkbenchWindowSummary,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { DetachedWorkbenchWindow } from "./DetachedWorkbenchWindow.js";
import { clearAllMigratingTerminals } from "./UseWorkbenchDockSync.js";

const PROJECT_ID = "proj-alpha";
const PROJECT_ROOT = "/proj/alpha";
const PROJECT_NAME = "松塔项目";
const BUDGET_FILE = "/proj/alpha/budget.md";

const RECENT_SESSIONS: WorkbenchSessionBrief[] = [
  { id: "sess-1", title: "松塔展会预算面板", updatedAt: 1_700_000_200_000 },
  { id: "sess-2", title: "渠道投放复盘", updatedAt: 1_700_000_100_000 },
];

function makePreviewTab(
  path = BUDGET_FILE,
  name = "budget.md"
): Extract<WorkbenchSerializedTab, { kind: "preview" }> {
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
      size: 512,
      ext: ".md",
    },
  };
}

function makeMainSummary(overrides: Partial<WorkbenchWindowSummary> = {}): WorkbenchWindowSummary {
  return {
    windowId: "main",
    projectId: PROJECT_ID,
    projectName: PROJECT_NAME,
    title: "Main",
    tabCount: 0,
    activeTabId: "",
    mainNavTab: "space",
    activeSessionId: "sess-1",
    activeSessionTitle: "松塔展会预算面板",
    ...overrides,
  };
}

function makeDetachedPayload(params: {
  windowId: `det-${string}`;
  tabs: WorkbenchSerializedTab[];
  activeTabId?: string;
  originKind?: "space" | "chat";
  originSessionId?: string | null;
  mainSummary?: WorkbenchWindowSummary;
  recentSessions?: WorkbenchSessionBrief[];
  revision?: number;
  reason?: WorkbenchStateUpdatePayload["reason"];
}): WorkbenchStateUpdatePayload {
  const activeTabId = params.activeTabId ?? params.tabs[0]?.id ?? "";
  return {
    windowId: params.windowId,
    group: {
      windowId: params.windowId,
      projectId: PROJECT_ID,
      projectRoot: PROJECT_ROOT,
      projectName: PROJECT_NAME,
      activeSessionId: params.originSessionId ?? null,
      originKind: params.originKind ?? "space",
      originSessionId: params.originSessionId ?? null,
      tabs: params.tabs,
      activeTabId,
      revision: params.revision ?? 1,
    },
    windows: [
      params.mainSummary ?? makeMainSummary(),
      {
        windowId: params.windowId,
        projectId: PROJECT_ID,
        projectName: PROJECT_NAME,
        title: PROJECT_NAME,
        tabCount: params.tabs.length,
        activeTabId,
        originKind: params.originKind ?? "space",
        originSessionId: params.originSessionId ?? null,
      },
    ],
    recentSessions: params.recentSessions ?? RECENT_SESSIONS,
    dropTarget: null,
    maxDetachedWindows: 4,
    reason: params.reason ?? "init",
  };
}

function makeTextSnapshot(content: string) {
  return { content, size: content.length, revision: "rev-1" };
}

function makeZhPreferences() {
  return {
    theme: "light" as const,
    contentFontSize: 15,
    codeFontSize: 13,
    enterKeyMode: "enter" as const,
    defaultProviderId: null,
    defaultModelId: null,
    defaultThoughtLevel: null,
    cliOverrides: {},
    hiddenCliProviders: [],
    cliInstallDir: null,
    closeBehavior: "tray" as const,
    openAtLogin: false,
    notifications: {
      chatCompletedInBackground: true,
      scheduleCompleted: true,
      permissionNeededInBackground: true,
    },
    locale: "zh-CN" as const,
  };
}

describe("DetachedWorkbenchWindow end-to-end dock & Send-to-AI routing integration", () => {
  let restoreClient: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale("zh-CN");
    clearAllMigratingTerminals();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    restoreClient?.();
    restoreClient = null;
    clearAllMigratingTerminals();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("wires Space-origin single-file window to Back to Space dock and defaults Send-to-AI to New Chat", async () => {
    const dockWindowSpy = vi.fn(async (_req: WorkbenchDockRequest) => ({
      ok: true,
      dockedMode: "space_file" as const,
      mergedTabIds: [`preview:${BUDGET_FILE}`],
    }));
    const forwardSpy = vi.fn(async (_payload: WorkbenchForwardToChatPayload) => ({ ok: true }));

    const initialPayload = makeDetachedPayload({
      windowId: "det-space-1",
      tabs: [makePreviewTab()],
      originKind: "space",
      originSessionId: null,
      mainSummary: makeMainSummary({ mainNavTab: "space", projectId: PROJECT_ID }),
    });

    ({ restore: restoreClient } = installMockVeloomClient({
      settings: { getPreferences: async () => makeZhPreferences() },
      files: {
        readText: async () => makeTextSnapshot("# 松塔展会预算\n\n第一季度预算拆解"),
      },
      workbench: {
        getState: async () => initialPayload,
        dockWindow: dockWindowSpy,
        forwardToMainChat: forwardSpy,
      },
    }));

    render(<DetachedWorkbenchWindow windowId="det-space-1" />);

    await waitFor(() => {
      expect(screen.getByTestId("detached-dock-to-main-btn").textContent).toContain("回到空间");
    });
    const dockBtn = screen.getByTestId("detached-dock-to-main-btn");
    expect(dockBtn.getAttribute("data-dock-mode")).toBe("space_file");
    expect(screen.queryByTestId("detached-dock-menu-trigger")).toBeNull();

    // Space-origin + Main on Space MUST default Send-to-AI to New Chat (never silently picking sess-1)
    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-btn").getAttribute("aria-label")).toBe("发送到「新对话」");
    });
    const sendBtn = screen.getByTestId("detached-send-ai-btn");

    fireEvent.click(sendBtn);
    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(1));
    expect(forwardSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceWindowId: "det-space-1",
        projectId: PROJECT_ID,
        targetSessionMode: "new_chat",
        sessionId: null,
        targetSessionTitle: "新对话",
        action: expect.objectContaining({
          type: "attach_file",
          filePath: BUDGET_FILE,
        }),
      })
    );
    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「新对话」");
    });
    // Suppress duplicate generic floating toast when inline pill feedback already rendered
    expect(screen.queryByText("已带入主窗口对话")).toBeNull();

    // Clicking Back to Space docks directly via space_file mode with active preview file path
    fireEvent.click(dockBtn);
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(1));
    expect(dockWindowSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        windowId: "det-space-1",
        dockMode: "space_file",
        spaceFilePath: BUDGET_FILE,
      })
    );
  });

  it("renders Move to Chat Pane split menu for multi-tab Space-origin windows and cross-project single-file windows", async () => {
    const dockWindowSpy = vi.fn(async (_req: WorkbenchDockRequest) => ({
      ok: true,
      dockedMode: "chat_pane" as const,
      mergedTabIds: [`preview:${BUDGET_FILE}`, "files"],
    }));

    const multiTabPayload = makeDetachedPayload({
      windowId: "det-space-multi",
      tabs: [makePreviewTab(), { id: "files", kind: "files", title: "本地文件" }],
      activeTabId: `preview:${BUDGET_FILE}`,
      originKind: "space",
      originSessionId: null,
      mainSummary: makeMainSummary({ mainNavTab: "space", projectId: PROJECT_ID }),
    });

    ({ restore: restoreClient } = installMockVeloomClient({
      settings: { getPreferences: async () => makeZhPreferences() },
      files: {
        readText: async () => makeTextSnapshot("# Multi Tab Preview"),
      },
      workbench: {
        getState: async () => multiTabPayload,
        dockWindow: dockWindowSpy,
      },
    }));

    const { unmount } = render(<DetachedWorkbenchWindow windowId="det-space-multi" />);

    await waitFor(() => {
      expect(screen.getByTestId("detached-dock-to-main-btn").textContent).toContain("移入对话右栏");
    });
    const dockBtn = screen.getByTestId("detached-dock-to-main-btn");
    const menuTrigger = screen.getByTestId("detached-dock-menu-trigger");
    fireEvent.click(menuTrigger);

    expect(screen.getByTestId("detached-dock-menu")).toBeTruthy();
    expect(screen.getByTestId("detached-dock-menu-new-chat").textContent).toContain("移入新对话右栏");
    expect(screen.getByTestId("detached-dock-menu-session-sess-1").textContent).toContain("松塔展会预算面板");
    expect(screen.getByTestId("detached-dock-menu-session-sess-2").textContent).toContain("渠道投放复盘");
    expect(screen.getByTestId("detached-dock-menu-open-space").textContent).toContain("仅在空间打开当前文件");

    // 1. Move to New Chat pane
    fireEvent.click(screen.getByTestId("detached-dock-menu-new-chat"));
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(1));
    expect(dockWindowSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        windowId: "det-space-multi",
        dockMode: "chat_pane",
        targetSessionId: null,
      })
    );

    // 2. Move to specific recent session pane
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByTestId("detached-dock-menu-session-sess-2"));
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(2));
    expect(dockWindowSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        windowId: "det-space-multi",
        dockMode: "chat_pane",
        targetSessionId: "sess-2",
      })
    );

    // 3. Open only current file in Space
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByTestId("detached-dock-menu-open-space"));
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(3));
    expect(dockWindowSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        windowId: "det-space-multi",
        dockMode: "space_file",
        spaceFilePath: BUDGET_FILE,
      })
    );

    // 4. Primary split button routes with dockMode: "chat_pane"
    fireEvent.click(dockBtn);
    await waitFor(() => expect(dockWindowSpy).toHaveBeenCalledTimes(4));
    expect(dockWindowSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        windowId: "det-space-multi",
        dockMode: "chat_pane",
      })
    );

    unmount();
    restoreClient?.();
    restoreClient = null;

    // Cross-project single preview while Main is on Space MUST NOT render Back to Space — uses Move to Chat Pane split button
    const crossProjPayload = makeDetachedPayload({
      windowId: "det-cross-proj",
      tabs: [makePreviewTab()],
      originKind: "space",
      mainSummary: makeMainSummary({ mainNavTab: "space", projectId: "proj-other", projectName: "其他项目" }),
    });
    ({ restore: restoreClient } = installMockVeloomClient({
      settings: { getPreferences: async () => makeZhPreferences() },
      files: {
        readText: async () => makeTextSnapshot("# Cross Project"),
      },
      workbench: {
        getState: async () => crossProjPayload,
        dockWindow: dockWindowSpy,
      },
    }));

    render(<DetachedWorkbenchWindow windowId="det-cross-proj" />);
    await waitFor(() => {
      expect(screen.getByTestId("detached-dock-to-main-btn").textContent).toContain("移入对话右栏");
    });
    expect(screen.getByTestId("detached-dock-menu-trigger")).toBeTruthy();
  });

  it("defaults Send-to-AI to active same-project Main chat, remembers target picked in chevron, and resets if session disappears", async () => {
    let stateListener: ((payload: WorkbenchStateUpdatePayload) => void) | null = null;
    const forwardSpy = vi.fn(async (_payload: WorkbenchForwardToChatPayload) => ({ ok: true }));

    const initialPayload = makeDetachedPayload({
      windowId: "det-chat-1",
      tabs: [makePreviewTab()],
      originKind: "chat",
      originSessionId: "sess-1",
      mainSummary: makeMainSummary({
        mainNavTab: "chat",
        projectId: PROJECT_ID,
        activeSessionId: "sess-1",
        activeSessionTitle: "松塔展会预算面板",
      }),
      recentSessions: RECENT_SESSIONS,
      revision: 1,
    });

    ({ restore: restoreClient } = installMockVeloomClient({
      settings: { getPreferences: async () => makeZhPreferences() },
      files: {
        readText: async () => makeTextSnapshot("# 预算明细"),
      },
      workbench: {
        getState: async () => initialPayload,
        forwardToMainChat: forwardSpy,
        onStateUpdated: (cb) => {
          stateListener = cb;
          return () => {
            stateListener = null;
          };
        },
      },
    }));

    render(<DetachedWorkbenchWindow windowId="det-chat-1" />);

    await waitFor(() => {
      const btn = screen.getByTestId("detached-dock-to-main-btn");
      expect(btn.textContent).toContain("合并回主窗口");
      expect(btn.getAttribute("data-tooltip")).toBe("移入「松塔展会预算面板」右栏");
    });

    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-btn").getAttribute("aria-label")).toBe(
        "发送到「松塔展会预算面板」"
      );
    });
    const sendBtn = screen.getByTestId("detached-send-ai-btn");

    // Direct click sends to current Main session
    fireEvent.click(sendBtn);
    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(1));
    expect(forwardSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceWindowId: "det-chat-1",
        targetSessionMode: "current",
        sessionId: "sess-1",
        targetSessionTitle: "松塔展会预算面板",
        action: expect.objectContaining({ type: "attach_file", filePath: BUDGET_FILE }),
      })
    );
    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「松塔展会预算面板」");
    });

    // Open target chevron and pick another session -> immediately forwards with targetSessionMode: "session"
    const trigger = screen.getByTestId("detached-send-ai-target-trigger");
    fireEvent.click(trigger);
    expect(screen.getByTestId("detached-send-ai-current-sess-1").textContent).toBe("当前对话");
    expect(screen.getByTestId("detached-send-ai-target-session-sess-1").getAttribute("aria-checked")).toBe(
      "true"
    );

    fireEvent.click(screen.getByTestId("detached-send-ai-target-session-sess-2"));
    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(2));
    expect(forwardSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceWindowId: "det-chat-1",
        targetSessionMode: "session",
        sessionId: "sess-2",
        targetSessionTitle: "渠道投放复盘",
        action: expect.objectContaining({ type: "attach_file", filePath: BUDGET_FILE }),
      })
    );
    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「渠道投放复盘」");
      expect(sendBtn.getAttribute("aria-label")).toBe("发送到「渠道投放复盘」");
    });

    // Subsequent direct click remembers chosen session sess-2
    fireEvent.click(sendBtn);
    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(3));
    expect(forwardSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        targetSessionMode: "session",
        sessionId: "sess-2",
        targetSessionTitle: "渠道投放复盘",
      })
    );

    // Live Hub broadcast: sess-2 removed from recentSessions -> override clears back to default Main chat
    act(() => {
      stateListener?.(
        makeDetachedPayload({
          windowId: "det-chat-1",
          tabs: [makePreviewTab()],
          originKind: "chat",
          originSessionId: "sess-1",
          mainSummary: makeMainSummary({
            mainNavTab: "chat",
            projectId: PROJECT_ID,
            activeSessionId: "sess-1",
            activeSessionTitle: "松塔展会预算面板",
          }),
          recentSessions: [RECENT_SESSIONS[0]!],
          revision: 2,
          reason: "sync",
        })
      );
    });
    await waitFor(() => {
      expect(sendBtn.getAttribute("aria-label")).toBe("发送到「松塔展会预算面板」");
    });

    // Live Hub broadcast: Main switches to Space -> dock button updates live to Back to Space
    act(() => {
      stateListener?.(
        makeDetachedPayload({
          windowId: "det-chat-1",
          tabs: [makePreviewTab()],
          originKind: "chat",
          originSessionId: "sess-1",
          mainSummary: makeMainSummary({ mainNavTab: "space", projectId: PROJECT_ID }),
          recentSessions: [RECENT_SESSIONS[0]!],
          revision: 3,
          reason: "sync",
        })
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("detached-dock-to-main-btn").textContent).toContain("回到空间");
    });
  });

  it("immediately forwards registered non-preview tabSendActionRef actions with chosen popover target and surfaces failure toast", async () => {
    const forwardSpy = vi
      .fn<(payload: WorkbenchForwardToChatPayload) => Promise<{ ok: boolean; error?: string }>>()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: "main offline" });

    const htmlArtifactTab: WorkbenchSerializedTab = {
      id: "artifact:html-1",
      kind: "artifact",
      lang: "html",
      code: "<section><h1>松塔看板</h1></section>",
      title: "看板原型",
    };

    const initialPayload = makeDetachedPayload({
      windowId: "det-art-1",
      tabs: [htmlArtifactTab, makePreviewTab()],
      activeTabId: htmlArtifactTab.id,
      originKind: "space",
      mainSummary: makeMainSummary({ mainNavTab: "space", projectId: PROJECT_ID }),
      recentSessions: RECENT_SESSIONS,
    });

    ({ restore: restoreClient } = installMockVeloomClient({
      settings: { getPreferences: async () => makeZhPreferences() },
      files: {
        readText: async () => makeTextSnapshot("# Fail test"),
      },
      workbench: {
        getState: async () => initialPayload,
        forwardToMainChat: forwardSpy,
      },
    }));

    render(<DetachedWorkbenchWindow windowId="det-art-1" />);

    const trigger = await screen.findByTestId("detached-send-ai-target-trigger");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("detached-send-ai-target-session-sess-2"));

    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(1));
    expect(forwardSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceWindowId: "det-art-1",
        targetSessionMode: "session",
        sessionId: "sess-2",
        targetSessionTitle: "渠道投放复盘",
        action: expect.objectContaining({
          type: "send_selection",
          text: expect.stringContaining("松塔看板"),
        }),
      })
    );
    await waitFor(() => {
      expect(screen.getByTestId("detached-send-ai-feedback").textContent).toBe("已发至「渠道投放复盘」");
    });
    expect(screen.queryByText("已带入主窗口对话")).toBeNull();

    // Switch to preview tab and verify forward failure suppresses inline success feedback and shows error toast
    fireEvent.click(screen.getByRole("tab", { name: "budget.md" }));
    const sendBtn = await screen.findByTestId("detached-send-ai-btn");
    fireEvent.click(sendBtn);

    await waitFor(() => expect(forwardSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(screen.getByText("未能转发到主窗口，请重试")).toBeTruthy();
    });
    expect(screen.queryByTestId("detached-send-ai-feedback")).toBeNull();
  });
});
