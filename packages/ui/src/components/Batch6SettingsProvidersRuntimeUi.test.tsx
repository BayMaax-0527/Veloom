import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type * as T from "@veloom/shared";
import { getActiveLocale, setActiveLocale } from "@veloom/shared/I18n.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { ConversationSidebarDialogs } from "./ConversationSidebarDialogs.js";
import { LightUsageSection } from "./LightUsageSection.js";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";
import { ScheduleTaskEditor } from "./ScheduleTaskEditor.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { LoomiReminders } from "./SettingsLoomiControls.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsProvidersSection } from "./SettingsProvidersSection.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";

let restoreClient: (() => void) | undefined;
const noop = async () => {};

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = undefined;
  setActiveLocale("zh-CN");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<V>() {
  let resolve!: (v: V) => void;
  const promise = new Promise<V>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
type Split<S extends string> = S extends `${infer A} ${infer B}` ? A | Split<B> : S;
const makeFns = <S extends string>(names: S) =>
  Object.fromEntries(names.split(" ").map((k) => [k, vi.fn(noop)])) as unknown as Record<
    Split<S>,
    () => Promise<void>
  >;
const useClient = (overrides?: Parameters<typeof installMockVeloomClient>[0]) => {
  restoreClient?.();
  const mock = installMockVeloomClient(overrides);
  restoreClient = mock.restore;
  return mock.client;
};

const project: T.ProjectRecord = { id: "p1", name: "工作区", path: "/p1", createdAt: "", lastOpenedAt: "" };
const demoProvider = {
  id: "api:demo",
  label: "Demo API",
  vendor: "Demo",
  protocol: "openai-compatible",
  kind: "api",
  ready: true,
  cliInstalled: true,
  adapterAvailable: true,
  launchArgs: [],
} as unknown as T.ProviderInfo;
const makeApi = (id: string, name: string): T.ApiProviderProfile => ({
  id,
  name,
  protocol: "openai-compatible",
  baseUrl: `https://${id}.example/v1`,
  apiKey: `sk-${id}`,
  defaultModel: "m1",
  models: ["m1"],
  enabled: true,
});
const envProbe = {
  appVersion: "0.2",
  electronVersion: "35",
  nodeVersion: "24",
  platform: "darwin",
  arch: "arm64",
  tools: [],
} as unknown as T.RuntimeEnvProbeResult;
const sampleSession = {
  id: "s1",
  projectId: "p1",
  title: "会话一",
  providerId: "openai",
  pinned: false,
  archived: false,
} as unknown as T.SessionRecord;
const zeros = (keys: string) => Object.fromEntries(keys.split(" ").map((k) => [k, 0]));
const emptySpeech = {
  state: "not_installed",
  platformSupported: true,
  platformLabel: "macOS",
  installedBytes: 0,
  expectedTotalBytes: 1000,
  cloudProfiles: [{ id: "c1", name: "Cloud", protocol: "openai", defaultModel: "whisper-1" }],
  sources: [],
} as unknown as T.SpeechRuntimeStatus;

describe("Batch 6 Providers, Schedules, Speech, CUA & Usage P2/P3", () => {
  it("R2-P2-25 / R2-P2-26 / R2-P2-27: CliAddDialog cancel/catch, ApiProfileForm/Providers concurrency & PermissionCard alert", async () => {
    const installDef = deferred<{ ok: boolean }>();
    const cancelCliInstall = vi.fn(async () => ({ ok: true }));
    const cliItem = {
      id: "codex",
      label: "Codex Fresh",
      vendor: "OpenAI",
      protocol: "acp-native" as const,
      source: "curated" as const,
      description: "Desc",
      installed: false,
      ready: false,
      hidden: false,
      adapterAvailable: true,
      cliPath: null,
      installOptions: [
        {
          id: "npm",
          label: "npm",
          kind: "npm_global" as const,
          commandPreview: "npm i -g",
          supportsCustomDir: false,
        },
      ],
    };
    const catalog: T.CliCatalogResponse = {
      registryStatus: "live",
      registryAgentCount: 2,
      registryUpdatedAt: null,
      currentInstallDir: "/tmp/cli",
      defaultCustomInstallDir: "/tmp/cli",
      items: [cliItem, { ...cliItem, id: "hidden-cli", label: "Hidden CLI", hidden: true }],
    };
    const fetch1 = deferred<{ ok: boolean; models: string[]; normalizedBaseUrl?: string }>();
    const test1 = deferred<{ ok: boolean; latencyMs: number; replyPreview?: string }>();
    const test2 = deferred<{ ok: boolean; latencyMs: number; replyPreview?: string }>();
    const [p1, p2] = [makeApi("alpha", "Alpha API"), makeApi("beta", "Beta API")];
    restoreClient = installMockVeloomClient({
      providers: {
        getCliCatalog: vi.fn(async () => catalog),
        installCli: vi.fn(() => installDef.promise),
        cancelCliInstall,
        setCliHidden: vi.fn().mockRejectedValueOnce(new Error("cannot unhide")),
        onCliInstallEvent: vi.fn(() => () => {}),
        listApiProfiles: vi.fn(async () => [p1, p2]),
        getSecurityStatus: vi.fn(async () => ({ keychainEncrypted: true })),
        fetchApiModels: vi.fn(() => fetch1.promise),
        testApiProfile: vi.fn((prof: T.ApiProviderProfile) =>
          prof.id === "alpha" ? test1.promise : test2.promise
        ),
        toggleApiProfile: vi.fn().mockRejectedValueOnce(new Error("toggle failed")),
      },
    }).restore;

    const cliNotice = vi.fn();
    const cliBase = { onOpenChange: vi.fn(), onProvidersChanged: vi.fn(noop), onNotice: cliNotice };
    const cliView = render(<SettingsCliAddDialog open {...cliBase} />);
    await screen.findByText("Codex Fresh");
    fireEvent.click(screen.getByRole("tab", { name: /已隐藏/ }));
    fireEvent.click(screen.getByRole("button", { name: "恢复显示" }));
    await waitFor(() => expect(cliNotice).toHaveBeenCalledWith(expect.stringContaining("cannot unhide")));
    fireEvent.click(screen.getByRole("tab", { name: "主流官方" }));
    fireEvent.click(screen.getByRole("button", { name: "选择安装" }));
    fireEvent.click(screen.getByRole("button", { name: /一键安装/ }));
    cliView.rerender(<SettingsCliAddDialog open={false} {...cliBase} />);
    expect(cancelCliInstall).toHaveBeenCalledWith("codex");

    cleanup();
    render(
      <SettingsApiProfileForm
        initialProfile={p1}
        keychainEncrypted
        onCancel={vi.fn()}
        onSaved={vi.fn(noop)}
        onNotice={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "拉取可用模型" }));
    const urlInput = screen.getByLabelText("API Base URL") as HTMLInputElement;
    fireEvent.change(urlInput, { target: { value: "https://new-host.example/v1" } });
    await act(async () => {
      fetch1.resolve({ ok: true, models: ["stale-model"], normalizedBaseUrl: "https://stale.example/v1" });
    });
    expect(urlInput.value).toBe("https://new-host.example/v1");
    expect(screen.queryByText("stale-model")).toBeNull();

    cleanup();
    const provNotice = vi.fn();
    render(
      <SettingsProvidersSection
        initialTab="api"
        preferences={MOCK_DEFAULT_PREFERENCES}
        providers={[]}
        onUpdatePreferences={vi.fn(noop)}
        onRefreshProviders={vi.fn(noop)}
        onNotice={provNotice}
      />
    );
    const btnA = await screen.findByRole("button", { name: "测试 Alpha API 连通性" });
    const btnB = screen.getByRole("button", { name: "测试 Beta API 连通性" });
    fireEvent.click(btnA);
    fireEvent.click(btnB);
    await act(async () => test1.resolve({ ok: true, latencyMs: 12, replyPreview: "ok" }));
    expect(btnA.hasAttribute("disabled")).toBe(false);
    expect(btnB.hasAttribute("disabled")).toBe(true);
    await act(async () => test2.resolve({ ok: true, latencyMs: 15, replyPreview: "ok" }));
    expect(btnB.hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("switch", { name: "启用 Alpha API" }));
    await waitFor(() => expect(provNotice).toHaveBeenCalledWith(expect.stringContaining("toggle failed")));

    cleanup();
    render(
      <LoomiPermissionCard
        request={
          {
            sessionId: "loomi:1",
            requestId: "perm-1",
            kind: "execute",
            title: "Run",
            summary: "git status",
            options: [{ optionId: "allow", name: "允许", kind: "allow_once" }],
          } as T.PermissionRequestPayload
        }
        onRespond={vi.fn().mockRejectedValueOnce(new Error("approval expired"))}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    expect((await screen.findByRole("alert")).textContent).toContain("approval expired");
  });

  it("R2-P2-28 / R2-P2-29: IME Enter guards & ComputerUsePanel / SettingsSpeechSection stale-fetch guards", async () => {
    const [onCreateGroup, onRenameSession, onUpdatePrefs] = [vi.fn(noop), vi.fn(noop), vi.fn(noop)];
    const setPermissionPolicy = vi.fn(async (p) => p);
    const initialCua = {
      installed: true,
      platform: "darwin",
      backendLabel: "dsh",
      cliPath: "/bin/dsh",
      cliVersion: "1.0.0",
      minVersion: "1.0.0",
      versionOk: true,
      accessibility: "granted",
      screenRecording: "granted",
      routePolicy: "auto",
      appRules: [],
      activeKillSwitch: false,
    } as unknown as T.ComputerUseStatusSnapshot;
    const staleFocus = deferred<T.ComputerUseStatusSnapshot>();
    let emitLocalProgress: ((evt: T.SpeechInstallProgress) => void) | null = null;
    const mockSpeech = (p: Promise<T.SpeechRuntimeStatus>) => ({
      getStatus: vi.fn(() => p),
      checkMicPermission: vi.fn(async () => ({ status: "granted" as const, granted: true })),
      onInstallProgress: vi.fn((cb: (evt: T.SpeechInstallProgress) => void) => {
        emitLocalProgress = cb;
        return () => {};
      }),
    });
    const client = useClient({
      settings: {
        getPermissionPolicy: vi.fn(async () => ({
          autoApproveProjectReads: true,
          autoApproveProjectWrites: false,
          requireConfirmForShell: true,
          rememberSessionApprovals: true,
          requireConfirmForExternalWrites: true,
          shellAllowPatterns: [],
          shellDenyPatterns: [],
          protectedFilePatterns: [],
          trustedExternalReadDirs: [],
        })),
        setPermissionPolicy,
        getRuntimeEnvCheck: vi.fn(async () => envProbe),
      },
      speech: mockSpeech(Promise.resolve(emptySpeech)),
    });

    const cloudSpeechPrefs: T.AppPreferences = {
      ...MOCK_DEFAULT_PREFERENCES,
      speech: {
        ...MOCK_DEFAULT_PREFERENCES.speech!,
        engine: "cloud_api",
        cloudProfileId: "c1",
        cloudModel: "",
      },
    };
    const imeEnter = { key: "Enter", keyCode: 229 };
    render(
      <ConversationSidebarDialogs
        {...makeFns(
          "onGroupNameChange onCloseGroupModal onRenameGroup onRemoveGroup onRenameValueChange onCloseRenameModal"
        )}
        activeProject={project}
        groupModal={{ mode: "create" }}
        groupName="新建分组"
        onCreateGroup={onCreateGroup}
        renameModal={sampleSession}
        renameValue="新标题"
        onRenameSession={onRenameSession}
      />
    );
    fireEvent.keyDown(screen.getByPlaceholderText("输入分组名称"), imeEnter);
    fireEvent.keyDown(screen.getByDisplayValue("新标题"), imeEnter);
    expect(onCreateGroup).not.toHaveBeenCalled();
    expect(onRenameSession).not.toHaveBeenCalled();

    cleanup();
    render(
      <VeloomClientProvider client={client}>
        <SettingsSecuritySection onNotice={vi.fn()} />
        <SettingsNetworkEnvSection
          preferences={MOCK_DEFAULT_PREFERENCES}
          onUpdatePreferences={onUpdatePrefs}
        />
        <SettingsSpeechSection preferences={cloudSpeechPrefs} onUpdatePreferences={onUpdatePrefs} />
      </VeloomClientProvider>
    );

    fireEvent.change(screen.getByLabelText("环境变量名"), { target: { value: "MY_VAR" } });
    const envVal = screen.getByLabelText("环境变量值");
    fireEvent.change(envVal, { target: { value: "val" } });
    fireEvent.keyDown(envVal, imeEnter);
    expect(onUpdatePrefs).not.toHaveBeenCalled();

    const denyInput = await screen.findByLabelText("新增 Shell 拦截规则");
    fireEvent.change(denyInput, { target: { value: "rm *" } });
    fireEvent.keyDown(denyInput, imeEnter);
    expect(setPermissionPolicy).not.toHaveBeenCalled();

    const cloudModel = await screen.findByLabelText("云端转写模型");
    const blurSpy = vi.spyOn(cloudModel, "blur");
    fireEvent.keyDown(cloudModel, imeEnter);
    expect(blurSpy).not.toHaveBeenCalled();

    cleanup();
    const cuaClient = useClient({
      computerUse: {
        getStatus: vi.fn().mockResolvedValueOnce(initialCua).mockReturnValueOnce(staleFocus.promise),
        setRoutePolicy: vi.fn(async (routePolicy) => ({ ...initialCua, routePolicy })),
      },
    });
    render(
      <VeloomClientProvider client={cuaClient}>
        <ComputerUsePanel mode="plugin" />
      </VeloomClientProvider>
    );
    await screen.findByText(/1\.0\.0/);
    const directOnly = screen.getByRole("radio", { name: /仅 Direct API 模式启用/ });
    fireEvent(window, new Event("focus"));
    fireEvent.click(directOnly);
    await waitFor(() => expect(directOnly.getAttribute("aria-checked")).toBe("true"));
    await act(async () => staleFocus.resolve({ ...initialCua, routePolicy: "auto" }));
    expect(directOnly.getAttribute("aria-checked")).toBe("true");

    cleanup();
    const staleSpeech = deferred<T.SpeechRuntimeStatus>();
    useClient({ speech: mockSpeech(staleSpeech.promise) });
    render(
      <SettingsSpeechSection preferences={MOCK_DEFAULT_PREFERENCES} onUpdatePreferences={vi.fn(noop)} />
    );
    act(() =>
      emitLocalProgress?.({
        state: "downloading",
        percent: 42,
        currentItem: "paraformer.onnx",
        downloadedBytes: 420,
        totalBytes: 1000,
        speedBytesPerSec: 100,
      })
    );
    expect(screen.getByText("paraformer.onnx")).toBeTruthy();
    await act(async () => staleSpeech.resolve(emptySpeech));
    expect(screen.getByText("paraformer.onnx")).toBeTruthy();
  });

  it("R1-P3-10 / R1-P3-12 / R2-P3-07: ScheduleTaskEditor, LoomiReminders, LightUsageSection & SettingsGeneralSection", async () => {
    const upsert = vi.fn(async (input) => ({ ...input, id: "t1" }));
    const updateBudget = vi.fn().mockRejectedValueOnce(new Error("budget write error"));
    const zeroTotals = {
      ...zeros(
        "turns chatTurns scheduleRuns loomTurns totalTokens inputTokens outputTokens reportedTokenTurns"
      ),
      costsByCurrency: {},
    };
    const { client, restore } = installMockVeloomClient({
      files: { listProjectFiles: vi.fn(async () => []) },
      loom2: {
        core: { overview: vi.fn(async () => createEmptyCoreState()) },
        onUpdated: vi.fn(() => () => {}),
      },
      schedules: {
        previewCron: vi.fn(async () => ({ valid: true, nextRunAt: "2026-12-26T09:00:00Z" })),
        upsert,
      },
      providers: {
        getConfig: vi.fn(async () => ({
          providerId: "api:demo",
          modelConfigId: "model",
          currentModelId: "m1",
          models: [{ value: "m1", name: "m1" }],
          thoughtConfigId: "thought",
          currentThoughtLevel: "medium",
          thoughtLevels: [{ value: "medium", name: "Medium" }],
          thoughtLevelsByModel: { m1: [{ value: "medium", name: "Medium" }] },
        })),
      },
      settings: { getBudgetStatus: vi.fn(async () => null as unknown as T.BudgetStatusSnapshot) },
      usage: {
        getStats: vi.fn(
          async () =>
            ({
              totals: zeroTotals,
              byProvider: [],
              byModel: [],
              byDay: [],
              events: [],
            }) as unknown as T.UsageStatsSummary
        ),
      },
    });
    restoreClient = restore;

    const baseTask = {
      id: "t1",
      projectId: "p1",
      name: "日报",
      prompt: "汇总",
      cron: "0 9 * * 1-5",
      enabled: true,
      providerId: "api:demo",
      modelId: "m1",
      thoughtLevel: "legacy-ultra",
      permissions: {},
      mindmapPath: null,
      docPaths: [],
      externalPaths: [],
    } as unknown as T.ScheduledTaskRecord;
    const editorBase = {
      project,
      providers: [demoProvider],
      onCancel: vi.fn(),
      onSaved: vi.fn(),
      hidden: false,
    };
    const { rerender } = render(<ScheduleTaskEditor {...editorBase} task={baseTask} />);
    const thoughtSelect = (await screen.findByLabelText("思考强度")) as HTMLSelectElement;
    await waitFor(() => expect(thoughtSelect.value).toBe("legacy-ultra"));
    rerender(<ScheduleTaskEditor {...editorBase} task={{ ...baseTask, enabled: false }} />);
    expect(screen.getByText("修改已自动保存")).toBeTruthy();
    expect(upsert).not.toHaveBeenCalled();

    cleanup();
    const budgetPrefs: T.AppPreferences = {
      ...MOCK_DEFAULT_PREFERENCES,
      budget: {
        dailyLimitUsd: 10,
        monthlyLimitUsd: null,
        pauseBackgroundOnLimit: false,
        allowUnpricedBackground: false,
      },
    };
    const renderPair = () => (
      <VeloomClientProvider client={client}>
        <LoomiReminders
          loomi={{ displayName: "Loomi", options: undefined, saving: false, save: async () => false }}
        />
        <LightUsageSection
          project={null}
          providers={[]}
          preferences={budgetPrefs}
          onUpdatePreferences={updateBudget}
        />
      </VeloomClientProvider>
    );
    const pairView = render(renderPair());
    expect(screen.getByText("Loomi 提醒")).toBeTruthy();
    act(() => setActiveLocale("en-US"));
    pairView.rerender(renderPair());
    expect(screen.getByText("Loomi Reminders")).toBeTruthy();

    const dailyInput = screen.getByLabelText("Daily budget limit (USD)") as HTMLInputElement;
    fireEvent.change(dailyInput, { target: { value: "1.2.3" } });
    fireEvent.blur(dailyInput);
    expect(dailyInput.value).toBe("10");
    expect(updateBudget).not.toHaveBeenCalled();

    fireEvent.change(dailyInput, { target: { value: "25" } });
    fireEvent.keyDown(dailyInput, { key: "Enter" });
    fireEvent.blur(dailyInput);
    await screen.findByRole("alert");
    expect(updateBudget).toHaveBeenCalledTimes(1);
    expect(dailyInput.value).toBe("10");

    cleanup();
    setActiveLocale("zh-CN");
    render(
      <SettingsGeneralSection
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={{ ...MOCK_DEFAULT_PREFERENCES, locale: "zh-CN" }}
        onUpdatePreferences={vi.fn().mockRejectedValueOnce(new Error("prefs save failed"))}
      />
    );
    fireEvent.click(screen.getByRole("tab", { name: "English" }));
    await screen.findByRole("alert");
    expect(getActiveLocale()).toBe("zh-CN");
  });
});
