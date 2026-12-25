import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  CliAuthEvent,
  CliAuthStartResult,
  PluginAuthProbeResult,
  ProviderInfo,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  StreamEvent,
} from "@veloom/shared";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { LiteRequest, LiteView } from "@veloom/shared/LoomLite";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppPreferences } from "../app/UseAppPreferences.js";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { Popover } from "../primitives/Popover.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiDialog } from "./LoomiDialog.js";
import { LoomiScope } from "./LoomiScope.js";
import { OnboardingEngineStep } from "./OnboardingEngineStep.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import { PluginsWorkbenchDetailConfig } from "./PluginsWorkbenchDetailConfig.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";
import { ScheduleTaskEditor } from "./ScheduleTaskEditor.js";
import { SchedulesView } from "./SchedulesView.js";
import { allocateUniqueApiProfileId, SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";
import { SettingsModal } from "./SettingsModal.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeApiProvider(id: string, label: string): ProviderInfo {
  return {
    id: `api:${id}`,
    apiProfileId: id,
    label,
    vendor: label,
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
}

function makePopupContext(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    pinned: false,
    project: null,
    appearance: undefined,
    domain: "work" as const,
    theme: "light" as const,
    enterKeyMode: "enter" as const,
    executions: [],
    pendingPermissions: [],
    pendingElicitations: [],
    ...overrides,
  };
}

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  restore = undefined;
  window.localStorage.removeItem("veloom:theme");
  window.localStorage.removeItem("veloom:locale");
  window.localStorage.removeItem("veloom.loomi.firstHintSeen");
  window.sessionStorage.removeItem("veloom.loomi.pendingAnswers");
  setActiveLocale("zh-CN");
  vi.restoreAllMocks();
});

describe("R1-P1-24: LoomiScope Settings deep-link routes to sources vs models", () => {
  it("routes 'more rules' to sources and keeps unavailable banner on models", () => {
    const state = createEmptyCoreState();
    state.options.enabled = true;
    state.options.unavailable = "模型不可用";
    restore = installMockVeloomClient().restore;
    const onSettings = vi.fn();
    render(
      <LoomiScope
        snapshot={state}
        request={1}
        busy={false}
        changing={false}
        run={vi.fn()}
        onRefresh={vi.fn(async () => {})}
        onSettings={onSettings}
        buttonClassName=""
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /更多范围与规则/ }));
    expect(onSettings).toHaveBeenLastCalledWith("sources");
  });
});

describe("R1-P1-26: Unique API profile ID allocation prevents silent overwrite", () => {
  const existingDeepSeek: ApiProviderProfile = {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "••••••••",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat"],
    enabled: true,
  };

  it("allocates disambiguated slugs without overwriting existing vendor profiles", () => {
    expect(allocateUniqueApiProfileId("deepseek", [])).toBe("deepseek");
    expect(allocateUniqueApiProfileId("DeepSeek", ["deepseek"])).toBe("deepseek-2");
    expect(allocateUniqueApiProfileId("api:deepseek", ["deepseek", "deepseek-2"])).toBe("deepseek-3");
  });

  it("SettingsApiProfileForm disambiguates ID when creating a second profile for the same vendor", async () => {
    const save = vi.fn(async (profile: ApiProviderProfile) => [existingDeepSeek, profile]);
    restore = installMockVeloomClient({
      providers: { listApiProfiles: async () => [existingDeepSeek], upsertApiProfile: save },
    }).restore;
    render(
      <SettingsApiProfileForm
        initialProfile={null}
        keychainEncrypted
        onCancel={vi.fn()}
        onSaved={vi.fn(async () => {})}
        onNotice={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText("DeepSeek"));
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-second-key" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并启用" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ id: "deepseek-2", apiKey: "sk-second-key" })
    );
  });

  it("OnboardingEngineStep disambiguates vendor ID when an existing API profile already exists", async () => {
    const save = vi.fn(async (profile: ApiProviderProfile) => [profile]);
    const updatePrefs = vi.fn(async () => {});
    restore = installMockVeloomClient({
      providers: {
        listApiProfiles: async () => [existingDeepSeek],
        testApiProfile: async () => ({ ok: true, latencyMs: 5, replyPreview: "OK" }),
        upsertApiProfile: save,
      },
    }).restore;
    render(
      <OnboardingEngineStep
        active={false}
        providers={[makeApiProvider("deepseek", "DeepSeek")]}
        preferences={MOCK_DEFAULT_PREFERENCES}
        onUpdatePreferences={updatePrefs}
        onRefreshProviders={vi.fn(async () => {})}
        onOpenSettingsProviders={vi.fn()}
        onClose={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /添加直连 API/ }));
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-personal" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并连接" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ id: "deepseek-2", name: "DeepSeek (2)", apiKey: "sk-personal" })
    );
    await waitFor(() =>
      expect(updatePrefs).toHaveBeenCalledWith(
        expect.objectContaining({ defaultProviderId: "api:deepseek-2" })
      )
    );
  });
});

