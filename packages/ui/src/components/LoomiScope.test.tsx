import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ConnectorReadOption } from "@veloom/shared/ConnectorReadTypes";
import type { CoreOptions, CoreSelection, CoreState, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import { cleanConnectorLabel, CoreSettingsSources } from "./CoreSettingsSources.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import { SettingsLoomiScopeSections } from "./SettingsLoomiScopeSections.js";
import { describeInstalledPluginScope, matchInstalledEntry } from "./LoomiScopeAddDrawer.js";
import { LoomiScope } from "./LoomiScope.js";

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
const plugin = {
  instance: grant.instance,
  label: "示例 · app.connector.demo",
  kind: "cli",
  inspect: true,
} as const;
function setup(
  overrides: Partial<CoreOptions> = {},
  request = 1,
  coverage: CoreState["coverage"] = [],
  activeProject: { id: string; name: string; path: string } | null = null,
  installedPlugins?: readonly InstalledPluginEntry[],
  grants?: import("@veloom/shared/LoomLite").LiteGrant[]
) {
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
  const lite = vi.fn(async (request: import("@veloom/shared/LoomLite").LiteRequest) => {
    if (request.op === "revokeGrant") grants = grants?.filter((g) => g.id !== request.id);
    return { turns: [], cards: [], work: [], gaps: [], grants };
  });
  restore = installMockVeloomClient({
    loom2: { core: { configure, overview, clearSource, inspectConnector, retry, setEnabled, lite } },
  }).restore;
  const run = vi.fn();
  const onSettings = vi.fn();
  const onOpenPluginDetail = vi.fn();
  function view(signal = request) {
    return (
      <LoomiScope
        grants={grants}
        snapshot={snapshot}
        activeProject={activeProject}
        installedPlugins={installedPlugins}
        onOpenPluginDetail={onOpenPluginDetail}
        request={signal}
        busy={false}
        changing={false}
        onRefresh={refresh}
        run={run}
        onSettings={onSettings}
        buttonClassName=""
      />
    );
  }
  const refresh = vi.fn(async () => result.rerender(view()));
  const result = render(view());
  return {
    lite,
    getSnapshot: () => snapshot,
    configure,
    overview,
    refresh,
    clearSource,
    inspectConnector,
    setEnabled,
    retry,
    run,
    onSettings,
    onOpenPluginDetail,
    signal: (id: number) => result.rerender(view(id)),
  };
}

function click(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}
function toggleSwitch(name: string | RegExp) {
  fireEvent.click(screen.getByRole("switch", { name }));
}

describe("Loomi 视野（轻量控制中心卡片 + 设置页完整治理）", () => {
  it("仅有授权时显示管理入口，逐个停止而不改变常规来源", async () => {
    const until = Date.now() + 3600000;
    const { lite, configure } = setup({}, 1, [], null, undefined, [
      {
        kind: "temporary",
        domain: "personal",
        id: "temporary:efefefef",
        title: "出行 / 机票",
        detail: "确认出票",
        until,
      },
      { kind: "delegation", domain: "work", id: "abc", title: "进展周报", detail: "每周五", until },
    ]);
    fireEvent.click(screen.getByText("持续委托与临时关注 · 2"));
    click("停止关注 出行 / 机票");
    await screen.findByText("持续委托与临时关注 · 1");
    expect(lite).toHaveBeenCalledWith({
      op: "revokeGrant",
      kind: "temporary",
      domain: "personal",
      id: "temporary:efefefef",
    });
    click("撤销委托 进展周报");
    await waitFor(() => expect(screen.queryByText(/持续委托与临时关注/)).toBeNull());
    expect(lite).toHaveBeenCalledWith({ op: "revokeGrant", kind: "delegation", domain: "work", id: "abc" });
    expect(configure).not.toHaveBeenCalled();
  });
  it("剥离插件内部包名与 MCP 十六进制后缀，不在轻量浮层暴露未授权调试行", () => {
    expect(cleanConnectorLabel("GitHub · mcp-89d12e85b65eb13cef202702")).toBe("GitHub");
    expect(cleanConnectorLabel("示例 · app.connector.demo")).toBe("示例");
    setup();
    expect(screen.queryByText(/app\.connector\.demo/)).toBeNull();
    expect(screen.queryByRole("button", { name: /检查账户与工具/ })).toBeNull();
  });

  it("换模型后在视野内联核对真实型号，未运行时不提供暂停", async () => {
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

  it("只消费一次外部打开请求，添加来源原地展开不跳走，市场兜底与更多范围跳转互相独立", () => {
    const { run, configure, signal, onSettings } = setup();
    click("暂停自动更新 1 小时");
    expect(run).toHaveBeenCalledWith("pause");
    fireEvent.keyDown(document, { key: "Escape" });
    signal(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    signal(2);
    click(/更多范围与规则/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSettings).toHaveBeenCalledWith("sources");
    signal(3);
    click(/添加来源/);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("region", { name: "添加已安装来源" })).toBeTruthy();
    expect(onSettings).toHaveBeenCalledTimes(1);
    click(/去插件市场安装新来源/);
    expect(onSettings).toHaveBeenCalledWith("plugins");
    expect(configure).not.toHaveBeenCalled();
  });

  it("原地展开添加来源：点 + 自动探活并一键纳入视野，按 API 直连与 CLI 引擎精准区分可用范围及待登录直达", async () => {
    const mcpNeedsAuth: ConnectorReadOption = {
      instance: "mcp:" + "b".repeat(32),
      label: "GitHub · mcp-998877665544",
      kind: "mcp",
      inspect: true,
    };
    const installed: InstalledPluginEntry[] = [
      {
        key: "veloom:app.connector.demo",
        name: "app.connector.demo",
        displayName: "示例",
        shortDescription: "通用连接器",
        category: "协作与办公",
        sourceName: "内置",
        sourceKind: "veloom",
        engineScope: "all",
        capabilities: ["cli"],
        enabled: true,
        authState: "ready",
        skills: [],
        manifest: {
          id: "app.connector.demo",
          name: "示例",
          version: "1.0.0",
          description: "",
          enabled: true,
          bundled: true,
          path: "/p",
          category: "connector",
          skillsCount: 0,
          mcpServersCount: 0,
          cli: { command: "demo-cli" },
          senseSources: [{ senseId: "tasks", label: "任务", argsTemplate: ["list"] }],
        },
      },
      {
        key: "mcp:mcp-998877665544",
        name: "GitHub",
        displayName: "GitHub",
        shortDescription: "Remote MCP",
        category: "开发与代码",
        sourceName: "本机配置",
        sourceKind: "mcp",
        engineScope: "all",
        capabilities: ["mcp"],
        enabled: true,
        authState: "needs_login",
        skills: [],
      },
      {
        key: "ext:codex-review",
        name: "codex-review",
        displayName: "代码审查扩展",
        shortDescription: "Codex 专属",
        category: "开发与代码",
        sourceName: "Codex",
        sourceKind: "codex",
        engineScope: "codex",
        capabilities: ["skill"],
        enabled: true,
        authState: "ready",
        skills: [{ name: "review", description: "review" }],
      },
      {
        key: "veloom:pure-skill",
        name: "pure-skill",
        displayName: "周报润色技能",
        shortDescription: "纯对话技能",
        category: "知识与文档",
        sourceName: "本地导入",
        sourceKind: "veloom",
        engineScope: "all",
        capabilities: ["skill"],
        enabled: true,
        authState: "ready",
        skills: [{ name: "weekly", description: "weekly" }],
      },
    ];

    const { configure, inspectConnector, onOpenPluginDetail } = setup(
      {
        provider: "api:deepseek",
        engines: [{ id: "api:deepseek", label: "DeepSeek", models: ["deepseek-chat"] }],
        connectors: [plugin, mcpNeedsAuth],
      },
      1,
      [],
      null,
      installed
    );

    click(/添加来源/);
    expect(screen.getByText("API 直连（DeepSeek）")).toBeTruthy();

    // 1. 受限项折叠区准确收纳“仅 Codex”与“仅对话”技能并给出原因
    click("受模型范围或能力限制 (2)");
    expect(screen.getByText("代码审查扩展")).toBeTruthy();
    expect(screen.getByText("仅 Codex")).toBeTruthy();
    expect(screen.getByText("周报润色技能")).toBeTruthy();
    expect(screen.getByText("仅对话")).toBeTruthy();

    // 2. 通用连接器点击 + 自动后台探活 -> 内联确认授权 -> 直接升入顶部常驻开关列表
    click("添加 示例");
    expect(inspectConnector).toHaveBeenCalledWith(grant.instance);
    fireEvent.click(await screen.findByRole("button", { name: "确认授权" }));
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].connectors).toEqual([grant]);
    expect(screen.getByRole("switch", { name: "示例 · team" }).getAttribute("aria-checked")).toBe("true");

    // 3. 待登录插件点击「去配置」精准跳进该插件自己的详情页，而非盲跳市场首页
    click("去配置 GitHub");
    expect(onOpenPluginDetail).toHaveBeenCalledWith("mcp:mcp-998877665544");
  });

  it("同名来源只打开对应的插件，宿主专用工具与已停用服务不标为后台候选", () => {
    const row: InstalledPluginEntry = {
      key: "mcp:one",
      name: "data",
      displayName: "data",
      shortDescription: "",
      category: "",
      sourceName: "",
      sourceKind: "mcp",
      engineScope: "all",
      capabilities: ["mcp"],
      enabled: true,
      authState: "ready",
      skills: [],
    };
    const other = { ...row, key: "mcp:two", authState: "needs_login" as const };
    const native = {
      ...row,
      engineScope: "codex" as const,
      key: "ext:codex:data",
      sourceKind: "codex" as const,
    };
    const installed = [native, row, other];
    const option: ConnectorReadOption = {
      instance: "mcp:" + "e".repeat(32),
      kind: "mcp",
      pluginKey: other.key,
      label: "data",
      inspect: true,
    };
    expect(matchInstalledEntry({ ...option, pluginKey: "mcp:removed" }, installed)).toBeUndefined();
    expect(describeInstalledPluginScope(native).canEnterLoomiScope).toBe(false);
    expect(describeInstalledPluginScope({ ...row, enabled: false }).canEnterLoomiScope).toBe(false);
    expect(describeInstalledPluginScope(row).canEnterLoomiScope).toBe(true);
    const workspace: InstalledPluginEntry = {
      ...row,
      key: "veloom:tool.workspace",
      sourceKind: "veloom",
      capabilities: ["cli", "skill"],
      manifest: {
        id: "tool.workspace",
        name: "Workspace",
        version: "1",
        description: "",
        enabled: true,
        bundled: true,
        category: "workspace",
        path: "/p",
        skillsCount: 1,
        mcpServersCount: 0,
        cli: { command: "tool" },
      },
    };
    expect(describeInstalledPluginScope(workspace).canEnterLoomiScope).toBe(false);
    expect(describeInstalledPluginScope(workspace, true).canEnterLoomiScope).toBe(true);
    const { onOpenPluginDetail, inspectConnector } = setup(
      { provider: "codex", connectors: [option] },
      1,
      [],
      null,
      installed
    );
    click(/添加来源/);
    click("去配置 data");
    expect(onOpenPluginDetail).toHaveBeenCalledWith(other.key);
    expect(inspectConnector).not.toHaveBeenCalled();
  });

  it("关闭 Loomi 前先核对编辑，停用不会重写来源", async () => {
    const { configure, setEnabled } = setup();
    const unsubscribe = registerAutoSaveFlush(async () => false, "loomPane");
    try {
      toggleSwitch("启用 Loomi");
      await screen.findByRole("alert");
      expect(setEnabled).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    toggleSwitch("启用 Loomi");
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith(false));
    expect(configure).not.toHaveBeenCalled();
  });

  it("停用时隐藏来源开关与更新入口，开启开关只请求启用不自动越权", () => {
    const { configure, run } = setup({ enabled: false });
    expect(screen.getByRole("button", { name: "视野 关" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "甲" })).toBeNull();
    expect(screen.queryByRole("button", { name: "立即更新" })).toBeNull();
    toggleSwitch("启用 Loomi");
    expect(run).toHaveBeenCalledTimes(1);
    expect(configure).not.toHaveBeenCalled();
  });

  it("当前打开项目未纳入视野时支持顶部轻提示一键纳入", async () => {
    const { configure } = setup({}, 1, [], { id: "p2", name: "乙", path: "/b" });
    expect(screen.getByText(/当前项目「乙」未纳入/)).toBeTruthy();
    click("纳入视野");
    expect(configure).not.toHaveBeenCalled();
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].projectIds).toEqual(["p2"]);
  });

  it("撤权写入失败保持原开关，成功后刷新失败不重复写入", async () => {
    const { configure, refresh } = setup();
    configure.mockRejectedValueOnce(new Error("写入失败"));
    toggleSwitch(/主邮箱/);
    await screen.findByRole("alert");
    expect(screen.getByRole("switch", { name: /主邮箱/ }).getAttribute("aria-checked")).toBe("true");
    refresh.mockRejectedValueOnce(new Error("刷新失败"));
    toggleSwitch(/主邮箱/);
    await screen.findByText(/无法获取最新状态/);
    click("刷新");
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: /主邮箱/ }).getAttribute("aria-checked")).toBe("false")
    );
    expect(configure).toHaveBeenCalledTimes(2);
  });

  it("统一使用轻开关授权单个项目与分段归属，文档胶囊单独核对，取消不改变原授权", async () => {
    const { configure } = setup();
    toggleSwitch("甲");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(configure).not.toHaveBeenCalled();
    click("个人");
    click("确认授权");
    const docTag = await screen.findByRole("button", { name: /读取 Office/ });
    expect(configure.mock.calls[0][0]).toMatchObject({
      ...selection,
      projectIds: ["p1"],
      personalProjectIds: ["p1"],
    });
    expect(configure.mock.calls[0][0].officeProjectIds).toBeUndefined();
    fireEvent.click(docTag);
    click("取消");
    expect(configure).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /读取 Office/ }));
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0].officeProjectIds).toEqual(["p1"]);
  });

  it("个人日历先在本机比对忙闲，点击忙闲胶囊切详情要求新核对，版本变化不会重放", async () => {
    const { configure, overview } = setup();
    toggleSwitch("家庭");
    expect(screen.getByText(/只在本机比对忙闲时段/)).toBeTruthy();
    click("确认授权");
    const modeTag = await screen.findByRole("button", { name: "家庭读取方式" });
    expect(modeTag.textContent).toBe("忙闲");
    expect(configure.mock.calls[0][0].busyCalendarIds).toEqual(["cal"]);
    fireEvent.click(modeTag);
    expect(configure).toHaveBeenCalledTimes(1);
    const live = await overview();
    overview.mockResolvedValueOnce({ ...live, options: { ...live.options, revision: 9 } });
    click("确认授权");
    expect((await screen.findByRole("alert")).textContent).toContain("已变化");
    expect(configure).toHaveBeenCalledTimes(1);
  });

  it("速记胶囊轮转切换附件识字/识图并要求明确授权，失败保持原状态", async () => {
    const { configure } = setup({ selection: { ...selection, captures: true } });
    const tag = screen.getByRole("button", { name: "Loomi 记录读取范围" });
    expect(tag.textContent).toBe("仅文字");
    fireEvent.click(tag);
    expect(screen.getByText(/在本机提取附件文字/)).toBeTruthy();
    expect(configure).not.toHaveBeenCalled();
    configure.mockRejectedValueOnce(new Error("未能保存"));
    click("确认授权");
    await screen.findByRole("alert");
    click("取消");
    expect(screen.getByRole("button", { name: "Loomi 记录读取范围" }).textContent).toBe("仅文字");
  });

  it("已授权插件账号在浮层中干净展示为一栏开关并支持一键撤权", async () => {
    const { configure } = setup({
      selection: { ...selection, connectors: [grant] },
    });
    const sw = screen.getByRole("switch", { name: "示例 · team" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].connectors).toEqual([]);
  });

  it("失效来源需单独核对，分段自动整理胶囊修改频率时保留其他自动化选项", async () => {
    const { configure } = setup({ scopeIssue: "部分来源已失效" });
    click("每周");
    expect(configure).not.toHaveBeenCalled();
    click("确认移除失效授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].automation).toEqual({ ...selection.automation, cadence: "weekly" });
  });

  it("顶部轻量缺口提示一键补查未暂停且有缺口的来源", async () => {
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
    click("补查 1 个来源");
    await waitFor(() => expect(retry).toHaveBeenCalledWith(["in"]));
  });

  it("实际有读取影响才出现单工具授权，访问历史与已读回执分开并可撤回", async () => {
    const { configure, getSnapshot } = setup(
      {
        selection: { ...selection, connectors: [grant] },
        connectors: [plugin, { ...plugin, grant, effects: ["accessLog", "markRead"] }],
      },
      0
    );
    cleanup();
    const view = () => (
      <SettingsLoomiScopeSections state={getSnapshot()} onRefresh={async () => r.rerender(view())} />
    );
    const r = render(view());
    const access = () => screen.getByRole("checkbox", { name: /允许此工具留下/ });
    const mark = () => screen.getByRole("checkbox", { name: /允许此工具将消息标为已读/ });
    fireEvent.click(access());
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0].connectors).toEqual([{ ...grant, readEffects: ["accessLog"] }]);
    await waitFor(() => expect((access() as HTMLInputElement).checked).toBe(true));
    expect((mark() as HTMLInputElement).checked).toBe(false);
    fireEvent.click(access());
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0].connectors).toEqual([grant]);
  });

  it("设置页完整治理区承载插件工具发现、单来源暂停/清除、建议身份填入与覆盖诊断", async () => {
    const grantB = { ...grant, tool: "read.calendar" } as const;
    const row = {
      source: "in",
      category: "mail" as const,
      label: "收件箱",
      status: "failed" as const,
      received: 3,
      from: "",
      until: "",
      gaps: ["读取超时"],
      blocks: 3,
      processed: 1,
    };
    const { configure, clearSource, inspectConnector, retry, getSnapshot } = setup(
      {
        selection: { ...selection, projectIds: ["p1"] },
        suggestedIdentity: { source: "通讯录", name: "李明", role: "项目经理" },
      },
      0,
      [row]
    );
    inspectConnector.mockResolvedValueOnce([
      { ...plugin, grant },
      { ...plugin, grant: grantB },
    ]);
    cleanup();
    const view = () => (
      <SettingsLoomiScopeSections
        state={getSnapshot()}
        onRefresh={async () => {
          r.rerender(view());
        }}
      />
    );
    const r = render(view());

    // 1. 建议身份按需填入，且保存后自动同步修订号不再出现陈旧锁死
    click("填入");
    click("保存身份与规则");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
    expect(configure.mock.calls[0][0]).toMatchObject({ name: "李明", role: "主管" });
    expect(screen.queryByRole("alert")).toBeNull();

    // 1b. 来源分类筛选工作正常且保留 .lc-config 作用域
    const filterBar = screen.getByRole("toolbar", { name: "按来源分类筛选" });
    fireEvent.click(within(filterBar).getByRole("button", { name: "插件" }));
    expect(screen.queryByRole("heading", { name: "工作区" })).toBeNull();
    fireEvent.click(within(filterBar).getByRole("button", { name: "全部" }));
    expect(screen.getByRole("heading", { name: "工作区" }).closest(".lc-config")).not.toBeNull();

    // 2. 插件工具检查与账户一键授权（标题已自动剥离 app.connector.demo）
    click(/检查 示例 的账户与工具/);
    const accountBox = await screen.findByRole("checkbox", { name: /授权账户 team 的全部只读能力/ });
    fireEvent.click(accountBox);
    click("确认授权");
    await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[1][0].connectors).toEqual([grant, grantB]);

    // 3. 单来源暂停与清除数据
    click(/^暂停 主邮箱/);
    await screen.findByRole("button", { name: /恢复 主邮箱/ });
    click(/^清除 主邮箱/);
    await waitFor(() => expect(clearSource).toHaveBeenCalledWith("in", 10));

    // 4. 覆盖诊断补查
    click(/补查 1 个未完成的来源/);
    await waitFor(() => expect(retry).toHaveBeenCalledWith(["in"]));
  });
});

