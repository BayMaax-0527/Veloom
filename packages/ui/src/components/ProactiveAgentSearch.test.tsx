import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { LiteRequest, LiteSearchResult, LiteTurn, LiteView } from "@veloom/shared/LoomLite";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createMockVeloomClient, installMockVeloomClient } from "../services/VeloomClient.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";

function makeSnapshot(): CoreState {
  return {
    options: {
      enabled: true,
      revision: 1,
      selection: {
        name: "林岚",
        role: "产品负责人",
        rules: "",
        projectIds: [],
        chatIds: [],
        captures: true,
        paused: [],
        mailIds: [],
        calendarIds: [],
        connectors: [],
      },
      sources: [],
      projects: [],
      mail: [],
      calendars: [],
      connectors: [],
      provider: "openai",
      model: "gpt-4.1",
      unavailable: "",
    },
    coverage: [],
    documents: [],
    actions: [],
  };
}

function Harness({ onRightPane }: { onRightPane?: () => void }) {
  const agent = useProactiveAgent(true, 0);
  return (
    <ProactiveAgentView
      agent={agent}
      snapshot={makeSnapshot()}
      defaultDomain="work"
      enterKeyMode="enter"
      running={false}
      onToggleRightPane={onRightPane}
      onSettings={() => {}}
      onRun={async () => {}}
      onRefresh={async () => {}}
    />
  );
}

