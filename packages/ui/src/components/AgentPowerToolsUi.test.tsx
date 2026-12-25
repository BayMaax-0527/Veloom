import { computeQuoteVersionDigest } from "@veloom/shared/SelectionQuote.js";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  BackgroundJobOutputReadResult,
  BackgroundJobSummary,
  SessionTrajectorySummary,
  SidechatStreamEvent,
  SidechatThread,
  TurnOutlineEntry,
} from "@veloom/shared/Types.js";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type React from "react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppTitlebar } from "../app/AppTitlebar.js";
import { useAgentPowerTools } from "../app/UseAgentPowerTools.js";
import { useAppKeyboardShortcuts } from "../app/UseAppKeyboardShortcuts.js";
import { createMockVeloomClient, VeloomClientProvider } from "../services/VeloomClient.js";
import { buildSlashOptions } from "./ComposerHelpers.js";
import { SelectionActionPopover } from "./SelectionActionPopover.js";
import {
  formatActivityDuration,
  SessionActivityPanel,
  SessionActivityToggle,
} from "./SessionActivityPanel.js";
import { SidechatTab } from "./SidechatTab.js";
import { ChatCanvasViewToggle, TrajectoryView } from "./TrajectoryView.js";

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
});

function TitlebarTrajectoryHarness() {
  const powerTools = useAgentPowerTools("sess-menu");
  return (
    <div data-testid="mode-indicator" data-mode={powerTools.chatViewMode}>
      <AppTitlebar
        navTab="chat"
        sidebarCollapsed={false}
        rightbarFullscreen={false}
        showRightPane={false}
        canGoBack={false}
        canGoForward={false}
        activeProject={null}
        activeSession={null}
        activeSessionId="sess-menu"
        messageCount={2}
        spaceCategory="all"
        spaceLocation={{ path: "", directory: true }}
        pluginsNavView={{ kind: "marketplace" }}
        installedPluginEntries={[]}
        marketplaceCatalog={null}
        onToggleSidebar={() => {}}
        onTravel={() => {}}
        onBrowseSpaceBreadcrumb={() => {}}
        onOpenPluginHome={() => {}}
        onExportConversation={() => {}}
        onOpenPalette={() => {}}
        onExpandRightPane={() => {}}
      />
    </div>
  );
}

const SAMPLE_JOB_RUNNING: BackgroundJobSummary = {
  id: "job-1",
  sessionId: "sess-1",
  kind: "shell",
  label: "Run test suite",
  command: "npm run test:ui",
  cwd: "/workspace/app",
  status: "running",
  startedAt: Date.now() - 4200,
  durationMs: 4200,
  totalBytes: 128,
  retainedBytes: 128,
  earliestOffset: 0,
  spilled: false,
  pid: 4321,
};

const SAMPLE_JOB_DONE: BackgroundJobSummary = {
  id: "job-2",
  sessionId: "sess-1",
  kind: "shell",
  label: "Typecheck workspace",
  command: "npm run typecheck",
  cwd: "/workspace/app",
  status: "completed",
  startedAt: Date.now() - 12000,
  finishedAt: Date.now() - 9000,
  durationMs: 3000,
  totalBytes: 64,
  retainedBytes: 64,
  earliestOffset: 0,
  spilled: false,
  exitCode: 0,
};

const SAMPLE_SIDECHAT: SidechatThread = {
  id: "side-1",
  parentSessionId: "sess-1",
  title: "Clarify retry backoff",
  quoteText: "Exponential backoff doubles delay up to 30 seconds.",
  sourceMessageId: "msg-42",
  running: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_005_000,
  messages: [
    {
      id: "sm-1",
      role: "user",
      content: "Does jitter apply on the first retry?",
      createdAt: 1_700_000_001_000,
      status: "completed",
    },
    {
      id: "sm-2",
      role: "assistant",
      content: "Yes, **full jitter** randomizes delay in `[0, baseDelay]`.",
      createdAt: 1_700_000_003_000,
      status: "completed",
    },
  ],
};

