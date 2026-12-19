import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DeliveryReceipt, DeliveryReview } from "@veloom/shared/LoomDelivery";
import type { LiteCardView, LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { ProactiveAgentView, type LoomiProps } from "./ProactiveAgentView.js";
import { RightAgentWorkTab } from "./RightAgentWorkTab.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { LoomiMattersPanel } from "./LoomiMattersPanel.js";

const snapshot = createEmptyCoreState();
snapshot.options.enabled = true;
snapshot.background = { running: true, independent: false, waiting: 0 };

type HostProps = { active?: boolean; signal?: number } & Partial<
  Pick<
    LoomiProps,
    | "snapshot"
    | "loomiAppearance"
    | "onUpdateLoomiAppearance"
    | "rightPaneOpen"
    | "onToggleRightPane"
    | "onSettings"
    | "running"
    | "scopeRequest"
    | "loadError"
  >
>;
function Host({ active = true, signal = 0, ...props }: HostProps) {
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
        {...props}
      />
      {agent.selection ? (
        <RightAgentWorkTab
          agent={agent}
          refreshSignal={signal}
          onShowWorkbench={props.rightPaneOpen ? () => agent.focus() : undefined}
        />
      ) : (
        props.rightPaneOpen && (
          <LoomiMattersPanel
            agent={agent}
            refreshSignal={signal}
            onOpenFiles={() => {}}
            onOpenCatalog={() => {}}
            onOpenChanges={() => {}}
            onOpenTerminal={() => {}}
          />
        )
      )}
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
  vi.restoreAllMocks();
  window.localStorage.removeItem("veloom.loomi.firstHintSeen");
});
function setup(view = current, props: HostProps = {}) {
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
  const setEnabled = vi.fn(async () => {});
  const cancel = vi.fn(async () => {});
  const mock = installMockVeloomClient({
    loom2: {
      core: {
        controlBackground,
        setEnabled,
        cancel,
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
  const { rerender } = render(<Host {...props} />);
  return {
    submit,
    setEnabled,
    cancel,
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

const empty: LiteView = { turns: [], cards: [], work: [], gaps: [] };
const firstHint = "启用后，直接告诉我跟进什么、何时汇报。";

describe("Loomi 初次启用与轻量浮层", () => {
  it("等待状态和对话加载，严格模式重放与普通刷新保留当次提示，重开不再展示", async () => {
    const disabled = createEmptyCoreState();
    const onUpdateLoomiAppearance = vi.fn();
    const { rerender, setEnabled } = setup(empty, { active: false });
    const page = (state: LoomiProps["snapshot"], active = true) => (
      <StrictMode>
        <Host active={active} snapshot={state} onUpdateLoomiAppearance={onUpdateLoomiAppearance} />
      </StrictMode>
    );
    rerender(page(null));
    await screen.findByLabelText("自定义 Loomi 形象");
    expect(screen.queryByText(firstHint)).toBeNull();
    rerender(page(disabled));
    expect(screen.getAllByText(firstHint)).toHaveLength(1);
    rerender(page({ ...disabled }));
    expect(screen.getAllByText(firstHint)).toHaveLength(1);
    rerender(page(disabled, false));
    rerender(page(disabled));
    const enable = await screen.findByRole("button", { name: "启用 Loomi" });
    expect(screen.queryByText(firstHint)).toBeNull();
    fireEvent.click(enable);
    await waitFor(() => expect(setEnabled).toHaveBeenCalledExactlyOnceWith(true));
    rerender(page(snapshot));
    rerender(page(disabled));
    expect(screen.queryByText(firstHint)).toBeNull();
  });

  it("后台载入不会消耗首次提示", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const disabled = createEmptyCoreState();
    const { rerender } = setup(empty, { snapshot: disabled });
    await screen.findByRole("button", { name: "启用 Loomi" });
    rerender(<Host active={false} />);
    hidden.mockRestore();
    rerender(<Host snapshot={disabled} />);
    expect(await screen.findByText(firstHint)).toBeTruthy();
  });

  it("已启用空白页可进入视野，再关闭也不会出现首次提示", async () => {
    const onSettings = vi.fn();
    const { rerender } = setup(empty, { onSettings });
    fireEvent.click(await screen.findByRole("button", { name: "选择读取范围" }));
    expect(onSettings).toHaveBeenCalledExactlyOnceWith("sources");
    expect(screen.queryByText(firstHint)).toBeNull();
    rerender(<Host snapshot={createEmptyCoreState()} />);
    expect(screen.queryByText(firstHint)).toBeNull();
  });

  it("历史工作或对话都会阻止首次提示，即使后续清空", async () => {
    const disabled = createEmptyCoreState();
    const { rerender, lite } = setup({ ...empty, work: [work] }, { snapshot: disabled });
    await screen.findByRole("button", { name: "启用 Loomi" });
    expect(screen.queryByText(firstHint)).toBeNull();
    lite.mockResolvedValueOnce(empty);
    rerender(<Host active={false} />);
    rerender(<Host snapshot={disabled} />);
    await screen.findByRole("button", { name: "启用 Loomi" });
    expect(screen.queryByText(firstHint)).toBeNull();
  });

  it.each([empty, current])("两种头像入口都只打开同一层形象选项 %#", async (view) => {
    const onUpdateLoomiAppearance = vi.fn();
    const { controlBackground, deliveryIssue, setEnabled } = setup(view, { onUpdateLoomiAppearance });
    const face = await screen.findByRole("button", { name: "自定义 Loomi 形象" });
    const bar = within(screen.getByRole("banner"));
    expect(bar.getAllByRole("button")).toHaveLength(view.turns.length ? 2 : 1);
    expect(face.querySelector("svg")?.getAttribute("width")).toBe(view.turns.length ? "60" : "108");
    fireEvent.click(face);
    const picker = within(screen.getByRole("dialog", { name: "Loomi 形象" }));
    expect(picker.getAllByRole("radiogroup")).toHaveLength(3);
    expect(picker.getAllByRole("radio")).toHaveLength(15);
    expect(picker.getByText("轻盈浅笑")).toBeTruthy();
    expect(picker.queryByText("表情与侧栏图标")).toBeNull();
    expect(picker.queryByText("思考活跃")).toBeNull();
    expect(picker.queryByText("暂停自动更新 1 小时")).toBeNull();
    fireEvent.click(picker.getByRole("radio", { name: "云尾狐" }));
    fireEvent.click(picker.getByRole("radio", { name: "暖云桃" }));
    fireEvent.click(picker.getByRole("radio", { name: "精致小嘴" }));
    fireEvent.click(picker.getByRole("button", { name: /切换侧栏图标/ }));
    expect(onUpdateLoomiAppearance.mock.calls).toEqual([
      [{ species: "foxy" }],
      [{ palette: "peach" }],
      [{ mouth: "cat" }],
      [{ iconStyle: "smile" }],
    ]);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(face);
    expect(controlBackground).not.toHaveBeenCalled();
    expect(deliveryIssue).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("运行时从视野停止更新，暂停后从同一入口恢复", async () => {
    const { rerender, cancel, controlBackground } = setup(current, { running: true });
    await screen.findByRole("log");
    expect(screen.queryByLabelText("停止")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /视野/ }));
    fireEvent.click(screen.getByRole("button", { name: "停止更新" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    rerender(
      <Host
        snapshot={{
          ...snapshot,
          background: {
            running: false,
            independent: true,
            waiting: 0,
            userPaused: true,
            pausedUntil: new Date(now + 3600000).toISOString(),
          },
        }}
      />
    );
    const resume = screen.getByRole("button", { name: "恢复自动更新" });
    await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(resume);
    await waitFor(() => expect(controlBackground).toHaveBeenCalledExactlyOnceWith("resume"));
  });

  it("顶栏仅保留视野与右侧栏纯图标入口，展开右栏后默认呈现事项卡与降权的本地空间工具", async () => {
    const onToggleRightPane = vi.fn();
    const { rerender } = setup(current, { rightPaneOpen: false, onToggleRightPane });
    const scopeBtn = await screen.findByRole("button", { name: /视野/ });
    expect(scopeBtn.textContent).toBe("");
    expect(screen.queryByRole("button", { name: /跟进/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "活动" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开右侧栏" }));
    expect(onToggleRightPane).toHaveBeenCalledTimes(1);
    rerender(
      <Host
        rightPaneOpen
        onToggleRightPane={onToggleRightPane}
        loomiAppearance={{ species: "miu", palette: "mint", mouth: "smile", iconStyle: "eyes" }}
      />
    );
    expect(document.querySelector('[data-palette="mint"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "展开右侧栏" })).toBeNull();
    expect(screen.getByRole("toolbar", { name: "事项筛选" })).toBeTruthy();
    const toolsBar = screen.getByLabelText("本地空间工具");
    expect(within(toolsBar).getByRole("button", { name: "本地文件" })).toBeTruthy();
    expect(within(toolsBar).getByRole("button", { name: "内容索引" })).toBeTruthy();
    expect(within(toolsBar).getByRole("button", { name: "变更" })).toBeTruthy();
    expect(within(toolsBar).getByRole("button", { name: "终端" })).toBeTruthy();
  });
});

describe("私有动态与工作右栏", () => {
  it("保存本机记录只写原件，失败保留输入，返回对话仍引用原简报和原范围", async () => {
    const { lite, submit } = setup();
    fireEvent.click(await screen.findByText("一起安排这 2 项"));
    fireEvent.change(screen.getByLabelText("给 Loomi 发消息"), { target: { value: "第一项先放着" } });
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
    const chat = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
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
  it("从消息直接打开指定回信，返回事项详情概览，再回到右栏事项卡列表直达同一封草稿", async () => {
    const other = {
      ...card.facets.replyDrafts![0],
      id: "other",
      recipient: "second@example.org",
      bodyText: "仅第二封的内容",
    };
    const { deliveryIssue, deliveryReview } = setup(
      {
        ...current,
        cards: [{ ...card, facets: { ...card.facets, replyDrafts: [card.facets.replyDrafts![0], other] } }],
      },
      { rightPaneOpen: true }
    );
    const log = within(await screen.findByRole("log"));
    fireEvent.click(await log.findByText(/second@example.org/));
    expect(await screen.findByText("仅第二封的内容")).toBeTruthy();
    expect(screen.queryByText("建议分期实施。")).toBeNull();
    expect(screen.queryByText("标记完成")).toBeNull();
    fireEvent.click(screen.getByLabelText("返回概览"));
    expect(screen.getByText("事项详情")).toBeTruthy();
    expect(screen.getByText("标记完成")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("返回事项列表"));
    const mattersToolbar = screen.getByRole("toolbar", { name: "事项筛选" });
    fireEvent.click(within(mattersToolbar).getByRole("button", { name: /草稿与方案/ }));
    const matterButtons = screen.getAllByRole("button", { name: /second@example.org/ });
    fireEvent.click(matterButtons[matterButtons.length - 1]);
    expect(await screen.findByText("仅第二封的内容")).toBeTruthy();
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
    expect(screen.queryByLabelText("更多")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /视野/ }));
    fireEvent.click(await screen.findByRole("button", { name: "暂停自动更新 1 小时" }));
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
      loomiPopup: {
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
    render(<LoomiDialog />);
    const input = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "进展如何" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(chat).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("这是这次的回复");
    expect(chat).toHaveBeenCalledExactlyOnceWith(
      "进展如何",
      "personal",
      expect.objectContaining({ requestId: expect.any(String) })
    );
    fireEvent.change(input, { target: { value: "不要发出去" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(hide).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("这是这次的回复")).toBeNull();
    expect(input.value).toBe("不要发出去");
    expect(lite).not.toHaveBeenCalled();
  });

  it("右栏事项卡聚合真实待办、草稿与建议，自动隐藏等待他人回复、常规关注与已完成项", async () => {
    const { lite } = setup(current, { rightPaneOpen: true });
    await screen.findByText("1.");
    const toolbar = screen.getByRole("toolbar", { name: "事项筛选" });
    const todoTab = within(toolbar).getByRole("button", { name: /待办/ });
    expect(todoTab.textContent).toBe("待办2");
    expect(screen.getByText("未发布内容")).toBeTruthy();
    expect(screen.queryByText("等待材料")).toBeNull();
    expect(screen.queryByText("完结任务")).toBeNull();
    expect(screen.queryByText("常规关注")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "完成 未发布内容" }));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith({ op: "update", revision: 5, workId: "quiet", progress: "done" })
    );
  });

  it("一段指令保留简报范围，不自行生成待办、确认或执行", async () => {
    const { lite, deliveryIssue } = setup();
    fireEvent.click(await screen.findByText("一起安排这 2 项"));
    const input = screen.getByLabelText("给 Loomi 发消息");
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
    expect(screen.getByRole("button", { name: "回到对话" })).toBeTruthy();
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

  it("空态一键填入示例指令，对话模式支持文件直挂与转待办，右栏支持内联改期与一键复制回信", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { lite, rerender } = setup(empty);
    const starter = await screen.findByRole("button", { name: /整理今天工作区的重点进展/ });
    fireEvent.click(starter);
    const chatInput = screen.getByLabelText("给 Loomi 发消息") as HTMLTextAreaElement;
    expect(chatInput.value).toBe("整理今天工作区的重点进展");

    expect(screen.getByRole("button", { name: "添加文件" })).toBeTruthy();
    fireEvent.drop(chatInput, { dataTransfer: { files: [new File(["预算"], "预算.md")] } });
    expect(screen.getByText("预算.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "转为待办" }));
    expect((screen.getByLabelText("记录待办") as HTMLTextAreaElement).value).toBe("整理今天工作区的重点进展");
    fireEvent.click(screen.getByLabelText("保存待办"));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "create",
          title: "整理今天工作区的重点进展",
          paths: ["/example/预算.md"],
        })
      )
    );

    lite.mockResolvedValue(current);
    rerender(<Host signal={1} />);
    fireEvent.click(await screen.findByText("1."));
    fireEvent.click(screen.getByRole("button", { name: /设置截止时间|调整截止时间/ }));
    fireEvent.click(await screen.findByRole("button", { name: "明天 09:30" }));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "update",
          workId: "work",
          revision: 5,
          dueAt: expect.any(Number),
        })
      )
    );
    fireEvent.click(screen.getByRole("button", { name: "内联编辑工作" }));
    const editCard = screen.getByRole("group", { name: "编辑工作" });
    expect(editCard.closest(".lc")).toBeNull();
    const titleInput = screen.getByLabelText("工作内容");
    expect(titleInput.getAttribute("data-vl-primitive")).toBe("input");
    fireEvent.change(titleInput, { target: { value: "预算终审会议" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "update",
          workId: "work",
          title: "预算终审会议",
        })
      )
    );
    fireEvent.click(screen.getByText("预算安排"));
    fireEvent.click(await screen.findByRole("button", { name: "复制草稿" }));
    expect(writeText).toHaveBeenCalledWith("主题：预算安排\n\n建议分期实施。");
  });

  it("快捷小窗支持钉住防失焦清空、新建待办及一键跳回主窗口审阅", async () => {
    const open = vi.fn(async () => {});
    const setPinned = vi.fn(async (pinned: boolean) => ({ pinned }));
    const createTodo = vi.fn(async ({ title }: { title: string }) => ({ workId: "w-new", title }));
    const chat = vi.fn(async () => ({
      text: "已为你起草好回信草稿。",
      target: { cardId: "card-1", productId: "draft-1", label: "在主窗口审阅回信草稿" },
    }));
    const mock = installMockVeloomClient({
      loomiPopup: {
        hide: async () => {},
        setPinned,
        open,
        createTodo,
        chat,
        context: async () => ({
          enabled: true,
          readsRecords: true,
          pinned: false,
          project: null,
          domain: "work",
          enterKeyMode: "enter",
          appearance: undefined,
          theme: "light",
        }),
      },
    });
    restore = mock.restore;
    render(<LoomiDialog />);

    const input = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "钉住小窗" }));
    await waitFor(() => expect(setPinned).toHaveBeenCalledWith(true));

    fireEvent.change(input, { target: { value: "帮我回封确认邮件" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("已为你起草好回信草稿。");

    fireEvent.blur(window);
    expect(screen.getByText("已为你起草好回信草稿。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "在主窗口审阅回信草稿" }));
    expect(open).toHaveBeenCalledWith({
      cardId: "card-1",
      productId: "draft-1",
    });

    fireEvent.click(screen.getByRole("button", { name: "记一条" }));
    fireEvent.click(screen.getByLabelText("记录方式"));
    fireEvent.click(screen.getByText("新建待办"));
    fireEvent.change(screen.getByLabelText("记录待办"), { target: { value: "周五复核报价单" } });
    fireEvent.click(screen.getByLabelText("保存待办"));
    await waitFor(() =>
      expect(createTodo).toHaveBeenCalledWith(
        expect.objectContaining({ title: "周五复核报价单", domain: "work" })
      )
    );
    expect(await screen.findByRole("button", { name: "在主窗口查看这项待办" })).toBeTruthy();
  });

  it("发送消息后立即清空输入框并展示乐观消息与思考动画气泡，发送失败时回填原输入", async () => {
    let resolveChat!: (value: LiteView) => void;
    let rejectChat!: (reason: Error) => void;
    const { lite } = setup(empty);
    const input = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;

    lite.mockImplementationOnce(
      () =>
        new Promise<LiteView>((resolve) => {
          resolveChat = resolve;
        })
    );
    fireEvent.change(input, { target: { value: "帮我看看今天有什么重点" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // 立即清空输入框，对话区立刻出现用户消息与 Loomi 思考动画气泡
    expect(input.value).toBe("");
    const log = await screen.findByRole("log", { name: "Loomi 对话" });
    expect(within(log).getByText("帮我看看今天有什么重点")).toBeTruthy();
    expect(within(log).getByRole("status", { name: /Loomi 正在/ })).toBeTruthy();

    resolveChat({
      ...empty,
      turns: [
        {
          id: "u1",
          role: "user",
          text: "帮我看看今天有什么重点",
          createdAt: now,
          domain: "work",
          unread: false,
        },
        {
          id: "a1",
          role: "assistant_reply",
          text: "今天有 1 项预算复核待确认。",
          createdAt: now + 1000,
          domain: "work",
          unread: false,
        },
      ],
    });
    expect(await screen.findByText("今天有 1 项预算复核待确认。")).toBeTruthy();
    expect(screen.queryByRole("status", { name: /Loomi 正在/ })).toBeNull();

    // 发送失败时自动把未成功发送的文本回填回输入框，防止丢失
    lite.mockImplementationOnce(
      () =>
        new Promise<LiteView>((_, reject) => {
          rejectChat = reject;
        })
    );
    fireEvent.change(input, { target: { value: "如果网络断了呢" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");
    rejectChat(new Error("模型连接超时"));
    await screen.findByText(/模型连接超时/);
    expect(input.value).toBe("如果网络断了呢");
  });

  it("LoomiDialog composer expands on multiline input, collapses when cleared, and highlights file drag-over", async () => {
    const mock = installMockVeloomClient({
      quickInbox: {
        getDroppedFilePaths: vi.fn(() => ["/tmp/demo-brief.pdf"]),
      },
      loomiPopup: {
        context: vi.fn().mockResolvedValue({
          enabled: true,
          readsRecords: true,
          pinned: false,
          project: null,
          domain: "work",
          enterKeyMode: "enter",
          appearance: undefined,
          theme: "light",
        }),
      },
    });
    restore = mock.restore;
    render(<LoomiDialog />);

    const input = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    const line = input.parentElement as HTMLElement;
    const box = line.parentElement as HTMLElement;
    expect(box.className).not.toMatch(/boxExpanded/);
    expect(line.className).not.toMatch(/lineExpanded/);

    fireEvent.change(input, { target: { value: "第一行需求\n第二行补充说明" } });
    await waitFor(() => {
      expect(box.className).toMatch(/boxExpanded/);
      expect(line.className).toMatch(/lineExpanded/);
    });

    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => {
      expect(box.className).not.toMatch(/boxExpanded/);
      expect(line.className).not.toMatch(/lineExpanded/);
    });

    fireEvent.dragOver(box, { dataTransfer: { types: ["Files"], files: [] } });
    expect(box.className).toMatch(/dragActive/);

    fireEvent.drop(box, {
      dataTransfer: { types: ["Files"], files: [new File(["hello"], "demo-brief.pdf")] },
    });
    expect(box.className).not.toMatch(/dragActive/);
    expect(await screen.findByText("demo-brief.pdf")).toBeTruthy();
  });

  it("自定义伙伴名称实时同步到顶栏状态胶囊、输入框提示与视野标题", async () => {
    const onUpdateLoomiAppearance = vi.fn();
    const { rerender } = setup(current, { onUpdateLoomiAppearance });
    const face = await screen.findByRole("button", { name: "自定义 Loomi 形象" });
    fireEvent.click(face);
    const picker = within(screen.getByRole("dialog", { name: "Loomi 形象" }));
    fireEvent.click(picker.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" }));
    const input = picker.getByRole("textbox", { name: "修改伙伴名称" });
    fireEvent.change(input, { target: { value: "BayMax" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onUpdateLoomiAppearance).toHaveBeenLastCalledWith({ name: "BayMax" });
    rerender(
      <Host
        onUpdateLoomiAppearance={onUpdateLoomiAppearance}
        loomiAppearance={{
          species: "miu",
          palette: "sky",
          mouth: "smile",
          iconStyle: "eyes",
          name: "BayMax",
        }}
      />
    );
    expect(screen.getByRole("button", { name: "自定义 BayMax 形象" }).textContent).toContain("BayMax");
    expect(screen.getByLabelText("给 BayMax 发消息").getAttribute("placeholder")).toBe(
      "给 BayMax 发消息或直接语音吩咐…"
    );
    fireEvent.click(screen.getByRole("button", { name: /视野/ }));
    expect(screen.getByRole("dialog", { name: "BayMax 视野" })).toBeTruthy();
  });
});
