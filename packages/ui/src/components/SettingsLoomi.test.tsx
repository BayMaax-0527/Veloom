import { useState, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AppPreferencesPatch, ProviderInfo } from "@veloom/shared/CoreTypes";
import type { CoreSelection, CoreState } from "@veloom/shared/LoomCoreTypes";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import {
  normalizeSettingsSection,
  normalizeSettingsTarget,
  SettingsView,
  type SettingsSection,
} from "./SettingsView.js";
import { SettingsModal } from "./SettingsModal.js";

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
});

function Harness({ current, ...props }: ComponentProps<typeof SettingsView> & { current: () => CoreState }) {
  const [state, setState] = useState(current);
  return (
    <SettingsView
      {...props}
      loomState={state}
      onRefreshLoom={async () => {
        setState(current());
      }}
    />
  );
}

function setup(section: SettingsSection, requestedDate?: string) {
  const initial = createEmptyCoreState();
  const account = "a@example.invalid";
  const group = { account, selectionId: "mail", domain: "work" as const };
  const provider: ProviderInfo = {
    id: "api:x",
    label: "接口",
    vendor: "测试",
    protocol: "api-openai",
    kind: "api",
    ready: true,
    cliInstalled: false,
    cliPath: null,
    cliVersion: null,
    adapterAvailable: false,
    launchCommand: null,
    launchArgs: [],
  };
  const settings = {
    ...initial.options,
    enabled: true,
    revision: 7,
    model: "large",
    provider: provider.id,
    thoughtLevel: "high",
    engines: [{ id: provider.id, label: provider.label, models: ["large", "small"] }],
    sources: [
      { ...group, source: "inbox", category: "mail" as const, label: "收件箱" },
      { ...group, source: "sent", category: "sent" as const, label: "已发送" },
    ],
    mail: [{ id: "mail", name: "主邮箱", email: account }],
    selection: {
      ...initial.options.selection,
      rules: "保持原有规则",
      mailIds: ["mail"],
      readers: [{ source: "inbox", provider: provider.id, model: "large", thoughtLevel: "high" }],
      automation: { cadence: "weekly" as const, events: true, notifications: false, independent: false },
    },
  };
  let live: CoreState = { ...initial, options: settings };
  const configure = vi.fn(async (selection: CoreSelection, revision: number) => {
    expect(revision).toBe(live.options.revision);
    live = { ...live, options: { ...live.options, revision: revision + 1, selection } };
  });
  const readDay = vi.fn(async (_project: string, date: string) => ({
    date,
    filePath: date,
    markdown: "内容 " + date,
    preview: {
      entries: [{ time: "11:30", domain: "work" as const, text: "内容 " + date, externalPaths: [] }],
    },
    assetPaths: [],
    externalPaths: [],
  }));
  const client = installMockVeloomClient({
    loom2: { core: { overview: async () => live, configure } },
    providers: {
      getConfig: async () => ({
        providerId: provider.id,
        modelConfigId: "model",
        currentModelId: "large",
        models: [
          { name: "大", value: "large" },
          { name: "小", value: "small" },
        ],
        thoughtConfigId: "thought",
        currentThoughtLevel: null,
        thoughtLevels: [
          { name: "低", value: "low" },
          { name: "高", value: "high" },
        ],
      }),
    },
    quickInbox: {
      listDays: async () =>
        ["2026-12-10", "2026-12-09"].map((date) => ({
          date,
          filePath: date,
          updatedAt: date,
          entryCount: 1,
          sizeBytes: 1,
        })),
      readDay,
    },
  });
  restore = client.restore;
  const update = vi.fn(async (patch: AppPreferencesPatch) => client.client.settings.setPreferences(patch));
  const prefs = { ...MOCK_DEFAULT_PREFERENCES, defaultProviderId: provider.id, defaultModelId: "large" };
  render(
    <Harness
      current={() => live}
      section={section}
      loomRequestedDate={requestedDate}
      preferences={prefs}
      providers={[provider]}
      project={null}
      onRefreshProviders={async () => {}}
      themePreference="light"
      onChangeThemePreference={() => {}}
      onUpdatePreferences={update}
    />
  );
  return {
    configure,
    update,
    settings,
    readDay,
    stale: () => {
      live = { ...live, options: { ...live.options, revision: 8 } };
    },
  };
}

it("keeps Loomi models expanded on the dedicated Loomi page and edits only one mail direction", async () => {
  expect(normalizeSettingsSection("loom")).toBe("loomi");
  expect(normalizeSettingsTarget("usage")).toEqual({ section: "providers", modelsTab: "usage" });
  expect(normalizeSettingsTarget("network")).toEqual({ section: "data", dataTab: "network" });
  const { configure, settings, update } = setup("loomi");
  const provider = screen.getByLabelText("脉络初筛引擎");
  expect(
    provider.compareDocumentPosition(screen.getByLabelText("后台脉络整理引擎")) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(screen.getAllByText("当前使用 · 接口 · large · 思考强度 high")).toHaveLength(2);
  expect(screen.getByLabelText("主邮箱 · a@example.invalid · 收件箱的初筛模型")).toBeTruthy();
  const label = "主邮箱 · a@example.invalid · 已发送的初筛模型";
  expect(screen.queryByLabelText(label)).toBeNull();
  fireEvent.change(screen.getByLabelText("新增单独配置的来源"), { target: { value: "sent" } });
  fireEvent.change(screen.getByLabelText(label), { target: { value: "1" } });
  await waitFor(() =>
    expect(configure).toHaveBeenCalledWith(
      expect.objectContaining({
        rules: settings.selection.rules,
        automation: settings.selection.automation,
        readers: [...settings.selection.readers, { source: "sent", provider: "api:x", model: "small" }],
      }),
      7
    )
  );
  await waitFor(() => expect((screen.getByLabelText(label) as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText(label), { target: { value: "" } });
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ readers: settings.selection.readers }),
      8
    )
  );
  await waitFor(() => expect(screen.queryByLabelText(label)).toBeNull());
  fireEvent.change(provider, { target: { value: "api:x" } });
  expect(update).toHaveBeenCalledWith({
    loomLightProviderId: "api:x",
    loomLightModelId: null,
    loomLightThoughtLevel: null,
  });
});

