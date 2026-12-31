import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LiteCardView, LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { collectLoomiMatters, LoomiMattersPanel } from "./LoomiMattersPanel.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { RightAgentWorkTab } from "./RightAgentWorkTab.js";

const snapshot = createEmptyCoreState();
snapshot.options.enabled = true;
snapshot.background = { running: true, independent: false, waiting: 0 };

const now = Date.now();

function TestHost({ onOpenFile }: { onOpenFile?: (path: string) => void }) {
  const agent = useProactiveAgent(true, 0);
  const [fullscreen, setFullscreen] = useState(false);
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
      {agent.selection && (
        <RightAgentWorkTab
          agent={agent}
          refreshSignal={0}
          fullscreen={fullscreen}
          onToggle={() => setFullscreen((v) => !v)}
          onOpenFile={onOpenFile}
        />
      )}
    </>
  );
}

function MattersHost({ onOpenGlobalSearch }: { onOpenGlobalSearch: () => void }) {
  const agent = useProactiveAgent(true, 0);
  return (
    <LoomiMattersPanel
      agent={agent}
      refreshSignal={0}
      onOpenFiles={() => {}}
      onOpenGlobalSearch={onOpenGlobalSearch}
    />
  );
}

function setupView(initial: LiteView, onOpenFile?: (path: string) => void) {
  let state = initial;
  const lite = vi.fn(async (request: LiteRequest) => {
    if (request.op === "update") {
      state = {
        ...state,
        work: state.work.map((w) =>
          w.id === request.workId
            ? {
                ...w,
                revision: w.revision + 1,
                progress: request.progress ?? w.progress,
                muted: request.muted ?? w.muted,
                dueAt: request.dueAt === null ? undefined : (request.dueAt ?? w.dueAt),
              }
            : w
        ),
      };
    }
    return state;
  });
  const mock = installMockVeloomClient({ loom2: { core: { lite } } });
  const utils = render(<TestHost onOpenFile={onOpenFile} />);
  return { ...utils, lite, restore: mock.restore };
}

