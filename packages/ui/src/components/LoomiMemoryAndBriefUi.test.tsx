// @vitest-environment happy-dom

import type {
  LiteMemoryDrawerView,
  LitePreMeetingBriefView,
  LiteRequest,
  LiteView,
} from "@veloom/shared/LoomLite.js";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import {
  openLoomiBriefInChat,
  requestExpandLoomiMemorySection,
  resetLoomiBriefEventState,
} from "./LoomiBriefEvents.js";
import { LoomiMattersPanel } from "./LoomiMattersPanel.js";
import { LoomiMemoryPanel } from "./LoomiMemoryPanel.js";
import { LoomiPreMeetingPanel } from "./LoomiPreMeetingPanel.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { SettingsLoomiSection } from "./SettingsLoomiSection.js";

const now = Date.parse("2026-12-31T10:00:00+08:00");
let restoreMock: (() => void) | null = null;
let calls: LiteRequest[] = [];
let memoryState: LiteMemoryDrawerView;
let briefState: LitePreMeetingBriefView;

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

function createInitialBrief(): LitePreMeetingBriefView {
  return {
    domain: "work",
    generatedAt: now,
    query: "Q1 发布评审",
    meeting: {
      originalId: "cal-1",
      title: "Q1 发布评审",
      startAt: now + 15 * 60_000,
      endAt: now + 75 * 60_000,
      attendees: ["Alice Lin"],
    },
    matchedEntities: ["alice@corp.example"],
    ambiguousAliases: [],
    openTodos: [
      {
        id: "w-1",
        domain: "work",
        kind: "owner_todo",
        revision: 1,
        title: "确认发布清单",
        progress: "open",
        note: "",
        muted: false,
        updatedAt: now,
        paths: [],
        citations: [],
      },
      {
        id: "w-2",
        domain: "work",
        kind: "owner_todo",
        revision: 1,
        title: "核对灰度回滚脚本",
        progress: "open",
        note: "",
        muted: false,
        updatedAt: now,
        paths: [],
        citations: [],
      },
      {
        id: "w-3",
        domain: "work",
        kind: "owner_todo",
        revision: 1,
        title: "同步值班表",
        progress: "open",
        note: "",
        muted: false,
        updatedAt: now,
        paths: [],
        citations: [],
      },
      {
        id: "w-4",
        domain: "work",
        kind: "owner_todo",
        revision: 1,
        title: "发送客户端公告草稿",
        progress: "open",
        note: "",
        muted: false,
        updatedAt: now,
        paths: [],
        citations: [],
      },
    ],
    awaitingOthers: [],
    ownCommitments: [],
    recentOriginals: [
      {
        originalId: "orig-doc",
        title: "Q1 发布评审纪要.md",
        locator: "/workspace/demo/notes/q1.md",
        text: "最终发布窗口与灰度比例说明。",
      },
      {
        originalId: "orig-audio",
        title: "评审录音转写.md",
        locator: "file:///workspace/demo/audio/sync.md",
        audioSeconds: 45,
        text: "Alice 提到先小流量灰度 10%。",
      },
      {
        originalId: "mail:msg-42",
        title: "外部邮件线索",
        text: "仅摘要，无本地路径。",
      },
    ],
    applicableConstraints: [],
  };
}

