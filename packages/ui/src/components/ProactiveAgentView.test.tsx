import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { LiteCardView, LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import type { DeliveryReceipt, DeliveryReview } from "@veloom/shared/LoomDelivery";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { VeloDialog } from "./VeloDialog.js";
import { RightAgentWorkTab } from "./RightAgentWorkTab.js";

const snapshot = createEmptyCoreState();
snapshot.options.enabled = true;

function Host({ active = true, signal = 0 }: { active?: boolean; signal?: number }) {
  const agent = useProactiveAgent(active, signal);
  return active ? (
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
      {agent.selection && <RightAgentWorkTab agent={agent} refreshSignal={signal} />}
    </>
  ) : null;
}

const now = Date.now();
const work: LiteWorkView = {
  id: "work",
  revision: 5,
  kind: "owner_todo",
  domain: "work",
  title: "会议安排",
  note: "补齐会议安排",
  progress: "open",
  muted: false,
  paths: [],
  citations: [],
  updatedAt: now,
};
const citation = {
  originalId: "o",
  text: "项目组规定预算不得超过 120 万元。",
  quote: "120 万元",
  title: "项目批复",
  at: now,
};
const card: LiteCardView = {
  id: "card",
  workId: "work",
  title: "预算复核",
  turnId: "turn",
  domain: "work",
  state: "open",
  updatedAt: now,
  statusBadge: "待决定",
  preparedSummary: "已准备回复",
  citations: [],
  facts: [{ id: "fact", text: "预算上限 120 万", validFrom: now, createdAt: now, citations: [citation] }],
  facets: {
    advice: { summary: "建议分期" },
    sensitive: "含内部价格",
    replyDrafts: [
      {
        id: "draft",
        revision: 2,
        channel: "email",
        subject: "预算安排",
        recipient: "a@example.org",
        sourceRef: "o",
        bodyText: "建议分期实施。",
      },
    ],
  },
};
const current: LiteView = {
  work: [
    work,
    { ...work, id: "quiet", title: "个人核对", muted: true },
    { ...work, id: "pending", kind: "awaiting_other", title: "等待材料" },
    { ...work, id: "done", progress: "done", title: "完结任务" },
    { ...work, id: "watch", kind: "standing_watch", title: "常规关注" },
  ],
  turns: [
    {
      id: "turn",
      role: "assistant_proactive",
      text: "今天有两件工作",
      createdAt: now,
      domain: "work",
      unread: false,
    },
  ],
  cards: [
    card,
    { ...card, id: "second", title: "开会准备", workId: undefined },
    { ...card, id: "new", state: "prepared", workId: "quiet", title: "未发布内容" },
  ],
  gaps: [],
};
const item = { id: "card", revision: 2, proposal: "draft" };
const review: DeliveryReview = {
  item,
  reviewId: "review-1",
  target: "a@example.org",
  body: "建议分期实施。",
  title: "预算安排",
  subject: "预算安排",
  from: "me@example.org",
  thread: "thread-1",
  risk: "请核对预算",
  kind: "draft",
  channel: "mail_reply",
  expiresAt: new Date(now + 600000).toISOString(),
};
const receipt: DeliveryReceipt = {
  item,
  status: "unknown",
  ticket: "ticket",
  kind: "draft",
  detail: "等待核对",
  notBefore: new Date(now).toISOString(),
  expiresAt: review.expiresAt,
  updatedAt: new Date(now).toISOString(),
};
let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});
function setup(view = current) {
  const lite = vi.fn(async (_: LiteRequest) => view);
  const deliveryReview = vi.fn(async () => review);
  const deliveryList = vi.fn(async (): Promise<DeliveryReceipt[]> => []);
  const deliveryIssue = vi.fn(async () => receipt);
  const deliveryBatch = vi.fn(async () => [
    { reviewId: review.reviewId, receipt },
    {
      reviewId: "review-2",
      receipt: { ...receipt, ticket: "ticket-2", item: { ...item, proposal: "draft-2" } },
    },
  ]);
  const deliveryVerify = vi.fn(async () => receipt);
  const submit = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }));
  const controlBackground = vi.fn(async () => {});
  const mock = installMockVeloomClient({
    loom2: {
      core: {
        controlBackground,
        lite,
        deliveryReview,
        deliveryIssue,
        deliveryList,
        deliveryVerify,
        deliveryBatch,
      },
    },
    quickInbox: { submit, getDroppedFilePaths: () => ["/example/预算.md"] },
  });
  restore = mock.restore;
  const { rerender } = render(<Host />);
  return {
    submit,
    controlBackground,
    lite,
    deliveryIssue,
    deliveryReview,
    deliveryList,
    deliveryVerify,
    deliveryBatch,
    rerender,
  };
}