describe("Loomi 统一对话卡片体系与右侧栏审查器", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("已编辑的内联文档可直接另存当前版本", async () => {
    const card: LiteCardView = {
      id: "doc-card",
      turnId: "doc-turn",
      domain: "work",
      state: "open",
      title: "项目简报",
      preparedSummary: "已整理简报",
      statusBadge: "待核对",
      updatedAt: now,
      citations: [],
      facts: [],
      facets: {
        artifacts: [
          {
            id: "doc",
            revision: 2,
            edited: true,
            kind: "document",
            title: "项目简报",
            content: "合同已确认，明天安排签署。",
          },
        ],
      },
    };
    const { lite, restore } = setupView({
      turns: [
        {
          id: "doc-turn",
          role: "assistant_reply",
          domain: "work",
          text: "已整理简报。",
          createdAt: now,
          unread: false,
        },
      ],
      cards: [card],
      work: [],
      gaps: [],
    });
    try {
      fireEvent.click(await screen.findByRole("button", { name: "在右栏阅读" }));
      expect(await screen.findByRole("button", { name: "编辑文档" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "另存为" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith({
          op: "saveProduct",
          cardId: "doc-card",
          productId: "doc",
          revision: 2,
        })
      );
    } finally {
      restore();
    }
  });

  it("待办卡支持对话内原地勾选完成、点击截止期胶囊改期/清除、静音与取消工作", async () => {
    const todoWork: LiteWorkView = {
      id: "w-todo",
      revision: 3,
      kind: "owner_todo",
      domain: "work",
      title: "提交 Q4 预算审批表",
      note: "财务要求在周五下班前确认最终口径。",
      progress: "open",
      dueAt: now + 3_600_000,
      dueLabel: "今天 18:00",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const todoCard: LiteCardView = {
      id: "c-todo",
      turnId: "t1",
      workId: "w-todo",
      domain: "work",
      title: "提交 Q4 预算审批表",
      statusBadge: "待处理",
      preparedSummary: "财务要求在周五下班前确认最终口径。",
      state: "open",
      dueLabel: "今天 18:00",
      facets: {},
      citations: [],
      facts: [],
      updatedAt: now,
    };
    const { lite, restore } = setupView({
      turns: [
        {
          id: "t1",
          role: "assistant_proactive",
          domain: "work",
          text: "为你记下一条待办。",
          createdAt: now,
          unread: false,
        },
      ],
      cards: [todoCard],
      work: [todoWork],
      gaps: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      // 1. Clickable due pill popover: select preset & clear due date
      fireEvent.click(log.getByRole("button", { name: /调整截止时间/ }));
      fireEvent.click(await screen.findByRole("button", { name: "明天 09:30" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", dueAt: expect.any(Number) })
        )
      );

      fireEvent.click(log.getByRole("button", { name: /调整截止时间/ }));
      fireEvent.click(await screen.findByRole("button", { name: "清除截止期" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", dueAt: null })
        )
      );

      // 2. Inline mute bell
      fireEvent.click(log.getByRole("button", { name: "静音提醒" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", muted: true })
        )
      );

      // 3. Inline check circle toggles done
      fireEvent.click(log.getByRole("button", { name: "完成 提交 Q4 预算审批表" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", progress: "done" })
        )
      );

      // Reopen & cancel
      fireEvent.click(await log.findByRole("button", { name: "重新打开 提交 Q4 预算审批表" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", progress: "open" })
        )
      );
      fireEvent.click(await log.findByRole("button", { name: "取消工作" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-todo", progress: "cancelled" })
        )
      );
    } finally {
      restore();
    }
  });

  it("多内容简报卡支持分类筛选、原地勾选待办与一键安排全部条目", async () => {
    const w1: LiteWorkView = {
      id: "w1",
      revision: 1,
      kind: "owner_todo",
      domain: "work",
      title: "核对法务合同条款",
      note: "",
      progress: "open",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const w2: LiteWorkView = {
      id: "w2",
      revision: 1,
      kind: "owner_todo",
      domain: "work",
      title: "发送供应商回信",
      note: "",
      progress: "open",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const w3: LiteWorkView = {
      id: "w3",
      revision: 1,
      kind: "awaiting_other",
      domain: "work",
      title: "排期方案选择",
      note: "",
      progress: "open",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const cards: LiteCardView[] = [
      {
        id: "c1",
        turnId: "t-brief",
        workId: "w1",
        domain: "work",
        title: "核对法务合同条款",
        statusBadge: "待处理",
        preparedSummary: "",
        state: "open",
        facets: {},
        citations: [],
        facts: [],
        updatedAt: now,
      },
      {
        id: "c2",
        turnId: "t-brief",
        workId: "w2",
        domain: "work",
        title: "发送供应商回信",
        statusBadge: "草稿已备",
        preparedSummary: "",
        state: "open",
        facets: {
          replyDrafts: [
            {
              id: "d1",
              revision: 1,
              channel: "email",
              recipient: "vendor@example.org",
              subject: "报价确认",
              sourceRef: "o",
              bodyText: "已收到最新报价。",
            },
          ],
        },
        citations: [],
        facts: [],
        updatedAt: now,
      },
      {
        id: "c3",
        turnId: "t-brief",
        workId: "w3",
        domain: "work",
        title: "排期方案选择",
        statusBadge: "有建议",
        preparedSummary: "",
        state: "open",
        facets: {
          advice: { summary: "建议优先保底主版本上线。", options: [{ id: "opt1", title: "分批上线" }] },
        },
        citations: [],
        facts: [],
        updatedAt: now,
      },
    ];
    const { lite, restore } = setupView({
      turns: [
        {
          id: "t-brief",
          role: "assistant_proactive",
          domain: "work",
          text: "本轮整理了 3 项事项。",
          createdAt: now,
          unread: false,
        },
      ],
      cards,
      work: [w1, w2, w3],
      gaps: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      expect(log.getByText("1.")).toBeTruthy();
      expect(log.getByText("2.")).toBeTruthy();
      expect(log.getByText("3.")).toBeTruthy();

      // Filter by deliverables
      fireEvent.click(log.getByRole("button", { name: /^草稿与表/ }));
      expect(log.queryByText("核对法务合同条款")).toBeNull();
      expect(log.getByText("发送供应商回信")).toBeTruthy();

      // Switch back to all and check todo inline
      fireEvent.click(log.getByRole("button", { name: /^全部/ }));
      fireEvent.click(log.getByRole("button", { name: "完成 核对法务合同条款" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w1", progress: "done" })
        )
      );

      // Arrange all items sets brief context
      fireEvent.click(log.getByRole("button", { name: "一起安排这 3 项" }));
      expect(await screen.findByPlaceholderText("按编号一起安排…")).toBeTruthy();
      expect(screen.getByRole("button", { name: "取消关联" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("表格卡、日历卡、产物卡（文档/导图/HTML）与确认卡均支持对话内操作和右侧专属审查器", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onOpenFile = vi.fn();
    const startAt = new Date(2026, 11, 19, 14, 0).getTime();
    const endAt = new Date(2026, 11, 19, 15, 0).getTime();
    const conflictStart = new Date(2026, 11, 19, 14, 30).getTime();
    const conflictEnd = new Date(2026, 11, 19, 15, 30).getTime();
    const slotStart = new Date(2026, 11, 19, 15, 30).getTime();
    const slotEnd = new Date(2026, 11, 19, 16, 30).getTime();

    const richCard: LiteCardView = {
      id: "c-rich",
      turnId: "t-rich",
      domain: "work",
      title: "综合产物包",
      statusBadge: "待审阅",
      preparedSummary: "",
      state: "open",
      facets: {
        confirm: {
          id: "cfm-1",
          title: "确认归档旧季度文档",
          subtitle: "将 3 份过期草稿移入归档目录",
          impacts: [{ label: "归档范围", value: "3 份过期草稿" }],
          confirmLabel: "确认归档",
          declineLabel: "暂不归档",
        },
        tables: [
          {
            id: "tbl-1",
            title: "Q4 预算明细表",
            summary: "汇总各部门申请与差额",
            columns: [
              { key: "dept", label: "部门" },
              { key: "amount", label: "预算", align: "right" },
            ],
            rows: [
              { dept: "研发中心", amount: "120 万" },
              { dept: "市场团队", amount: "45 万" },
            ],
          },
        ],
        events: [
          {
            id: "ev-1",
            title: "Q4 预算终审同步会",
            startAt,
            endAt,
            location: "3F 会议室 B",
            attendees: ["陈总", "林琳"],
            conflict: {
              title: "设计系统评审",
              startAt: conflictStart,
              endAt: conflictEnd,
              overlapMinutes: 30,
              suggestedSlot: { startAt: slotStart, endAt: slotEnd, note: "5/5 全员空闲" },
            },
          },
        ],
        artifacts: [
          {
            id: "art-doc",
            kind: "document",
            title: "复盘纪要.md",
            summary: "核心风险与下周排期",
            filePath: "/workspace/复盘纪要.md",
            content: "第一部分：本季度交付按期完成。",
          },
          {
            id: "art-map",
            kind: "mindmap",
            title: "架构梳理.vmap",
            meta: "12 个节点",
            branches: [
              { title: "客户端壳层", count: 5 },
              { title: "脉络整理引擎", count: 7 },
            ],
          },
          {
            id: "art-html",
            kind: "html",
            title: "预算看板.html",
            content: "<h1>Q4 Dashboard</h1>",
          },
        ],
      },
      citations: [],
      facts: [],
      updatedAt: now,
    };
    const { lite, restore } = setupView(
      {
        turns: [
          {
            id: "t-rich",
            role: "assistant_proactive",
            domain: "work",
            text: "已整理出表格、日程和产物。",
            createdAt: now,
            unread: false,
          },
        ],
        cards: [richCard],
        work: [],
        gaps: [],
      },
      onOpenFile
    );
    try {
      const log = within(await screen.findByRole("log"));

      // Opening an impact preview grants no permission and leaves sibling products intact.
      expect(log.getByText("3 份过期草稿")).toBeTruthy();
      expect(log.queryByRole("button", { name: "暂不归档" })).toBeNull();
      expect(log.queryByRole("button", { name: "确认归档" })).toBeNull();
      fireEvent.click(log.getByRole("button", { name: "查看影响与审阅" }));
      expect(log.queryByText("已确认")).toBeNull();
      expect(lite).not.toHaveBeenCalledWith({ op: "dismiss", cardId: "c-rich" });

      // Table card copies Markdown & opens TableInspector with live filter
      fireEvent.click(log.getByRole("button", { name: "复制表格" }));
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("| 研发中心 | 120 万 |"));
      fireEvent.click(log.getByRole("button", { name: "在右栏打开完整表格" }));
      expect(await screen.findByText("数据表格")).toBeTruthy();
      const filterInput = screen.getByLabelText("筛选表格内容");
      fireEvent.change(filterInput, { target: { value: "市场" } });
      expect(screen.getAllByText("市场团队").length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText("研发中心")).toHaveLength(1);

      // Event card: propose reschedule fills composer, open detail renders EventInspector timeline + orchestrated reschedule draft card
      fireEvent.click(log.getByRole("button", { name: "提议改期" }));
      const composer = document.getElementById("agent-input") as HTMLTextAreaElement;
      expect(composer.value).toContain("Q4 预算终审同步会");
      fireEvent.click(log.getByRole("button", { name: "查看忙闲与详情" }));
      expect(await screen.findByText("日程详情")).toBeTruthy();
      expect(screen.getByText("设计系统评审")).toBeTruthy();
      expect(screen.getByText("已有日程")).toBeTruthy();
      expect(screen.queryByRole("article", { name: "改期建议草稿" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /推荐改期时段/ }));
      expect(screen.getByRole("button", { name: /提议改至/ })).toBeTruthy();
      const rescheduleCard = screen.getByRole("article", { name: "改期建议草稿" });
      expect(within(rescheduleCard).getByText(/建议改期至/)).toBeTruthy();
      fireEvent.click(within(rescheduleCard).getByRole("button", { name: "复制消息" }));
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Q4 预算终审同步会"));

      // Document artifact opens ArtifactInspector & forwards onOpenFile
      fireEvent.click(log.getByRole("button", { name: "在右栏阅读" }));
      expect(await screen.findByText("文档阅读")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "在工作台打开" }));
      expect(onOpenFile).toHaveBeenCalledWith("/workspace/复盘纪要.md");

      // HTML artifact supports preview/source toggle inside CSP sandbox
      fireEvent.click(log.getByRole("button", { name: "展开预览" }));
      expect(await screen.findByText("HTML 预览")).toBeTruthy();
      expect(screen.getByTitle("预算看板.html")).toBeTruthy();
      fireEvent.click(screen.getByRole("tab", { name: "查看源码" }));
      expect(screen.getByText("<h1>Q4 Dashboard</h1>")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("右侧栏统一审查器无顶栏溢出菜单，支持标准最大化图标、栏内分段切换与内联折叠依据", async () => {
    const w: LiteWorkView = {
      id: "w-insp",
      revision: 2,
      kind: "owner_todo",
      domain: "work",
      title: "确认预算回信",
      note: "",
      progress: "open",
      muted: false,
      paths: [],
      citations: [{ originalId: "orig-1", text: "预算上限 120 万元", quote: "120 万元" }],
      updatedAt: now,
    };
    const c: LiteCardView = {
      id: "c-insp",
      turnId: "t-insp",
      workId: "w-insp",
      domain: "work",
      title: "确认预算回信",
      statusBadge: "待处理",
      preparedSummary: "",
      state: "open",
      facets: {
        replyDrafts: [
          {
            id: "rd-1",
            revision: 1,
            channel: "email",
            recipient: "finance@example.org",
            subject: "预算确认",
            sourceRef: "o",
            bodyText: "同意按 120 万元执行。",
          },
        ],
      },
      citations: [{ originalId: "orig-1", text: "预算上限 120 万元", quote: "120 万元" }],
      facts: [
        {
          id: "f-1",
          text: "预算上限为 120 万元",
          validFrom: now,
          createdAt: now,
          citations: [],
        },
      ],
      updatedAt: now,
    };
    const { lite, restore } = setupView({
      turns: [
        {
          id: "t-insp",
          role: "assistant_proactive",
          domain: "work",
          text: "已起草预算回信。",
          createdAt: now,
          unread: false,
        },
      ],
      cards: [c],
      work: [w],
      gaps: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      // Draft card attached to an owner_todo uses its Mail archetype icon (not a todo check circle)
      expect(log.queryByRole("button", { name: "完成 确认预算回信" })).toBeNull();
      expect(log.getByText("邮件草稿")).toBeTruthy();

      fireEvent.click(log.getByRole("button", { name: "详情与依据" }));

      // No detached top-bar overflow menu
      expect(await screen.findByText("事项详情")).toBeTruthy();
      expect(screen.queryByLabelText("更多工作操作")).toBeNull();

      // Interactive status pill popover transitions open -> in_progress
      fireEvent.click(screen.getByRole("button", { name: "切换工作状态，当前待处理" }));
      fireEvent.click(await screen.findByRole("button", { name: "进行中" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({ op: "update", workId: "w-insp", progress: "in_progress" })
        )
      );

      // Standard maximize / restore toggle in top bar
      fireEvent.click(screen.getByRole("button", { name: "放大右栏" }));
      expect(screen.getByRole("button", { name: "恢复分栏" })).toBeTruthy();

      // Inline collapsible evidence expands inside overview without switching pages
      fireEvent.click(screen.getByRole("button", { name: /记忆与依据/ }));
      expect(screen.getByText("预算上限为 120 万元")).toBeTruthy();
      expect(screen.getByText("事项详情")).toBeTruthy();

      // In-pane segmented switch toggles between Overview and Draft smoothly while keeping Object Header pinned
      fireEvent.click(
        within(screen.getByRole("tablist", { name: "事项视图切换" })).getByRole("tab", { name: "回信草稿" })
      );
      expect(await screen.findAllByText("同意按 120 万元执行。")).toHaveLength(2);
      expect(screen.getByRole("button", { name: "返回概览" })).toBeTruthy();
      expect(screen.getByRole("heading", { name: "确认预算回信" })).toBeTruthy();
      fireEvent.click(
        within(screen.getByRole("tablist", { name: "事项视图切换" })).getByRole("tab", { name: "概览" })
      );
      expect(await screen.findByText("事项详情")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("右侧栏 L1 事项面板收录日程与数据表事项并渲染快捷交付胶囊与顶栏搜索入口", async () => {
    const startAt = new Date(2026, 11, 19, 14, 0).getTime();
    const endAt = new Date(2026, 11, 19, 15, 0).getTime();
    const view: LiteView = {
      turns: [],
      work: [
        {
          id: "w-m1",
          revision: 1,
          kind: "owner_todo",
          domain: "work",
          title: "运费结算确认",
          note: "",
          progress: "in_progress",
          muted: false,
          paths: [],
          citations: [],
          updatedAt: now,
        },
      ],
      cards: [
        {
          id: "c-m1",
          turnId: "t1",
          workId: "w-m1",
          domain: "work",
          title: "运费结算确认",
          statusBadge: "进行中",
          preparedSummary: "",
          state: "prepared",
          facets: {
            replyDrafts: [
              {
                id: "d-m1",
                revision: 1,
                channel: "email",
                recipient: "zhou@example.org",
                subject: "分期结算确认",
                sourceRef: "o1",
                bodyText: "同意分两期结算。",
              },
            ],
          },
          citations: [],
          facts: [],
          updatedAt: now,
        },
        {
          id: "c-ev",
          turnId: "t2",
          domain: "work",
          title: "Q4 预算终审同步会",
          statusBadge: "日程冲突",
          preparedSummary: "",
          state: "open",
          facets: {
            events: [
              {
                id: "ev-m1",
                title: "Q4 预算终审同步会",
                startAt,
                endAt,
                conflict: { title: "设计系统评审", startAt, endAt, overlapMinutes: 30 },
              },
            ],
          },
          citations: [],
          facts: [],
          updatedAt: now - 1000,
        },
      ],
      gaps: [],
    };
    expect(collectLoomiMatters(view)).toHaveLength(2);

    const onOpenGlobalSearch = vi.fn();
    const mock = installMockVeloomClient({ loom2: { core: { lite: vi.fn(async () => view) } } });
    try {
      render(<MattersHost onOpenGlobalSearch={onOpenGlobalSearch} />);
      expect(await screen.findByText("进行中")).toBeTruthy();
      expect(screen.getByText("日程冲突")).toBeTruthy();
      expect(screen.getByRole("button", { name: /zhou@example.org/ })).toBeTruthy();
      fireEvent.click(within(screen.getByRole("toolbar", { name: "事项筛选" })).getByLabelText("全文搜索"));
      expect(onOpenGlobalSearch).toHaveBeenCalledTimes(1);
    } finally {
      mock.restore();
    }
  });

  it("右栏复合事项编排同时展开主决策卡、邮件草稿卡、表格改动卡与折叠依据卡，支持单卡折叠与方案联动", async () => {
    const compoundWork: LiteWorkView = {
      id: "w-comp",
      revision: 4,
      kind: "owner_todo",
      domain: "work",
      title: "华东仓运费超支核对与结算安排",
      note: "",
      progress: "open",
      dueLabel: "明天 09:00",
      muted: false,
      paths: [],
      citations: [],
      updatedAt: now,
    };
    const compoundCard: LiteCardView = {
      id: "c-comp",
      turnId: "t-comp",
      workId: "w-comp",
      domain: "work",
      title: "华东仓运费超支核对与结算安排",
      statusBadge: "待处理",
      preparedSummary: "",
      state: "open",
      facets: {
        advice: {
          summary: "建议拆成两期验收结算以控制当期预算。",
          options: [
            { id: "opt-a", title: "方案 A：分两期结算" },
            { id: "opt-b", title: "方案 B：全额结算锁折扣" },
          ],
        },
        chosenOptionId: "opt-a",
        replyDrafts: [
          {
            id: "d-comp",
            revision: 1,
            channel: "email",
            recipient: "zhouming@supplier.example",
            subject: "Re: Q4 报价单分期结算口径确认",
            sourceRef: "o1",
            bodyText: "周总您好，建议按两期验收结算。",
          },
        ],
        filePlans: [
          {
            id: "fp-comp",
            revision: 1,
            fileRef: "f1",
            title: "Q4采购明细.xlsx",
            optionId: "opt-a",
            intent: {
              op: "replace_text",
              before: "一次性结清 ¥128,400",
              after: "首期 ¥84,000 + 尾款 ¥44,400",
            },
            verified: true,
            preview: "首期 ¥84,000 + 尾款 ¥44,400",
          },
        ],
      },
      citations: [{ originalId: "f1", title: "Q4采购明细.xlsx" }],
      facts: [
        { id: "fc-1", text: "华东冷链仓 Q4 单价上浮 11%。", validFrom: now, createdAt: now, citations: [] },
      ],
      updatedAt: now,
    };
    const { lite, restore } = setupView({
      turns: [
        {
          id: "t-comp",
          role: "assistant_proactive",
          domain: "work",
          text: "已备妥方案与配套材料。",
          createdAt: now,
          unread: false,
        },
      ],
      cards: [compoundCard],
      work: [compoundWork],
      gaps: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      fireEvent.click(log.getByRole("button", { name: "详情与依据" }));

      // Orchestrated deck shows master card + both expanded deliverable cards simultaneously
      expect(await screen.findByText("配套交付编排 · 2 张展开卡")).toBeTruthy();
      expect(screen.getByText("周总您好，建议按两期验收结算。")).toBeTruthy();
      expect(screen.getByText("+ 首期 ¥84,000 + 尾款 ¥44,400")).toBeTruthy();

      // Sibling deliverable cards can collapse and re-expand independently
      const collapseDraft = screen.getByRole("button", { name: "折叠 回信草稿" });
      fireEvent.click(collapseDraft);
      expect(screen.queryByText("周总您好，建议按两期验收结算。")).toBeNull();
      expect(screen.getByText("+ 首期 ¥84,000 + 尾款 ¥44,400")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "展开 回信草稿" }));
      expect(screen.getByText("周总您好，建议按两期验收结算。")).toBeTruthy();

      // Choosing Option B on the master card sends op: choose for live cross-card linkage
      fireEvent.click(screen.getAllByRole("button", { name: /方案 B：全额结算锁折扣/ })[1]);
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith({ op: "choose", cardId: "c-comp", optionId: "opt-b" })
      );

      // Evidence renders as its own collapsible card
      fireEvent.click(screen.getByRole("button", { name: /记忆与依据/ }));
      expect(screen.getByText("华东冷链仓 Q4 单价上浮 11%。")).toBeTruthy();
    } finally {
      restore();
    }
  });
});