beforeEach(() => {
  resetLoomiBriefEventState();
  calls = [];
  memoryState = createInitialMemory("work");
  briefState = createInitialBrief();
  let addedSeq = 0;

  restoreMock = installMockVeloomClient({
    loom2: {
      core: {
        lite: vi.fn(async (req: LiteRequest): Promise<LiteView> => {
          calls.push(req);
          if (req.op === "memoryDrawer") {
            return {
              turns: [],
              cards: [],
              work: [],
              gaps: [],
              memoryDrawer: { ...memoryState, domain: req.domain ?? memoryState.domain },
            };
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
          if (req.op === "preMeetingBrief") {
            return {
              turns: [],
              cards: [],
              work: [],
              gaps: [],
              preMeetingBrief: {
                ...briefState,
                domain: req.domain ?? "work",
                query: req.personQuery ?? briefState.query,
              },
            };
          }
          return {
            turns: [],
            cards: [],
            work: [],
            gaps: [],
            upcomingMeetings: [briefState.meeting!],
          };
        }),
      },
    },
  }).restore;
});

afterEach(() => {
  cleanup();
  resetLoomiBriefEventState();
  restoreMock?.();
  restoreMock = null;
});

describe("LoomiPreMeetingPanel (inline chat card & right workbench pane)", () => {
  it("renders inline panel without modal, limits sections to 3 items, and supports openRight / askLoomi / close", async () => {
    const onOpenInRightPane = vi.fn();
    const onAskLoomi = vi.fn();
    const onClose = vi.fn();

    render(
      <LoomiPreMeetingPanel
        variant="inline"
        initialMeeting={briefState.meeting}
        onOpenInRightPane={onOpenInRightPane}
        onAskLoomi={onAskLoomi}
        onClose={onClose}
      />
    );

    await screen.findByText("确认发布清单");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("核对灰度回滚脚本")).toBeTruthy();
    expect(screen.getByText("同步值班表")).toBeTruthy();
    expect(screen.queryByText("发送客户端公告草稿")).toBeNull();
    expect(screen.getByText("还有 1 条，在右侧查看全部")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "在右侧打开" }));
    expect(onOpenInRightPane).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "work",
        meeting: briefState.meeting,
        initialBrief: expect.objectContaining({ query: "Q1 发布评审" }),
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "交给 Loomi 追问" }));
    expect(onAskLoomi).toHaveBeenCalledWith(expect.stringContaining("Q1 发布评审"));

    fireEvent.click(screen.getByRole("button", { name: "关闭会前简报" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    const input = screen.getByPlaceholderText(/输入人名/);
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.click(screen.getByRole("button", { name: "速览" }));
    await waitFor(() => {
      expect(calls.some((c) => c.op === "preMeetingBrief" && c.personQuery === "Bob")).toBe(true);
    });
  });

  it("renders full right-pane view with instant initialBrief handoff, back action, and clickable local originals", async () => {
    const onBack = vi.fn();
    const onOpenOriginal = vi.fn();

    render(
      <LoomiPreMeetingPanel
        variant="pane"
        initialBrief={briefState}
        onBack={onBack}
        onOpenOriginal={onOpenOriginal}
      />
    );

    expect(screen.getByText("发送客户端公告草稿")).toBeTruthy();
    expect(calls.filter((c) => c.op === "preMeetingBrief")).toHaveLength(0);

    const docBtn = screen.getByRole("button", { name: /Q1 发布评审纪要\.md/ });
    fireEvent.click(docBtn);
    expect(onOpenOriginal).toHaveBeenCalledWith(
      expect.objectContaining({ originalId: "orig-doc", locator: "/workspace/demo/notes/q1.md" })
    );

    const audioBtn = screen.getByRole("button", { name: /评审录音转写\.md/ });
    fireEvent.click(audioBtn);
    expect(onOpenOriginal).toHaveBeenCalledWith(
      expect.objectContaining({ originalId: "orig-audio", audioSeconds: 45 })
    );

    expect(screen.queryByRole("button", { name: /外部邮件线索/ })).toBeNull();
    expect(screen.getByText("外部邮件线索")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "返回事项" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("connects inline chat brief to Right Workbench LoomiMattersPanel and composer follow-up", async () => {
    const onOpenLocalFile = vi.fn();
    const snapshot = createEmptyCoreState();
    snapshot.options.enabled = true;

    function IntegratedHost() {
      const agent = useProactiveAgent(true, 0);
      const [rightPaneOpen, setRightPaneOpen] = useState(false);
      return (
        <>
          <ProactiveAgentView
            snapshot={snapshot}
            defaultDomain="work"
            enterKeyMode="enter"
            running={false}
            rightPaneOpen={rightPaneOpen}
            onToggleRightPane={() => setRightPaneOpen((v) => !v)}
            onRun={async () => {}}
            onRefresh={async () => {}}
            onSettings={() => {}}
            agent={agent}
          />
          {rightPaneOpen && (
            <LoomiMattersPanel agent={agent} refreshSignal={0} onOpenLocalFile={onOpenLocalFile} />
          )}
        </>
      );
    }

    render(<IntegratedHost />);
    await waitFor(() => expect(calls.some((c) => c.op === "view")).toBe(true));

    openLoomiBriefInChat({ meeting: briefState.meeting, domain: "work" });
    await screen.findByText("确认发布清单");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "交给 Loomi 追问" }));
    const composer = document.getElementById("agent-input") as HTMLTextAreaElement;
    expect(composer.value).toContain("Q1 发布评审");

    fireEvent.click(screen.getByRole("button", { name: "在右侧打开" }));
    const pane = await waitFor(() => {
      const el = document.querySelector("[data-loomi-brief-variant='pane']") as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(within(pane).getByText("发送客户端公告草稿")).toBeTruthy();

    fireEvent.click(within(pane).getByRole("button", { name: /评审录音转写\.md/ }));
    expect(onOpenLocalFile).toHaveBeenCalledWith("/workspace/demo/audio/sync.md", 45);

    fireEvent.click(within(pane).getByRole("button", { name: "返回事项" }));
    expect(document.querySelector("[data-loomi-brief-variant='pane']")).toBeNull();
  });
});

describe("LoomiMemoryPanel (single flat list, quick-add undo receipt, quiet disclosure)", () => {
  it("renders a single flat list without tabs/dropdowns/debug badges and supports forget ops", async () => {
    render(<LoomiMemoryPanel domain="work" loomiName="Loomi" active />);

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
    await waitFor(() => {
      expect(calls.some((c) => c.op === "stopPreference" && c.factId === "f-pref-1")).toBe(true);
    });

    const nextForget = await screen.findByRole("button", { name: "忘掉" });
    fireEvent.click(nextForget);
    await waitFor(() => {
      expect(
        calls.some((c) => c.op === "withdrawFact" && c.factId === "f-fact-1" && c.domain === "work")
      ).toBe(true);
    });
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