describe("R2-P1-26: UseAppPreferences serializes setPreferences and guards optimistic rollback", () => {
  it("prevents slow earlier response from overwriting newer theme and preserves newer appearance on earlier failure", async () => {
    const first = createDeferred<AppPreferences>();
    const second = createDeferred<AppPreferences>();
    const third = createDeferred<AppPreferences>();
    const fourth = createDeferred<AppPreferences>();
    const calls: AppPreferencesPatch[] = [];
    const responses = [first.promise, second.promise, third.promise, fourth.promise];
    restore = installMockVeloomClient({
      settings: {
        setPreferences: vi.fn(async (patch: AppPreferencesPatch) => {
          calls.push(patch);
          return responses[calls.length - 1]!;
        }),
      },
    }).restore;

    const { result } = renderHook(() =>
      useAppPreferences({ onTogglePalette: vi.fn(), onToggleSettings: vi.fn() })
    );

    // 1. Slow runtimeEnv update followed immediately by theme switch
    let p1!: Promise<AppPreferences>;
    act(() => {
      p1 = result.current.handleUpdatePreferences({ runtimeEnv: { extraPathDirs: ["/opt/bin"] } });
      result.current.handleChangeThemePreference("dark");
    });
    expect(result.current.preferences.theme).toBe("dark");
    // Serialized queue: first call starts on microtask, second call waits until first settles
    await waitFor(() => expect(calls).toHaveLength(1));
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    await act(async () => {
      first.resolve({
        ...MOCK_DEFAULT_PREFERENCES,
        theme: "light",
        runtimeEnv: { extraPathDirs: ["/opt/bin"], customVars: {} },
      });
      await p1;
    });
    // Even after slow first response returns old theme="light", newer optimistic theme="dark" stays intact
    expect(result.current.preferences.theme).toBe("dark");
    expect(result.current.preferences.runtimeEnv?.extraPathDirs).toEqual(["/opt/bin"]);
    await waitFor(() => expect(calls).toHaveLength(2));

    await act(async () => {
      second.resolve({
        ...MOCK_DEFAULT_PREFERENCES,
        theme: "dark",
        runtimeEnv: { extraPathDirs: ["/opt/bin"], customVars: {} },
      });
      await Promise.resolve();
    });
    expect(result.current.preferences.theme).toBe("dark");

    // 2. Earlier appearance update fails while a newer appearance update is queued
    let p3!: Promise<AppPreferences>;
    let p4!: Promise<AppPreferences>;
    act(() => {
      p3 = result.current.handleUpdatePreferences({ loomiAppearance: { species: "puff" } });
      p4 = result.current.handleUpdatePreferences({ loomiAppearance: { species: "nori" } });
    });
    expect(result.current.preferences.loomiAppearance?.species).toBe("nori");

    await act(async () => {
      third.reject(new Error("boom"));
      await expect(p3).rejects.toThrow("boom");
    });
    // Failed earlier call must NOT overwrite newer species="nori"
    expect(result.current.preferences.loomiAppearance?.species).toBe("nori");

    await act(async () => {
      fourth.resolve({
        ...MOCK_DEFAULT_PREFERENCES,
        theme: "dark",
        loomiAppearance: { species: "nori", palette: "sky", mouth: "smile", iconStyle: "eyes" },
      });
      await p4;
    });
    expect(result.current.preferences.loomiAppearance?.species).toBe("nori");
  });
});

