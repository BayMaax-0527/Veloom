// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  LiteMemoryDrawerView,
  LiteRequest,
  LiteTurn,
  LiteUpcomingMeetingSummary,
  LiteView,
} from "@veloom/shared/LoomLite.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { LoomiMattersPanel } from "./LoomiMattersPanel.js";
import {
  dispatchTriggerLoomiBrief,
  requestExpandLoomiMemorySection,
  resetLoomiMemoryEventState,
} from "./LoomiMemoryEvents.js";
import { LoomiMemoryPanel } from "./LoomiMemoryPanel.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import { SettingsLoomiSection } from "./SettingsLoomiSection.js";

const now = Date.parse("2026-12-31T10:00:00+08:00");
let restoreMock: (() => void) | null = null;
let calls: Array<Record<string, unknown>> = [];
let memoryState: LiteMemoryDrawerView;
let turnsState: LiteTurn[] = [];
let upcomingMeetingsState: LiteUpcomingMeetingSummary[] = [];

const upcomingMeeting: LiteUpcomingMeetingSummary = {
  originalId: "cal-1",
  title: "Q1 发布评审",
  startAt: now + 15 * 60_000,
  endAt: now + 75 * 60_000,
  attendees: ["Alice Lin"],
  domain: "work",
};

const sampleBriefSurface = {
  version: 1,
  root: "briefCard",
  state: { prep: [] },
  elements: {
    briefCard: {
      type: "Card",
      props: {
        title: "Q1 发布评审 · 会前简报",
        subtitle: "10:15 – 11:15 · 参会人：Alice Lin",
        badge: "会前简报",
      },
      children: ["redline", "checklist", "actions"],
    },
    redline: {
      type: "Callout",
      props: {
        title: "发布红线",
        body: "先小流量灰度 10%，确认回滚脚本就绪。",
        tone: "warn",
      },
    },
    checklist: {
      type: "Checklist",
      props: {
        bind: "/prep",
        items: [
          { id: "p1", label: "确认发布清单", meta: "待办" },
          { id: "p2", label: "核对灰度回滚脚本", meta: "高优" },
        ],
      },
    },
    actions: {
      type: "Stack",
      props: { direction: "row", gap: "sm" },
      children: ["followUpBtn"],
    },
    followUpBtn: {
      type: "Button",
      props: {
        label: "梳理沟通提纲",
        variant: "soft",
        onClick: {
          type: "prefill",
          text: "基于 Q1 发布评审的会前简报，帮我列三条开场要拍板的问题。",
        },
      },
    },
  },
};

function createProactiveBriefTurn(id = "turn-brief-1"): LiteTurn {
  return {
    id,
    role: "assistant_proactive",
    domain: "work",
    createdAt: now,
    unread: false,
    text: `会议还有 15 分钟开始，我整理了本次评审重点：\n\n\`\`\`veloom-ui\n${JSON.stringify(sampleBriefSurface)}\n\`\`\``,
  };
}

function createInitialMemory(domain: "work" | "personal" = "work"): LiteMemoryDrawerView {
  return {
    domain,
    generatedAt: now,
    rulesAndPreferences: [
      {
        id: "f-pref-1",
        text: "给总监发汇报时先给三点结论。",
        validFrom: now - 3600_000,
        createdAt: now - 3600_000,
        ownerCorrection: true,
        factKind: "preference",
        basisKind: "inferred",
        scopeTarget: "director@corp.example",
        styleCategory: "reporting",
        preferenceEvidenceCount: 5,
        citations: [],
      },
    ],
    keyFacts: [
      {
        id: "f-fact-1",
        text: "发布窗口定在周五晚 20:00。",
        validFrom: now - 1800_000,
        createdAt: now - 1800_000,
        factKind: "decision",
        basisKind: "evidence",
        citations: [],
      },
    ],
    aliases: [
      {
        canonical: "Alice Lin",
        members: ["Alice Lin", "alice@corp.example"],
        factIds: [],
      },
    ],
    unboundAliases: [],
    mutedWorks: [
      {
        workId: "w-muted-1",
        revision: 2,
        title: "旧项目月度盘点",
        kind: "owner_todo",
        updatedAt: now - 7200_000,
      },
    ],
    downgradedTopics: [
      {
        id: "f-quiet-1",
        text: "自动构建失败通知",
        validFrom: now - 5400_000,
        createdAt: now - 5400_000,
        factKind: "preference",
        citations: [],
      },
    ],
  };
}

