import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  ActionCardItem,
  InterruptedSessionRecord,
  PlanReviewRequest,
  SessionStatusInfo,
  SessionTodoItem,
  SessionWorkflowSnapshot,
  TurnInboxSnapshot,
  UserQuestionRequest,
} from "@veloom/shared/Types.js";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapSessionStatusToSidebarStatus } from "../app/AppUnifiedSidebar.js";
import { useAgentWorkflow } from "../app/UseAgentWorkflow.js";
import {
  createMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { ActionCardTail } from "./ActionCardTail.js";
import { Composer } from "./Composer.js";
import { ComposerDockStrip, QueueDock, TodoDock } from "./ComposerDockStrip.js";
import {
  ComposerInteractionTakeover,
  PlanReviewComposerCard,
  QuestionComposerCard,
  RecoveryBannerCard,
  resolveComposerTakeoverKind,
} from "./ComposerInteractionTakeover.js";
import { MinimizedQuestionPill, PlanModeChip } from "./ComposerWorkflowControls.js";
import { PendingSteerBubbles } from "./PendingSteerBubbles.js";
import { PlanPreviewTab } from "./PlanPreviewTab.js";
import {
  filterTabsForSession,
  resolveActiveTabForSession,
  upsertSidechatTab,
  type RightTabItem,
} from "./RightWorkbenchTypes.js";
import { RightWorkbenchGuide } from "./RightWorkbenchGuide.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
});

const EMPTY_QUEUE: TurnInboxSnapshot = { nextStep: [], nextTurn: [] };

const SAMPLE_TODOS: SessionTodoItem[] = [
  { id: "t1", content: "Inspect IPC schema", status: "completed" },
  { id: "t2", content: "Build V3 dock components", status: "in_progress" },
  { id: "t3", content: "Run UI verification suite", status: "pending" },
];

const SAMPLE_QUESTION_OPEN: UserQuestionRequest = {
  id: "q-open-1",
  sessionId: "sess-1",
  header: "Target output format",
  question: "Which output directory should we write reports to?",
  mode: "timed",
  timedOut: true,
  createdAt: 1_700_000_000_000,
};

const SAMPLE_QUESTION_OPTIONS: UserQuestionRequest = {
  id: "q-opt-1",
  sessionId: "sess-1",
  header: "Choose deployment channels",
  question: "Select target environments",
  options: [
    { id: "o1", label: "Staging", description: "Pre-release verification" },
    { id: "o2", label: "Production", description: "Live user traffic" },
  ],
  multiSelect: true,
  allowCustom: true,
  mode: "blocking",
  createdAt: 1_700_000_000_000,
};

const SAMPLE_PLAN_REVIEW: PlanReviewRequest = {
  id: "plan-1",
  sessionId: "sess-1",
  summary: "Implement the 5-surface execution UI with zero idle chrome.",
  planMarkdown: "# Implementation Plan\n\n- Build TodoDock\n- Build PlanPreviewTab\n",
  createdAt: 1_700_000_000_000,
  status: "pending",
};

const SAMPLE_INTERRUPTED: InterruptedSessionRecord = {
  sessionId: "sess-1",
  projectId: "proj-1",
  sessionTitle: "Refactor workflow",
  turnId: "turn-9",
  startedAt: 1_700_000_000_000,
  lastStepAt: 1_700_000_005_000,
  interruptedAt: 1_700_000_010_000,
  reason: "Desktop host restarted during tool step",
  canAutoResume: true,
};