describe("R2-P1-27: Popover Escape does not hijack LoomiAppearancePicker rename cancel", () => {
  it("cancels rename on Escape without closing Popover or committing cancelled draft on unmount", () => {
    const onChange = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <Popover
          open={open}
          onOpenChange={setOpen}
          ariaLabel="Loomi 形象"
          trigger={({ toggle, ...aria }) => (
            <button type="button" onClick={toggle} {...aria}>
              trigger
            </button>
          )}
        >
          <LoomiAppearancePicker onChange={onChange} />
        </Popover>
      );
    }

    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" }));
    const input = screen.getByRole("textbox", { name: "修改伙伴名称" });
    fireEvent.change(input, { target: { value: "错别字" } });
    fireEvent.keyDown(input, { key: "Escape" });

    // Popover stays open, edit mode cancelled, and cancelled text is NOT committed
    expect(screen.getByRole("dialog", { name: "Loomi 形象" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" })).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();

    // Even after closing popover on second Escape + unmount, cancelled draft is never persisted
    fireEvent.keyDown(screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Loomi 形象" })).toBeNull();
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("R2-P1-28 & R5-P1-15: LoomiDialog preserves OAuth/reply across blur, handles app_state_restored & fallback approvals", () => {
  it("keeps active URL elicitation and delivers reply across unpinned blur, and resets on app_state_restored", async () => {
    let pushEvent: ((ev: StreamEvent) => void) | undefined;
    const chatDeferred = createDeferred<{ text: string }>();
    const openExternalUrl = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      files: { openExternalUrl },
      loomiPopup: {
        chat: vi.fn(() => chatDeferred.promise),
        context: vi.fn(async () => makePopupContext()),
        onEvent: (cb) => {
          pushEvent = cb;
          return () => {};
        },
      },
    }).restore;

    render(<LoomiDialog />);
    const input = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "授权同步" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Push URL elicitation for an unmatched sessionId (R5-P1-15 fallback + R2-P1-28 blur survival)
    act(() => {
      pushEvent?.({
        type: "elicitation_request",
        sessionId: "loomi:oauth-req",
        request: {
          sessionId: "loomi:oauth-req",
          requestId: "elicit-url-1",
          mode: "url",
          title: "OAuth 授权",
          message: "请在浏览器完成登录",
          url: "https://example.com/oauth",
        },
      });
    });
    expect(await screen.findByText("请在浏览器完成登录")).toBeTruthy();

    // Unpinned blur while switching to external browser must NOT destroy elicitation or drop reply
    fireEvent.blur(window);
    expect(screen.getByText("请在浏览器完成登录")).toBeTruthy();

    await act(async () => {
      chatDeferred.resolve({ text: "后台已完成的回复" });
      await chatDeferred.promise;
    });
    expect(await screen.findByText("后台已完成的回复")).toBeTruthy();

    // Backup restore clears stale approvals & reply
    act(() => {
      pushEvent?.({ type: "app_state_restored" });
    });
    expect(screen.queryByText("后台已完成的回复")).toBeNull();
    expect(screen.queryByText("请在浏览器完成登录")).toBeNull();
  });

  it("renders fallback pending permission card in LoomiDialog even when executions list is empty", async () => {
    const respondPermission = vi.fn(async () => ({ ok: true }));
    restore = installMockVeloomClient({
      loomiPopup: {
        respondPermission,
        context: async () =>
          makePopupContext({
            pendingPermissions: [
              {
                requestId: "perm-lagging",
                sessionId: "loomi:lagging-exec",
                title: "读取外部日历",
                kind: "read",
                summary: "calendar",
                options: [{ optionId: "allow", name: "允许", kind: "allow_once" }],
              },
            ],
          }),
      },
    }).restore;

    render(<LoomiDialog />);
    expect(await screen.findByText("读取外部日历")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith("perm-lagging", "allow", "loomi:lagging-exec")
    );
  });
});

describe("R2-P1-29: SettingsNetworkEnvSection serializes runtimeEnv edits and catches errors", () => {
  it("locks buttons during slow save and surfaces errors via onNotice without resurrecting deleted entries", async () => {
    const firstDelete = createDeferred<AppPreferences>();
    const onNotice = vi.fn();
    let prefs: AppPreferences = {
      ...MOCK_DEFAULT_PREFERENCES,
      runtimeEnv: {
        extraPathDirs: ["/usr/local/bin", "/opt/homebrew/bin"],
        customVars: { API_TOKEN: "••••••••", SECOND_VAR: "••••••••" },
      },
    };
    const onUpdatePreferences = vi.fn(async () => {
      if (onUpdatePreferences.mock.calls.length === 1) return firstDelete.promise;
      throw new Error("磁盘写入失败");
    });
    restore = installMockVeloomClient({
      settings: {
        getRuntimeEnvCheck: async () => ({
          appVersion: "1.0.0",
          electronVersion: "44.0.0",
          nodeVersion: "24.0.0",
          platform: "darwin",
          arch: "arm64",
          proxySummary: "DIRECT",
          tools: [],
        }),
      },
    }).restore;
    const renderEnv = () => (
      <SettingsNetworkEnvSection
        preferences={prefs}
        onUpdatePreferences={onUpdatePreferences}
        onNotice={onNotice}
      />
    );
    const { rerender } = render(renderEnv());
    fireEvent.click(screen.getByText("子进程 PATH 与自定义环境变量"));
    const removeA = screen.getByRole("button", {
      name: "移除 PATH 目录 /usr/local/bin",
    }) as HTMLButtonElement;
    const removeB = screen.getByRole("button", {
      name: "移除 PATH 目录 /opt/homebrew/bin",
    }) as HTMLButtonElement;
    fireEvent.click(removeA);
    expect(removeA.disabled).toBe(true);
    expect(removeB.disabled).toBe(true);
    prefs = {
      ...prefs,
      runtimeEnv: { extraPathDirs: ["/opt/homebrew/bin"], customVars: prefs.runtimeEnv!.customVars },
    };
    await act(async () => {
      firstDelete.resolve(prefs);
      await firstDelete.promise;
    });
    rerender(renderEnv());
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "移除 PATH 目录 /opt/homebrew/bin" }) as HTMLButtonElement)
          .disabled
      ).toBe(false)
    );
    fireEvent.click(screen.getByRole("button", { name: "移除 PATH 目录 /opt/homebrew/bin" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("磁盘写入失败"));
  });
});

describe("R2-P1-30: PluginsWorkbenchDetailConfig preserves dirty fields across background refreshes", () => {
  it("does not wipe edited stdio MCP env or command when authProbe updates missingConfigKeys", () => {
    restore = installMockVeloomClient().restore;
    const baseEntry: InstalledPluginEntry = {
      key: "mcp:demo",
      name: "demo",
      displayName: "Demo MCP",
      shortDescription: "demo",
      category: "dev",
      sourceName: "local",
      sourceKind: "mcp",
      engineScope: "all",
      capabilities: ["mcp"],
      enabled: true,
      authState: "needs_config",
      skills: [],
      mcpServer: {
        id: "demo",
        name: "Demo MCP",
        transport: "stdio",
        command: "npx",
        args: ["-y", "demo-mcp"],
        env: { EXISTING_KEY: "old" },
        enabled: true,
        source: "user",
      },
      marketplaceItem: {
        id: "demo",
        name: "demo",
        displayName: "Demo MCP",
        shortDescription: "demo",
        category: "dev",
        sourceId: "official",
        sourceName: "official",
        sourceKind: "mcp_registry",
        engineScope: "all",
        capabilities: ["mcp"],
        installed: true,
        installSpec: { kind: "mcp_stdio", command: "npx", args: [], envKeys: ["EXISTING_KEY"] },
      },
    };
    const commonProps = {
      open: true,
      busyKeys: new Set<string>(),
      latestViewRef: { current: { kind: "detail" as const, itemKey: "mcp:demo" } },
      onRunAuthProbe: vi.fn(),
      invalidateAuth: vi.fn(),
      recheckWithSavedConfig: vi.fn(),
      runAction: vi.fn(async (_k: string, fn: () => Promise<void>) => fn()),
      showNotice: vi.fn(),
      onReloadExtensions: vi.fn(async () => {}),
    };
    const { rerender } = render(<PluginsWorkbenchDetailConfig {...commonProps} entry={baseEntry} />);
    const tokenInput = screen.getByLabelText(/EXISTING_KEY/i) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "my-dirty-secret" } });
    const probe: PluginAuthProbeResult = {
      pluginKey: "mcp:demo",
      state: "needs_config",
      missingConfigKeys: ["EXISTING_KEY", "NEW_KEY"],
    };
    rerender(
      <PluginsWorkbenchDetailConfig
        {...commonProps}
        entry={{ ...baseEntry, mcpServer: { ...baseEntry.mcpServer! } }}
        authProbe={probe}
      />
    );
    expect((screen.getByLabelText(/EXISTING_KEY/i) as HTMLInputElement).value).toBe("my-dirty-secret");
    expect(screen.getByLabelText(/NEW_KEY/i)).toBeTruthy();
  });
});