describe("B4-01 ProactiveAgentView timeline search & historical positioning", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens in-timeline search on Cmd/Ctrl+F only when Loomi has focus, supports keyboard nav, layered Esc, history banner, and revoked-hit cleanup", async () => {
    const latestTurns: LiteTurn[] = [
      {
        id: "turn-latest-1",
        role: "assistant_proactive",
        text: "最新简报内容",
        createdAt: 1700500000000,
        domain: "work",
        unread: false,
      },
    ];
    const historyTurns: LiteTurn[] = [
      {
        id: "turn-old-09",
        role: "assistant_proactive",
        text: "前一条未读历史",
        createdAt: 1700000000000,
        domain: "work",
        unread: true,
      },
      {
        id: "turn-old-10",
        role: "assistant_proactive",
        text: "采购预算 38 万顺延至二期",
        createdAt: 1700000060000,
        domain: "work",
        unread: true,
      },
    ];
    const readCalls: string[][] = [];
    const lite = vi.fn(async (req: LiteRequest): Promise<LiteView> => {
      if (req.op === "read") {
        readCalls.push(req.turnIds);
        return { turns: latestTurns, cards: [], work: [], gaps: [] };
      }
      if (req.op === "search") {
        const search: LiteSearchResult = {
          hits: [
            {
              id: "loom2:turn:turn-old-10",
              kind: "turn",
              targetId: "turn:turn-old-10",
              turnId: "turn-old-10",
              cardId: "card-10",
              productId: "tbl-1",
              domain: "work",
              createdAt: 1700000060000,
              title: "星海采购对比",
              subtitle: "预算拆分表 · 工作",
              snippet: "二期顺延 38万元",
              hasDeliverables: true,
            },
            {
              id: "loom2:turn:turn-revoked",
              kind: "turn",
              targetId: "turn:turn-revoked",
              turnId: "turn-revoked",
              domain: "work",
              createdAt: 1700000050000,
              title: "已撤权记录",
              subtitle: "脉络动态 · 工作",
              snippet: "撤权测试",
              hasDeliverables: false,
            },
          ],
          indexing: {
            complete: true,
            indexedTurns: 20,
            totalTurns: 20,
            indexedCards: 2,
            totalCards: 2,
            pendingDirty: 0,
          },
        };
        return { turns: [], cards: [], work: [], gaps: [], search };
      }
      if (req.op === "view" && req.aroundTurnId) {
        if (req.aroundTurnId === "turn-revoked") {
          return {
            turns: [],
            cards: [],
            work: [],
            gaps: [],
            window: {
              mode: "around",
              anchorTurnId: req.aroundTurnId,
              anchorFound: false,
              hasOlder: false,
              hasNewer: false,
              newerCount: 0,
            },
          };
        }
        return {
          turns: historyTurns,
          cards: [],
          work: [],
          gaps: [],
          window: {
            mode: "around",
            anchorTurnId: req.aroundTurnId,
            anchorFound: true,
            hasOlder: true,
            hasNewer: true,
            newerCount: 4,
          },
        };
      }
      return { turns: latestTurns, cards: [], work: [], gaps: [] };
    });

    const mock = createMockVeloomClient();
    mock.loom2.core.lite = lite;
    installMockVeloomClient(mock);

    const onRightPane = vi.fn();
    render(
      <div>
        <div className="cm-editor">
          <input aria-label="外部编辑器" />
        </div>
        <Harness onRightPane={onRightPane} />
      </div>
    );

    await waitFor(() => expect(screen.getByText("最新简报内容")).toBeTruthy());

    // Pressing Cmd+F while focus is outside Loomi (in an editor) must NOT hijack shortcut
    const editorInput = screen.getByLabelText("外部编辑器");
    editorInput.focus();
    fireEvent.keyDown(editorInput, { key: "f", metaKey: true });
    expect(screen.queryByTestId("loomi-timeline-search")).toBeNull();

    // Focus the Loomi timeline and press Cmd+F -> opens in-timeline search
    const timeline = screen.getByRole("log");
    timeline.focus();
    fireEvent.keyDown(timeline, { key: "f", metaKey: true });
    const searchBox = await screen.findByTestId("loomi-timeline-search");
    expect(searchBox).toBeTruthy();
    expect(searchBox.getAttribute("data-has-face")).toBe("true");

    // Wait for search results
    await waitFor(() => expect(screen.getByText("星海采购对比")).toBeTruthy());

    // ArrowDown to second (revoked) hit + Enter -> removes revoked hit and shows alert without losing view
    const input = screen.getByRole("searchbox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByText("该记录的来源权限已撤回或内容已清除，已从结果中移除。")).toBeTruthy()
    );
    expect(screen.queryByText("已撤权记录")).toBeNull();

    // Jump to first hit -> loads historical window, highlights turn, opens right pane, and does NOT batch-mark unread
    fireEvent.click(screen.getByText("星海采购对比"));
    await waitFor(() => expect(screen.getByTestId("loomi-history-banner")).toBeTruthy());
    expect(screen.getByText("有 4 条新消息 · 回到最新")).toBeTruthy();
    expect(screen.getByText("返回原位置")).toBeTruthy();
    expect(onRightPane).toHaveBeenCalledTimes(1);
    const hitArticle = document.querySelector("[data-turn-id='turn-old-10']");
    expect(hitArticle?.getAttribute("data-search-hit")).toBe("true");
    expect(readCalls).toEqual([]);

    // Layered Esc: first clears highlight, second closes search bar
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(hitArticle?.getAttribute("data-search-hit")).toBeNull());
    expect(screen.getByTestId("loomi-timeline-search")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("loomi-timeline-search")).toBeNull());
    // Once search closes, history banner takes over Loomi face clearance
    expect(screen.getByTestId("loomi-history-banner").getAttribute("data-has-face")).toBe("true");

    // Clicking "回到最新" restores latest timeline
    fireEvent.click(screen.getByText("有 4 条新消息 · 回到最新"));
    await waitFor(() => expect(screen.queryByTestId("loomi-history-banner")).toBeNull());
    expect(screen.getByText("最新简报内容")).toBeTruthy();
  });

  it("keeps empty-query pagination stable across controller refreshes and discards stale dates", async () => {
    let finish!: (view: LiteView) => void;
    const pending = new Promise<LiteView>((resolve) => {
      finish = resolve;
    });
    const page = (id: string, more = false): LiteView => ({
      turns: [],
      cards: [],
      work: [],
      gaps: [],
      search: {
        hits: [
          {
            id,
            kind: "turn",
            targetId: id,
            turnId: id,
            domain: "work",
            createdAt: 10,
            title: id,
            subtitle: "",
            snippet: "",
            hasDeliverables: false,
          },
        ],
        indexing: {
          complete: true,
          indexedTurns: 25,
          totalTurns: 25,
          indexedCards: 0,
          totalCards: 0,
          pendingDirty: 0,
        },
        nextCursor: more ? { createdAt: 10, id } : undefined,
      },
    });
    const searches = vi.fn(async (req: Extract<LiteRequest, { op: "search" }>) => {
      if (req.date === "2026-12-17") return pending;
      if (req.date) return page(req.date);
      return req.cursor ? page("第二页") : page("第一页", true);
    });
    const mock = createMockVeloomClient();
    mock.loom2.core.lite = async (req) =>
      req.op === "search"
        ? searches(req)
        : {
            turns: [
              {
                id: "latest",
                role: "assistant_reply",
                text: "最近的记录",
                createdAt: 10,
                domain: "work",
                unread: false,
              },
            ],
            cards: [],
            work: [],
            gaps: [],
          };
    installMockVeloomClient(mock);
    const host = render(<Harness />);
    const timeline = await screen.findByRole("log");
    timeline.focus();
    fireEvent.keyDown(timeline, { key: "f", metaKey: true });
    await screen.findByText("第一页");
    host.rerender(<Harness />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(searches).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("加载更多结果"));
    await screen.findByText("第二页");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "ArrowDown" });
    host.rerender(<Harness />);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("第二页");
    const date = document.querySelector('input[type="date"]')!;
    fireEvent.change(date, { target: { value: "2026-12-17" } });
    await waitFor(() => expect(searches).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("第二页")).toBeNull();
    fireEvent.change(date, { target: { value: "2026-12-21" } });
    await screen.findByText("2026-12-21");
    await act(async () => finish(page("已过期")));
    expect(screen.queryByText("已过期")).toBeNull();
    expect(searches).toHaveBeenCalledTimes(4);
    expect(searches.mock.calls[3]![0].cursor).toBeUndefined();
  });

  it("counts arrivals in an anchored window once and resets on returning to latest", async () => {
    const makeTurn = (id: string, createdAt: number): LiteTurn => ({
      id,
      createdAt,
      domain: "work",
      role: "assistant_reply",
      unread: false,
      text: id,
    });
    let turns = [makeTurn("旧报价", 1), makeTurn("先前回复", 2)];
    let outside = 0;
    const mock = createMockVeloomClient();
    mock.loom2.core.lite = async (req) => ({
      turns,
      cards: [],
      work: [],
      gaps: [],
      ...(req.op === "view" && req.aroundTurnId
        ? {
            window: {
              mode: "around" as const,
              anchorFound: true,
              anchorTurnId: req.aroundTurnId,
              hasOlder: false,
              hasNewer: outside > 0,
              newerCount: outside,
            },
          }
        : {}),
    });
    installMockVeloomClient(mock);
    const { result } = renderHook(() => useProactiveAgent(true, 0));
    await act(async () => {
      await result.current.jumpToTurn({ turnId: "旧报价" });
    });
    expect(result.current.view?.window?.newerCount).toBe(0);
    turns = [...turns, makeTurn("演练结束", 2)];
    await act(async () => {
      await result.current.refresh();
      await result.current.refresh();
    });
    expect(result.current.view?.window?.newerCount).toBe(1);
    expect(result.current.highlightedTurnId).toBe("旧报价");
    outside = 1;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.view?.window?.newerCount).toBe(2);
    turns = turns.slice(0, 2);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.view?.window?.newerCount).toBe(1);
    outside = 0;
    await act(async () => {
      await result.current.returnToLatest();
    });
    expect(result.current.view?.window).toBeUndefined();
  });

  it("shows indexing progress banner and never reports 'no results' while batched migration is incomplete", async () => {
    const lite = vi.fn(async (req: LiteRequest): Promise<LiteView> => {
      if (req.op === "search") {
        return {
          turns: [],
          cards: [],
          work: [],
          gaps: [],
          search: {
            hits: [],
            indexing: {
              complete: false,
              indexedTurns: 500,
              totalTurns: 2000,
              indexedCards: 40,
              totalCards: 160,
              pendingDirty: 12,
            },
          },
        };
      }
      return {
        turns: [
          {
            id: "t1",
            role: "assistant_proactive",
            text: "测试",
            createdAt: 1700500000000,
            domain: "work",
            unread: false,
          },
        ],
        cards: [],
        work: [],
        gaps: [],
      };
    });
    const mock = createMockVeloomClient();
    mock.loom2.core.lite = lite;
    installMockVeloomClient(mock);

    render(<Harness />);
    await waitFor(() => expect(screen.getByText("测试")).toBeTruthy());

    await act(async () => {
      const timeline = screen.getByRole("log");
      timeline.focus();
      fireEvent.keyDown(timeline, { key: "f", ctrlKey: true });
    });

    await waitFor(() => expect(screen.getByText(/历史索引正在分批构建（已索引 540 \/ 2160）/)).toBeTruthy());
    expect(screen.queryByText("未找到匹配的可见记录")).toBeNull();
  });
});