it("keeps Loomi digest time, desktop notifications, and general quiet hours independent", async () => {
  const { configure, settings } = setup("loomi");
  const digest = screen.getByText("每天汇总");
  fireEvent.click(digest);
  fireEvent.click(digest);
  const time = await screen.findByLabelText("每天汇总时间");
  expect(configure).toHaveBeenCalledTimes(1);
  fireEvent.click(time);
  fireEvent.click(within(screen.getByLabelText("分钟", { selector: "div" })).getByText("30"));
  await waitFor(() => expect(screen.getByLabelText("每天汇总时间").textContent).toBe("09:30"));
  fireEvent.click(screen.getByLabelText("Loomi 桌面提醒"));
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        automation: { ...settings.selection.automation, notifications: true, digestTime: "09:30" },
      }),
      9
    )
  );
  fireEvent.click(screen.getByText("及时提醒"));
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        automation: { ...settings.selection.automation, notifications: true },
      }),
      10
    )
  );

  cleanup();
  restore?.();
  const notif = setup("notifications");
  fireEvent.click(screen.getByLabelText("勿扰时段"));
  expect(notif.update).toHaveBeenCalledWith({ quietHours: { enabled: true } });
});

it("changes the Loomi shortcut, background, new-chat reference, and outbound lock separately and rejects stale saves", async () => {
  const { update, configure, stale } = setup("loomi");
  fireEvent.click(screen.getByRole("tab", { name: "⌘⇧Space" }));
  expect(update).toHaveBeenCalledWith({ globalShortcut: "CommandOrControl+Shift+Space" });

  fireEvent.click(screen.getByLabelText("新对话默认开启 Loomi 引用"));
  expect(update).toHaveBeenCalledWith({ defaultLoomReferenceEnabled: true });

  const toggle = screen.getByLabelText("退出 Veloom 后继续运行 Loomi");
  stale();
  fireEvent.click(toggle);
  await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
  expect(configure).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(configure).toHaveBeenCalledWith(
      expect.objectContaining({
        automation: expect.objectContaining({ independent: true, notifications: false, events: true }),
      }),
      8
    )
  );

  fireEvent.click(screen.getByLabelText("禁止 Loomi 外发消息和邮件"));
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ blockOutbound: true, rules: "保持原有规则" }),
      9
    )
  );

  fireEvent.click(screen.getByRole("button", { name: "每天 09:00" }));
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        automation: expect.objectContaining({ cadence: "daily", events: true }),
      }),
      10
    )
  );

  fireEvent.click(screen.getByLabelText("发现变化时自动更新"));
  await waitFor(() =>
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        automation: expect.objectContaining({ cadence: "daily", events: false }),
      }),
      11
    )
  );
});

it("opens a specific record in storage and allows switching dates", async () => {
  const { readDay } = setup("data", "2026-12-09");
  await screen.findByText("内容 2026-12-09");
  expect(screen.getByText("定时自动备份与脱敏导出")).toBeTruthy();
  expect(readDay).toHaveBeenCalledWith(GLOBAL_LOOM_ID, "2026-12-09");
  fireEvent.click(screen.getByText("2026-12-10"));
  await screen.findByText("内容 2026-12-10");
  expect(screen.queryByText("内容 2026-12-09")).toBeNull();
});

it("keeps the MCP write policy separate from Loomi delivery approval on the Security page", async () => {
  const { configure } = setup("security");
  const toggle = screen.getByLabelText("外发与写入类 MCP 操作始终要求确认");
  await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(screen.getByText((text) => text.includes("Loomi 的外发草稿仍需你审阅并签发"))).toBeTruthy();
  expect(configure).not.toHaveBeenCalled();
});

it("SettingsModal renders the 3-group 7-item nav and jumps directly via live search", () => {
  const onNavigate = vi.fn();
  const client = installMockVeloomClient();
  restore = client.restore;
  render(
    <SettingsModal
      open={true}
      onOpenChange={() => {}}
      section="general"
      onChangeSection={() => {}}
      onNavigateSection={onNavigate}
      themePreference="light"
      onChangeThemePreference={() => {}}
      preferences={MOCK_DEFAULT_PREFERENCES}
      onUpdatePreferences={async () => {}}
      project={null}
      providers={[]}
      onRefreshProviders={async () => {}}
    />
  );

  expect(screen.getByText("偏好")).toBeTruthy();
  expect(screen.getByText("引擎与边界")).toBeTruthy();
  expect(screen.getByText("系统")).toBeTruthy();

  const searchInput = screen.getByPlaceholderText("搜索设置（如 代理、热键）");
  fireEvent.change(searchInput, { target: { value: "代理" } });
  const hit = screen.getByRole("button", { name: /网络代理/ });
  fireEvent.click(hit);
  expect(onNavigate).toHaveBeenCalledWith("data", { providersTab: undefined, dataTab: "network" });
});
