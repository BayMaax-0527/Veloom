import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LiteCardView, LiteRequest, LiteView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { RightAgentWorkTab } from "./RightAgentWorkTab.js";
import { collectLoomiMatters } from "./LoomiMattersPanel.js";

const snapshot = createEmptyCoreState();
snapshot.options.enabled = true;
function Host() {
  const agent = useProactiveAgent(true, 0, "new");
  const project = { id: "new", path: "/new", name: "另一个项目" };
  return (
    <>
      <ProactiveAgentView
        agent={agent}
        snapshot={snapshot}
        defaultDomain="work"
        project={project}
        enterKeyMode="enter"
        running={false}
        onRun={async () => {}}
        onRefresh={async () => {}}
        onSettings={() => {}}
      />
      {agent.selection && (
        <RightAgentWorkTab
          agent={agent}
          refreshSignal={0}
          project={project}
          onOpenFile={() => {
            throw Error("不得在其他项目打开同名文件");
          }}
        />
      )}
    </>
  );
}
function setupView(state: LiteView) {
  const lite = vi.fn(async (_req: LiteRequest) => state);
  const { restore } = installMockVeloomClient({ loom2: { core: { lite } } });
  render(<Host />);
  return { lite, restore };
}
afterEach(cleanup);

describe("Loomi 独立交付与续改", () => {
  it("一次交付一张主卡，按版本编辑完整表格并从同一成果发起后续请求", async () => {
    const turn = {
      id: "turn",
      role: "assistant_reply" as const,
      text: "报价已整理",
      domain: "work" as const,
      createdAt: 1,
      unread: false,
    };
    const card: LiteCardView = {
      id: "result",
      title: "报价与邮件",
      turnId: turn.id,
      state: "open",
      preparedSummary: "",
      statusBadge: "已生成",
      domain: "work",
      updatedAt: 1,
      citations: [],
      facts: [],
      facets: {
        execution: { projectId: "original" },
        tables: [
          {
            id: "sheet",
            title: "运费明细",
            revision: 2,
            columns: [
              { key: "vendor", label: "供应商" },
              { key: "cost", label: "运费" },
            ],
            rows: [
              { vendor: "甲", cost: 3 },
              { vendor: "乙", cost: 1 },
            ],
          },
        ],
        artifacts: [
          {
            id: "book",
            title: "报价.xlsx",
            filePath: "/old/报价.xlsx",
            revision: 4,
            kind: "document",
            projectId: "original",
          },
        ],
        replyDrafts: [
          { id: "mail", revision: 1, subject: "草稿", channel: "email", bodyText: "请调整", sourceRef: "" },
        ],
      },
    };
    const state = { work: [], cards: [card], turns: [turn], gaps: [] };
    expect(collectLoomiMatters(state)).toHaveLength(0);
    const { lite, restore } = setupView(state);
    try {
      const log = within(await screen.findByRole("log"));
      expect(log.getAllByRole("region")).toHaveLength(1);
      fireEvent.click(log.getByText("运费明细"));
      fireEvent.click(await screen.findByRole("button", { name: /运费 ↕/ }));
      fireEvent.click(screen.getByRole("button", { name: "编辑表格" }));
      fireEvent.change(await screen.findByLabelText("第 2 行 运费"), { target: { value: "6" } });
      fireEvent.click(screen.getByRole("button", { name: "保存表格" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith({
          op: "edit",
          cardId: "result",
          productId: "sheet",
          revision: 2,
          bodyText: JSON.stringify([
            { vendor: "甲", cost: 3 },
            { vendor: "乙", cost: 6 },
          ]),
        })
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const area = screen.getByLabelText("给 Loomi 发消息");
      fireEvent.change(area, { target: { value: "再算一次" } });
      fireEvent.keyDown(area, { key: "Enter" });
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith(
          expect.objectContaining({
            op: "chat",
            text: "再算一次",
            productId: "sheet",
            productRevision: 2,
            focusedCardId: "result",
          })
        )
      );
      fireEvent.click(log.getByText("报价.xlsx"));
      fireEvent.click(await screen.findByRole("button", { name: "另存为" }));
      await waitFor(() =>
        expect(lite).toHaveBeenCalledWith({
          op: "saveProduct",
          cardId: "result",
          productId: "book",
          revision: 4,
        })
      );
      fireEvent.click(log.getByText("草稿"));
      await screen.findByText("回信草稿", { selector: "strong" });
      expect(screen.queryByRole("button", { name: "发送前核对" })).toBeNull();
    } finally {
      restore();
    }
  });
  it("历史表格只有预览行时不会把片段当成全表复制或保存", async () => {
    const turn = {
      id: "t",
      role: "assistant_reply" as const,
      text: "明细",
      domain: "work" as const,
      createdAt: 1,
      unread: false,
    };
    const { restore } = setupView({
      turns: [turn],
      cards: [
        {
          id: "old",
          turnId: "t",
          title: "旧表",
          statusBadge: "",
          domain: "work",
          state: "open",
          updatedAt: 1,
          preparedSummary: "",
          citations: [],
          facts: [],
          facets: {
            tables: [
              {
                id: "p",
                title: "部分结果",
                columns: [{ key: "v", label: "金额" }],
                rows: [{ v: 1 }],
                totalRows: 11,
              },
            ],
          },
        },
      ],
      work: [],
      gaps: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      expect(log.getByRole("button", { name: "复制表格" }).hasAttribute("disabled")).toBe(true);
      fireEvent.click(log.getByText("部分结果"));
      await screen.findByText(/仅载入 1 行/);
      expect(screen.queryByRole("button", { name: "编辑表格" })).toBeNull();
    } finally {
      restore();
    }
  });
  it("在同一成果的前后版本间定位，历史版本不开放复制之外的修改", async () => {
    const make = (revision: number): LiteCardView => ({
      id: "result-" + revision,
      title: "报价",
      turnId: "turn-" + revision,
      state: revision === 1 ? "superseded" : "open",
      preparedSummary: "",
      statusBadge: "已生成",
      domain: "work",
      updatedAt: revision,
      citations: [],
      facts: [],
      facets: {
        execution: { previousCardId: revision === 2 ? "result-1" : undefined },
        tables: [
          {
            id: "table",
            title: "报价表",
            revision,
            columns: [{ key: "price", label: "单价" }],
            rows: [{ price: revision * 10 }],
          },
        ],
      },
    });
    const cards = [make(1), make(2)];
    const { restore, lite } = setupView({
      cards,
      turns: cards.map((card) => ({
        id: card.turnId!,
        text: "结果",
        role: "assistant_reply",
        domain: "work",
        createdAt: card.updatedAt,
        unread: false,
      })),
      gaps: [],
      work: [],
    });
    try {
      const log = within(await screen.findByRole("log"));
      fireEvent.click(log.getAllByText("报价表")[1]);
      expect(await screen.findByRole("button", { name: "编辑表格" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "上一版" }));
      expect(screen.queryByRole("button", { name: "编辑表格" })).toBeNull();
      expect(screen.getByText("报价表 · v1")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "查看新版" }));
      expect(screen.getByText("报价表 · v2")).toBeTruthy();
      expect(lite.mock.calls.map(([r]) => r.op)).toEqual(["view"]);
    } finally {
      restore();
    }
  });
});
