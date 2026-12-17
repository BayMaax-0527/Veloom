import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ConnectorReadOption } from "@veloom/shared/ConnectorReadTypes";
import type { CoreOptions, CoreSelection, CoreState, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { VeloScope } from "./VeloScope.js";

let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});
const mail: SourceOption = {
  source: "in",
  category: "mail",
  selectionId: "work",
  label: "主邮箱",
  account: "me@example.invalid",
  domain: "work",
};
const sent: SourceOption = { ...mail, source: "out", category: "sent" };
const selection: CoreSelection = {
  name: "",
  role: "主管",
  rules: "",
  captures: false,
  projectIds: [],
  chatIds: [],
  mailIds: ["work"],
  readers: [{ source: "in", provider: "custom", model: "s" }],
  automation: { cadence: "manual", events: false, notifications: true, independent: true },
};
const grant = {
  account: "team",
  kind: "cli",
  instance: "cli:" + "a".repeat(32),
  tool: "read.tasks",
  domain: "work",
  revision: "c".repeat(64) + "." + "d".repeat(64) + ".1",
} as const;
const plugin = { instance: grant.instance, label: "示例", kind: "cli", inspect: true } as const;
function setup(overrides: Partial<CoreOptions> = {}, request = 1, coverage: CoreState["coverage"] = []) {
  let snapshot: CoreState = {
    ...createEmptyCoreState(),
    coverage,
    background: { running: !overrides.automationReview, independent: false, waiting: 0 },
    options: {
      enabled: true,
      selection,
      revision: 7,
      provider: "p",
      model: "m",
      projects: [
        { id: "p1", name: "甲", path: "/a" },
        { id: "p2", name: "乙", path: "/b" },
      ],
      chats: [
        { id: "c", name: "复核", projectId: "p1" },
        { id: "d", name: "归档", projectId: "p1" },
      ],
      calendars: [{ id: "cal", name: "家庭", domain: "personal", kind: "ics_file" }],
      mail: [{ id: "work", name: "主邮箱", email: mail.account }],
      connectors: [plugin],
      sources: [mail, sent],
      ...overrides,
    },
  };
  const configure = vi.fn(async (value: CoreSelection, revision: number) => {
    snapshot = { ...snapshot, options: { ...snapshot.options, selection: value, revision: revision + 1 } };
  });
  const clearSource = vi.fn(async () => ({ cleared: false, matters: 0 }));
  const inspectConnector = vi.fn(async (): Promise<ConnectorReadOption[]> => [{ ...plugin, grant }]);
  const overview = vi.fn(async () => snapshot);
  const retry = vi.fn(async () => ({
    runId: "a",
    startedAt: "",
    stage: "S0" as const,
    status: "completed" as const,
    issues: [],
    calls: [],
  }));
  const setEnabled = vi.fn(async () => {});
  restore = installMockVeloomClient({
    loom2: { core: { configure, overview, clearSource, inspectConnector, retry, setEnabled } },
  }).restore;
  const run = vi.fn();
  const onSettings = vi.fn();
  function view(signal = request) {
    return (
      <VeloScope
        snapshot={snapshot}
        request={signal}
        busy={false}
        changing={false}
        onRefresh={refresh}
        run={run}
        onSettings={onSettings}
        buttonClassName=""
        labelClassName=""
      />
    );
  }
  const refresh = vi.fn(async () => result.rerender(view()));
  const result = render(view());
  return {
    configure,
    overview,
    refresh,
    clearSource,
    inspectConnector,
    setEnabled,
    retry,
    run,
    onSettings,
    signal: (id: number) => result.rerender(view(id)),
  };
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}
function check(name: string | RegExp) {
  fireEvent.click(screen.getByRole("checkbox", { name }));
}
function choose(name: string | RegExp, value: string) {
  fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
}
describe("Velo 视野", () => {
  it("换模型后在视野核对真实型号，未运行时不提供暂停", async () => {
    const { configure } = setup({
      automationReview: "pending",
      provider: "p",
      model: "model-a",
      engines: [{ id: "p", label: "本地服务", models: ["model-a"] }],
    });
    expect(screen.queryByRole("button", { name: /暂停自动/ })).toBeNull();
    click(/核对并恢复/);
    expect(screen.getByText(/本地服务 · model-a/)).toBeTruthy();
    expect(configure).not.toHaveBeenCalled();
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledWith(selection, 7, "pending"));
  });
  it("只消费一次外部打开请求，暂停和连接账号互相独立", () => {
    const { run, configure, signal, onSettings } = setup();
    click("暂停自动更新 1 小时");
    expect(run).toHaveBeenCalledWith("pause");
    fireEvent.keyDown(document, { key: "Escape" });
    signal(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    signal(2);
    click("连接账号");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSettings).toHaveBeenCalledWith("plugins");
    expect(configure).not.toHaveBeenCalled();
  });
  it("关闭 Velo 前先核对编辑，停用不会重写来源", async () => {
    const { configure, setEnabled } = setup();
    const unsubscribe = registerAutoSaveFlush(async () => false, "loomPane");
    try {
      fireEvent.click(screen.getByRole("switch", { name: "启用 Velo" }));
      await screen.findByRole("alert");
      expect(setEnabled).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    fireEvent.click(screen.getByRole("switch", { name: "启用 Velo" }));
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith(false));
    expect(configure).not.toHaveBeenCalled();
  });
  it("停用时不会自动授权或执行更新，开关只请求启用", () => {
    const { configure, run } = setup({ enabled: false });
    expect(screen.getByRole("button", { name: "视野 关" })).toBeTruthy();
    expect((screen.getByRole("button", { name: /^项目/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "立即更新" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "启用 Velo" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(configure).not.toHaveBeenCalled();
  });
  it("撤权写入失败恢复原项，成功后刷新失败不重复写入", async () => {
    const { configure, refresh } = setup();
    click(/^邮箱/);
    configure.mockRejectedValueOnce(new Error("写入失败"));
    check(/主邮箱/);
    await screen.findByRole("alert");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    refresh.mockRejectedValueOnce(new Error("刷新失败"));
    check(/主邮箱/);
    await screen.findByText(/无法获取最新状态/);
    click("刷新");
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false));
    expect(configure).toHaveBeenCalledTimes(2);
  });
  it("先选择归属再授权单个项目，Office 正文单独确认，取消不改变原授权", async () => {
    const { configure } = setup();
    click(/^项目/);
    check(/甲/);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(configure).not.toHaveBeenCalled();
    choose(/归属/, "personal");
    click("确认授权");
    await screen.findByRole("checkbox", { name: /读取 Office/ });
    expect(configure.mock.calls[0][0]).toMatchObject({
      ...selection,
      projectIds: ["p1"],
      personalProjectIds: ["p1"],
    });
    expect(configure.mock.calls[0][0].officeProjectIds).toBeUndefined();
    check(/读取 Office/);
    click("取消");
    expect(configure).toHaveBeenCalledTimes(1);
    check(/读取 Office/);
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0].officeProjectIds).toEqual(["p1"]);
  });
  it("已授权项目不涵盖会话，只按选中会话授权并沿用个人归属", async () => {
    const { configure } = setup({
      selection: { ...selection, projectIds: ["p1"], personalProjectIds: ["p1"] },
    });
    click(/^对话/);
    check(/复核/);
    expect(configure).not.toHaveBeenCalled();
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0]).toMatchObject({
      chatIds: ["c"],
      personalChatIds: ["c"],
      personalProjectIds: ["p1"],
    });
  });
  it("个人日历先在本机比对，切换详情要求新核对，版本变化不会重放", async () => {
    const { configure, overview } = setup();
    click(/^日历/);
    check(/家庭/);
    expect(screen.getByText(/只在本机比对忙闲时段/)).toBeTruthy();
    click("确认授权");
    await screen.findByRole("combobox", { name: /读取方式/ });
    expect(configure.mock.calls[0][0].busyCalendarIds).toEqual(["cal"]);
    choose(/读取方式/, "detail");
    expect(configure).toHaveBeenCalledTimes(1);
    const live = await overview();
    overview.mockResolvedValueOnce({ ...live, options: { ...live.options, revision: 9 } });
    click("确认授权");
    expect((await screen.findByRole("alert")).textContent).toContain("已变化");
    expect(configure).toHaveBeenCalledTimes(1);
  });
  it("附件识图需明确授权，模型保存失败保持原选项", async () => {
    const { configure } = setup({ selection: { ...selection, captures: true } });
    click(/^Velo 记录/);
    choose(/读取范围/, "vision");
    expect(screen.getByText(/图片或扫描页发送/)).toBeTruthy();
    expect(configure).not.toHaveBeenCalled();
    configure.mockRejectedValueOnce(new Error("未能保存"));
    click("确认授权");
    await screen.findByRole("alert");
    click("取消");
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("text");
  });
  it("检查账户不授权，只允许明确选中的工具", async () => {
    const { configure, inspectConnector } = setup();
    click(/^插件和 MCP/);
    expect(inspectConnector).not.toHaveBeenCalled();
    click(/检查 示例 的账户与工具/);
    await screen.findByRole("checkbox", { name: /read.tasks/ });
    check(/read.tasks/);
    expect(configure).not.toHaveBeenCalled();
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].connectors).toEqual([grant]);
  });
  it("邮箱成对暂停，清除需先保存编辑，原生取消与撤权分开处理", async () => {
    const { configure, clearSource, refresh } = setup();
    click(/^邮箱/);
    click(/^暂停 主邮箱/);
    await screen.findByRole("button", { name: /恢复 主邮箱/ });
    expect(configure.mock.calls[0][0]).toMatchObject({ paused: ["in", "out"], mailIds: ["work"] });
    const unsubscribe = registerAutoSaveFlush(async () => false, "loom");
    try {
      click(/^清除 主邮箱/);
      await screen.findByRole("alert");
      expect(clearSource).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    click(/^清除 主邮箱/);
    await waitFor(() => expect(clearSource).toHaveBeenCalledWith("in", 8));
    expect(refresh).toHaveBeenCalledTimes(1);
    check(/主邮箱/);
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0]).toMatchObject({ mailIds: [], paused: [], readers: [] });
  });
  it("失效来源需单独核对，修改整理频率保留其他自动化选项", async () => {
    const { configure } = setup({ scopeIssue: "部分来源已失效" });
    click(/^整理频率/);
    choose("定期整理", "weekly");
    expect(configure).not.toHaveBeenCalled();
    click("确认移除失效授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].automation).toEqual({ ...selection.automation, cadence: "weekly" });
  });
  it("建议身份只按需填入，保留已有职责", async () => {
    const { configure } = setup({ suggestedIdentity: { source: "通讯录", name: "李明", role: "项目经理" } });
    click(/^身份与规则/);
    click("填入");
    expect(configure).not.toHaveBeenCalled();
    click("保存身份与规则");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0]).toMatchObject({ name: "李明", role: "主管" });
  });
  it("补查只发未暂停且有缺口的来源", async () => {
    const row = {
      source: "in",
      category: "mail" as const,
      label: "收件箱",
      status: "failed" as const,
      received: 0,
      from: "",
      until: "",
      gaps: ["读取失败"],
      blocks: 0,
      processed: 0,
    };
    const { retry } = setup({}, 1, [row, { ...row, source: "out", paused: true }]);
    click(/^覆盖与补查/);
    click(/^补查 1 个/);
    await waitFor(() => expect(retry).toHaveBeenCalledWith(["in"]));
  });
  it("开启自动纳入已授权项目的对话与插件账户一键授权全部只读能力", async () => {
    const grantB = { ...grant, tool: "read.calendar" } as const;
    const { configure, inspectConnector } = setup({
      selection: { ...selection, projectIds: ["p1"] },
    });
    inspectConnector.mockResolvedValueOnce([
      { ...plugin, grant },
      { ...plugin, grant: grantB },
    ]);

    click(/^对话/);
    check(/自动纳入已授权项目的对话/);
    expect(configure).not.toHaveBeenCalled();
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].autoProjectChats).toBe(true);

    click("返回");
    click(/^插件和 MCP/);
    click(/检查 示例 的账户与工具/);
    const accountBox = await screen.findByRole("checkbox", { name: /授权账户 team 的全部只读能力/ });
    fireEvent.click(accountBox);
    expect(configure).toHaveBeenCalledTimes(1);
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0].connectors).toEqual([grant, grantB]);
  });
});