describe("R2-P1-31: SettingsCliAuthPanel early event ordering, single cancel & xterm Escape guard", () => {
  it("preserves early authenticated event before startCliAuth resolves and avoids double cancel on close", async () => {
    let pushAuthEvent: ((ev: CliAuthEvent) => void) | undefined;
    const startDeferred = createDeferred<CliAuthStartResult>();
    const cancelCliAuth = vi.fn(async () => ({ ok: true }));
    const onAuthCompleted = vi.fn();
    restore = installMockVeloomClient({
      providers: {
        startCliAuth: vi.fn(() => startDeferred.promise),
        cancelCliAuth,
        onCliAuthEvent: (cb) => {
          pushAuthEvent = cb;
          return () => {};
        },
      },
    }).restore;

    const { unmount } = render(
      <SettingsCliAuthPanel
        providerId="codex"
        providerLabel="Codex"
        authStatus="needs_login"
        onAuthCompleted={onAuthCompleted}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /浏览器登录授权/ }));

    // Early events arrive BEFORE startCliAuth resolves
    act(() => {
      pushAuthEvent?.({
        sessionId: "sess-1",
        providerId: "codex",
        phase: "device_code",
        deviceCode: "ABCD-1234",
        message: "请输入设备码",
      });
      pushAuthEvent?.({
        sessionId: "sess-1",
        providerId: "codex",
        phase: "authenticated",
        message: "Codex 登录完成",
      });
    });
    expect(screen.getByText("ABCD-1234")).toBeTruthy();
    expect(screen.getByText("Codex 登录完成")).toBeTruthy();
    expect(onAuthCompleted).toHaveBeenCalledWith(true);

    // Late startCliAuth resolution must NOT revert terminal authenticated state or lock sessionId
    await act(async () => {
      startDeferred.resolve({
        ok: true,
        sessionId: "sess-1",
        providerId: "codex",
        status: "started",
        message: "正在启动登录",
      });
      await startDeferred.promise;
    });
    expect(screen.getByText("Codex 登录完成")).toBeTruthy();
    expect(screen.queryByText("正在启动登录")).toBeNull();
    unmount();
    expect(cancelCliAuth).not.toHaveBeenCalled();

    // Closing an active session cancels exactly once even when component unmounts immediately
    const onClose = vi.fn();
    const activeStart = vi.fn(async () => ({
      ok: true,
      sessionId: "sess-2",
      providerId: "codex",
      status: "started" as const,
    }));
    restore();
    restore = installMockVeloomClient({
      providers: {
        startCliAuth: activeStart,
        cancelCliAuth,
        onCliAuthEvent: () => () => {},
      },
    }).restore;
    const second = render(
      <SettingsCliAuthPanel
        providerId="codex"
        providerLabel="Codex"
        authStatus="needs_login"
        onClose={onClose}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: /浏览器登录授权/ }));
    await waitFor(() => expect(activeStart).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /收起/ }));
    second.unmount();
    await waitFor(() => expect(cancelCliAuth).toHaveBeenCalledTimes(1));
    expect(cancelCliAuth).toHaveBeenCalledWith("sess-2");
  });

  it("does not close SettingsModal or SettingsCliAddDialog when Escape is pressed inside .xterm", async () => {
    restore = installMockVeloomClient().restore;
    const pressEscapeInsideXterm = () => {
      const host = document.createElement("div");
      host.className = "xterm";
      const ta = document.createElement("textarea");
      host.appendChild(ta);
      screen.getByRole("dialog").appendChild(host);
      ta.focus();
      fireEvent.keyDown(ta, { key: "Escape", bubbles: true });
    };
    const onOpenChangeModal = vi.fn();
    render(
      <SettingsModal
        open
        onOpenChange={onOpenChangeModal}
        section="general"
        onChangeSection={vi.fn()}
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={MOCK_DEFAULT_PREFERENCES}
        onUpdatePreferences={vi.fn(async () => {})}
        project={null}
        providers={[]}
        onRefreshProviders={vi.fn(async () => {})}
      />
    );
    pressEscapeInsideXterm();
    expect(onOpenChangeModal).not.toHaveBeenCalledWith(false);
    cleanup();

    const onOpenChangeCli = vi.fn();
    render(
      <SettingsCliAddDialog
        open
        onOpenChange={onOpenChangeCli}
        onProvidersChanged={vi.fn(async () => {})}
        onNotice={vi.fn()}
      />
    );
    pressEscapeInsideXterm();
    expect(onOpenChangeCli).not.toHaveBeenCalledWith(false);
  });
});