describe("Phase 2B DSH 5-Surface V3 UI", () => {
  it("renders zero chrome when dock, takeover, recovery, action cards, and plan mode are empty", () => {
    const dock = render(
      <ComposerDockStrip todos={[]} queue={EMPTY_QUEUE} onRemoveQueued={vi.fn()} onClearQueue={vi.fn()} />
    );
    expect(dock.container.firstChild).toBeNull();

    const takeover = render(
      <ComposerInteractionTakeover
        hasActivePermission={false}
        pendingQuestion={null}
        pendingPlanReview={null}
        onAnswerQuestion={vi.fn()}
        onResolvePlanReview={vi.fn()}
      />
    );
    expect(takeover.container.firstChild).toBeNull();

    const recovery = render(<RecoveryBannerCard record={null} onResume={vi.fn()} onDismiss={vi.fn()} />);
    expect(recovery.container.firstChild).toBeNull();

    const actions = render(<ActionCardTail cards={[]} onResolveCard={vi.fn()} />);
    expect(actions.container.firstChild).toBeNull();

    const planChip = render(<PlanModeChip active={false} onExit={vi.fn()} />);
    expect(planChip.container.firstChild).toBeNull();

    const minPill = render(<MinimizedQuestionPill visible={false} onReopen={vi.fn()} />);
    expect(minPill.container.firstChild).toBeNull();
  });

  it("renders TodoDock collapsed by default and expands/collapses cleanly", () => {
    render(<TodoDock todos={SAMPLE_TODOS} />);

    const toggle = screen.getByRole("button", { name: "展开任务进度" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.getByText("Build V3 dock components")).toBeTruthy();
    expect(screen.queryByText("Inspect IPC schema")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Inspect IPC schema")).toBeTruthy();
    expect(screen.getByText("Run UI verification suite")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByText("Inspect IPC schema")).toBeNull();
  });

  it("renders QueueDock exclusively for nextTurn followups with inline edit, promote, attachments, remove, and clear", () => {
    const onRemove = vi.fn();
    const onClear = vi.fn();
    const onEdit = vi.fn();
    const onPromote = vi.fn();
    const queue: TurnInboxSnapshot = {
      nextStep: [{ id: "s1", kind: "steer", text: "Prioritize tests first", createdAt: 1 }],
      nextTurn: [
        {
          id: "f1",
          kind: "followup",
          text: "Summarize final diff",
          attachments: [{ id: "a1", kind: "file", name: "README.md" }],
          createdAt: 2,
        },
      ],
      steerMode: "inject",
    };

    const { rerender } = render(
      <QueueDock
        queue={queue}
        isStreaming
        steerMode="inject"
        onEditItem={onEdit}
        onPromoteItem={onPromote}
        onRemoveItem={onRemove}
        onClearAll={onClear}
      />
    );

    // nextStep steer must NOT render inside QueueDock (it lives in chat timeline)
    expect(screen.queryByText("Prioritize tests first")).toBeNull();
    expect(screen.getByText("排队")).toBeTruthy();
    expect(screen.getByText("Summarize final diff")).toBeTruthy();
    expect(screen.getByText("1")).toBeTruthy();

    // Promote button reflects engine steer mode honestly
    fireEvent.click(screen.getByRole("button", { name: "立即插话发送" }));
    expect(onPromote).toHaveBeenCalledWith("f1");

    // Inline edit with IME guard
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息" }));
    const editInput = screen.getByRole("textbox", { name: "编辑排队消息" });
    fireEvent.change(editInput, { target: { value: "Summarize diff + perf" } });
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: false });
    expect(onEdit).toHaveBeenCalledWith("f1", "Summarize diff + perf");

    // Re-render in interrupt_restart mode -> promote button switches label honestly
    rerender(
      <QueueDock
        queue={{ ...queue, steerMode: "interrupt_restart" }}
        isStreaming
        steerMode="interrupt_restart"
        onEditItem={onEdit}
        onPromoteItem={onPromote}
        onRemoveItem={onRemove}
        onClearAll={onClear}
      />
    );
    expect(screen.getByRole("button", { name: "立即打断并发送" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "移除排队消息" }));
    expect(onRemove).toHaveBeenCalledWith("f1");

    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("renders PendingSteerBubbles in chat timeline and handles settings-driven busy composer shortcuts without toggle chrome", () => {
    const onWithdraw = vi.fn();
    const { rerender } = render(
      <PendingSteerBubbles
        items={[
          { id: "sys-1", kind: "inject", text: "<system_reminder>hidden</system_reminder>", createdAt: 1 },
          {
            id: "s1",
            kind: "steer",
            text: "Use pnpm instead of npm",
            attachments: [{ id: "att-1", kind: "file", name: "package.json" }],
            createdAt: 2,
          },
        ]}
        steerMode="inject"
        onWithdraw={onWithdraw}
      />
    );

    expect(screen.queryByText(/hidden/)).toBeNull();
    expect(screen.getByText("Use pnpm instead of npm")).toBeTruthy();
    expect(screen.getByText("package.json")).toBeTruthy();
    expect(screen.getByText("等待切入…")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "撤回插话" }));
    expect(onWithdraw).toHaveBeenCalledWith("s1");

    rerender(
      <PendingSteerBubbles
        items={[{ id: "s2", kind: "steer", text: "Stop and pivot", createdAt: 3 }]}
        steerMode="interrupt_restart"
        onWithdraw={onWithdraw}
      />
    );
    expect(screen.getByText("正在打断并发送…")).toBeTruthy();
    cleanup();

    // Queue default mode: no in-composer toggle button, shows placeholder hint, Enter queues, Shift+Enter sends immediately
    const prevVeloom = window.veloom;
    window.veloom = createMockVeloomClient() as unknown as typeof window.veloom;
    try {
      const onQueueSend = vi.fn();
      const baseComposerProps = {
        value: "",
        onChange: vi.fn(),
        attachments: [],
        onChangeAttachments: vi.fn(),
        projectRoot: "/tmp/proj",
        projectName: "proj",
        loomEnabled: false,
        availableCommands: [],
        skills: [],
        providers: [],
        providerId: "api:default" as const,
        config: null,
        selectedModelId: null,
        selectedThoughtLevel: null,
        loadingConfig: false,
        isStreaming: true,
        enterKeyMode: "enter" as const,
        onSelectProvider: vi.fn(),
        onSelectModel: vi.fn(),
        onSelectThoughtLevel: vi.fn(),
        onSend: vi.fn(),
        onQueueSend,
        onCancel: vi.fn(),
        busySubmitMode: "queue" as const,
        steerMode: "inject" as const,
      };
      const { rerender: rerenderComposer } = render(<Composer {...baseComposerProps} />);
      expect(screen.queryByRole("group", { name: "运行中发送方式" })).toBeNull();
      const textarea = screen.getByRole("textbox");
      expect(textarea.getAttribute("placeholder")).toBe(
        "输入完成后，按 Enter 进入排队发送，按 Cmd/Ctrl+Enter 立即发送"
      );

      rerenderComposer(<Composer {...baseComposerProps} value="Next task" />);
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(onQueueSend).toHaveBeenLastCalledWith("queue");
      onQueueSend.mockClear();
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", shiftKey: true });
      expect(onQueueSend).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
      expect(onQueueSend).toHaveBeenLastCalledWith("steer");

      // Steer default mode: no queue placeholder hint, Enter steers directly
      onQueueSend.mockClear();
      rerenderComposer(<Composer {...baseComposerProps} busySubmitMode="steer" value="" />);
      expect(screen.getByRole("textbox").getAttribute("placeholder")).not.toContain("进入排队发送");
      rerenderComposer(<Composer {...baseComposerProps} busySubmitMode="steer" value="Adjust now" />);
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(onQueueSend).toHaveBeenLastCalledWith("steer");
    } finally {
      window.veloom = prevVeloom;
    }
  });

  it("supports open-ended QuestionComposerCard with timed-out badge, IME guard, and minimize/reopen", () => {
    const onAnswer = vi.fn();
    const onMinimize = vi.fn();

    render(
      <QuestionComposerCard request={SAMPLE_QUESTION_OPEN} onAnswer={onAnswer} onMinimize={onMinimize} />
    );

    expect(screen.getByText("等待已超时 · 提交后将作为引导消息发送")).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起问题以自由输入" }).textContent).toContain("收起");
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "./reports" } });

    // IME composing Enter & Escape must be ignored
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(textarea, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(onMinimize).not.toHaveBeenCalled();

    // Non-composing Enter submits cleanly
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false });
    expect(onAnswer).toHaveBeenCalledWith({
      requestId: "q-open-1",
      customText: "./reports",
    });

    // Non-composing Escape triggers minimize
    fireEvent.keyDown(textarea, { key: "Escape", isComposing: false });
    expect(onMinimize).toHaveBeenCalledTimes(1);

    // Minimized pill reopens cleanly
    const onReopen = vi.fn();
    render(<MinimizedQuestionPill visible onReopen={onReopen} />);
    fireEvent.click(screen.getByRole("button", { name: "重新打开待回答的问题" }));
    expect(onReopen).toHaveBeenCalledTimes(1);
  });

  it("supports multi-select QuestionComposerCard with custom Other input and skip", async () => {
    const onAnswer = vi.fn();
    render(<QuestionComposerCard request={SAMPLE_QUESTION_OPTIONS} onAnswer={onAnswer} />);

    fireEvent.click(screen.getByRole("checkbox", { name: /Staging/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Production/ }));
    fireEvent.change(screen.getByLabelText("自定义回答"), { target: { value: "Also canary" } });
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));

    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith({
        requestId: "q-opt-1",
        selectedOptions: ["Staging", "Production"],
        customText: "Also canary",
      })
    );

    const skipButton = screen.getByRole("button", { name: "跳过" }) as HTMLButtonElement;
    await waitFor(() => expect(skipButton.disabled).toBe(false));

    onAnswer.mockClear();
    fireEvent.click(skipButton);
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith({
        requestId: "q-opt-1",
        skipped: true,
      })
    );
  });

  it("enforces single-slot precedence Permission > Question > PlanReview without stacking", () => {
    // Permission suppresses both Question and PlanReview
    expect(
      resolveComposerTakeoverKind({
        hasActivePermission: true,
        pendingQuestion: SAMPLE_QUESTION_OPEN,
        pendingPlanReview: SAMPLE_PLAN_REVIEW,
      })
    ).toBe("none");

    const blocked = render(
      <ComposerInteractionTakeover
        hasActivePermission
        pendingQuestion={SAMPLE_QUESTION_OPEN}
        pendingPlanReview={SAMPLE_PLAN_REVIEW}
        onAnswerQuestion={vi.fn()}
        onResolvePlanReview={vi.fn()}
      />
    );
    expect(blocked.container.firstChild).toBeNull();
    cleanup();

    // Pending Question takes precedence over PlanReview (never renders both)
    render(
      <ComposerInteractionTakeover
        hasActivePermission={false}
        pendingQuestion={SAMPLE_QUESTION_OPEN}
        pendingPlanReview={SAMPLE_PLAN_REVIEW}
        onAnswerQuestion={vi.fn()}
        onResolvePlanReview={vi.fn()}
      />
    );
    expect(screen.getByRole("region", { name: "待回答的问题" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "执行方案审阅" })).toBeNull();
    cleanup();

    // Minimized Question yields to composer without letting PlanReview stack
    expect(
      resolveComposerTakeoverKind({
        hasActivePermission: false,
        pendingQuestion: SAMPLE_QUESTION_OPEN,
        questionMinimized: true,
        pendingPlanReview: SAMPLE_PLAN_REVIEW,
      })
    ).toBe("none");
  });

  it("handles PlanReviewComposerCard approve, revise feedback, dismiss, and preview", async () => {
    const onResolve = vi.fn();
    const onPreview = vi.fn();

    const { rerender } = render(
      <PlanReviewComposerCard review={SAMPLE_PLAN_REVIEW} onResolve={onResolve} onPreviewPlan={onPreview} />
    );

    expect(screen.getByText(SAMPLE_PLAN_REVIEW.summary!)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "预览完整方案" }));
    expect(onPreview).toHaveBeenCalledWith(SAMPLE_PLAN_REVIEW);

    // Hide Preview button when plan preview tab is already active in Right Workbench
    rerender(
      <PlanReviewComposerCard
        review={SAMPLE_PLAN_REVIEW}
        onResolve={onResolve}
        onPreviewPlan={onPreview}
        planPreviewActive
      />
    );
    expect(screen.queryByRole("button", { name: "预览完整方案" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "修改意见" }));
    const feedbackInput = screen.getByPlaceholderText("描述希望调整的步骤、约束或方案细节…");
    fireEvent.change(feedbackInput, { target: { value: "Keep scope under 3 files" } });
    fireEvent.click(screen.getByRole("button", { name: "提交修改意见" }));
    await waitFor(() =>
      expect(onResolve).toHaveBeenCalledWith({
        reviewId: "plan-1",
        action: "revise",
        feedback: "Keep scope under 3 files",
      })
    );

    const approveBtn = screen.getByRole("button", { name: "批准并开始执行" }) as HTMLButtonElement;
    await waitFor(() => expect(approveBtn.disabled).toBe(false));

    onResolve.mockClear();
    fireEvent.click(approveBtn);
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith({ reviewId: "plan-1", action: "approve" }));

    const dismissBtn = screen.getByRole("button", { name: "暂不执行" }) as HTMLButtonElement;
    await waitFor(() => expect(dismissBtn.disabled).toBe(false));

    onResolve.mockClear();
    fireEvent.click(dismissBtn);
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith({ reviewId: "plan-1", action: "dismiss" }));
  });

  it("renders RecoveryBannerCard and dispatches resume and dismiss", async () => {
    const onResume = vi.fn();
    const onDismiss = vi.fn();

    render(<RecoveryBannerCard record={SAMPLE_INTERRUPTED} onResume={onResume} onDismiss={onDismiss} />);

    expect(screen.getByText("上次执行意外中断")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续任务" }));
    await waitFor(() => expect(onResume).toHaveBeenCalledWith("sess-1"));

    const dismissBtn = screen.getByRole("button", { name: "忽略" }) as HTMLButtonElement;
    await waitFor(() => expect(dismissBtn.disabled).toBe(false));

    fireEvent.click(dismissBtn);
    await waitFor(() => expect(onDismiss).toHaveBeenCalledWith("sess-1"));
  });

  it("dispatches open_file, send_prompt, open_settings, and dismiss from ActionCardTail", async () => {
    const onOpenFile = vi.fn();
    const onSendPrompt = vi.fn();
    const onOpenSettings = vi.fn();
    const onResolveCard = vi.fn();

    const cards: ActionCardItem[] = [
      {
        id: "card-1",
        sessionId: "sess-1",
        kind: "custom",
        title: "Next steps ready",
        summary: "Review generated report or run follow-up",
        status: "pending",
        createdAt: 1,
        actions: [
          {
            id: "a-file",
            label: "Open Report",
            primary: true,
            kind: "open_file",
            payload: { path: "docs/report.md", line: "12" },
          },
          {
            id: "a-prompt",
            label: "Run Checks",
            kind: "send_prompt",
            payload: { prompt: "Run all tests now" },
          },
          {
            id: "a-settings",
            label: "Open Settings",
            kind: "open_settings",
            payload: { section: "chat" },
          },
          {
            id: "a-dismiss",
            label: "Not Now",
            kind: "dismiss",
          },
        ],
      },
      {
        id: "card-hidden",
        sessionId: "sess-1",
        kind: "custom",
        title: "Already dismissed",
        status: "dismissed",
        createdAt: 2,
        actions: [],
      },
    ];

    render(
      <ActionCardTail
        cards={cards}
        projectRoot="/workspace/app"
        onOpenFile={onOpenFile}
        onSendPrompt={onSendPrompt}
        onOpenSettings={onOpenSettings}
        onResolveCard={onResolveCard}
      />
    );

    expect(screen.queryByText("Already dismissed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open Report" }));
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("/workspace/app/docs/report.md", 12));
    expect(onResolveCard).toHaveBeenCalledWith("card-1", { status: "applied", actionId: "a-file" });

    fireEvent.click(screen.getByRole("button", { name: "Run Checks" }));
    await waitFor(() => expect(onSendPrompt).toHaveBeenCalledWith("Run all tests now"));

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalledWith("chat"));

    expect(screen.queryByRole("button", { name: "Not Now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭此操作卡片" }));
    await waitFor(() =>
      expect(onResolveCard).toHaveBeenCalledWith("card-1", { status: "dismissed", actionId: "a-dismiss" })
    );
  });

  it("renders PlanPreviewTab Markdown with single status badge (no duplicate CTA/close), plus workflow chips", async () => {
    render(
      <PlanPreviewTab
        reviewId="plan-1"
        sessionId="sess-1"
        title="Migration Plan"
        summary="Migrate workflow surfaces"
        planMarkdown={"# Migration Plan\n\n- Step 1: Ship V3 components"}
        status="pending"
        active
      />
    );

    expect(screen.getByText("Step 1: Ship V3 components")).toBeTruthy();
    expect(screen.getByText("待审阅")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "批准并开始执行" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭方案预览标签" })).toBeNull();
    expect(screen.queryByText("Migrate workflow surfaces")).toBeNull();

    const onExitPlan = vi.fn();
    render(<PlanModeChip active onExit={onExitPlan} />);
    fireEvent.click(screen.getByRole("button", { name: "退出规划模式" }));
    expect(onExitPlan).toHaveBeenCalledTimes(1);
  });

  it("scopes plan_preview/sidechat/subagent workbench tabs by sessionId without mutating pending plan state", () => {
    const tabs: RightTabItem[] = [
      { id: "files", kind: "files", title: "Files" },
      {
        id: "plan_preview:plan-a",
        kind: "plan_preview",
        reviewId: "plan-a",
        sessionId: "sess-a",
        title: "Plan A",
        planMarkdown: "# A",
        status: "pending",
      },
      { id: "sidechat:side-a", kind: "sidechat", sidechatId: "side-a", sessionId: "sess-a", title: "Side A" },
      { id: "subagent:sub-b", kind: "subagent", subagentId: "sub-b", sessionId: "sess-b", title: "Sub B" },
    ];

    const visibleA = filterTabsForSession(tabs, "sess-a");
    expect(visibleA.map((t) => t.id)).toEqual(["files", "plan_preview:plan-a", "sidechat:side-a"]);

    const visibleB = filterTabsForSession(tabs, "sess-b");
    expect(visibleB.map((t) => t.id)).toEqual(["files", "subagent:sub-b"]);

    const remembered = new Map<string, string>();
    const stayA = resolveActiveTabForSession(tabs, "sess-a", "plan_preview:plan-a", remembered, false);
    expect(stayA.nextActiveId).toBe("plan_preview:plan-a");

    const switchB = resolveActiveTabForSession(tabs, "sess-b", "plan_preview:plan-a", remembered, true);
    expect(switchB.nextActiveId).toBe("files");

    // Switching back A -> B -> A restores Session A's remembered plan_preview tab
    const backA = resolveActiveTabForSession(tabs, "sess-a", "files", remembered, true);
    expect(backA.nextActiveId).toBe("plan_preview:plan-a");

    // Staying inside Session A and manually selecting shared tab updates remembered tab to "files"
    const manualFilesA = resolveActiveTabForSession(tabs, "sess-a", "files", remembered, false);
    expect(manualFilesA.nextActiveId).toBe("files");
    expect(tabs[1]?.kind === "plan_preview" && tabs[1].status).toBe("pending");
  });

  it("guards stale session responses and marks unread_done sessions seen in useAgentWorkflow", async () => {
    let resolveSessionA!: (snap: SessionWorkflowSnapshot) => void;
    const sessionAPromise = new Promise<SessionWorkflowSnapshot>((resolve) => {
      resolveSessionA = resolve;
    });
    const markSessionSeen = vi.fn(async (sessionId: string) => ({
      ok: true,
      status: { sessionId, tone: "idle" as const, kind: "idle" as const, updatedAt: 200 },
    }));

    const snapshotB: SessionWorkflowSnapshot = {
      sessionId: "sess-b",
      planMode: true,
      todos: SAMPLE_TODOS,
      pendingQuestion: null,
      pendingPlanReview: null,
      actionCards: [],
      presentedFiles: [],
      status: { sessionId: "sess-b", tone: "done", kind: "unread_done", updatedAt: 100 },
    };

    const client = createMockVeloomClient({
      agent: {
        getWorkflowState: vi.fn((sid: string) =>
          sid === "sess-a" ? sessionAPromise : Promise.resolve(snapshotB)
        ),
        markSessionSeen,
      },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <VeloomClientProvider client={client}>{children}</VeloomClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ sid }: { sid: string | null }) => useAgentWorkflow(sid, { isViewingChat: true }),
      { initialProps: { sid: "sess-a" as string | null }, wrapper }
    );

    // Switch immediately to sess-b before sess-a resolves
    rerender({ sid: "sess-b" });

    await waitFor(() => expect(result.current.workflow?.sessionId).toBe("sess-b"));
    expect(result.current.workflow?.planMode).toBe(true);
    await waitFor(() => expect(markSessionSeen).toHaveBeenCalledWith("sess-b"));

    // Late resolution from sess-a must NOT overwrite sess-b
    await act(async () => {
      resolveSessionA({
        sessionId: "sess-a",
        planMode: false,
        todos: [],
        pendingQuestion: null,
        pendingPlanReview: null,
        actionCards: [],
        presentedFiles: [],
        status: { sessionId: "sess-a", tone: "idle", kind: "idle", updatedAt: 50 },
      });
      await Promise.resolve();
    });
    expect(result.current.workflow?.sessionId).toBe("sess-b");
  });

  it("maps F06 sidebar session statuses and updates DSH Settings rows", () => {
    const approval: SessionStatusInfo = {
      sessionId: "s1",
      tone: "warning",
      kind: "approval",
      updatedAt: 1,
    };
    const running: SessionStatusInfo = {
      sessionId: "s2",
      tone: "ongoing",
      kind: "running",
      updatedAt: 1,
    };
    const err: SessionStatusInfo = { sessionId: "s3", tone: "error", kind: "error", updatedAt: 1 };
    const unread: SessionStatusInfo = {
      sessionId: "s4",
      tone: "done",
      kind: "unread_done",
      updatedAt: 1,
    };
    const idle: SessionStatusInfo = { sessionId: "s5", tone: "idle", kind: "idle", updatedAt: 1 };

    expect(mapSessionStatusToSidebarStatus(approval)?.tone).toBe("warning");
    expect(mapSessionStatusToSidebarStatus(running)?.tone).toBe("ongoing");
    expect(mapSessionStatusToSidebarStatus(err)?.tone).toBe("error");
    expect(mapSessionStatusToSidebarStatus(unread)?.tone).toBe("done");
    expect(mapSessionStatusToSidebarStatus(unread, undefined, { suppressUnreadDone: true })).toBeNull();
    expect(mapSessionStatusToSidebarStatus(idle)).toBeNull();

    const onUpdatePreferences = vi.fn(async () => {});
    render(
      <SettingsChatAgentSection
        preferences={{
          ...MOCK_DEFAULT_PREFERENCES,
          agentRuntime: { busyEnterBehavior: "steer", maxParallelToolCalls: 6 },
        }}
        providers={[]}
        onUpdatePreferences={onUpdatePreferences}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: "排队" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      agentRuntime: { busyEnterBehavior: "queue" },
    });

    fireEvent.click(screen.getAllByRole("tab", { name: "4 个" })[0]!);
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      agentRuntime: { maxParallelToolCalls: 4 },
    });
  });

  it("renders 4 quick-open tiles in RightWorkbenchGuide including Sidechat and replaces target guide tab cleanly", () => {
    const onOpenFiles = vi.fn();
    const onOpenSidechat = vi.fn();
    const onOpenChanges = vi.fn();
    const onOpenTerminal = vi.fn();

    render(
      <RightWorkbenchGuide
        tabId="guide:2"
        active
        projectRoot="/tmp/proj"
        pendingDraftsCount={0}
        runningSidechatsCount={1}
        onOpenFile={() => {}}
        onOpenFiles={onOpenFiles}
        onOpenSidechat={onOpenSidechat}
        onOpenBrowser={() => {}}
        onOpenChanges={onOpenChanges}
        onOpenTerminal={onOpenTerminal}
      />
    );

    const tiles = document.querySelectorAll(".rp-guide-tile");
    expect(tiles).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: /侧边聊天/ }));
    expect(onOpenSidechat).toHaveBeenCalledWith("guide:2");

    // Replacing a specific guide tab alongside other open tabs
    const prev: RightTabItem[] = [
      { id: "files", kind: "files", title: "本地文件" },
      { id: "guide:2", kind: "guide", title: "新标签页" },
    ];
    const replaced = upsertSidechatTab(
      prev,
      { sidechatId: "side-9", sessionId: "sess-1", title: "旁白追问", replaceGuideId: "guide:2", seq: 1 },
      "sess-1"
    );
    expect(replaced.activeTabId).toBe("sidechat:side-9");
    expect(replaced.tabs.map((item) => item.id)).toEqual(["files", "sidechat:side-9"]);
  });
});