const SAMPLE_TRAJECTORY: SessionTrajectorySummary = {
  sessionId: "sess-1",
  generatedAt: 1_700_000_010_000,
  stats: {
    sessionId: "sess-1",
    totalTurns: 2,
    totalToolCalls: 5,
    totalErrors: 1,
    totalDurationMs: 14500,
    avgTurnMs: 7250,
    totalInputTokens: 3200,
    totalOutputTokens: 1100,
    totalThoughtTokens: 400,
    totalCachedTokens: 900,
    totalTokens: 4700,
    costsByCurrency: {
      USD: 0.042,
      CNY: 0.31,
    },
  },
  turns: [
    {
      turnIndex: 1,
      userMessageId: "u-1",
      assistantMessageId: "a-1",
      promptPreview: "Audit the database schema and migration steps",
      replyPreview: "Checked 4 tables and confirmed zero breaking column renames.",
      toolCount: 3,
      errorCount: 0,
      startedAt: "2026-12-24T10:00:00.000Z",
      finishedAt: "2026-12-24T10:00:08.000Z",
      durationMs: 8000,
      tokens: { input: 1800, output: 600, thought: 200, cached: 400, total: 2600 },
      costsByCurrency: { USD: 0.025 },
    },
    {
      turnIndex: 2,
      userMessageId: "u-2",
      assistantMessageId: "a-2",
      promptPreview: "Run the end-to-end smoke check",
      replyPreview: "One flaky timeout occurred; retried and verified green.",
      toolCount: 2,
      errorCount: 1,
      startedAt: "2026-12-24T10:01:00.000Z",
      finishedAt: "2026-12-24T10:01:06.500Z",
      durationMs: 6500,
      tokens: { input: 1400, output: 500, thought: 200, cached: 500, total: 2100 },
      costsByCurrency: { CNY: 0.31 },
    },
  ],
};

function SidechatPopoverHarness({
  msgText,
  onSidechatQuote,
}: {
  msgText: string;
  onSidechatQuote: (payload: { quoteText: string; sourceMessageId?: string }) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={ref}>
        <div
          data-quotable-source="chat_message"
          data-quote-id="msg-99"
          data-quote-session="sess-1"
          data-quote-title="Assistant"
          data-quote-version={computeQuoteVersionDigest(msgText)}
        >
          <p data-testid="quote-node">{msgText}</p>
        </div>
      </div>
      <SelectionActionPopover
        containerRef={ref}
        onQuoteFollowUp={vi.fn()}
        onSidechatQuote={onSidechatQuote}
      />
    </div>
  );
}