describe("R5-P1-13: ScheduleTaskEditor unmount autosave notifies parent and guards invalid drafts", () => {
  const project = { id: "p1", name: "工作区", path: "/p1", createdAt: "", lastOpenedAt: "" };
  const apiProvider = makeApiProvider("demo", "Demo API");
  const task: ScheduledTaskRecord = {
    id: "task-1",
    projectId: "p1",
    name: "每日简报",
    prompt: "整理今日进展",
    cron: "0 9 * * 1-5",
    enabled: true,
    providerId: "api:demo",
    modelId: null,
    thoughtLevel: null,
    permissions: {
      projectWrites: false,
      commands: false,
      externalMcp: false,
      nativeAgent: false,
      loomWrites: false,
    },
    mindmapPath: null,
    docPaths: [],
    externalPaths: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    lastRunAt: null,
    lastRunStatus: null,
  } as unknown as ScheduledTaskRecord;

  it("notifies onSaved when ScheduleTaskEditor unmounts mid-debounce and failWhenDisabled blocks invalid flush", async () => {
    const upsertDeferred = createDeferred<ScheduledTaskRecord>();
    const upsert = vi.fn(() => upsertDeferred.promise);
    const onSaved = vi.fn();
    restore = installMockVeloomClient({
      schedules: {
        upsert,
        previewCron: async () => ({ valid: true, nextRunAt: "2026-12-26T09:00:00Z" }),
      },
      loom2: { core: { overview: async () => createEmptyCoreState() } },
    }).restore;

    const view = render(
      <ScheduleTaskEditor
        task={task}
        project={project}
        providers={[apiProvider]}
        hidden={false}
        onCancel={vi.fn()}
        onSaved={onSaved}
      />
    );

    // Wait for cron validity to settle
    await waitFor(() => expect(screen.getByText("修改已自动保存")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("任务名称"), { target: { value: "每日简报（新版）" } });
    // Unmount immediately within the 650ms debounce window
    view.unmount();
    await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));

    await act(async () => {
      upsertDeferred.resolve({ ...task, name: "每日简报（新版）" });
      await upsertDeferred.promise;
    });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: "每日简报（新版）" }), {
      auto: true,
    });

    // AutoSaveRegistry failWhenDisabled returns false and calls onBlockedFlush
    const onBlockedFlush = vi.fn();
    const { result } = renderHook(() =>
      useDebouncedAutoSave({
        dirty: true,
        changeKey: "invalid",
        enabled: false,
        failWhenDisabled: true,
        onSave: vi.fn(async () => {}),
        onBlockedFlush,
      })
    );
    const flushed = await result.current.flushNow();
    expect(flushed).toBe(false);
    expect(onBlockedFlush).toHaveBeenCalledTimes(1);
  });

  it("SchedulesView updates onTasksChange on autosave and confirms before discarding an invalid draft", async () => {
    const onTasksChange = vi.fn();
    const upsert = vi.fn(async (input: ScheduledTaskInput) => ({ ...task, ...input }) as ScheduledTaskRecord);
    restore = installMockVeloomClient({
      schedules: {
        list: async () => [task],
        listProjectRuns: async () => [],
        upsert,
        previewCron: async () => ({ valid: true, nextRunAt: "2026-12-26T09:00:00Z" }),
      },
      loom2: { core: { overview: async () => createEmptyCoreState() } },
    }).restore;

    render(
      <>
        <SchedulesView
          project={project}
          providers={[apiProvider]}
          activeView="all"
          selectedTaskId={null}
          createSignal={0}
          latestRunUpdate={null}
          onTasksChange={onTasksChange}
        />
        <ConfirmDialogHost />
      </>
    );

    fireEvent.click(await screen.findByRole("button", { name: "编辑 每日简报" }));
    await waitFor(() => expect(screen.getByText("修改已自动保存")).toBeTruthy());

    // Make draft invalid (empty prompt) -> validation reason surfaces and close asks for confirmation
    fireEvent.change(screen.getByLabelText("任务指令"), { target: { value: "" } });
    expect(screen.getByRole("alert").textContent).toContain("请先填写任务指令");

    fireEvent.click(screen.getByRole("button", { name: "关闭详情，返回列表" }));
    expect(await screen.findByText("放弃无法保存的修改？")).toBeTruthy();

    // Cancelling confirm keeps drawer open and preserves draft
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByLabelText("任务名称")).toBeTruthy();

    // Fix prompt and close -> flushes valid save and propagates to onTasksChange
    fireEvent.change(screen.getByLabelText("任务指令"), { target: { value: "整理今日重点与风险" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭详情，返回列表" }));
    await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(onTasksChange).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: "task-1", prompt: "整理今日重点与风险" }),
      ])
    );
  });
});

