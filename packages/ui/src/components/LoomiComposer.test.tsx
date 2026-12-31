import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LiteRequest, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { mergePromptAttachments } from "./ComposerHelpers.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { type LoomiProps, ProactiveAgentView } from "./ProactiveAgentView.js";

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
  requests,
  respond,
  projectId = "a",
  signal = 0,
  defaultDomain = "work",
}: {
  requests?: LoomiProps["requests"];
  respond?: LoomiProps["respond"];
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
        requests={requests}
        respond={respond}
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
  window.sessionStorage.removeItem("veloom.loomi.pendingAnswers");
  window.localStorage.removeItem("veloom.loomi.firstHintSeen");
  window.localStorage.removeItem("veloom.loomi.chatModel");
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
  it("失败后保留同一批材料，按项目隔离且同文新发具有独立请求标识", async () => {
    const { lite, submit } = setup();
    const { rerender } = render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    write("费用含税吗");
    drop();
    lite.mockRejectedValueOnce(Error("回答失败"));
    click("发送给 Loomi");
    fireEvent.keyDown(input(), { key: "Enter" });
    await screen.findByText("回答失败");
    const chats = () => lite.mock.calls.flatMap(([r]) => (r.op === "chat" ? [r] : []));
    expect(chats()).toHaveLength(1);
    expect(chats()[0]).toMatchObject({
      text: "费用含税吗",
      projectId: "a",
      attachments: [{ path: "/private/报价.txt", kind: "file" }],
    });
    rerender(<Host signal={1} projectId="b" />);
    await waitFor(() => expect(screen.queryByText("回答失败")).toBeNull());
    expect(input().value).toBe("");
    expect(screen.queryByText("报价.txt")).toBeNull();
    rerender(<Host signal={1} />);
    expect(input().value).toBe("费用含税吗");
    lite.mockRejectedValueOnce(Error("回答失败"));
    click("发送给 Loomi");
    await screen.findByText("回答失败");
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    expect(chats()).toHaveLength(3);
    expect(new Set(chats().map((item) => item.attachments?.[0].id)).size).toBe(1);
    expect(window.sessionStorage.getItem("veloom.loomi.pendingAnswers")).toBeNull();
    write("费用含税吗");
    drop();
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    expect(chats()[3].requestId).not.toBe(chats()[2].requestId);
    expect(submit).not.toHaveBeenCalled();
  });
  it("旧版只传文件名的问题恢复时不得自动读取旧路径", async () => {
    const { lite } = setup();
    window.sessionStorage.setItem(
      "veloom.loomi.pendingAnswers",
      JSON.stringify([
        { key: 'chat:"a":chat', text: "历史问题", domain: "work", entryId: "a", paths: ["/private/旧材料"] },
      ])
    );
    render(<Host />);
    await screen.findByText(/已恢复旧问题/);
    expect(input().value).toBe("历史问题");
    click("发送给 Loomi");
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(expect.objectContaining({ op: "chat", text: "历史问题" }))
    );
    expect(lite.mock.calls.at(-1)?.[0]).not.toHaveProperty("attachments");
  });
  it("Loomi 在 /replay 菜单选中含空格的个人技能，追加要求时发送其受管 ID", async () => {
    const lite = vi.fn(async (_request: LiteRequest) => view);
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      extensions: {
        listSkills: async () => [
          { scope: "project", name: "集团 月报", description: "普通技能", path: "/project/other" },
          {
            scope: "global",
            name: "集团 月报",
            description: "按部门核对",
            path: "/personal",
            kind: "replication",
            managedPersonalId: "monthly",
          },
        ],
      },
    }).restore;
    render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    write("/replay ");
    fireEvent.mouseDown(await screen.findByText("集团 月报"));
    expect(input().value).toBe("/replay 集团 月报 ");
    write(input().value + "核对本期");
    click("发送给 Loomi");
    await waitFor(() =>
      expect(lite).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "chat",
          text: "/replay 集团 月报 核对本期",
          selectedSkillId: "monthly",
        })
      )
    );
  });
  it("混合粘贴工作簿、无 MIME 的 HEIC 和普通截图时全部送达同一条复刻消息", async () => {
    const lite = vi.fn(async (_request: LiteRequest) => view);
    const getDroppedFilePaths = vi.fn((files: File[]) => files.map((file) => "/private/" + file.name));
    const resolveDroppedFiles = vi.fn(async () => ({
      attachments: [
        {
          id: "converted",
          kind: "image" as const,
          name: "版式.jpg",
          mimeType: "image/jpeg",
          dataBase64: btoa("jpeg"),
        },
      ],
      warnings: [],
    }));
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      quickInbox: { getDroppedFilePaths },
      files: { resolveDroppedFiles },
    }).restore;
    render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    write("/replicate 核对本期明细");
    const workbook = new File(["sheet"], "明细.xlsx");
    const heic = new File(["photo"], "版式.heic");
    const screenshot = new File(["screen"], "截图.png", { type: "image/png" });
    const items = [workbook, heic, screenshot].map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    }));
    fireEvent.paste(input(), { clipboardData: { items } });
    await screen.findByLabelText("移除 截图.png");
    expect(getDroppedFilePaths).toHaveBeenCalledWith([workbook]);
    fireEvent.click(screen.getByText("源"));
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    const request = lite.mock.calls.at(-1)?.[0];
    if (request?.op !== "chat") throw Error("没有发起对话");
    expect(request.attachments).toMatchObject([
      { kind: "file", path: "/private/明细.xlsx", replicationRole: "target" },
      { kind: "image", mimeType: "image/jpeg", dataBase64: btoa("jpeg") },
      { kind: "image", mimeType: "image/png", dataBase64: btoa("screen") },
    ]);
  });
  it("混合拖入时截图可直接编辑，只有工作簿走本机路径授权", async () => {
    const lite = vi.fn(async (_request: LiteRequest) => view);
    const getDroppedFilePaths = vi.fn((files: File[]) => files.map((f) => "/private/" + f.name));
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      quickInbox: { getDroppedFilePaths },
    }).restore;
    render(<Host />);
    await screen.findByText("整理今天工作区的重点进展");
    write("/replicate 核对本期明细");
    const workbook = new File(["sheet"], "明细.xlsx");
    const screenshot = new File(["screen"], "截图.png");
    fireEvent.drop(input(), { dataTransfer: { files: [screenshot, workbook] } });
    await screen.findByLabelText("移除 截图.png");
    expect(screen.getByTitle("截图.png · 点击查看、打码或批注")).toBeTruthy();
    expect(getDroppedFilePaths).toHaveBeenCalledWith([workbook]);
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    const request = lite.mock.calls.at(-1)?.[0];
    if (request?.op !== "chat") throw Error("没有发起对话");
    expect(request.attachments).toMatchObject([
      { kind: "file", path: "/private/明细.xlsx" },
      { kind: "image", mimeType: "image/png", dataBase64: btoa("screen") },
    ]);
    expect(request.attachments?.[1]).not.toHaveProperty("path");
  });
  it("普通对话合并不丢弃第十一张图", () => {
    const images = Array.from({ length: 11 }, (_, index) => ({
      id: "img-" + index,
      kind: "image" as const,
      name: "图.png",
      dataBase64: btoa(String(index)),
    }));
    const merged = mergePromptAttachments(images.slice(0, 8), images.slice(8));
    expect(merged.nextAttachments).toEqual(images);
    expect(merged.warning).toBeNull();
  });
  it("禁用记录读取仍按选择顺序发送多份文件与截图，不切换至记录", async () => {
    const lite = vi.fn(async (_request: LiteRequest) => view);
    const submit = vi.fn();
    const paths = Array.from({ length: 51 }, (_, index) => "/project/" + index + ".txt");
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      quickInbox: { submit, pickFiles: async () => paths },
    }).restore;
    snapshot.options.selection.captures = false;
    try {
      render(<Host />);
      await screen.findByText("整理今天工作区的重点进展");
      click("添加文件");
      await screen.findByText("50.txt");
      const items = Array.from({ length: 11 }, (_, index) => ({
        type: "image/png",
        getAsFile: () => new File(["frame" + index], "图" + index + ".png", { type: "image/png" }),
      }));
      fireEvent.paste(input(), { clipboardData: { items } });
      await screen.findByLabelText("移除 图10.png");
      write("对比图片");
      click("发送给 Loomi");
      await waitFor(() => expect(input().value).toBe(""));
      const req = lite.mock.calls.at(-1)?.[0];
      if (req?.op !== "chat") throw Error("没有发起对话");
      expect(req.attachments?.map((item) => item.name)).toEqual([
        ...paths.map((p) => p.slice(9)),
        ...items.map((i) => i.getAsFile().name),
      ]);
      expect(req.attachments?.at(-1)?.dataBase64).toBe(btoa("frame10"));
      expect(submit).not.toHaveBeenCalled();
    } finally {
      snapshot.options.selection.captures = true;
    }
  });
  it("前台模型按本轮切换，也能固定给小窗使用", async () => {
    const { lite } = setup();
    const models = [{ providerId: "p", modelId: "m", label: "视觉模型" }];
    lite.mockResolvedValue({ ...view, models });
    const main = render(<Host />);
    const choose = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /选择前台模型/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: /^模型/ }));
      const option = await screen.findByText("视觉模型");
      fireEvent.click(option.closest('[role="menuitemradio"]') ?? option);
    };
    await choose();
    write("一");
    click("发送给 Loomi");
    await waitFor(() => expect(input().value).toBe(""));
    expect(lite).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "chat", providerId: "p", modelId: "m" })
    );
    write("二");
    click("发送给 Loomi");
    await waitFor(() => expect(lite).toHaveBeenLastCalledWith(expect.objectContaining({ text: "二" })));
    expect(lite.mock.calls.at(-1)?.[0]).not.toHaveProperty("providerId");
    await choose();
    fireEvent.click(screen.getByRole("button", { name: /选择前台模型/ }));
    fireEvent.click(screen.getByText("设为 Loomi 默认模型"));
    main.unmount();
    restore();
    const chat = vi.fn(async () => ({ text: "已查看" }));
    restore = installMockVeloomClient({
      loomiPopup: {
        chat,
        context: async () => ({
          enabled: true,
          project: null,
          appearance: undefined,
          domain: "work",
          theme: "light",
          enterKeyMode: "enter",
          models,
        }),
      },
      quickInbox: { getDroppedFilePaths: () => ["/private/报价.txt"] },
    }).restore;
    render(<LoomiDialog />);
    await screen.findByLabelText("给 Loomi 发消息");
    write("三");
    drop();
    click("发送给 Loomi");
    await screen.findByText("已查看");
    expect(screen.getByLabelText("你的消息").textContent).toBe("三");
    expect(screen.getByLabelText("Loomi 回复").textContent).toBe("已查看");
    expect(chat).toHaveBeenCalledExactlyOnceWith(
      "三",
      "work",
      expect.objectContaining({
        requestId: expect.any(String),
        providerId: "p",
        modelId: "m",
        attachments: [expect.objectContaining({ path: "/private/报价.txt" })],
      })
    );
  });
  it("小窗和主窗同时运行时专门停止当前请求，刷新只显示真实进度", async () => {
    const { lite } = setup();
    const executions = [
      { requestId: "popup", sequence: 2, origin: "popup" as const, label: "正在读取报价", startedAt: 1 },
    ];
    lite.mockResolvedValue({ ...view, executions });
    const host = render(<Host />);
    await screen.findByText(/正在读取报价/);
    let finish!: (value: LiteView) => void;
    lite.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    write("新任务");
    click("发送给 Loomi");
    const req = lite.mock.calls.at(-1)?.[0];
    if (req?.op !== "chat" || !req.requestId) throw Error("缺少请求标识");
    lite.mockResolvedValueOnce({
      ...view,
      executions: [
        ...executions,
        { requestId: req.requestId, origin: "main", label: "正在计算运费", sequence: 1, startedAt: 2 },
      ],
    });
    host.rerender(<Host signal={1} />);
    await screen.findByText(/正在计算运费/);
    click("停止主窗执行");
    await waitFor(() => expect(lite).toHaveBeenCalledWith({ op: "stop", requestId: req.requestId }));
    expect(lite).not.toHaveBeenCalledWith({ op: "stop", requestId: "popup" });
    finish({ ...view, executions });
    await waitFor(() => expect(screen.queryByText(/正在计算运费/)).toBeNull());
    expect(screen.getByText(/正在读取报价/)).toBeTruthy();
  });
  it("小窗重开只恢复自身进度，主窗表单由用户点开，停止仅带当前标识", async () => {
    const stop = vi.fn(async () => {});
    const open = vi.fn(async () => {});
    const hide = vi.fn(async () => {});
    const lite = vi.fn(async () => view);
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      loomiPopup: {
        stop,
        open,
        hide,
        context: async () => ({
          enabled: true,
          project: null,
          appearance: undefined,
          domain: "work",
          theme: "light",
          enterKeyMode: "enter",
          executions: [
            { requestId: "main", sequence: 4, startedAt: 1, label: "主窗进度", origin: "main" },
            {
              requestId: "popup",
              sequence: 3,
              startedAt: 2,
              label: "待填写",
              origin: "popup",
              waitingForInput: true,
            },
          ],
        }),
      },
    }).restore;
    render(<LoomiDialog />);
    await screen.findByText("待填写");
    expect(screen.queryByText("主窗进度")).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(hide).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    fireEvent.focus(window);
    await screen.findByText("待填写");
    click("停止执行");
    expect(stop).toHaveBeenCalledExactlyOnceWith("popup");
    click("在主窗口填写");
    expect(open).toHaveBeenCalledExactlyOnceWith({});
    expect(lite).not.toHaveBeenCalled();
  });
  it("主窗只处理当前执行的表单，回调绑定执行及表单标识", async () => {
    const { lite } = setup();
    lite.mockResolvedValue({
      ...view,
      executions: [
        {
          requestId: "active",
          sequence: 1,
          startedAt: 1,
          label: "等待许可",
          origin: "popup",
          waitingForInput: true,
        },
      ],
    });
    const respond = vi.fn(async () => {});
    render(
      <Host
        respond={respond}
        requests={[
          {
            sessionId: "loomi:ended",
            requestId: "form",
            mode: "form",
            title: "过期表单",
            message: "已经结束",
          },
          {
            sessionId: "loomi:active",
            requestId: "form",
            mode: "form",
            title: "本轮表单",
            message: "是否继续",
          },
        ]}
      />
    );
    await screen.findByText("是否继续");
    expect(screen.queryByText("已经结束")).toBeNull();
    click("拒绝");
    expect(respond).toHaveBeenCalledExactlyOnceWith("loomi:active", "form", { action: "decline" });
  });
  it.each([true, false])("小窗启用 %s 时跳转只发定位键，失败仍可重试同一项", async (enabled) => {
    const createTodo = vi.fn(async () => ({ workId: "w-1", title: "核对报价" }));
    const open = vi.fn(async () => {}).mockRejectedValueOnce(Error("未连接"));
    restore = installMockVeloomClient({
      loomiPopup: {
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
    render(<LoomiDialog />);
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
it("面板引用跟随工作或个人草稿，失败保留，成功只发送一次，取消时保留本地值", async () => {
  const text =
    '\x60\x60\x60veloom-ui\n{"root":"n","state":{"n":1},"elements":{"n":{"type":"Slider","props":{"label":"份数","bind":"/n","min":1,"max":10}}}}\n\x60\x60\x60';
  const reply: LiteView = {
    ...view,
    turns: [
      {
        id: "scope-reply",
        domain: "personal",
        text,
        role: "assistant_reply",
        unread: false,
        createdAt: Date.now(),
      },
    ],
  };
  const sent: string[] = [];
  const lite = vi.fn(async (req: LiteRequest) => {
    if (req.op === "chat") {
      sent.push(req.text);
      if (sent.length === 1) throw Error("测试拒绝");
    }
    return reply;
  });
  restore = installMockVeloomClient({
    loom2: { core: { lite } },
    surface: { state: async () => ({ canShare: true, revision: 0, changes: {} }) },
  }).restore;
  const host = render(<Host />);
  const slider = await screen.findByRole("slider", { name: "份数" });
  fireEvent.change(slider, { target: { value: "6" } });
  expect(screen.getByText(/将引用 · 交互面板 · 份数 6/)).toBeTruthy();
  expect(sent).toHaveLength(0);
  expect(input().value).toBe("");
  click("选择范围，当前为个人");
  fireEvent.click(screen.getByText("工作"));
  expect(screen.queryByText(/将引用/)).toBeNull();
  host.rerender(<Host projectId="b" defaultDomain="personal" />);
  expect(screen.queryByText(/将引用/)).toBeNull();
  host.rerender(<Host />);
  click("选择范围，当前为工作");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /个人/ }));
  expect(screen.getByText(/将引用/)).toBeTruthy();
  write("按现在的值算");
  click("发送给 Loomi");
  await screen.findByText(/测试拒绝/);
  expect(screen.getByText(/将引用/)).toBeTruthy();
  expect(input().value).toBe("按现在的值算");
  click("发送给 Loomi");
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toBe(sent[0]);
  expect(sent[1]).toContain('"n":6');
  expect(screen.queryByText(/将引用/)).toBeNull();
  fireEvent.change(screen.getByRole("slider"), { target: { value: "8" } });
  fireEvent.click(screen.getByLabelText(/^取消引用 /));
  write("独立问题");
  click("发送给 Loomi");
  await waitFor(() => expect(sent[2]).toBe("独立问题"));
  expect((screen.getByRole("slider") as HTMLInputElement).value).toBe("8");
});

it("inspects shuffled workbooks only for replication, expands a directory and keeps a manual role across batches", async () => {
  const lite = vi.fn(async (_request: LiteRequest) => view);
  let paths = ["/data/folder"];
  const inspectReplication = vi.fn(async (paths: string[]) => ({
    attachments: paths
      .flatMap((path) =>
        path === "/data/folder" ? Array.from({ length: 31 }, (_, i) => "/data/folder/" + i + ".xlsx") : [path]
      )
      .map((path) => ({
        id: path,
        name: path.split("/").at(-1)!,
        path,
        kind: "file" as const,
        replicationStructure: {
          linkedSheets: path === "/data/folder/17.xlsx",
          multipleSheets: true,
          reportObjects: false,
        },
      })),
    warnings: [],
  }));
  restore = installMockVeloomClient({
    loom2: { core: { lite } },
    quickInbox: { getDroppedFilePaths: () => paths },
    loomiPopup: { inspectReplication },
  }).restore;
  render(<Host />);
  await screen.findByText("整理今天工作区的重点进展");
  drop();
  expect(inspectReplication).not.toHaveBeenCalled();
  write("/replicate 请提炼汇总规则");
  const suggested = await screen.findByLabelText("切换 17.xlsx 的角色，当前为目标");
  expect(suggested).toBeTruthy();
  expect(screen.getAllByText("源")).toHaveLength(30);
  fireEvent.click(screen.getByLabelText("切换 3.xlsx 的角色，当前为源"));
  paths = ["/data/late.xlsx"];
  drop();
  await waitFor(() => expect(inspectReplication).toHaveBeenLastCalledWith(paths, "a", "replicate"));
  expect(screen.getByLabelText("切换 3.xlsx 的角色，当前为目标")).toBeTruthy();
  expect(screen.getByLabelText("切换 late.xlsx 的角色，当前为源")).toBeTruthy();
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(lite.mock.calls.some(([r]) => r.op === "chat")).toBe(true));
  const request = lite.mock.calls.map(([r]) => r).find((r) => r.op === "chat");
  expect(request?.attachments).toHaveLength(32);
  expect(request?.attachments?.find((a) => a.name === "3.xlsx")?.replicationRole).toBe("target");
  expect(request?.attachments?.find((a) => a.name === "late.xlsx")?.replicationSingle).toBe(true);
  expect(request?.attachments?.some((a) => "replicationStructure" in a)).toBe(false);
});

it("keeps an existing replay instruction through pinyin filtering, selection and send", async () => {
  const lite = vi.fn(async (_request: LiteRequest) => view);
  restore = installMockVeloomClient({
    loom2: { core: { lite } },
    extensions: {
      listSkills: async () => [
        {
          kind: "replication",
          managedPersonalId: "reports",
          name: "经营简报",
          scope: "global",
          path: "/skill",
          description: "月度结论",
          targetFormat: "pptx",
          shards: [{ name: "basis", sizeBytes: 8, sha256: "x" }],
        },
      ],
    },
  }).restore;
  render(<Host />);
  await screen.findByText("整理今天工作区的重点进展");
  write("/replay jyjb 更新分部口径");
  const item = await screen.findByRole("option");
  expect(item.textContent).toContain("PPTX · 1 个分片");
  expect(item.querySelector(".lucide-presentation")).toBeTruthy();
  fireEvent.mouseDown(item);
  expect(input().value).toBe("/replay 经营简报 更新分部口径");
  click("发送给 Loomi");
  await waitFor(() =>
    expect(lite.mock.calls.at(-1)?.[0]).toMatchObject({
      selectedSkillId: "reports",
      text: "/replay 经营简报 更新分部口径",
    })
  );
});

it("awaits the one in-flight folder inspection on immediate send", async () => {
  const lite = vi.fn(async (_request: LiteRequest) => view);
  let finish!: () => void;
  const inspected = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const inspectReplication = vi.fn(async () => {
    await inspected;
    return {
      warnings: [],
      attachments: ["A", "B"].map((id) => ({
        id,
        name: "Report.xlsx",
        kind: "file" as const,
        path: "/reports/" + id + "/Report.xlsx",
      })),
    };
  });
  restore = installMockVeloomClient({
    loom2: { core: { lite } },
    quickInbox: { getDroppedFilePaths: () => ["/reports"] },
    loomiPopup: { inspectReplication },
  }).restore;
  render(<Host />);
  await screen.findByText("整理今天工作区的重点进展");
  write("/replicate 更新报表");
  drop();
  click("发送给 Loomi");
  expect(lite.mock.calls.find(([r]) => r.op === "chat")).toBeUndefined();
  finish();
  await waitFor(() =>
    expect(lite.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "chat",
      attachments: [{ path: "/reports/A/Report.xlsx" }, { path: "/reports/B/Report.xlsx" }],
    })
  );
  expect(inspectReplication).toHaveBeenCalledTimes(1);
});
