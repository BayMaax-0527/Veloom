import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { VeloDialog } from "./VeloDialog.js";

const snapshot = createEmptyCoreState();
snapshot.options.enabled = true;
snapshot.options.selection.captures = true;
const work: LiteWorkView = {
  id: "done",
  revision: 1,
  title: "报价核对",
  kind: "owner_todo",
  progress: "done",
  domain: "work",
  note: "",
  muted: false,
  paths: [],
  citations: [],
  updatedAt: 1,
};
const view: LiteView = {
  work: [work, { ...work, id: "home", domain: "personal" }],
  turns: [],
  cards: [],
  gaps: [],
};
const onSettings = vi.fn();
function Host({
  projectId = "a",
  signal = 0,
  defaultDomain = "work",
}: {
  projectId?: string;
  signal?: number;
  defaultDomain?: "work" | "personal";
}) {
  const agent = useProactiveAgent(true, signal, projectId);
  return (
    <>
      <button type="button" onClick={() => agent.focusWork("done")}>
        工作待办
      </button>
      <button type="button" onClick={() => agent.focusWork("home")}>
        个人待办
      </button>
      <button type="button" onClick={() => agent.focus()}>
        退出跟进
      </button>
      <ProactiveAgentView
        agent={agent}
        snapshot={snapshot}
        defaultDomain={defaultDomain}
        project={{ id: projectId, path: "/project", name: "项目" }}
        enterKeyMode="enter"
        running={false}
        onSettings={onSettings}
        onRefresh={async () => {}}
        onRun={async () => {}}
      />
    </>
  );
}

let restore: () => void;
afterEach(() => {
  cleanup();
  restore();
  window.sessionStorage.removeItem("veloom.velo.pendingAnswers");
  window.localStorage.removeItem("veloom.velo.firstHintSeen");
  vi.clearAllMocks();
});
function setup() {
  const lite = vi.fn(async (_request: LiteRequest) => view);
  const submit = vi.fn(
    async (): Promise<{ ok: boolean; entryId?: string; error?: string }> => ({ ok: true, entryId: "cap-1" })
  );
  restore = installMockVeloomClient({
    quickInbox: { submit, getDroppedFilePaths: () => ["/private/报价.txt"] },
    loom2: { core: { lite } },
  }).restore;
  return { lite, submit };
}
const input = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const write = (value: string) => fireEvent.change(input(), { target: { value } });
const drop = () => fireEvent.drop(input(), { dataTransfer: { files: [new File(["费用含税"], "报价.txt")] } });