it("连接检查期间保留既有授权，失败时只有一条解释且仍可移除", async () => {
  const { getSnapshot, inspectConnector } = setup({}, 0);
  let reject!: (e: Error) => void;
  const promise = new Promise<ConnectorReadOption[]>((_, fail) => {
    reject = fail;
  });
  inspectConnector.mockImplementationOnce(() => promise);
  const patch = vi.fn();
  render(
    <CoreSettingsSources
      category="plugins"
      form={{ ...selection, connectors: [grant] }}
      options={getSnapshot().options!}
      patch={patch}
    />
  );
  click(/检查 .* 的账户与工具/);
  expect(screen.queryByText(/本次未能核实/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  const checkbox = () => screen.getByRole("checkbox", { name: /team · read.tasks/ }) as HTMLInputElement;
  expect(checkbox().checked).toBe(true);
  expect(checkbox().disabled).toBe(false);
  reject(new Error("当前未连接"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("已有授权仍可移除");
  expect(screen.queryByText(/本次未能核实/)).toBeNull();
  fireEvent.click(checkbox());
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0][0].connectors ?? []).toEqual([]);
});

it("工作区工具型 MCP 插件（如数据图表）不会被标为 Loomi 后台采集来源", () => {
  const chartEntry: InstalledPluginEntry = {
    key: "veloom:veloom.tool.charts",
    name: "Airy Modern 数据图表",
    displayName: "Airy Modern 数据图表",
    shortDescription: "18 类数据图表引擎",
    category: "workspace",
    sourceName: "Veloom 插件",
    enabled: true,
    authState: "ready",
    sourceKind: "veloom",
    engineScope: "all",
    capabilities: ["mcp", "skill"],
    skills: [{ name: "veloom-charts", description: "charts", path: "/tmp/SKILL.md" }],
    manifest: {
      id: "veloom.tool.charts",
      name: "Airy Modern 数据图表",
      version: "1.0.0",
      description: "charts",
      category: "workspace",
      path: "/tmp/plugin.json",
      enabled: true,
      bundled: false,
      skillsCount: 1,
      mcpServersCount: 1,
      engineScope: "all",
      capabilities: ["mcp", "skill"],
    },
    mcpServer: {
      id: "plugin:veloom.tool.charts:charts",
      name: "veloom.tool.charts/veloom-charts",
      transport: "stdio",
      command: "node",
      args: ["./mcp/ChartsMcpServer.mjs"],
      enabled: true,
      source: "plugin",
    },
  };
  const scope = describeInstalledPluginScope(chartEntry);
  expect(scope.canEnterLoomiScope).toBe(false);
  expect(scope.invocationBadge).toBe("仅对话");
});