describe("Phase 3B DSH Workbench UI", () => {
  it("renders idle icon button vs active compact flowing-pulse icon without text pill bloat", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <SessionActivityToggle runningJobs={0} runningSidechats={0} open={false} onToggle={onToggle} />
    );

    const idleBtn = screen.getByRole("button", { name: "打开会话活动面板" });
    expect(idleBtn.getAttribute("data-island-state")).toBe("idle");
    expect(idleBtn.querySelector("[data-activity-flow='true']")).toBeNull();
    expect(screen.queryByText(/运行中/)).toBeNull();
    fireEvent.click(idleBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<SessionActivityToggle runningJobs={2} runningSidechats={1} open={false} onToggle={onToggle} />);
    const activeBtn = screen.getByRole("button", { name: "会话活动：运行中 3 项" });
    expect(activeBtn.getAttribute("data-island-state")).toBe("active");
    expect(activeBtn.querySelector("[data-activity-flow='true']")).not.toBeNull();
    expect(screen.queryByText("运行中 3")).toBeNull();

    setActiveLocale("en-US");
    rerender(<SessionActivityToggle runningJobs={1} runningSidechats={1} open onToggle={onToggle} />);
    const enBtn = screen.getByRole("button", { name: "Session activity: 2 running" });
    expect(enBtn.getAttribute("data-island-state")).toBe("active");
    expect(enBtn.querySelector("[data-activity-flow='true']")).not.toBeNull();
    expect(screen.queryByText("Running 2")).toBeNull();

    expect(formatActivityDuration(4200)).toBe("4.2s");
    expect(formatActivityDuration(10700)).toBe("11s");
    expect(formatActivityDuration(42800)).toBe("43s");
  });

  it("supports lazy job output expansion, two-step inline stop confirm, sidechat list, and extraSections", async () => {
    const closed = render(
      <SessionActivityPanel
        open={false}
        jobs={[SAMPLE_JOB_RUNNING]}
        sidechats={[SAMPLE_SIDECHAT]}
        onGetJobOutput={vi.fn()}
        onKillJob={vi.fn()}
        onOpenSidechat={vi.fn()}
        onCloseSidechat={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(closed.container.firstChild).toBeNull();
    cleanup();

    const onGetJobOutput = vi.fn(
      async (jobId: string): Promise<BackgroundJobOutputReadResult> => ({
        jobId,
        status: "running",
        chunks: [{ at: Date.now(), text: "PASS AgentPowerToolsUi.test.tsx\n", channel: "stdout" }],
        text: "PASS AgentPowerToolsUi.test.tsx\n",
        offset: 0,
        nextOffset: 32,
        totalBytes: 32,
        earliestOffset: 0,
        lossy: false,
        spilled: false,
        done: false,
      })
    );
    const onKillJob = vi.fn(async () => ({ ok: true }));
    const onOpenSidechat = vi.fn();
    const onCloseSidechat = vi.fn(async () => ({ ok: true }));
    const onClose = vi.fn();

    render(
      <SessionActivityPanel
        open
        jobs={[SAMPLE_JOB_RUNNING, SAMPLE_JOB_DONE]}
        sidechats={[SAMPLE_SIDECHAT]}
        onGetJobOutput={onGetJobOutput}
        onKillJob={onKillJob}
        onOpenSidechat={onOpenSidechat}
        onCloseSidechat={onCloseSidechat}
        onClose={onClose}
        extraSections={<div data-testid="phase4-slot">Subagents Slot</div>}
      />
    );

    // Lazy output: must NOT fetch before expanding
    expect(onGetJobOutput).not.toHaveBeenCalled();
    expect(screen.getByTestId("phase4-slot")).toBeTruthy();

    // Expand output of job-1 -> triggers lazy fetch and renders <pre>
    const outputButtons = screen.getAllByRole("button", { name: "查看输出" });
    fireEvent.click(outputButtons[0]!);
    await waitFor(() => expect(onGetJobOutput).toHaveBeenCalledWith("job-1", 0));
    await waitFor(() => expect(screen.getByText(/PASS AgentPowerToolsUi\.test\.tsx/)).toBeTruthy());

    // Two-step inline Stop confirmation: step 1 does NOT kill yet
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onKillJob).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "确认停止" })).toBeTruthy();

    // Cancel returns cleanly without killing
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onKillJob).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "确认停止" })).toBeNull();

    // Step 1 -> Step 2 Confirm actually invokes killJob
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    fireEvent.click(screen.getByRole("button", { name: "确认停止" }));
    await waitFor(() => expect(onKillJob).toHaveBeenCalledWith("job-1"));

    // Sidechat click-to-open and close
    fireEvent.click(screen.getByText("Clarify retry backoff"));
    expect(onOpenSidechat).toHaveBeenCalledWith("side-1");

    fireEvent.click(screen.getByRole("button", { name: "关闭旁白追问" }));
    await waitFor(() => expect(onCloseSidechat).toHaveBeenCalledWith("side-1"));
  });

  it("dismisses floating SessionActivityPanel on Escape and outside pointerdown, ignoring panel and toggle clicks", () => {
    const onClose = vi.fn();
    render(
      <div>
        <div data-testid="outside-chat-area">Chat timeline</div>
        <SessionActivityToggle runningJobs={1} runningSidechats={0} open onToggle={vi.fn()} />
        <SessionActivityPanel
          open
          jobs={[SAMPLE_JOB_RUNNING]}
          sidechats={[]}
          onGetJobOutput={vi.fn()}
          onKillJob={vi.fn()}
          onOpenSidechat={vi.fn()}
          onCloseSidechat={vi.fn()}
          onClose={onClose}
        />
      </div>
    );

    // Clicking inside panel or on its header toggle must NOT trigger outside dismiss
    fireEvent.pointerDown(screen.getByText("Run test suite"));
    fireEvent.pointerDown(screen.getByRole("button", { name: "会话活动：运行中 1 项" }));
    expect(onClose).not.toHaveBeenCalled();

    // IME composing Escape must be ignored
    fireEvent.keyDown(document, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    // Outside pointerdown dismisses popover
    fireEvent.pointerDown(screen.getByTestId("outside-chat-area"));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Plain Escape dismisses popover
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("renders SidechatTab aligned with Main Chat (frameless reply, ThoughtBlockView, icon actions, no top streaming bar, voice input, circular stop)", async () => {
    const onSendMessage = vi.fn(async () => ({ ok: true }));
    const onStop = vi.fn(async () => ({ ok: true, stopped: true }));
    const onInsert = vi.fn();
    const onCloseTab = vi.fn();

    const prevVeloom = (window as unknown as { veloom?: unknown }).veloom;
    const mockSpeech = {
      getStatus: vi.fn(async () => ({
        state: "ready",
        preferences: { engine: "local_sensevoice", inputDeviceId: null },
        cloudProfiles: [],
      })),
      checkMicPermission: vi.fn(async () => ({ granted: true })),
      startSession: vi.fn(async () => ({ ok: false, error: "noop" })),
      pushAudioChunk: vi.fn(async () => ({ ok: true })),
      stopSession: vi.fn(async () => ({ ok: true, text: "" })),
      cancelSession: vi.fn(async () => ({ ok: true })),
      onSessionEvent: vi.fn(() => () => {}),
      onInstallProgress: vi.fn(() => () => {}),
    };
    (window as unknown as { veloom?: unknown }).veloom = {
      ...(typeof prevVeloom === "object" && prevVeloom ? prevVeloom : {}),
      speech: mockSpeech,
    };

    try {
      const threadWithThought: SidechatThread = {
        ...SAMPLE_SIDECHAT,
        messages: [
          SAMPLE_SIDECHAT.messages[0]!,
          {
            ...SAMPLE_SIDECHAT.messages[1]!,
            thought: "Compare full jitter vs equal jitter under burst load.",
          },
        ],
      };

      const { container, rerender } = render(
        <SidechatTab
          thread={threadWithThought}
          active
          onSendMessage={onSendMessage}
          onStop={onStop}
          onInsertToComposer={onInsert}
          onCloseTab={onCloseTab}
        />
      );

      // Quote preview pill, frameless assistant reply, Main Chat ThoughtBlockView, and voice mic button
      expect(screen.getByText(SAMPLE_SIDECHAT.quoteText!)).toBeTruthy();
      expect(screen.getByText("full jitter")).toBeTruthy();
      expect(container.querySelector(".msg-assistant.frameless")).not.toBeNull();
      expect(container.querySelector(".tl-thought")).not.toBeNull();
      expect(screen.getByRole("button", { name: /语音输入/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "关闭旁白标签" })).toBeNull();

      // Main-Chat-aligned bottom action bar: Copy + Insert icon actions
      expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "插入主输入框" }));
      expect(onInsert).toHaveBeenCalledWith(SAMPLE_SIDECHAT.messages[1]!.content);
      expect(screen.getByRole("button", { name: "已插入" })).toBeTruthy();

      // IME composing guard prevents accidental send
      const input = screen.getByRole("textbox", { name: "旁白追问输入框" });
      fireEvent.change(input, { target: { value: "What about max retries?" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
      expect(onSendMessage).not.toHaveBeenCalled();

      // Non-composing Enter sends message
      fireEvent.keyDown(input, { key: "Enter", isComposing: false });
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledWith("side-1", "What about max retries?"));

      // Streaming state: NO top rp-subtoolbar badge, inline Main-Chat tail status & circular stop button
      const streamingThread: SidechatThread = {
        ...threadWithThought,
        running: true,
        messages: [
          ...threadWithThought.messages,
          {
            id: "sm-3",
            role: "assistant",
            content: "Streaming partial answer…",
            createdAt: 1_700_000_009_000,
            status: "streaming",
          },
        ],
      };
      rerender(
        <SidechatTab
          thread={streamingThread}
          active
          onSendMessage={onSendMessage}
          onStop={onStop}
          onInsertToComposer={onInsert}
          onCloseTab={onCloseTab}
        />
      );

      expect(container.querySelector(".rp-subtoolbar")).toBeNull();
      expect(screen.getAllByText("生成中…").length).toBe(1);
      const stopBtn = screen.getByRole("button", { name: "停止" });
      expect(stopBtn.classList.contains("composer-send-circle")).toBe(true);
      expect(stopBtn.classList.contains("is-stop")).toBe(true);
      fireEvent.click(stopBtn);
      await waitFor(() => expect(onStop).toHaveBeenCalledWith("side-1"));
    } finally {
      (window as unknown as { veloom?: unknown }).veloom = prevVeloom;
    }
  });

  it("renders TrajectoryView runtime stats, multi-currency cost pills, and turn click-to-jump", () => {
    const onSelectTurn = vi.fn<(turn: TurnOutlineEntry) => void>();
    const onRefresh = vi.fn();
    const onBackToChat = vi.fn();
    const onViewChange = vi.fn();

    const summaryWithSessionRef: SessionTrajectorySummary = {
      ...SAMPLE_TRAJECTORY,
      turns: [
        {
          ...SAMPLE_TRAJECTORY.turns[0]!,
          promptPreview: "Compare @[年度预算目标](veloom-session:sess-budget) schema steps",
        },
        SAMPLE_TRAJECTORY.turns[1]!,
      ],
    };

    render(
      <>
        <ChatCanvasViewToggle mode="trajectory" onChange={onViewChange} />
        <TrajectoryView
          summary={summaryWithSessionRef}
          loading={false}
          error={null}
          onRefresh={onRefresh}
          onBackToChat={onBackToChat}
          onSelectTurn={onSelectTurn}
        />
      </>
    );

    // Session ref token is formatted cleanly as @title without raw Markdown syntax
    expect(screen.getByText("Compare @年度预算目标 schema steps")).toBeTruthy();
    expect(screen.queryByText(/veloom-session:/)).toBeNull();

    // Header segmented switch
    fireEvent.click(screen.getByRole("tab", { name: "对话" }));
    expect(onViewChange).toHaveBeenCalledWith("chat");

    // TrajectoryView inline back button returns to chat
    fireEvent.click(screen.getByRole("button", { name: "返回对话" }));
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    // Stats summary cards & multi-currency cost pills
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("5")).toBeTruthy();
    expect(screen.getByText("4.7k")).toBeTruthy();
    expect(screen.getByText("USD $0.042")).toBeTruthy();
    expect(screen.getAllByText("CNY ¥0.310").length).toBeGreaterThan(0);

    // Clicking turn #2 jumps back with TurnOutlineEntry
    const turn2Btn = screen.getByRole("button", { name: "跳转至第 2 轮对话" });
    expect(turn2Btn.textContent).toContain("Run the end-to-end smoke check");
    fireEvent.click(turn2Btn);
    expect(onSelectTurn).toHaveBeenCalledWith(SAMPLE_TRAJECTORY.turns[1]);

    // Refresh button triggers callback
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("hides Chat|Trajectory toggle from AppTitlebar and places 查看轨迹 inside More Actions menu", async () => {
    const client = createMockVeloomClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <VeloomClientProvider client={client}>{children}</VeloomClientProvider>
    );

    render(<TitlebarTrajectoryHarness />, { wrapper });

    // No topbar 对话/轨迹 segmented toggle buttons
    expect(screen.queryByRole("tab", { name: "对话" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "轨迹" })).toBeNull();

    // More Actions menu exposes "查看轨迹" and switches into trajectory mode
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    const viewItem = await screen.findByRole("menuitem", { name: "查看轨迹" });
    fireEvent.click(viewItem);
    expect(screen.getByTestId("mode-indicator").dataset.mode).toBe("trajectory");

    // Re-opening More Actions while in trajectory mode offers "返回对话"
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    const backItem = await screen.findByRole("menuitem", { name: "返回对话" });
    fireEvent.click(backItem);
    expect(screen.getByTestId("mode-indicator").dataset.mode).toBe("chat");
  });

  it("wires Sidechat entry points: SelectionActionPopover button, /side slash suggestion, and Cmd/Ctrl+Alt+S", () => {
    // 1. /side slash command suggestion
    const slashItems = buildSlashOptions("sid", [], []);
    expect(slashItems.some((item) => item.name === "side" && item.category === "command")).toBe(true);

    // 2. SelectionActionPopover Sidechat button passes quoteText + sourceMessageId
    const onSidechatQuote = vi.fn();
    const msgText = "Always verify schema migrations before shipping.";

    render(<SidechatPopoverHarness msgText={msgText} onSidechatQuote={onSidechatQuote} />);
    const textNode = screen.getByTestId("quote-node").firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, msgText.length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.mouseUp(screen.getByTestId("quote-node"));

    const sidechatBtn = screen.getByRole("button", { name: "旁白追问" });
    fireEvent.click(sidechatBtn);
    expect(onSidechatQuote).toHaveBeenCalledWith({
      quoteText: msgText,
      sourceMessageId: "msg-99",
    });

    // 3. Keyboard shortcut Cmd+Alt+S (including macOS Option+S `ß`) & Ctrl+Alt+S
    const onOpenSidechat = vi.fn();
    const { rerender } = renderHook(
      ({ sid, tab }: { sid: string | null; tab: "chat" | "space" }) =>
        useAppKeyboardShortcuts({
          navTab: tab,
          activeProject: null,
          activeProjectId: null,
          activeSessionId: sid,
          setNavTab: vi.fn(),
          setShowRightPane: vi.fn(),
          onOpenSidechat,
          handleNewSession: vi.fn(),
          openPaletteWith: vi.fn(),
        }),
      { initialProps: { sid: "sess-1" as string | null, tab: "chat" as "chat" | "space" } }
    );

    fireEvent.keyDown(window, { key: "ß", code: "KeyS", metaKey: true, altKey: true });
    expect(onOpenSidechat).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "s", code: "KeyS", ctrlKey: true, altKey: true });
    expect(onOpenSidechat).toHaveBeenCalledTimes(2);

    // Ignored when no active session or outside chat tab
    rerender({ sid: null, tab: "chat" });
    fireEvent.keyDown(window, { key: "s", code: "KeyS", metaKey: true, altKey: true });
    expect(onOpenSidechat).toHaveBeenCalledTimes(2);

    rerender({ sid: "sess-1", tab: "space" });
    fireEvent.keyDown(window, { key: "s", code: "KeyS", metaKey: true, altKey: true });
    expect(onOpenSidechat).toHaveBeenCalledTimes(2);
  });

  it("accumulates live sidechat stream chunks, lazy-fetches trajectory, and guards stale sessions in useAgentPowerTools", async () => {
    let sidechatListener: ((event: SidechatStreamEvent) => void) | null = null;
    let resolveJobsA!: (jobs: BackgroundJobSummary[]) => void;
    const jobsAPromise = new Promise<BackgroundJobSummary[]>((resolve) => {
      resolveJobsA = resolve;
    });

    const getTrajectory = vi.fn(async (sessionId: string) => ({
      ...SAMPLE_TRAJECTORY,
      sessionId,
      stats: { ...SAMPLE_TRAJECTORY.stats, sessionId },
    }));

    const client = createMockVeloomClient({
      agent: {
        listJobs: vi.fn((sid?: string) =>
          sid === "sess-a" ? jobsAPromise : Promise.resolve([{ ...SAMPLE_JOB_RUNNING, sessionId: "sess-b" }])
        ),
        listSidechats: vi.fn(async () => []),
        onSidechatEvent: vi.fn((cb) => {
          sidechatListener = cb;
          return () => {
            sidechatListener = null;
          };
        }),
        getTrajectory,
      },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <VeloomClientProvider client={client}>{children}</VeloomClientProvider>
    );

    const { result, rerender } = renderHook(({ sid }: { sid: string | null }) => useAgentPowerTools(sid), {
      initialProps: { sid: "sess-a" as string | null },
      wrapper,
    });

    // Switch quickly to sess-b before sess-a jobs resolve
    rerender({ sid: "sess-b" });
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));
    expect(result.current.jobs[0]?.sessionId).toBe("sess-b");

    // Late sess-a resolution must NOT clobber sess-b
    await act(async () => {
      resolveJobsA([{ ...SAMPLE_JOB_DONE, sessionId: "sess-a" }]);
      await Promise.resolve();
    });
    expect(result.current.jobs[0]?.sessionId).toBe("sess-b");

    // Trajectory is lazy-fetched: still 0 calls while in chat mode
    expect(getTrajectory).not.toHaveBeenCalled();

    // Live sidechat streaming chunk accumulation
    act(() => {
      sidechatListener?.({
        type: "thread_created",
        thread: {
          ...SAMPLE_SIDECHAT,
          id: "side-live",
          parentSessionId: "sess-b",
          messages: [],
          running: false,
        },
      });
      sidechatListener?.({
        type: "message_started",
        sidechatId: "side-live",
        parentSessionId: "sess-b",
        messageId: "m-live",
      });
      sidechatListener?.({
        type: "text_delta",
        sidechatId: "side-live",
        parentSessionId: "sess-b",
        messageId: "m-live",
        text: "Hello ",
      });
      sidechatListener?.({
        type: "text_delta",
        sidechatId: "side-live",
        parentSessionId: "sess-b",
        messageId: "m-live",
        text: "Sidechat!",
      });
    });

    expect(result.current.sidechats).toHaveLength(1);
    expect(result.current.runningSidechatsCount).toBe(1);
    expect(result.current.sidechats[0]?.messages[0]?.content).toBe("Hello Sidechat!");

    act(() => {
      sidechatListener?.({
        type: "message_completed",
        sidechatId: "side-live",
        parentSessionId: "sess-b",
        stopReason: "end_turn",
        message: {
          id: "m-live",
          role: "assistant",
          content: "Hello Sidechat!",
          createdAt: Date.now(),
          status: "completed",
        },
      });
    });
    expect(result.current.runningSidechatsCount).toBe(0);

    // Switching to Trajectory triggers lazy fetch
    act(() => {
      result.current.setChatViewMode("trajectory");
    });
    await waitFor(() => expect(getTrajectory).toHaveBeenCalledWith("sess-b"));
    await waitFor(() => expect(result.current.trajectory?.sessionId).toBe("sess-b"));
  });
});