beforeEach(() => {
  resetLoomiMemoryEventState();
  calls = [];
  memoryState = createInitialMemory("work");
  turnsState = [];
  upcomingMeetingsState = [upcomingMeeting];
  let addedSeq = 0;

  restoreMock = installMockVeloomClient({
    loom2: {
      core: {
        lite: vi.fn(async (req: LiteRequest): Promise<LiteView> => {
          const raw = req as unknown as Record<string, unknown>;
          calls.push(raw);
          if (req.op === "memoryDrawer") {
            return {
              turns: [],
              cards: [],
              work: [],
              gaps: [],
              memoryDrawer: { ...memoryState, domain: req.domain ?? memoryState.domain },
            };
          }
          if (req.op === "unbindAlias") {
            memoryState = {
              ...memoryState,
              aliases: [],
              unboundAliases: [{ factId: "pair", left: req.left, right: req.right, createdAt: now }],
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "rebindAlias") {
            memoryState = { ...memoryState, unboundAliases: [] };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "addStyleRule") {
            addedSeq += 1;
            const id = `f-added-${addedSeq}`;
            memoryState = {
              ...memoryState,
              rulesAndPreferences: [
                {
                  id,
                  text: req.text,
                  validFrom: now,
                  createdAt: now,
                  factKind: "preference",
                  basisKind: "owner",
                  citations: [],
                },
                ...memoryState.rulesAndPreferences,
              ],
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "stopPreference") {
            memoryState = {
              ...memoryState,
              rulesAndPreferences: memoryState.rulesAndPreferences.filter((item) => item.id !== req.factId),
              downgradedTopics: memoryState.downgradedTopics.filter((item) => item.id !== req.factId),
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "withdrawFact") {
            memoryState = {
              ...memoryState,
              keyFacts: memoryState.keyFacts.filter((item) => item.id !== req.factId),
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "correct") {
            memoryState = {
              ...memoryState,
              rulesAndPreferences: memoryState.rulesAndPreferences.map((item) =>
                item.id === req.factId ? { ...item, text: req.text } : item
              ),
              keyFacts: memoryState.keyFacts.map((item) =>
                item.id === req.factId ? { ...item, text: req.text } : item
              ),
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "update" && req.muted === false) {
            memoryState = {
              ...memoryState,
              mutedWorks: memoryState.mutedWorks.filter((w) => w.workId !== req.workId),
            };
            return { turns: [], cards: [], work: [], gaps: [] };
          }
          if (req.op === "publishPreMeetingBrief") {
            if (!upcomingMeetingsState.length && !req.meetingOriginalId && !req.personQuery) {
              return {
                turns: turnsState,
                cards: [],
                work: [],
                gaps: [],
                upcomingMeetings: upcomingMeetingsState,
              };
            }
            const briefTurn = createProactiveBriefTurn("turn-brief-1");
            if (!turnsState.some((t) => t.id === briefTurn.id)) {
              turnsState = [...turnsState, briefTurn];
            }
            return {
              turns: turnsState,
              cards: [],
              work: [],
              gaps: [],
              upcomingMeetings: upcomingMeetingsState,
              publishedBriefTurnId: briefTurn.id,
            };
          }
          return {
            turns: turnsState,
            cards: [],
            work: [],
            gaps: [],
            upcomingMeetings: upcomingMeetingsState,
          };
        }),
      },
    },
    surface: {
      state: vi.fn(async () => ({ revision: 0, changes: {}, canShare: true })),
    },
  }).restore;
});

afterEach(() => {
  cleanup();
  resetLoomiMemoryEventState();
  restoreMock?.();
  restoreMock = null;
});

describe("Proactive Loomi Pre-Meeting Brief Surface Flow", () => {
  it("renders proactive veloom-ui brief Surface in Loomi timeline with PanelRightOpen, checklist, prefill, and clean footer", async () => {
    turnsState = [createProactiveBriefTurn("turn-brief-1")];
    const onPreviewArtifact = vi.fn<PreviewArtifact>();
    const snapshot = createEmptyCoreState();
    snapshot.options.enabled = true;

    function Host() {
      const agent = useProactiveAgent(true, 0);
      return (
        <ProactiveAgentView
          snapshot={snapshot}
          defaultDomain="work"
          enterKeyMode="enter"
          running={false}
          onPreviewArtifact={onPreviewArtifact}
          onRun={async () => {}}
          onRefresh={async () => {}}
          onSettings={() => {}}
          agent={agent}
        />
      );
    }

    render(<Host />);

    await screen.findByText("10:15 – 11:15 · 参会人：Alice Lin");
    expect(screen.getByText("Q1 发布评审 · 会前简报")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("会前简报")).toBeTruthy();
    expect(screen.queryByText("交互面板")).toBeNull();
    expect(screen.queryByText("本地计算")).toBeNull();

    // PanelRightOpen forwards Loomi turn location to Right Workbench SurfacePreview
    fireEvent.click(screen.getByRole("button", { name: "在右栏打开面板" }));
    expect(onPreviewArtifact).toHaveBeenCalledWith(
      "veloom-ui",
      JSON.stringify(sampleBriefSurface),
      "Q1 发布评审 · 会前简报",
      { owner: { kind: "loomi", turnId: "turn-brief-1", domain: "work" }, slot: 1 }
    );

    // Checklist toggles locally and prefill button populates Loomi composer
    const firstCheck = screen.getByLabelText(/确认发布清单/) as HTMLInputElement;
    fireEvent.click(firstCheck);
    expect(firstCheck.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /梳理沟通提纲/ }));
    await waitFor(() => {
      const composer = document.getElementById("agent-input") as HTMLTextAreaElement;
      expect(composer.value).toContain("基于 Q1 发布评审的会前简报");
    });
  });

  it("triggers publishPreMeetingBrief from LoomiMattersPanel upcoming meeting strip and renders Surface card in timeline", async () => {
    const onPreviewArtifact = vi.fn<PreviewArtifact>();
    const snapshot = createEmptyCoreState();
    snapshot.options.enabled = true;

    function IntegratedHost() {
      const agent = useProactiveAgent(true, 0);
      return (
        <>
          <ProactiveAgentView
            snapshot={snapshot}
            defaultDomain="work"
            enterKeyMode="enter"
            running={false}
            rightPaneOpen
            onPreviewArtifact={onPreviewArtifact}
            onRun={async () => {}}
            onRefresh={async () => {}}
            onSettings={() => {}}
            agent={agent}
          />
          <LoomiMattersPanel agent={agent} refreshSignal={0} />
        </>
      );
    }

    render(<IntegratedHost />);
    await screen.findByText(/即将开始 · Q1 发布评审/);

    fireEvent.click(screen.getByRole("button", { name: "查看会前简报" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.op === "publishPreMeetingBrief" && c.domain === "work" && c.meetingOriginalId === "cal-1"
        )
      ).toBe(true);
    });

    await screen.findByText("Q1 发布评审 · 会前简报");
    expect(document.querySelector("[data-loomi-brief-variant='pane']")).toBeNull();
  });

  it.each([false, true])(
    "handles command palette brief request with earlier personal meeting (%s) or no meeting",
    async (bothDomains) => {
      upcomingMeetingsState = bothDomains
        ? [
            { ...upcomingMeeting, domain: "personal", originalId: "personal-first", startAt: now + 60_000 },
            upcomingMeeting,
          ]
        : [];
      const snapshot = createEmptyCoreState();
      snapshot.options.enabled = true;

      function Host() {
        const agent = useProactiveAgent(true, 0);
        return (
          <>
            <ProactiveAgentView
              snapshot={snapshot}
              defaultDomain="work"
              enterKeyMode="enter"
              running={false}
              onRun={async () => {}}
              onRefresh={async () => {}}
              onSettings={() => {}}
              agent={agent}
            />
            <FloatingToastViewport scope="app" />
          </>
        );
      }

      render(<Host />);
      await waitFor(() => expect(calls.some((c) => c.op === "view")).toBe(true));

      dispatchTriggerLoomiBrief({ domain: "work" });

      await waitFor(() => {
        expect(calls.some((c) => c.op === "publishPreMeetingBrief" && c.domain === "work")).toBe(true);
      });
      if (bothDomains)
        expect(calls.find((c) => c.op === "publishPreMeetingBrief")?.meetingOriginalId).toBe("cal-1");
      else await screen.findByText(/当前没有即将开始的日程/);
    }
  );
});

describe("LoomiMemoryPanel (single flat list, quick-add undo receipt, quiet disclosure)", () => {
  it("renders a single flat list without tabs/dropdowns/debug badges and supports forget ops", async () => {
    render(
      <>
        <LoomiMemoryPanel domain="work" loomiName="Loomi" active />
        <ConfirmDialogHost />
      </>
    );

    await screen.findByText("给总监发汇报时先给三点结论。");
    expect(screen.getByText("发布窗口定在周五晚 20:00。")).toBeTruthy();

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("select")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();
    expect(screen.queryByText("本人纠偏锁")).toBeNull();
    expect(screen.queryByText(/修订印证/)).toBeNull();
    expect(screen.queryByText(/生效/)).toBeNull();
    expect(screen.queryByText("自动提炼")).toBeNull();
    expect(screen.queryByText("汇报风格")).toBeNull();

    const forgetButtons = screen.getAllByRole("button", { name: "忘掉" });
    fireEvent.click(forgetButtons[0]!);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "忘掉" }));
    await waitFor(() => {
      expect(calls.some((c) => c.op === "stopPreference" && c.factId === "f-pref-1")).toBe(true);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const nextForget = await screen.findByRole("button", { name: "忘掉" });
    fireEvent.click(nextForget);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "忘掉" }));
    await waitFor(() => {
      expect(
        calls.some((c) => c.op === "withdrawFact" && c.factId === "f-fact-1" && c.domain === "work")
      ).toBe(true);
    });
  });

  it("shows target, supports alias correction and lets an owner scope a new preference independently", async () => {
    render(<LoomiMemoryPanel domain="work" active />);
    await screen.findByText("适用于 director@corp.example");
    await screen.findByText("Alice Lin 与 alice@corp.example 是同一人");
    fireEvent.click(screen.getByRole("button", { name: "解除关联" }));
    await screen.findByText("已分开记录 Alice Lin 和 alice@corp.example");
    expect(calls).toContainEqual({
      op: "unbindAlias",
      domain: "work",
      left: "Alice Lin",
      right: "alice@corp.example",
    });
    fireEvent.click(screen.getByRole("button", { name: "恢复关联" }));
    await waitFor(() => expect(calls).toContainEqual({ op: "rebindAlias", domain: "work", factId: "pair" }));
    await waitFor(() => expect(screen.queryByText("恢复关联")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "工作" }));
    await waitFor(() => expect(calls).toContainEqual({ op: "memoryDrawer", domain: "personal" }));
    fireEvent.click(screen.getByRole("button", { name: "指定对象" }));
    fireEvent.change(screen.getByLabelText("适用对象，如联系人邮箱"), {
      target: { value: "friend@example.test" },
    });
    fireEvent.change(screen.getByLabelText("新增一条记忆"), { target: { value: "只给简短摘要" } });
    fireEvent.click(screen.getByRole("button", { name: "记住" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        op: "addStyleRule",
        domain: "personal",
        scopeTarget: "friend@example.test",
        text: "只给简短摘要",
      })
    );
  });

  it("supports single-line natural-language quick-add with one-line undo receipt", async () => {
    render(<LoomiMemoryPanel domain="work" loomiName="Loomi" active />);
    await screen.findByText("给总监发汇报时先给三点结论。");

    const input = screen.getByLabelText("新增一条记忆");
    fireEvent.change(input, { target: { value: "周报开头先给三行结论。" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(calls.some((c) => c.op === "addStyleRule")).toBe(false);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.op === "addStyleRule" && c.domain === "work" && c.text === "周报开头先给三行结论。"
        )
      ).toBe(true);
    });

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("已记住：周报开头先给三行结论。");
    fireEvent.click(within(status).getByRole("button", { name: "撤销" }));
    await waitFor(() => {
      expect(calls.some((c) => c.op === "stopPreference" && c.factId === "f-added-1")).toBe(true);
    });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("supports collapsed quiet disclosure for muted works and downgraded topics", async () => {
    render(<LoomiMemoryPanel domain="work" loomiName="Loomi" active />);
    await screen.findByText("给总监发汇报时先给三点结论。");

    const summary = screen.getByText("不再打扰 (2)");
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);

    fireEvent.click(summary);
    const restoreButtons = screen.getAllByRole("button", { name: "恢复" });
    expect(restoreButtons).toHaveLength(2);

    fireEvent.click(restoreButtons[0]!);
    await waitFor(() => {
      expect(calls.some((c) => c.op === "update" && c.workId === "w-muted-1" && c.muted === false)).toBe(
        true
      );
    });

    const remainingRestore = await screen.findByRole("button", { name: "恢复" });
    fireEvent.click(remainingRestore);
    await waitFor(() => {
      expect(calls.some((c) => c.op === "stopPreference" && c.factId === "f-quiet-1")).toBe(true);
    });
    await waitFor(() => expect(screen.queryByText(/不再打扰/)).toBeNull());
  });

  it("lazy-loads inside SettingsLoomiSection disclosure and auto-expands on requestExpandLoomiMemorySection", async () => {
    render(
      <SettingsLoomiSection
        preferences={{
          ...MOCK_DEFAULT_PREFERENCES,
          agent: {
            customInstructions: "",
            autoCompactEnabled: true,
            autoCompactThresholdPercent: 80,
            autoCompactKeepRecentMessages: 12,
            maxToolRounds: 16,
            postChatAutoDistill: true,
            loomAutoCycleEnabled: true,
            defaultTodoDomain: "personal",
          },
        }}
        onUpdatePreferences={async () => {}}
        onNotice={() => {}}
      />
    );

    expect(calls.some((c) => c.op === "memoryDrawer")).toBe(false);
    expect(screen.getByText("Loomi 记住的")).toBeTruthy();

    requestExpandLoomiMemorySection();
    await waitFor(() => {
      expect(calls.some((c) => c.op === "memoryDrawer" && c.domain === "personal")).toBe(true);
    });
    await screen.findByText("给总监发汇报时先给三点结论。");
  });
});