describe("R5-P1-14 & R5-P1-15: Decoupled Loomi send lock, background error persistence, shared draft hide & fallback approvals", () => {
  it("allows todo/card actions during in-flight chat, keeps error & hides sent draft across tab switches, and renders fallback approvals on empty timeline", async () => {
    const baseView: LiteView = {
      turns: [],
      cards: [],
      work: [
        {
          id: "w-1",
          revision: 1,
          title: "整理会议纪要",
          kind: "owner_todo",
          progress: "open",
          domain: "work",
          note: "",
          muted: false,
          paths: [],
          citations: [],
          updatedAt: 1,
        },
      ],
      gaps: [],
    };
    const chatDeferred = createDeferred<LiteView>();
    const lite = vi.fn(async (req: LiteRequest) => {
      if (req.op === "chat") return chatDeferred.promise;
      return baseView;
    });
    restore = installMockVeloomClient({ loom2: { core: { lite } } }).restore;

    const snapshot = createEmptyCoreState();
    snapshot.options.enabled = true;
    const respondPermission = vi.fn(async () => {});
    const respond = vi.fn(async () => {});
    let latestAgent!: ReturnType<typeof useProactiveAgent>;
    const perms = [
      {
        requestId: "perm-empty-1",
        sessionId: "loomi:lagging-1",
        title: "读取本地文档",
        kind: "read" as const,
        summary: "notes.md",
        options: [{ optionId: "allow", name: "允许", kind: "allow_once" as const }],
      },
    ];
    function Harness({ active, permissions }: { active: boolean; permissions?: typeof perms }) {
      const agent = useProactiveAgent(active, 0, "p1");
      latestAgent = agent;
      return active ? (
        <ProactiveAgentView
          agent={agent}
          snapshot={snapshot}
          defaultDomain="work"
          enterKeyMode="enter"
          running={false}
          permissions={permissions}
          respondPermission={respondPermission}
          respond={respond}
          onSettings={vi.fn()}
          onRefresh={vi.fn(async () => {})}
          onRun={vi.fn(async () => {})}
        />
      ) : null;
    }

    const view = render(<Harness active permissions={perms} />);

    // R5-P1-15: Fallback approval card renders even when turns & executions are empty
    expect(await screen.findByText("读取本地文档")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith("loomi:lagging-1", "perm-empty-1", "allow")
    );

    // R5-P1-14: Start long chat turn
    const input = screen.getByLabelText("给 Loomi 发消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "帮我生成季度总结" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");

    // (a) Short card/todo mutation is NOT blocked while chat turn is in flight
    let todoOk = false;
    await act(async () => {
      todoOk = await latestAgent.run({ op: "update", workId: "w-1", revision: 1, progress: "done" });
    });
    expect(todoOk).toBe(true);
    expect(lite).toHaveBeenCalledWith(expect.objectContaining({ op: "update", workId: "w-1" }));

    // (c) Switching away and returning while chat is still in flight does NOT resurrect already-sent draft
    view.rerender(<Harness active={false} />);
    view.rerender(<Harness active />);
    const remountedInput = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    expect(remountedInput.value).toBe("");

    // (b) Failing while navigated away persists error so returning displays it (not swallowed by refresh)
    view.rerender(<Harness active={false} />);
    await act(async () => {
      chatDeferred.reject(new Error("后台连接中断"));
      await Promise.resolve();
    });
    view.rerender(<Harness active />);
    expect(await screen.findByText(/后台连接中断/)).toBeTruthy();
    // Failed draft is restored for retry
    expect((screen.getByLabelText("给 Loomi 发消息") as HTMLTextAreaElement).value).toBe("帮我生成季度总结");
  });
});