describe("私有动态与工作右栏", () => {
  it("保存本机记录只写原件，失败保留输入，返回对话仍引用原简报和原范围", async () => {
    const { lite, submit } = setup();
    fireEvent.click(await screen.findByText("一起安排这 2 项"));
    fireEvent.change(screen.getByLabelText("给 Velo 发消息"), { target: { value: "第一项先放着" } });
    fireEvent.click(screen.getByRole("button", { name: "记一条" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "文件先留在这里" } });
    fireEvent.drop(screen.getByRole("textbox"), { dataTransfer: { files: [new File(["预算"], "预算.md")] } });
    fireEvent.click(screen.getByRole("button", { name: "选择范围，当前为工作" }));
    fireEvent.click(screen.getByText("个人"));
    submit.mockResolvedValueOnce({ ok: false, error: "无法写入" });
    fireEvent.click(screen.getByLabelText("保存记录"));
    await screen.findByText("无法写入");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("文件先留在这里");
    expect(screen.getByText("预算.md")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("保存记录"));
    const chat = (await screen.findByLabelText("给 Velo 发消息")) as HTMLTextAreaElement;
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        domainScope: "personal",
        text: "文件先留在这里",
        files: [{ path: "/example/预算.md", copyToProject: false }],
      })
    );
    expect(chat.value).toBe("第一项先放着");
    expect(lite.mock.calls.map(([r]) => r.op)).toEqual(["view"]);
    fireEvent.keyDown(chat, { key: "Enter" });
    await waitFor(() =>
      expect(lite).toHaveBeenLastCalledWith(
        expect.objectContaining({
          op: "chat",
          domain: "work",
          focusedTurnId: "turn",
          focusedCardIds: ["card", "second"],
        })
      )
    );
  });
  it("从消息直接打开指定回信，返回工作概览，再从活动进入同一封信", async () => {
    const other = {
      ...card.facets.replyDrafts![0],
      id: "other",
      recipient: "second@example.org",
      bodyText: "仅第二封的内容",
    };
    const { deliveryIssue, deliveryReview } = setup({
      ...current,
      cards: [{ ...card, facets: { ...card.facets, replyDrafts: [card.facets.replyDrafts![0], other] } }],
    });
    fireEvent.click(await screen.findByText(/second@example.org/));
    expect(await screen.findByText("仅第二封的内容")).toBeTruthy();
    expect(screen.queryByText("建议分期实施。")).toBeNull();
    expect(screen.queryByText("标记完成")).toBeNull();
    fireEvent.click(screen.getByLabelText("返回概览"));
    expect(screen.getByText("标记完成")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("收起右侧栏"));
    fireEvent.click(screen.getByLabelText("活动"));
    const history = within(await screen.findByRole("dialog", { name: "活动" }));
    fireEvent.click(await history.findByText(/second@example.org/));
    expect(screen.getByText("仅第二封的内容")).toBeTruthy();
    expect(deliveryReview).not.toHaveBeenCalled();
    expect(deliveryIssue).not.toHaveBeenCalled();
  });
  it("对话只预览前两封回信，概览可直接打开其余同名草稿", async () => {
    const replyDrafts = ["a", "b", "c"].map((id) => ({
      ...card.facets.replyDrafts![0],
      id,
      recipient: id + "@example.org",
      bodyText: "回复给 " + id,
    }));
    const { deliveryIssue } = setup({
      ...current,
      cards: [{ ...card, facets: { ...card.facets, replyDrafts } }],
    });
    const log = within(await screen.findByRole("log"));
    expect(log.getAllByText("预算安排")).toHaveLength(2);
    expect(log.queryByText(/c@example.org/)).toBeNull();
    fireEvent.click(log.getByText("查看全部 3 份"));
    fireEvent.click(screen.getByText(/c@example.org/));
    expect(screen.getByText("回复给 c")).toBeTruthy();
    expect(deliveryIssue).not.toHaveBeenCalled();
  });
  it("选择方向、暂停自动更新都不会直接触发执行", async () => {
    const { lite, controlBackground, deliveryIssue, deliveryReview } = setup({
      ...current,
      cards: [
        { ...card, facets: { ...card.facets, advice: { options: [{ id: "split", title: "分期采购" }] } } },
      ],
    });
    fireEvent.click(await screen.findByText("分期采购"));
    expect(lite).toHaveBeenLastCalledWith({ op: "choose", cardId: "card", optionId: "split" });
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(await screen.findByText("暂停自动更新 1 小时"));
    await waitFor(() => expect(controlBackground).toHaveBeenCalledExactlyOnceWith("pause"));
    expect(deliveryReview).not.toHaveBeenCalled();
    expect(deliveryIssue).not.toHaveBeenCalled();
  });
  it("小窗不拉历史、不改主页面，隐藏时清空回复并保留尚未发出的草稿", async () => {
    const lite = vi.fn(async () => current);
    const hide = vi.fn(async () => {});
    const chat = vi.fn(async () => ({ text: "这是这次的回复" }));
    const mock = installMockVeloomClient({
      loom2: { core: { lite } },
      veloPopup: {
        hide,
        chat,
        context: async () => ({
          enabled: true,
          project: null,
          domain: "personal",
          enterKeyMode: "enter",
          appearance: undefined,
          theme: "light",
        }),
      },
    });
    restore = mock.restore;
    render(<VeloDialog />);
    const input = (await screen.findByLabelText("给 Velo 发消息")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "进展如何" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(chat).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("这是这次的回复");
    expect(chat).toHaveBeenCalledExactlyOnceWith("进展如何", "personal");
    fireEvent.change(input, { target: { value: "不要发出去" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(hide).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("这是这次的回复")).toBeNull();
    expect(input.value).toBe("不要发出去");
    expect(lite).not.toHaveBeenCalled();
  });

  it("按工作计数，显示静默和已备工作，排除关注和完成", async () => {
    const { lite } = setup();
    await screen.findByText("1.");
    expect(screen.queryByText("未发布内容")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /跟进.*3/ }));
    const todo = screen.getByRole("button", { name: /未完成/ });
    expect(todo.textContent).toBe("未完成 2");
    expect(screen.getByRole("button", { name: /等待回复/ }).textContent).toBe("等待回复 1");
    fireEvent.click(todo);
    expect(screen.getByText("未发布内容")).toBeTruthy();
    expect(screen.queryByText("完结任务")).toBeNull();
    expect(screen.queryByText("常规关注")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /等待回复/ }));
    fireEvent.click(screen.getByText("等待材料"));
    fireEvent.click(screen.getByText("标记完成"));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith({ op: "update", revision: 5, workId: "pending", progress: "done" })
    );
  });

  it("一段指令保留简报范围，不自行生成待办、确认或执行", async () => {
    const { lite, deliveryIssue } = setup();
    fireEvent.click(await screen.findByText("一起安排这 2 项"));
    const input = screen.getByLabelText("给 Velo 发消息");
    fireEvent.change(input, { target: { value: "第一项改期，第二项先放着" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "chat",
          focusedTurnId: "turn",
          focusedCardIds: ["card", "second"],
          text: "第一项改期，第二项先放着",
        })
      )
    );
    expect(lite.mock.calls.map(([r]) => r.op)).toEqual(["view", "chat"]);
    expect(deliveryIssue).not.toHaveBeenCalled();
  });

  it("手动待办可附文件，离开页面保留待办草稿", async () => {
    const { lite, rerender } = setup();
    await screen.findByText("1.");
    fireEvent.click(screen.getByRole("button", { name: "记一条" }));
    fireEvent.click(screen.getByLabelText("记录方式"));
    fireEvent.click(screen.getByText("新建待办"));
    fireEvent.change(screen.getByLabelText("记录待办"), { target: { value: "稍后查看" } });
    rerender(<Host active={false} />);
    rerender(<Host />);
    const input = await screen.findByLabelText("记录待办");
    fireEvent.drop(input, { dataTransfer: { files: [new File(["预算"], "预算.md")] } });
    expect(screen.getByText("预算.md")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("保存待办"));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "create",
          domain: "work",
          title: "稍后查看",
          paths: ["/example/预算.md"],
        })
      )
    );
    expect(lite.mock.calls.some(([r]) => r.op === "chat")).toBe(false);
  });

  it("核对引用原文，按事实标识更正，不影响手改回信", async () => {
    const { lite, deliveryIssue } = setup();
    fireEvent.click(await screen.findByText("1."));
    fireEvent.click(screen.getByText("记忆与依据"));
    fireEvent.click(screen.getByText("查看原文"));
    const original = screen.getByRole("dialog");
    expect(within(original).getByText("120 万元").tagName).toBe("MARK");
    fireEvent.keyDown(original, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByText("更正记忆"));
    fireEvent.change(screen.getByLabelText("更正内容"), { target: { value: "今年预算变为 125 万" } });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({ op: "correct", factId: "fact", text: "今年预算变为 125 万" })
      )
    );
    expect(deliveryIssue).not.toHaveBeenCalled();
  });

  it("只核对不签发，手动确认只提交一次凭证，未知结果只可核对", async () => {
    const { deliveryIssue, deliveryReview, deliveryList, deliveryVerify } = setup();
    fireEvent.click(await screen.findByText("1."));
    fireEvent.click(screen.getByText("预算安排"));
    fireEvent.click(await screen.findByText("发送前核对"));
    const confirm = await screen.findByText("确认发送…");
    expect(deliveryReview).toHaveBeenCalledWith(item);
    expect(deliveryIssue).not.toHaveBeenCalled();
    deliveryList.mockResolvedValue([receipt]);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    const verify = await screen.findByText("核对结果");
    expect(deliveryIssue).toHaveBeenCalledExactlyOnceWith({ reviewId: "review-1" });
    expect(screen.queryByText("发送前核对")).toBeNull();
    fireEvent.click(verify);
    await waitFor(() => expect(deliveryVerify).toHaveBeenCalledExactlyOnceWith("ticket"));
    expect(deliveryIssue).toHaveBeenCalledTimes(1);
  });

  it("同一卡片多封回信只取一次历史，显式勾选并分别核对对象", async () => {
    const original = card.facets.replyDrafts![0];
    const next = { ...original, id: "draft-2", subject: "预算抄送", recipient: "b@example.org" };
    const { deliveryBatch, deliveryIssue, deliveryReview, deliveryList } = setup({
      ...current,
      cards: [{ ...card, facets: { ...card.facets, replyDrafts: [original, next] } }],
    });
    deliveryReview.mockResolvedValueOnce(review).mockResolvedValueOnce({
      ...review,
      reviewId: "review-2",
      target: next.recipient,
      subject: next.subject,
      item: { ...item, proposal: next.id },
    });
    fireEvent.click(await screen.findByText("预算安排"));
    const actions = await screen.findAllByText("发送前核对");
    expect(deliveryList).toHaveBeenCalledTimes(1);
    fireEvent.click(actions[0]);
    const modal = within(screen.getByRole("dialog"));
    const checkboxes = modal.getAllByRole("checkbox");
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(modal.getByText("核对所选内容"));
    const confirm = await modal.findByText("确认2 项…");
    expect(modal.getByText("b@example.org", { selector: "strong" })).toBeTruthy();
    expect(deliveryBatch).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(deliveryBatch).toHaveBeenCalledExactlyOnceWith({ reviewIds: ["review-1", "review-2"] })
    );
    expect(deliveryIssue).not.toHaveBeenCalled();
  });

  it("编辑一封仅更新指定修订号，不触发交付", async () => {
    const { lite, deliveryIssue } = setup();
    fireEvent.click(await screen.findByText("1."));
    fireEvent.click(screen.getByText("预算安排"));
    fireEvent.click(screen.getByText("编辑"));
    const modal = within(screen.getByRole("dialog"));
    fireEvent.change(modal.getByLabelText("主题"), { target: { value: "请确认分期安排" } });
    fireEvent.click(modal.getByText("保存"));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith({
        op: "edit",
        cardId: "card",
        productId: "draft",
        revision: 2,
        subject: "请确认分期安排",
        bodyText: "建议分期实施。",
      })
    );
    expect(deliveryIssue).not.toHaveBeenCalled();
  });
});