describe("Loomi 的草稿与提交回执", () => {
  it("切换模式独立保留草稿，显式转存带走个人范围，失败可返回，成功只清原稿", async () => {
    const { submit } = setup();
    render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    click("记一条");
    write("已有工作记录");
    click("回到对话");
    click("选择范围，当前为工作");
    fireEvent.click(screen.getByText("个人"));
    write("家里的维修报价");
    drop();
    click("记一条");
    expect(input().value).toBe("已有工作记录");
    expect(screen.queryByText("报价.txt")).toBeNull();
    click("回到对话");
    click("仅记本机");
    expect(input().value).toBe("家里的维修报价");
    expect(screen.getByLabelText("选择范围，当前为个人")).toBeTruthy();
    submit.mockResolvedValueOnce({ ok: false, error: "写入失败" });
    click("保存记录");
    await screen.findByText("写入失败");
    click("回到对话");
    expect(input().value).toBe("家里的维修报价");
    click("仅记本机");
    click("保存记录");
    await screen.findByLabelText("给 Loomi 发消息");
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        domainScope: "personal",
        text: "家里的维修报价",
        files: [{ path: "/private/报价.txt", copyToProject: false }],
      })
    );
    expect(input().value).toBe("");
    expect(screen.queryByText("报价.txt")).toBeNull();
    click("记一条");
    expect(input().value).toBe("已有工作记录");
    expect(screen.getByLabelText("选择范围，当前为工作")).toBeTruthy();
  });
  it("转存去掉的文件仍留在原稿，已转存的正文不再出现", async () => {
    const { submit } = setup();
    render(<Host defaultDomain="personal" />);
    await screen.findByText("整理今天工作区的重点进展");
    write("只记正文");
    drop();
    click("仅记本机");
    click("移除 /private/报价.txt");
    click("保存记录");
    await screen.findByLabelText("给 Loomi 发消息");
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ domainScope: "personal", text: "只记正文", files: [] })
    );
    expect(input().value).toBe("");
    expect(screen.getByText("报价.txt")).toBeTruthy();
    expect(screen.getByLabelText("选择范围，当前为个人")).toBeTruthy();
  });
  it("从个人附件跳到已完成的工作，再切到个人事项，输入和范围分别保留", async () => {
    const { lite, submit } = setup();
    render(<Host defaultDomain="personal" />);
    await screen.findByText("整理今天工作区的重点进展");
    write("原稿");
    drop();
    click("工作待办");
    expect(input().value).toBe("");
    expect(screen.queryByText("报价.txt")).toBeNull();
    write("工作回复");
    click("个人待办");
    expect(input().value).toBe("");
    write("个人回复");
    click("工作待办");
    expect(input().value).toBe("工作回复");
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    expect(lite).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "chat", text: "工作回复", domain: "work", workId: "done" })
    );
    expect(submit).not.toHaveBeenCalled();
    click("个人待办");
    expect(input().value).toBe("个人回复");
    click("退出跟进");
    expect(input().value).toBe("原稿");
    expect(screen.getByText("报价.txt")).toBeTruthy();
    click("转为待办");
    click("保存待办");
    await waitFor(() => expect(input().value).toBe(""));
    expect(lite).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "create",
        title: "原稿",
        paths: ["/private/报价.txt"],
        domain: "personal",
      })
    );
  });
  it("两次回答失败后刷新重试，切换项目隔离，成功后同文新发可再次记入", async () => {
    const { lite, submit } = setup();
    const { rerender, unmount } = render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    write("费用含税吗");
    drop();
    click("发送时记在本机 · 本轮只附文件名");
    expect(onSettings).toHaveBeenCalledWith("sources");
    lite.mockRejectedValueOnce(Error("回答失败"));
    click("发送给 Loomi");
    fireEvent.keyDown(input(), { key: "Enter" });
    await screen.findByText("已记在本机，回答未完成");
    expect(lite).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "chat", text: "费用含税吗\n（关联文件：报价.txt）" })
    );
    rerender(<Host signal={1} />);
    await waitFor(() => expect(screen.queryByText("回答失败")).toBeNull());
    lite.mockRejectedValueOnce(Error("回答失败"));
    click("重试回答");
    await screen.findByText("回答失败");
    expect(submit).toHaveBeenCalledTimes(1);
    unmount();
    const next = render(<Host projectId="b" />);
    await screen.findByText("整理今天工作区的重点进展");
    expect(input().value).toBe("");
    expect(screen.queryByText("报价.txt")).toBeNull();
    next.rerender(<Host />);
    expect(input().value).toBe("费用含税吗");
    click("重试回答");
    await waitFor(() => expect(input().value).toBe(""));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(lite.mock.calls.filter(([r]) => r.op === "chat")).toHaveLength(3);
    expect(window.sessionStorage.getItem("veloom.velo.pendingAnswers")).toBeNull();
    write("费用含税吗");
    drop();
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    expect(submit).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])("小窗启用 %s 时跳转只发定位键，失败仍可重试同一项", async (enabled) => {
    const createTodo = vi.fn(async () => ({ workId: "w-1", title: "核对报价" }));
    const open = vi.fn(async () => {}).mockRejectedValueOnce(Error("未连接"));
    restore = installMockVeloomClient({
      veloPopup: {
        createTodo,
        open,
        context: async () => ({
          enabled,
          pinned: enabled,
          domain: "work",
          theme: "light",
          enterKeyMode: "enter",
          project: null,
          appearance: undefined,
        }),
      },
    }).restore;
    render(<VeloDialog />);
    await screen.findByRole("textbox");
    if (enabled) click("记一条");
    click("记录方式");
    fireEvent.click(screen.getByText("新建待办"));
    write("核对报价");
    fireEvent.keyDown(input(), { key: "Enter" });
    const target = await screen.findByRole("button", { name: "在主窗口查看这项待办" });
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(target);
    await screen.findByText("主窗口未打开，请重试。未连接");
    fireEvent.click(target);
    expect(open.mock.calls).toStrictEqual([[{ workId: "w-1" }], [{ workId: "w-1" }]]);
    expect(createTodo).toHaveBeenCalledTimes(1);
  });
});
