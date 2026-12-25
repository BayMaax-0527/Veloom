import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComputerUseMonitorSnapshot } from "@veloom/shared/ComputerUseTypes";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { LiteView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ComputerUseAuthCard, isComputerUsePermissionRequest } from "./ComputerUseAuthCard.js";
import { ComputerUseLiveOverlay } from "./ComputerUseLiveOverlay.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { computeMarketSections } from "./PluginsWorkbenchHelpers.js";
import { ProactiveAgentView, type LoomiProps } from "./ProactiveAgentView.js";
import { SpeechMarketplacePanel } from "./SpeechMarketplacePanel.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";

const emptySnapshot: CoreState = {
  options: {
    enabled: true,
    revision: 1,
    provider: "api:p1",
    model: "deepseek-flash",
    selection: {
      name: "我",
      role: "",
      rules: "",
      captures: true,
      projectIds: [],
      chatIds: [],
      calendarIds: [],
      mailIds: [],
      paused: [],
    },
    sources: [],
    projects: [],
    chats: [],
    mail: [],
    calendars: [],
    connectors: [],
  },
  coverage: [],
  documents: [],
  library: [],
  matters: [],
  actions: [],
};

const baseView: LiteView = {
  turns: [],
  cards: [],
  work: [],
  gaps: [],
  executions: [],
};

function TestHost(
  props: Partial<Pick<LoomiProps, "permissions" | "respondPermission" | "defaultModelId" | "project">>
) {
  const agent = useProactiveAgent(true, 0, props.project?.id ?? "p1");
  return (
    <ProactiveAgentView
      agent={agent}
      snapshot={emptySnapshot}
      defaultDomain="work"
      enterKeyMode="enter"
      running={false}
      project={props.project ?? { id: "p1", name: "测试空间", path: "/tmp/demo" }}
      permissions={props.permissions}
      respondPermission={props.respondPermission}
      defaultModelId={props.defaultModelId}
      onSettings={() => {}}
      onRun={async () => {}}
      onRefresh={async () => {}}
    />
  );
}

