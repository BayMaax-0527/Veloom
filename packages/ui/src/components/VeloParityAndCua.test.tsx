import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { LiteView } from "@veloom/shared/LoomLite";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { computeMarketSections } from "./PluginsWorkbenchHelpers.js";
import { ProactiveAgentView, type VeloProps } from "./ProactiveAgentView.js";
import { SpeechMarketplacePanel } from "./SpeechMarketplacePanel.js";
import { VeloDialog } from "./VeloDialog.js";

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
  props: Partial<Pick<VeloProps, "permissions" | "respondPermission" | "defaultModelId" | "project">>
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

  it("在 Loomi 主视图内联渲染 VeloPermissionCard 队列并支持允许本次/本会话记住/拒绝", async () => {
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
            sessionId: "velo:run-1",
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
            sessionId: "velo:run-1",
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
      expect(respondPermission).toHaveBeenCalledExactlyOnceWith("velo:run-1", "perm-1", "allow_always")
    );
  });

  it("在 ⌥Space 小窗 VeloDialog 中内联渲染权限确认卡并回传审批结果", async () => {
    const respondPermission = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      veloPopup: {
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
              sessionId: "velo:pop-1",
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

    render(<VeloDialog />);
    await screen.findByText("写入演示稿.pptx");
    expect(screen.queryByText("在主窗口填写")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "仅允许本次" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledExactlyOnceWith("perm-pop-1", "allow_once", "velo:pop-1")
    );
  });

  it("VeloComposer 展示当前工作区轻提示，并支持 @ 文件引用与 / 技能指令补全", async () => {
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
});
