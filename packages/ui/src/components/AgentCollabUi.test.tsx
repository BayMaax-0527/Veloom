import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  AgentTeamBoardState,
  SessionGoalState,
  SessionReferenceCandidate,
  SubagentSummary,
} from "@veloom/shared/Types.js";
import type React from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentCollab } from "../app/UseAgentCollab.js";
import { useAgentPowerTools, useAgentPowerToolsHeaderState } from "../app/UseAgentPowerTools.js";
import {
  createMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { Composer } from "./Composer.js";
import {
  buildSlashOptions,
  formatSessionReferenceText,
  formatSessionReferenceToken,
  parseControlSlashCommand,
  parseSessionReferenceSegments,
} from "./ComposerHelpers.js";
import { GoalBar } from "./GoalBar.js";
import { extractDeliverables } from "./MessageTimelineItems.js";
import { SessionActivityToggle } from "./SessionActivityPanel.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";
import { SubagentActivitySection } from "./SubagentActivitySection.js";
import { SubagentTab } from "./SubagentTab.js";

afterEach(() => {
  cleanup();
  setActiveLocale("zh-CN");
});

const SAMPLE_SUBAGENT_RUNNING: SubagentSummary = {
  id: "sub-1",
  name: "schema-auditor",
  parentSessionId: "sess-1",
  providerKind: "spawn",
  role: "Schema Reviewer",
  modelId: "deepseek-chat",
  status: "running",
  depth: 1,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_005_000,
  lastMessagePreview: "Checking foreign key indexes on sessions table…",
  transcript: [
    {
      id: "m-1",
      role: "user",
      text: "Audit the SQLite migration indexes.",
      createdAt: 1_700_000_001_000,
    },
    {
      id: "m-2",
      role: "system",
      text: "Loaded workspace context (read-only).",
      createdAt: 1_700_000_002_000,
    },
    {
      id: "m-3",
      role: "assistant",
      text: "Checked **3 migration files** and found zero missing indexes.",
      createdAt: 1_700_000_004_000,
    },
  ],
};

const SAMPLE_SUBAGENT_DONE: SubagentSummary = {
  id: "sub-2",
  name: "fork-researcher",
  parentSessionId: "sess-1",
  providerKind: "fork",
  role: "Codebase Analyst",
  status: "completed",
  depth: 2,
  createdAt: 1_700_000_010_000,
  updatedAt: 1_700_000_015_000,
  lastMessagePreview: "Summarized all IPC handler call sites.",
  transcript: [
    {
      id: "m-4",
      role: "assistant",
      text: "All IPC channels are registered through `SecureIpc`.",
      createdAt: 1_700_000_014_000,
    },
  ],
};

const SAMPLE_TEAM_BOARD: AgentTeamBoardState = {
  sessionId: "sess-1",
  enabled: true,
  tasks: [
    {
      id: "task-1",
      title: "Design token audit",
      description: "Verify WCAG contrast ratios across light and dark themes.",
      status: "completed",
      owner: "ui-specialist",
      blockedBy: [],
      writeScopes: ["packages/ui/src/styles/"],
      revision: 2,
      updatedAt: 1_700_000_020_000,
    },
    {
      id: "task-2",
      title: "Wire GoalBar into ComposerDockStrip",
      description: "Mount sleek 1-line docked goal bar with restart disarmed safety.",
      status: "blocked",
      owner: "frontend-lead",
      blockedBy: ["task-1"],
      writeScopes: ["packages/ui/src/components/GoalBar.tsx"],
      revision: 1,
      updatedAt: 1_700_000_025_000,
    },
  ],
};

const SAMPLE_GOAL_ACTIVE: SessionGoalState = {
  id: "goal-1",
  sessionId: "sess-1",
  objective: "Ship Phase 4B UI with 100% green checks",
  status: "active",
  activation: "armed",
  revision: 3,
  roundCount: 2,
  maxRounds: 10,
  consecutiveBlockedChecks: 0,
  lastProgressSummary: "Implemented UseAgentCollab and SubagentTab.",
  updatedAt: 1_700_000_030_000,
};

function ComposerTestHarness({
  initialValue = "",
  teamMode = false,
  onToggleTeamMode,
  onValueCapture,
}: {
  initialValue?: string;
  teamMode?: boolean;
  onToggleTeamMode?: () => void;
  onValueCapture?: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <Composer
      value={value}
      onChange={(next) => {
        setValue(next);
        onValueCapture?.(next);
      }}
      attachments={[]}
      onChangeAttachments={vi.fn()}
      projectRoot={null}
      projectName={null}
      loomEnabled={false}
      availableCommands={[]}
      skills={[]}
      activeSessionId="sess-current"
      providers={[]}
      providerId="api:default"
      config={null}
      selectedModelId={null}
      selectedThoughtLevel={null}
      loadingConfig={false}
      isStreaming={false}
      onSelectProvider={vi.fn()}
      onSelectModel={vi.fn()}
      onSelectThoughtLevel={vi.fn()}
      onSend={vi.fn()}
      onCancel={vi.fn()}
      teamMode={teamMode}
      onToggleTeamMode={onToggleTeamMode}
    />
  );
}

describe("Phase 4B DSH Multi-Agent, @ Session Reference & Continuous Goal UI", () => {
  it("renders SubagentActivitySection with provider badges, two-step stop confirm, click-to-open, and Team DAG board", async () => {
    // Zero idle chrome: returns null when empty and team board disabled
    const idle = render(
      <SubagentActivitySection
        subagents={[]}
        teamBoard={{ sessionId: "sess-1", enabled: false, tasks: [] }}
        onOpenSubagent={vi.fn()}
        onInterruptSubagent={vi.fn()}
      />
    );
    expect(idle.container.firstChild).toBeNull();
    cleanup();

    const onOpenSubagent = vi.fn();
    const onInterruptSubagent = vi.fn(async () => ({ ok: true }));

    render(
      <SubagentActivitySection
        subagents={[SAMPLE_SUBAGENT_RUNNING, SAMPLE_SUBAGENT_DONE]}
        teamBoard={SAMPLE_TEAM_BOARD}
        onOpenSubagent={onOpenSubagent}
        onInterruptSubagent={onInterruptSubagent}
      />
    );

    // Subagents rendered with localized provider badges, roles, and previews
    expect(screen.getByText("schema-auditor")).toBeTruthy();
    expect(screen.getByText("独立")).toBeTruthy();
    expect(screen.getByText("Schema Reviewer")).toBeTruthy();
    expect(screen.getByText("fork-researcher")).toBeTruthy();
    expect(screen.getByText("分叉")).toBeTruthy();
    expect(screen.getByText("深度 2")).toBeTruthy();

    // Click-to-open subagent in Right Workbench
    fireEvent.click(screen.getByRole("button", { name: "在右侧工作台打开子代理 schema-auditor" }));
    expect(onOpenSubagent).toHaveBeenCalledWith("sub-1");

    // Two-step inline Stop confirmation: step 1 does NOT interrupt yet
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onInterruptSubagent).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "确认停止" })).toBeTruthy();

    // Cancel aborts cleanly
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onInterruptSubagent).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "确认停止" })).toBeNull();

    // Step 1 -> Step 2 Confirm interrupts subagent
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    fireEvent.click(screen.getByRole("button", { name: "确认停止" }));
    await waitFor(() => expect(onInterruptSubagent).toHaveBeenCalledWith("sub-1"));

    // Agent Team DAG task board displays title, status pill, owner, blockedBy, writeScopes
    expect(screen.getByText("Agent 团队任务板")).toBeTruthy();
    expect(screen.getByText("Wire GoalBar into ComposerDockStrip")).toBeTruthy();
    expect(screen.getByText("阻塞")).toBeTruthy();
    expect(screen.getByText("负责人：frontend-lead")).toBeTruthy();
    expect(screen.getByText("依赖 Design token audit")).toBeTruthy();
    expect(screen.getByText("packages/ui/src/components/GoalBar.tsx")).toBeTruthy();
  });

  it("renders SubagentTab lineage breadcrumb, Markdown transcript, Stop button, and IME-safe cold-resume send", async () => {
    const onInterrupt = vi.fn(async () => ({ ok: true }));
    const onSendMessage = vi.fn(async () => ({ ok: true }));
    const onCloseTab = vi.fn();

    const { rerender } = render(
      <SubagentTab
        subagent={SAMPLE_SUBAGENT_RUNNING}
        parentSessionTitle="Release Planning"
        active
        onInterrupt={onInterrupt}
        onSendMessage={onSendMessage}
        onCloseTab={onCloseTab}
      />
    );

    // Lineage breadcrumb: Parent Session > Name · Role (depth === 1 hidden, tooltip keeps full lineage), zero duplicate close button
    const lineageNav = screen.getByRole("navigation", { name: "子代理谱系路径" });
    expect(lineageNav.textContent).toContain("Release Planning");
    expect(lineageNav.textContent).toContain("schema-auditor");
    expect(lineageNav.textContent).toContain("Schema Reviewer");
    expect(lineageNav.textContent).not.toContain("深度 1");
    expect(lineageNav.getAttribute("title")).toBe("Release Planning · schema-auditor · Schema Reviewer");
    expect(screen.queryByRole("button", { name: "关闭子代理标签" })).toBeNull();

    // Full transcript (user bubble, system notice, Markdown assistant reply)
    expect(screen.getByText("Audit the SQLite migration indexes.")).toBeTruthy();
    expect(screen.getByText("Loaded workspace context (read-only).")).toBeTruthy();
    expect(screen.getByText("3 migration files")).toBeTruthy();

    // Stop button visible while running
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(onInterrupt).toHaveBeenCalledWith("sub-1"));

    // Switch to completed subagent (depth === 2): Stop button hidden, depth badge rendered, cold-resume direct message works with IME guard
    rerender(
      <SubagentTab
        subagent={SAMPLE_SUBAGENT_DONE}
        parentSessionTitle="Release Planning"
        active
        onInterrupt={onInterrupt}
        onSendMessage={onSendMessage}
        onCloseTab={onCloseTab}
      />
    );

    const doneLineageNav = screen.getByRole("navigation", { name: "子代理谱系路径" });
    expect(doneLineageNav.textContent).toContain("深度 2");
    expect(doneLineageNav.getAttribute("title")).toBe(
      "Release Planning · fork-researcher · Codebase Analyst · 深度 2"
    );

    expect(screen.queryByRole("button", { name: "停止" })).toBeNull();
    const input = screen.getByRole("textbox", { name: "向子代理发送消息" });
    fireEvent.change(input, { target: { value: "Also inspect Preload.ts channels." } });

    // IME composition Enter must NOT send
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(onSendMessage).not.toHaveBeenCalled();

    // Non-composing Enter sends cold-resume message
    fireEvent.keyDown(input, { key: "Enter", isComposing: false });
    await waitFor(() =>
      expect(onSendMessage).toHaveBeenCalledWith("sub-2", "Also inspect Preload.ts channels.")
    );
  });

  it("supports @ session reference picker inserting sanitized @[title](veloom-session:id), /goal hint, and Agent Team menu toggle", async () => {
    // 1. Token sanitizer + parser + formatter
    const token = formatSessionReferenceToken("Fix [Auth]\nBug (v2)", "sess-42");
    expect(token).toBe("@[Fix Auth Bug v2](veloom-session:sess-42)");
    expect(parseSessionReferenceSegments(`See ${token} now`)).toEqual([
      { type: "text", text: "See " },
      { type: "session_ref", title: "Fix Auth Bug v2", sessionId: "sess-42", raw: token },
      { type: "text", text: " now" },
    ]);
    expect(formatSessionReferenceText(`See ${token} now`)).toBe("See @Fix Auth Bug v2 now");

    // 2. /plan and /goal slash command completions & control slash parser
    const goalSlash = buildSlashOptions("goa", [], []);
    expect(goalSlash.some((item) => item.name === "goal" && item.category === "command")).toBe(true);
    const planSlash = buildSlashOptions("pla", [], []);
    expect(planSlash.some((item) => item.name === "plan" && item.category === "command")).toBe(true);
    expect(parseControlSlashCommand("/plan")).toEqual({ kind: "plan_set", enabled: true });
    expect(parseControlSlashCommand("/plan off")).toEqual({ kind: "plan_set", enabled: false });
    expect(parseControlSlashCommand("/plan refactor auth")).toBeNull();
    expect(parseControlSlashCommand("/goal")).toEqual({ kind: "goal_status" });
    expect(parseControlSlashCommand("/goal pause")).toEqual({ kind: "goal_pause" });
    expect(parseControlSlashCommand("/goal resume")).toEqual({ kind: "goal_resume" });
    expect(parseControlSlashCommand("/goal clear")).toEqual({ kind: "goal_clear" });
    expect(parseControlSlashCommand("/goal Ship release")).toEqual({
      kind: "goal_create",
      objective: "Ship release",
    });

    // Windows drive-letter workspace path compatibility in extractDeliverables
    const winDeliverables = extractDeliverables(
      [
        {
          id: "t-win",
          type: "tool",
          tool: {
            toolCallId: "tc-win",
            name: "veloom_write_file",
            title: "Write report",
            kind: "edit",
            status: "completed",
            locations: [{ path: "C:\\Users\\dev\\repo\\docs\\Summary.md" }],
          },
        },
      ],
      "c:\\Users\\dev\\repo"
    );
    expect(winDeliverables).toHaveLength(1);
    expect(winDeliverables[0]?.name).toBe("Summary.md");

    // 3. Composer @ menu fetches session candidates and inserts @[sanitizedTitle](veloom-session:id)
    const candidates: SessionReferenceCandidate[] = [
      {
        sessionId: "sess-arch-7",
        projectId: "proj-1",
        projectName: "Veloom Core",
        title: "Architecture [Phase 4] Plan",
        providerId: "api:default",
        updatedAt: "2026-12-24T10:00:00.000Z",
        messageCount: 14,
      },
    ];
    const listSessionCandidates = vi.fn(async () => candidates);
    const onToggleTeamMode = vi.fn();
    let latestValue = "";
    const client = createMockVeloomClient({
      agent: { listSessionCandidates },
    });

    render(
      <VeloomClientProvider client={client}>
        <ComposerTestHarness
          teamMode={false}
          onToggleTeamMode={onToggleTeamMode}
          onValueCapture={(v) => {
            latestValue = v;
          }}
        />
      </VeloomClientProvider>
    );

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "Compare with @arch", selectionStart: 18 },
    });

    await waitFor(() => expect(listSessionCandidates).toHaveBeenCalledWith("arch", "sess-current"));
    await waitFor(() => expect(screen.getByText("引用对话")).toBeTruthy());

    const option = await screen.findByRole("option", { name: /Architecture \[Phase 4\] Plan/ });
    fireEvent.mouseDown(option);

    await waitFor(() =>
      expect(latestValue).toBe("Compare with @[Architecture Phase 4 Plan](veloom-session:sess-arch-7) ")
    );

    // 4. Composer + menu contains clean Agent Team toggle
    const addBtn = screen.getByRole("button", { name: "添加上下文或调用技能" });
    fireEvent.click(addBtn);
    const teamToggle = screen.getByRole("menuitemcheckbox", { name: "Agent 团队模式" });
    expect(teamToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(teamToggle);
    expect(onToggleTeamMode).toHaveBeenCalledTimes(1);
  });

  it("renders GoalBar strictly null when absent, shows disarmed safety banner, inline IME-safe editor, and pause/resume/clear", async () => {
    const onUpdate = vi.fn(async () => ({ ok: true }));
    const onPause = vi.fn(async () => ({ ok: true }));
    const onResume = vi.fn(async () => ({ ok: true }));
    const onClear = vi.fn(async () => ({ ok: true, cleared: true }));

    // Strictly returns null when goal === null (zero idle chrome)
    const emptyRender = render(
      <GoalBar goal={null} onUpdate={onUpdate} onPause={onPause} onResume={onResume} onClear={onClear} />
    );
    expect(emptyRender.container.firstChild).toBeNull();
    cleanup();

    // Active armed goal: round badge R2/10, Pause button, inline edit with expectedRevision
    const { rerender } = render(
      <GoalBar
        goal={SAMPLE_GOAL_ACTIVE}
        onUpdate={onUpdate}
        onPause={onPause}
        onResume={onResume}
        onClear={onClear}
      />
    );

    expect(screen.getByText("R2/10")).toBeTruthy();
    expect(screen.getByText(SAMPLE_GOAL_ACTIVE.objective)).toBeTruthy();

    // Inline objective editor + IME guard + expectedRevision CAS patch
    fireEvent.click(screen.getByRole("button", { name: "编辑目标内容" }));
    const editInput = screen.getByRole("textbox", { name: "目标内容输入框" });
    fireEvent.change(editInput, { target: { value: "Ship Phase 4B UI and verify visual rules" } });

    // IME composing Enter does not save
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(onUpdate).not.toHaveBeenCalled();

    // Normal Enter saves with expectedRevision
    fireEvent.keyDown(editInput, { key: "Enter", isComposing: false });
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith("sess-1", {
        expectedRevision: 3,
        objective: "Ship Phase 4B UI and verify visual rules",
      })
    );

    // Pause and Clear actions
    fireEvent.click(screen.getByRole("button", { name: "暂停持续目标" }));
    await waitFor(() => expect(onPause).toHaveBeenCalledWith("sess-1"));

    fireEvent.click(screen.getByRole("button", { name: "清除持续目标" }));
    await waitFor(() => expect(onClear).toHaveBeenCalledWith("sess-1"));

    // Disarmed after restart: shows disarmed safety badge + compact Resume button
    const disarmedGoal: SessionGoalState = {
      ...SAMPLE_GOAL_ACTIVE,
      activation: "disarmed",
    };
    rerender(
      <GoalBar
        goal={disarmedGoal}
        onUpdate={onUpdate}
        onPause={onPause}
        onResume={onResume}
        onClear={onClear}
      />
    );

    expect(screen.getByText("待确认恢复")).toBeTruthy();
    const resumeBtn = screen.getByRole("button", { name: "继续推进持续目标" });
    expect(resumeBtn.textContent).toContain("继续推进");
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(onResume).toHaveBeenCalledWith("sess-1"));

    // English locale parity check
    setActiveLocale("en-US");
    rerender(
      <GoalBar
        goal={disarmedGoal}
        onUpdate={onUpdate}
        onPause={onPause}
        onResume={onResume}
        onClear={onClear}
      />
    );
    expect(screen.getByText("Disarmed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume continuous goal" }).textContent).toContain("Resume");
  });

  it("renders Settings subagentMaxConcurrent segmented row (2/4/6/8) and persists updates", async () => {
    const onUpdatePreferences = vi.fn(async () => undefined);

    render(
      <SettingsChatAgentSection
        preferences={{
          ...MOCK_DEFAULT_PREFERENCES,
          agentRuntime: {
            busyEnterBehavior: "steer",
            maxParallelToolCalls: 6,
            subagentMaxConcurrent: 4,
          },
        }}
        providers={[]}
        onUpdatePreferences={onUpdatePreferences}
      />
    );

    const group = screen.getByRole("tablist", { name: "子代理最大并发数" });
    const tabs = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((el) => el.textContent?.trim())).toEqual(["2 个", "4 个", "6 个", "8 个"]);
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(tabs[2]!);
    await waitFor(() =>
      expect(onUpdatePreferences).toHaveBeenCalledWith({
        agentRuntime: { subagentMaxConcurrent: 6 },
      })
    );
  });

  it("guards stale session fetches in useAgentCollab and feeds runningSubagents into Session Island bridge", async () => {
    let subagentListener:
      | ((payload: { parentSessionId: string; subagents: SubagentSummary[] }) => void)
      | null = null;
    let resolveSessASubagents!: (items: SubagentSummary[]) => void;
    const sessAPromise = new Promise<SubagentSummary[]>((resolve) => {
      resolveSessASubagents = resolve;
    });

    const client = createMockVeloomClient({
      agent: {
        listSubagents: vi.fn((sid: string) =>
          sid === "sess-a"
            ? sessAPromise
            : Promise.resolve([{ ...SAMPLE_SUBAGENT_RUNNING, parentSessionId: "sess-b" }])
        ),
        getTeamBoard: vi.fn(async (sid: string) => ({ sessionId: sid, enabled: false, tasks: [] })),
        getGoal: vi.fn(async () => null),
        onSubagentsUpdated: vi.fn((cb) => {
          subagentListener = cb;
          return () => {
            subagentListener = null;
          };
        }),
      },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <VeloomClientProvider client={client}>{children}</VeloomClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ sid }: { sid: string | null }) => {
        const collab = useAgentCollab(sid);
        useAgentPowerTools(sid, {
          runningSubagentsCount: collab.runningSubagentsCount,
          totalSubagentsCount: collab.subagents.length,
        });
        const header = useAgentPowerToolsHeaderState();
        return { collab, header };
      },
      { initialProps: { sid: "sess-a" as string | null }, wrapper }
    );

    // Rapid session switch before sess-a resolves
    rerender({ sid: "sess-b" });
    await waitFor(() => expect(result.current.collab.runningSubagentsCount).toBe(1));
    await waitFor(() => expect(result.current.header.runningSubagentsCount).toBe(1));

    // Late sess-a response must NOT clobber sess-b
    await act(async () => {
      resolveSessASubagents([{ ...SAMPLE_SUBAGENT_DONE, parentSessionId: "sess-a" }]);
      await Promise.resolve();
    });
    expect(result.current.collab.subagents[0]?.parentSessionId).toBe("sess-b");
    expect(result.current.header.runningSubagentsCount).toBe(1);

    // Push update adds a 2nd running subagent -> Session Island reflects combined active count
    act(() => {
      subagentListener?.({
        parentSessionId: "sess-b",
        subagents: [
          { ...SAMPLE_SUBAGENT_RUNNING, id: "sub-b1", parentSessionId: "sess-b", status: "running" },
          { ...SAMPLE_SUBAGENT_RUNNING, id: "sub-b2", parentSessionId: "sess-b", status: "running" },
        ],
      });
    });
    await waitFor(() => expect(result.current.header.runningSubagentsCount).toBe(2));

    // Verify SessionActivityToggle lights up when runningSubagents > 0 even with 0 jobs/sidechats
    render(
      <SessionActivityToggle
        runningJobs={0}
        runningSidechats={0}
        runningSubagents={result.current.header.runningSubagentsCount}
        open={false}
        onToggle={vi.fn()}
      />
    );
    const island = screen.getByRole("button", { name: "会话活动：运行中 2 项" });
    expect(island.getAttribute("data-island-state")).toBe("active");
    expect(island.querySelector("[data-activity-flow='true']")).not.toBeNull();
    expect(screen.queryByText("运行中 2")).toBeNull();
  });
});

it("keeps pending Office revisions distinct from disk changes even if output previews are truncated", () => {
  const files = (outputPreview: string) =>
    extractDeliverables(
      [
        {
          id: "x",
          type: "tool",
          tool: {
            toolCallId: "office",
            name: "veloom_edit_xlsx",
            title: "edit",
            kind: "edit",
            status: "completed",
            locations: [{ path: "/repo/table.xlsx" }],
            outputPreview,
          },
        },
      ],
      "/repo"
    );
  setActiveLocale("zh-CN");
  expect(files('{"ok":true,"staged":true,"diffPreview":[…')[0]?.badge).toBe("修订建议");
  expect(files('{"ok":true,"changed":false,"staged":false}')).toHaveLength(0);
  expect(files('{"ok":true,"written":true}')[0]?.badge).not.toBe("修订建议");
});