describe("Loomi Phase 1 互通与 Phase 2 Computer Use UI", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    cleanup();
    restore?.();
    restore = undefined;
  });

  it("在 Loomi 主视图内联渲染 LoomiPermissionCard 队列并支持允许本次/本会话记住/拒绝", async () => {
    const lite = vi.fn(async () => ({
      ...baseView,
      executions: [
        {
          requestId: "run-1",
          origin: "main" as const,
          label: "等待你的确认",
          startedAt: Date.now(),
          sequence: 1,
          waitingForInput: true,
        },
      ],
    }));
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
    }).restore;

    const respondPermission = vi.fn(async () => {});
    render(
      <TestHost
        respondPermission={respondPermission}
        permissions={[
          {
            requestId: "perm-1",
            sessionId: "loomi:run-1",
            title: "允许桌面操控「访达」",
            kind: "execute",
            summary: "Allow computer use to control 访达?",
            options: [
              { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
              { optionId: "allow_always", name: "本会话记住", kind: "allow_always" },
              { optionId: "reject", name: "拒绝", kind: "reject_once" },
            ],
          },
          {
            requestId: "perm-2",
            sessionId: "loomi:run-1",
            title: "第二项待审批",
            kind: "edit",
            summary: "second",
            options: [{ optionId: "allow_once", name: "仅允许本次", kind: "allow_once" }],
          },
        ]}
      />
    );

    await screen.findByText("允许桌面操控「访达」");
    expect(screen.getByText("待确认 1/2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "本会话记住" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledExactlyOnceWith("loomi:run-1", "perm-1", "allow_always")
    );
  });

  it("在 ⌥Space 小窗 LoomiDialog 中内联渲染权限确认卡并回传审批结果", async () => {
    const respondPermission = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      loomiPopup: {
        respondPermission,
        context: async () => ({
          enabled: true,
          pinned: true,
          domain: "work",
          theme: "light",
          enterKeyMode: "enter",
          appearance: undefined,
          project: { id: "p1", name: "个人工作区", path: "/tmp/personal" },
          executions: [
            {
              requestId: "pop-1",
              origin: "popup",
              label: "等待你的确认",
              startedAt: 1,
              sequence: 1,
              waitingForInput: true,
            },
          ],
          pendingPermissions: [
            {
              requestId: "perm-pop-1",
              sessionId: "loomi:pop-1",
              title: "写入演示稿.pptx",
              kind: "edit",
              summary: "reports/deck.pptx",
              options: [
                { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
                { optionId: "reject", name: "拒绝", kind: "reject_once" },
              ],
            },
          ],
        }),
      },
    }).restore;

    render(<LoomiDialog />);
    await screen.findByText("写入演示稿.pptx");
    expect(screen.queryByText("在主窗口填写")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "仅允许本次" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledExactlyOnceWith("perm-pop-1", "allow_once", "loomi:pop-1")
    );
  });

  it("LoomiComposer 展示当前工作区轻提示，并支持 @ 文件引用与 / 技能指令补全", async () => {
    const lite = vi.fn(async () => baseView);
    const listProjectFiles = vi.fn(async () => [
      {
        name: "Budget.xlsx",
        path: "/tmp/demo/reports/Budget.xlsx",
        relativePath: "reports/Budget.xlsx",
        isDirectory: false,
        size: 100,
        ext: ".xlsx",
        mtimeMs: 1,
      },
    ]);
    const listSkills = vi.fn(async () => [
      {
        name: "computeruse-cli",
        description: "桌面自动操控规范",
        path: "/tmp/skills/computeruse-cli/SKILL.md",
        scope: "plugin" as const,
      },
    ]);
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
      files: { listProjectFiles },
      extensions: { listSkills },
    }).restore;

    render(<TestHost defaultModelId="deepseek-flash" />);
    const box = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    expect(screen.queryByText(/工作区 · 测试空间/)).toBeNull();

    // Trigger @ file mention
    fireEvent.change(box, { target: { value: "请核对 @Bud", selectionStart: 8 } });
    const fileOpt = await screen.findByRole("option", { name: /Budget\.xlsx/ });
    fireEvent.mouseDown(fileOpt);
    expect(box.value).toBe("请核对 @reports/Budget.xlsx ");

    // Trigger / skill picker
    fireEvent.change(box, { target: { value: "/comp", selectionStart: 5 } });
    const skillOpt = await screen.findByRole("option", { name: /\/computeruse-cli/ });
    fireEvent.mouseDown(skillOpt);
    expect(box.value).toBe("/computeruse-cli ");
  });

  it("ComputerUsePanel 展示 macOS 双权限状态灯、三态路由切换与逐应用白名单撤销", async () => {
    const baseStatus = {
      pluginId: "veloom.tool.computer-use" as const,
      installed: true,
      enabled: true,
      backendId: "dsh-cua-mcp",
      backendLabel: "DeepSeek Harness (dsh --profile cua-mcp)",
      minVersion: "0.3.0-rc.3",
      cliPath: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      cliVersion: "0.3.0-rc.3",
      versionOk: true,
      helperAppPath: "/Applications/DeepSeek Harness.app",
      dataDirRoot: "/tmp/data/plugin-cli-runtime/dsh-cua",
      platform: "darwin",
      accessibility: "granted" as const,
      screenRecording: "denied" as const,
      routePolicy: "auto" as const,
      appRules: [
        { appKey: "访达", appName: "访达", decision: "always_allow" as const, updatedAt: "2026-12-18" },
      ],
      activeKillSwitch: false,
      officialDownloadUrl: "https://github.com/deepseek-ai/deepseek-harness",
    };

    const setRoutePolicy = vi.fn(async (routePolicy) => ({ ...baseStatus, routePolicy }));
    const removeAppRule = vi.fn(async () => ({ ...baseStatus, appRules: [] }));
    const openPermissionSettings = vi.fn(async () => ({ ok: true }));

    restore = installMockVeloomClient({
      computerUse: {
        getStatus: async () => baseStatus,
        setRoutePolicy,
        removeAppRule,
        openPermissionSettings,
      },
    }).restore;

    render(<ComputerUsePanel mode="plugin" />);
    await screen.findByText(/已就绪 · v0\.3\.0-rc\.3/);
    expect(screen.getByText("已授权")).toBeTruthy();
    expect(screen.getByText("未授权")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "去授权" }));
    await waitFor(() => expect(openPermissionSettings).toHaveBeenCalledExactlyOnceWith("screen"));

    fireEvent.click(screen.getByRole("radio", { name: /仅 Direct API 模式启用/ }));
    await waitFor(() => expect(setRoutePolicy).toHaveBeenCalledExactlyOnceWith("direct_only"));

    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(removeAppRule).toHaveBeenCalledExactlyOnceWith("访达"));
  });

  it("ComputerUsePanel 未检测到 dsh 时支持一键安装独立 @deepseek-ai/dsh 运行时", async () => {
    const missingStatus = {
      pluginId: "veloom.tool.computer-use" as const,
      installed: true,
      enabled: true,
      backendId: "dsh-cua-mcp",
      backendLabel: "@deepseek-ai/dsh (dsh --profile cua-mcp · MIT)",
      minVersion: "0.3.0-rc.3",
      cliPath: null,
      cliVersion: null,
      versionOk: false,
      helperAppPath: null,
      dataDirRoot: "/tmp/data/plugin-cli-runtime/dsh-cua",
      platform: "darwin",
      accessibility: "denied" as const,
      screenRecording: "denied" as const,
      routePolicy: "auto" as const,
      appRules: [],
      activeKillSwitch: false,
      officialDownloadUrl: "https://github.com/deepseek-ai/deepseek-harness",
    };
    const readyStatus = {
      ...missingStatus,
      cliPath: "/tmp/data/plugin-cli-runtime/packages/computeruse/node_modules/@deepseek-ai/dsh/lib/bin.js",
      cliVersion: "0.3.0-rc.4",
      versionOk: true,
    };
    const installRuntime = vi.fn(async () => ({ ok: true, status: readyStatus }));
    restore = installMockVeloomClient({
      computerUse: {
        getStatus: async () => missingStatus,
        installRuntime,
      },
    }).restore;

    render(<ComputerUsePanel mode="plugin" />);
    const installBtn = await screen.findByRole("button", { name: /一键安装独立运行时/ });
    fireEvent.click(installBtn);
    await waitFor(() => expect(installRuntime).toHaveBeenCalledTimes(1));
    await screen.findByText(/已就绪 · v0\.3\.0-rc\.4/);
  });

  it("computeMarketSections 将精品推荐置顶为首个分组并按 recommendedRank 排序，且保留原业务分类", () => {
    const mkItem = (id: string, displayName: string, category: string, recommendedRank?: number) => ({
      id,
      name: id,
      displayName,
      shortDescription: displayName,
      category,
      sourceId: "mcp-registry",
      sourceName: "Veloom 插件库",
      sourceKind: "mcp_registry" as const,
      engineScope: "all" as const,
      capabilities: ["cli" as const],
      installed: false,
      installSpec:
        id === "runtime:speech"
          ? ({ kind: "speech_runtime" } as const)
          : ({ kind: "manual", reason: "test" } as const),
      recommendedRank,
      popularityScore: 350,
    });
    const sections = computeMarketSections(
      [
        mkItem("cli:wecom", "企业微信", "协作与办公", 6),
        mkItem("runtime:speech", "本地离线语音输入", "设计与媒体", 1),
        mkItem("cli:computer-use", "Computer Use", "开发与代码", 2),
        mkItem("mcp:other", "普通插件", "开发与代码"),
      ],
      "all",
      []
    );
    expect(sections[0]?.id).toBe("__recommended__");
    expect(sections[0]?.title).toBe("精品推荐");
    expect(sections[0]?.items.map((i) => i.id)).toEqual(["runtime:speech", "cli:computer-use", "cli:wecom"]);
    expect(sections.some((s) => s.title === "开发与代码")).toBe(true);
    expect(sections.some((s) => s.title === "协作与办公")).toBe(true);
  });

  it("SpeechMarketplacePanel 支持在插件市场直接安装/卸载并在就绪后引导前往设置完成配置", () => {
    const onInstall = vi.fn();
    const onCancelInstall = vi.fn();
    const onUninstall = vi.fn();
    const onOpenSettings = vi.fn();
    const basePrefs = {
      engine: "local_sensevoice" as const,
      downloadSource: "auto" as const,
      language: "auto" as const,
      inputDeviceId: null,
      cloudProfileId: null,
      cloudModel: "",
      injectLoomGlossary: true,
    };

    const baseStatus = {
      platformSupported: true,
      platformLabel: "macOS Apple Silicon",
      runtimeVersion: "1.0.0",
      modelVersion: "sensevoice-int8",
      installedBytes: 0,
      expectedTotalBytes: 160 * 1024 * 1024,
      installDir: "/tmp/speech",
      activeSourceLabel: null,
      sources: [],
      progress: null,
      error: null,
      preferences: basePrefs,
      cloudProfiles: [],
    };

    const { rerender } = render(
      <SpeechMarketplacePanel
        status={{ ...baseStatus, state: "not_installed" }}
        progress={null}
        busy={false}
        onInstall={onInstall}
        onCancelInstall={onCancelInstall}
        onUninstall={onUninstall}
        onOpenSettings={onOpenSettings}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /立即安装离线语音包/ }));
    expect(onInstall).toHaveBeenCalledTimes(1);

    rerender(
      <SpeechMarketplacePanel
        status={{ ...baseStatus, state: "ready", activeSourceLabel: "GitHub Official" }}
        progress={null}
        busy={false}
        onInstall={onInstall}
        onCancelInstall={onCancelInstall}
        onUninstall={onUninstall}
        onOpenSettings={onOpenSettings}
      />
    );
    expect(screen.getByText(/请回到「设置 → 语音输入」完成详细设置/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /前往语音设置/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /卸载离线包/ }));
    expect(onUninstall).toHaveBeenCalledTimes(1);
  });

  it("LoomiModelChoice 多引擎与多模型使用与常规对话一致的二级联选浮层，支持搜索与去重前缀", async () => {
    const manyModels = [
      { providerId: "antigravity", modelId: "gemini-4-neon", label: "Antigravity · gemini-4-neon" },
      { providerId: "antigravity", modelId: "gemini-2.5-pro", label: "Antigravity · gemini-2.5-pro" },
      {
        providerId: "opencode",
        modelId: "opencode/deepseek-v4.1-flash",
        label: "OpenCode · opencode/deepseek-v4.1-flash",
      },
      {
        providerId: "opencode",
        modelId: "opencode/qwen-coder-3",
        label: "OpenCode · opencode/qwen-coder-3",
      },
      {
        providerId: "opencode",
        modelId: "opencode/amazon-ergo-1.0",
        label: "OpenCode · opencode/amazon-ergo-1.0",
      },
      { providerId: "api:deepseek", modelId: "deepseek-flash", label: "DeepSeek · deepseek-flash" },
    ];
    const lite = vi.fn(async () => ({
      ...baseView,
      models: manyModels,
    }));
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
    }).restore;

    render(<TestHost defaultModelId="deepseek-flash" />);
    const trigger = await screen.findByRole("button", { name: /选择前台模型/ });
    fireEvent.click(trigger);

    // Root popover only renders compact rows (供应商 / 模型), never 30 flat models!
    expect(screen.getByRole("menuitem", { name: /^供应商/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /^模型/ })).toBeTruthy();
    expect(screen.queryByRole("menuitemradio", { name: "deepseek-v4.1-flash" })).toBeNull();

    // Opening 供应商 flyout groups ACP CLI and Direct API cleanly
    fireEvent.click(screen.getByRole("menuitem", { name: /^供应商/ }));
    expect(await screen.findByText("本地 CLI (ACP)")).toBeTruthy();
    expect(screen.getByText("直连模型 API")).toBeTruthy();
    const openCodeOpt = screen.getByText("OpenCode").closest('[role="menuitemradio"]');
    expect(openCodeOpt).toBeTruthy();
    fireEvent.click(openCodeOpt!);

    // Selecting OpenCode switches the provider and displays its cleaned first model name
    expect(screen.getByRole("menuitem", { name: /^模型/ }).textContent).toContain("deepseek-v4.1-flash");

    // Opening 模型 flyout under OpenCode strips redundant "opencode/" prefix and lets user pick another model
    fireEvent.click(screen.getByRole("menuitem", { name: /^模型/ }));
    const optionText = await screen.findByText("qwen-coder-3");
    const optionBtn = optionText.closest('[role="menuitemradio"]');
    expect(optionBtn).toBeTruthy();
    fireEvent.click(optionBtn!);
    expect(trigger.getAttribute("aria-label")).toContain("OpenCode · opencode/qwen-coder-3");
  });

  it("ComputerUseLiveOverlay 支持多窗口切换、步骤抽屉展开、一键唤到前台、收起胶囊、真正关闭与急停", async () => {
    const bringWindowToFront = vi.fn(async () => ({ ok: true }));
    const emergencyStop = vi.fn(async () => ({ ok: true, abortedCount: 1 }));
    const setOverlayVisible = vi.fn(async () => ({ ok: true }));
    const dismissMonitor = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      computerUse: { bringWindowToFront, emergencyStop, setOverlayVisible, dismissMonitor },
    }).restore;

    const snap: ComputerUseMonitorSnapshot = {
      runId: 1,
      sessionId: "sess-cua-ui",
      phase: "running",
      activeWindowId: "w-cal",
      activeAppName: "日历",
      activeLabel: "拖拽 (540, 340) → (540, 660)",
      windows: [
        {
          windowId: "w-notes",
          appId: "/System/Applications/Notes.app",
          appName: "备忘录",
          title: "Q4 会议纪要",
          bounds: { x: 0, y: 0, width: 1000, height: 640 },
          frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          frameWidth: 1000,
          frameHeight: 640,
          frameUpdatedAt: 1000,
          lastActiveAt: 1000,
          isTarget: false,
        },
        {
          windowId: "w-cal",
          appId: "/System/Applications/Calendar.app",
          appName: "日历",
          title: "2026年12月",
          bounds: { x: 100, y: 80, width: 1000, height: 640 },
          frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          frameWidth: 1000,
          frameHeight: 640,
          frameUpdatedAt: 2000,
          lastActiveAt: 2000,
          isTarget: true,
        },
      ],
      steps: [
        {
          id: "s1",
          sessionId: "sess-cua-ui",
          at: 1000,
          category: "pointer",
          method: "click",
          appName: "备忘录",
          windowId: "w-notes",
          label: "点击新建按钮",
          status: "done",
        },
        {
          id: "s2",
          sessionId: "sess-cua-ui",
          at: 2000,
          category: "pointer",
          method: "drag",
          appName: "日历",
          windowId: "w-cal",
          label: "拖拽评审会",
          status: "running",
        },
      ],
      pointerCue: {
        id: "p1",
        windowId: "w-cal",
        normX: 0.54,
        normY: 0.34,
        normToX: 0.54,
        normToY: 0.66,
        pointX: 540,
        pointY: 220,
        pointToX: 540,
        pointToY: 420,
        gesture: { kind: "drag", toX: 540, toY: 420, durationMs: 400 },
        at: 2000,
      },
      keyCue: { id: "k1", windowId: "w-cal", label: "快捷键", badge: "⌘ + S", at: 2000 },
      sessionGrants: [{ appKey: "日历", appName: "日历", scope: "session", grantedAt: 1500 }],
      pendingAuth: null,
      foregroundWindowId: null,
      updatedAt: 2000,
    };

    const { rerender } = render(<ComputerUseLiveOverlay snapshot={snap} />);
    expect(screen.getByLabelText("Computer Use 实时监控")).toBeTruthy();
    expect(screen.getByText("⌘ + S")).toBeTruthy();
    await waitFor(() => expect(setOverlayVisible).toHaveBeenCalledWith(true));

    // Switch multi-window tab from 日历 to 备忘录
    fireEvent.click(screen.getByRole("tab", { name: "备忘录" }));
    fireEvent.click(screen.getByRole("button", { name: "唤到前台" }));
    await waitFor(() =>
      expect(bringWindowToFront).toHaveBeenCalledWith({
        appId: "/System/Applications/Notes.app",
        appName: "备忘录",
        windowId: "w-notes",
      })
    );

    // Toggle step history drawer (verifies elapsed step timestamps)
    fireEvent.click(screen.getByRole("button", { name: /拖拽/ }));
    expect(screen.getByText("点击新建按钮")).toBeTruthy();
    expect(screen.getByText("01s")).toBeTruthy();

    // Emergency stop
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(emergencyStop).toHaveBeenCalledTimes(1));

    // Collapse to compact review pill, then close directly from pill
    fireEvent.click(screen.getByRole("button", { name: "收起浮窗" }));
    expect(screen.getByRole("button", { name: /展开/ })).toBeTruthy();
    await waitFor(() => expect(setOverlayVisible).toHaveBeenCalledWith(false));

    // Re-expand from mini pill, then truly close via × (must NOT leave a mini pill!)
    fireEvent.click(screen.getByRole("button", { name: /展开/ }));
    expect(screen.getByLabelText("Computer Use 实时监控")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭浮窗" }));
    expect(screen.queryByLabelText("Computer Use 实时监控")).toBeNull();
    expect(screen.queryByRole("button", { name: /展开/ })).toBeNull();

    // New execution run re-opens overlay cleanly; done state shows 关闭 and calls dismissMonitor
    rerender(<ComputerUseLiveOverlay snapshot={{ ...snap, runId: 2, phase: "running" }} />);
    expect(screen.getByLabelText("Computer Use 实时监控")).toBeTruthy();
    rerender(<ComputerUseLiveOverlay snapshot={{ ...snap, runId: 2, phase: "done" }} />);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByLabelText("Computer Use 实时监控")).toBeNull();
    expect(screen.queryByRole("button", { name: /展开/ })).toBeNull();
    await waitFor(() => expect(dismissMonitor).toHaveBeenCalledTimes(1));
  });

  it("ComputerUseAuthCard 与 LoomiPermissionCard 清晰区分普通桌面授权与高危单次确认", async () => {
    const chatDecision = vi.fn();
    const stdReq = {
      sessionId: "s1",
      requestId: "r1",
      kind: "execute" as const,
      title: "允许桌面操控「日历」",
      summary: "请求访问日历窗口",
      cua: { targetApp: "日历", highRisk: false },
      options: [
        { optionId: "allow_once", name: "本次允许", kind: "allow_once" as const },
        { optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" as const },
        { optionId: "reject", name: "拒绝", kind: "reject_once" as const },
      ],
    };
    expect(isComputerUsePermissionRequest(stdReq)).toBe(true);
    const { rerender } = render(<ComputerUseAuthCard request={stdReq} onDecision={chatDecision} />);
    expect(screen.getByText("桌面操控授权")).toBeTruthy();
    expect(screen.getByRole("button", { name: "本会话记住" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "仅允许本次" }));
    expect(chatDecision).toHaveBeenCalledWith("allow_once");

    const riskReq = {
      ...stdReq,
      requestId: "r2",
      title: "高危确认：操控「系统设置」",
      cua: { targetApp: "系统设置", highRisk: true },
      options: [
        { optionId: "allow_once", name: "本次允许", kind: "allow_once" as const },
        { optionId: "reject", name: "拒绝", kind: "reject_once" as const },
      ],
    };
    rerender(<ComputerUseAuthCard request={riskReq} onDecision={chatDecision} />);
    expect(screen.getByText("高敏系统 · 仅限本次")).toBeTruthy();

    const loomiRespond = vi.fn(async () => {});
    render(<LoomiPermissionCard request={riskReq} onRespond={loomiRespond} />);
    expect(screen.getByText("高危单次确认")).toBeTruthy();
    expect(screen.getByText("系统设置 · 不可记住")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "仅允许本次" }).length).toBeGreaterThanOrEqual(2);
  });

  it("Loomi 超过 480 字的长回答依然保持对话气泡容器样式", async () => {
    const longReply = `已完成一次全面核查，结果如下：\n\n${"- 检查条目与完整说明，包含多行正文与结构化要点。\n".repeat(25)}`;
    expect(longReply.length).toBeGreaterThan(480);
    const lite = vi.fn(async () => ({
      ...baseView,
      turns: [
        {
          id: "t-long",
          role: "assistant_reply" as const,
          domain: "work" as const,
          text: longReply,
          createdAt: Date.now(),
          unread: false,
        },
      ],
    }));
    restore = installMockVeloomClient({
      loom2: { core: { lite } },
    }).restore;

    render(<TestHost />);
    const heading = await screen.findByText(/已完成一次全面核查/);
    const container = heading.closest("article")?.querySelector("div");
    expect(container?.className).toMatch(/bubble/);
    expect(container?.className).not.toMatch(/article/);
  });
});
