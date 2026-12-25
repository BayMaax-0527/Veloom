import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type * as T from "@veloom/shared";
import { getActiveLocale, setActiveLocale } from "@veloom/shared/I18n.js";
import type { LoomBriefExportPreview, LoomBriefExportResult } from "@veloom/shared/LoomBriefExportTypes.js";
import { useState } from "react";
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
import { LoomiExportDialog } from "./LoomiExportDialog.js";
import { LoomiPermissionCard } from "./LoomiPermissionCard.js";
import { LoomiReadReview } from "./LoomiScopeDetails.js";
import { OnboardingEngineStep } from "./OnboardingEngineStep.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { ScheduleTaskEditor } from "./ScheduleTaskEditor.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";
import { SettingsCliAddDialog } from "./SettingsCliAddDialog.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { LoomiReminders } from "./SettingsLoomiControls.js";
import { SettingsLoomiSourcesSection } from "./SettingsLoomiSection.js";
import { SettingsModal } from "./SettingsModal.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsProvidersSection } from "./SettingsProvidersSection.js";
import { getSettingsSearchIndex } from "./SettingsSectionMeta.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";
import { SettingsWebSearchSection } from "./SettingsWebSearchSection.js";
import { UnifiedSidebarOrgMenu } from "./UnifiedSidebarOrgMenu.js";
import { UnifiedSidebarSessionRow } from "./UnifiedSidebarSessionRow.js";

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
const wsConfig: T.WebSearchPublicConfig = {
  preferredChannel: "auto",
  preferredHostProvider: "brave",
  allowControlledFallback: true,
  providers: Object.fromEntries(
    ["brave", "tavily", "exa", "searxng", "duckduckgo", "google_cse"].map((k) => [
      k,
      {
        enabled: k === "duckduckgo",
        hasApiKey: false,
        credentialsUnavailable: false,
        baseUrl: "",
        searchEngineId: "",
      },
    ])
  ) as T.WebSearchPublicConfig["providers"],
};
const sampleSession = {
  id: "s1",
  projectId: "p1",
  title: "会话一",
  providerId: "openai",
  pinned: false,
  archived: false,
} as unknown as T.SessionRecord;
const sampleOrg: T.ConversationOrganization = {
  grouped: true,
  order: "updated",
  archive: "hide",
  groups: [{ id: "g1", name: "项目组", projectId: "p1", sortOrder: 0 }],
};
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

describe("Batch 6 Settings, Onboarding, Schedules, Loomi & Sidebar P2/P3", () => {
  it("R1-P2-23 / R1-P3-12 / R2-P3-07: DataStorage updates lastBackupAt, uses group/aria-pressed, catches errors", async () => {
    let storage = {
      dataDir: "/tmp/veloom",
      databaseBytes: 1024,
      loomBytes: 512,
      cacheAndDraftsBytes: 256,
      backupsBytes: 2048,
      totalBytes: 3840,
      sessionCount: 2,
      loomSessionCount: 1,
      scheduledRunCount: 0,
      autoBackupCount: 1,
      lastAutoBackupAt: "2026-01-01T08:00:00Z",
    } as T.StorageBreakdownResult;
    restoreClient = installMockVeloomClient({
      settings: {
        getStorageBreakdown: vi.fn(async () => storage),
        cleanupStorage: vi.fn().mockRejectedValueOnce(new Error("disk busy")),
        runAutoBackupNow: vi.fn(async () => {
          storage = { ...storage, autoBackupCount: 2, lastAutoBackupAt: "2026-12-25T15:30:00Z" };
          return { ok: true, fileCount: 4, totalCopies: 2 };
        }),
      },
    }).restore;

    const onNotice = vi.fn();
    const prefs: T.AppPreferences = {
      ...MOCK_DEFAULT_PREFERENCES,
      autoBackup: {
        enabled: true,
        intervalDays: 7,
        maxCopies: 5,
        lastBackupAt: "2026-01-01T08:00:00Z",
        conversationScope: "loom_only",
      },
    };
    render(
      <SettingsDataStorageSection
        preferences={prefs}
        onUpdatePreferences={vi.fn(noop)}
        project={null}
        onNotice={onNotice}
      />
    );

    expect(screen.queryByRole("tablist")).toBeNull();
    const group = screen.getByRole("group", { name: "备份包含对话范围" });
    expect(within(group).getByRole("button", { name: "仅 Loomi 引用" }).getAttribute("aria-pressed")).toBe(
      "true"
    );
    await screen.findByText(/已保留 1 份/);
    fireEvent.click(screen.getByRole("button", { name: "立即快照" }));
    await screen.findByText(/已保留 2 份/);
    fireEvent.click(screen.getByRole("button", { name: "清理缓存" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("disk busy")));
  });

  it("R1-P2-24 / R1-P2-25: Loomi sources unavailable fallback and PortableRuntimeCard stable callback", async () => {
    const onRefreshLoom = vi.fn(noop);
    render(
      <SettingsLoomiSourcesSection
        loomState={null}
        onRefreshLoom={onRefreshLoom}
        preferences={MOCK_DEFAULT_PREFERENCES}
      />
    );
    expect(screen.getByRole("status")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(onRefreshLoom).toHaveBeenCalledTimes(1);

    cleanup();
    const getStatus = vi.fn(
      async () =>
        ({
          state: "not_installed",
          platformSupported: true,
          platformLabel: "macOS",
          pythonVersion: "3.12",
          uvVersion: "0.5",
          installedBytes: 0,
          expectedTotalBytes: 1024,
          corePackages: ["openpyxl"],
          installedPackages: [],
        }) as unknown as T.PortableRuntimeStatus
    );
    const onInstallProgress = vi.fn(() => () => {});
    restoreClient = installMockVeloomClient({
      settings: { getRuntimeEnvCheck: vi.fn(async () => envProbe) },
      portableRuntime: { getStatus, onInstallProgress },
    }).restore;
    render(
      <SettingsNetworkEnvSection preferences={MOCK_DEFAULT_PREFERENCES} onUpdatePreferences={vi.fn(noop)} />
    );
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("环境变量名"), { target: { value: "FOO" } });
    fireEvent.change(screen.getByLabelText("环境变量名"), { target: { value: "FOO_BAR" } });
    expect([getStatus.mock.calls.length, onInstallProgress.mock.calls.length]).toEqual([1, 1]);
  });

  it("R1-P2-26 / R1-P3-11: WebSearch preserves key on error, retries load, localizes labels", async () => {
    const getConfig = vi
      .fn()
      .mockRejectedValueOnce(new Error("ws unavailable"))
      .mockResolvedValueOnce(wsConfig);
    const setConfig = vi.fn().mockRejectedValueOnce(new Error("keychain locked"));
    restoreClient = installMockVeloomClient({ webSearch: { getConfig, setConfig } }).restore;
    const onNotice = vi.fn();
    render(<SettingsWebSearchSection onNotice={onNotice} />);
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    const braveInput = (await screen.findByLabelText("输入 Brave Search API API Key")) as HTMLInputElement;
    expect(screen.getByLabelText("输入 Search Engine ID (cx)")).toBeTruthy();

    fireEvent.change(braveInput, { target: { value: "bsa-secret-key" } });
    fireEvent.click(screen.getAllByRole("button", { name: "保存密钥" })[0]!);
    await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(1));
    expect(braveInput.value).toBe("bsa-secret-key");
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("keychain locked"));
  });

  it("R1-P2-32 / R1-P3-08: SettingsModal guards portal popover Escape and drops dead dataTab", () => {
    restoreClient = installMockVeloomClient().restore;
    expect(getSettingsSearchIndex("en-US").every((e) => !("dataTab" in e))).toBe(true);
    const [onOpenChange, onNavigate] = [vi.fn(), vi.fn()];
    render(
      <SettingsModal
        {...makeFns("onChangeSection onChangeThemePreference onUpdatePreferences onRefreshProviders")}
        open
        onOpenChange={onOpenChange}
        section="general"
        onNavigateSection={onNavigate}
        themePreference="light"
        preferences={MOCK_DEFAULT_PREFERENCES}
        project={null}
        providers={[]}
      />
    );
    const portal = document.createElement("div");
    portal.setAttribute("data-vl-popover-portal", "true");
    document.body.appendChild(portal);
    try {
      fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    } finally {
      portal.remove();
    }
    fireEvent.change(screen.getByPlaceholderText("搜索设置（如 模型、热键）"), { target: { value: "便携" } });
    fireEvent.click(screen.getByRole("button", { name: /便携 Python/ }));
    expect(onNavigate).toHaveBeenCalledWith("runtime", { providersTab: undefined });
    expect("dataTab" in (onNavigate.mock.calls[0]?.[1] ?? {})).toBe(false);
  });

  it("R1-P2-34 / R2-P3-06: LoomiExportDialog uses Dialog, keeps selections across rerender/locale, drops stale export", async () => {
    const preview = {
      ok: true,
      mode: "turn",
      isCompiledDaily: false,
      title: "Q4 Review",
      domain: "work",
      versionDigest: "v1",
      sensitiveNotices: [],
      redactedCredentialsCount: 0,
      counts: {
        ...zeros("artifacts charts events sources"),
        turns: 1,
        body: 1,
        tables: 1,
        replyDrafts: 1,
      },
      items: [],
    } as unknown as LoomBriefExportPreview;
    const exportDef = deferred<LoomBriefExportResult>();
    const previewBriefExport = vi.fn(async () => preview);
    const { client, restore } = installMockVeloomClient({
      loom2: { core: { previewBriefExport, exportBrief: vi.fn(() => exportDef.promise) } },
    });
    restoreClient = restore;
    const renderExport = (turnId: string) => (
      <VeloomClientProvider client={client}>
        <LoomiExportDialog scope={{ mode: "turn", turnId }} onClose={vi.fn()} />
      </VeloomClientProvider>
    );
    const { rerender } = render(renderExport("t-1"));
    await screen.findByText("Q4 Review");
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/回信草稿/));
    act(() => setActiveLocale("en-US"));
    rerender(renderExport("t-1"));
    expect(previewBriefExport).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText(/Reply Drafts/) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Choose Folder & Export" }));
    rerender(renderExport("t-2"));
    await waitFor(() => expect(previewBriefExport).toHaveBeenCalledTimes(2));
    await act(async () =>
      exportDef.resolve({
        status: "failed",
        format: "markdown",
        isCompiledDaily: false,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
        error: "stale-export-error",
      })
    );
    expect(screen.queryByText("stale-export-error")).toBeNull();
  });

  it("R1-P2-34: OnboardingEngineStep radiogroup and sidebar menus keyboard nav & focus return", () => {
    const { client, restore } = installMockVeloomClient();
    restoreClient = restore;
    render(
      <VeloomClientProvider client={client}>
        <OnboardingEngineStep
          active={false}
          providers={[demoProvider]}
          preferences={MOCK_DEFAULT_PREFERENCES}
          onOpenSettingsProviders={vi.fn()}
          onClose={vi.fn()}
        />
      </VeloomClientProvider>
    );
    expect(within(screen.getByRole("radiogroup")).getByRole("radio", { name: /Demo API/ })).toBeTruthy();
    cleanup();
    const orgFns = makeFns(
      "onPickProject onToggleSearch onUpdateOrganization onOpenCreateGroup onOpenEditGroup"
    );
    const rowFns = makeFns(
      "onSelectSession onStartRename onTogglePin onToggleArchive onMoveToGroup onDeleteSession onReorderSession"
    );
    function MenuHost() {
      const [orgOpen, setOrgOpen] = useState(true);
      const [rowOpen, setRowOpen] = useState(true);
      return (
        <>
          <UnifiedSidebarOrgMenu
            {...orgFns}
            hasActiveProject
            organization={sampleOrg}
            searchOpen={false}
            searchQuery=""
            orgMenuOpen={orgOpen}
            onToggleOrgMenu={() => setOrgOpen((v) => !v)}
            onCloseOrgMenu={() => setOrgOpen(false)}
          />
          <UnifiedSidebarSessionRow
            {...rowFns}
            item={sampleSession}
            isSelected
            isRunning={false}
            organization={sampleOrg}
            openRowMenu={rowOpen ? { id: "s1", top: 10, left: 10 } : null}
            onToggleRowMenu={() => setRowOpen((v) => !v)}
            onCloseRowMenu={() => setRowOpen(false)}
          />
        </>
      );
    }
    render(<MenuHost />);
    const orgMenu = screen.getByRole("menu", { name: "对话编排与分组" });
    const items = within(orgMenu).getAllByRole("menuitem");
    items[0]!.focus();
    fireEvent.keyDown(orgMenu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(orgMenu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(orgMenu, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "对话编排与分组" }));
    fireEvent.keyDown(screen.getByRole("menu", { name: "更多操作" }), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "更多操作" }));
  });

  it("R2-P2-21 / R2-P2-23: ChatAgent preserves v2 draft and LoomiReadReview resets domain on switch", async () => {
    restoreClient = installMockVeloomClient().restore;
    const save1 = deferred<void>();
    const saved: string[] = [];
    function Harness() {
      const [prefs, setPrefs] = useState<T.AppPreferences>({
        ...MOCK_DEFAULT_PREFERENCES,
        agent: { ...MOCK_DEFAULT_PREFERENCES.agent!, customInstructions: "v0" },
      });
      return (
        <SettingsChatAgentSection
          preferences={prefs}
          providers={[]}
          onUpdatePreferences={async (patch) => {
            const val = patch.agent?.customInstructions ?? "";
            saved.push(val);
            if (saved.length === 1) await save1.promise;
            setPrefs((prev) => ({ ...prev, agent: { ...prev.agent!, customInstructions: val } }));
          }}
        />
      );
    }
    render(<Harness />);
    const ta = screen.getByLabelText("全局自定义指令") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "v1" } });
    fireEvent.blur(ta);
    await waitFor(() => expect(saved).toEqual(["v1"]));
    fireEvent.change(ta, { target: { value: "v2" } });
    await act(async () => {
      save1.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(saved).toEqual(["v1", "v2"]));
    expect(ta.value).toBe("v2");

    cleanup();
    const baseState = createEmptyCoreState();
    const revA = {
      options: baseState.options,
      patch: {},
      review: { title: "Src A", detail: "A", domain: "personal" as const, setDomain: () => ({}) },
    };
    const revB = {
      options: baseState.options,
      patch: {},
      review: { title: "Src B", detail: "B", domain: "work" as const },
    };
    const { rerender } = render(
      <LoomiReadReview change={revA} save={vi.fn(noop)} cancel={vi.fn()} stale={false} />
    );
    expect(screen.getByText("Src A")).toBeTruthy();
    rerender(<LoomiReadReview change={revB} save={vi.fn(noop)} cancel={vi.fn()} stale={false} />);
    expect(screen.getByText("Src B")).toBeTruthy();
    expect(screen.getByText("工作")).toBeTruthy();
  });

  it("R2-P2-24 / R4-P3-08: OnboardingWizard rollback + firstEnable retry + WAI-ARIA tabs/groups", async () => {
    let loomEnabled = false;
    let revision = 1;
    const baseState = createEmptyCoreState();
    baseState.options.selection.projectIds = ["p1"];
    const setEnabled = vi.fn(async (next: boolean) => {
      loomEnabled = next;
      revision += 1;
    });
    const configure = vi.fn().mockRejectedValueOnce(new Error("conflict")).mockResolvedValueOnce(undefined);
    const onComplete = vi.fn(noop);
    const onFirstEnableRun = vi.fn();
    const { client, restore } = installMockVeloomClient({
      loom2: {
        core: {
          overview: vi.fn(async () => ({
            ...baseState,
            options: { ...baseState.options, enabled: loomEnabled, revision },
          })),
          setEnabled,
          configure,
        },
      },
    });
    restoreClient = restore;
    render(
      <VeloomClientProvider client={client}>
        <OnboardingWizard
          {...makeFns("onOpenSettingsProviders onPickProject onClose")}
          open
          initialStep={1}
          providers={[demoProvider]}
          activeProject={project}
          preferences={MOCK_DEFAULT_PREFERENCES}
          onComplete={onComplete}
          onFirstEnableRun={onFirstEnableRun}
        />
      </VeloomClientProvider>
    );

    const step1 = screen.getByRole("tab", { name: "连接引擎" });
    const step2 = screen.getByRole("tab", { name: "工作区与偏好" });
    const step3 = screen.getByRole("tab", { name: "Loomi 设置" });
    expect(step1.getAttribute("aria-controls")).toBe("vl-onboarding-step-panel-1");
    expect(document.getElementById("vl-onboarding-step-panel-1")?.getAttribute("role")).toBe("tabpanel");
    step1.focus();
    fireEvent.keyDown(step1, { key: "ArrowRight" });
    expect(step2.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(step2);
    fireEvent.keyDown(step2, { key: "End" });
    expect(step3.getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(
      within(screen.getByRole("group", { name: "界面语言" })).getByRole("button", { name: "EN" })
    ).toBeTruthy();

    const toggle = screen.getByRole("switch", { name: "启用 Loomi" });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /和 Loomi 打个招呼/ }));
    await screen.findByRole("alert");
    expect(setEnabled.mock.calls).toEqual([[true], [false]]);

    fireEvent.click(screen.getByRole("button", { name: /和 Loomi 打个招呼/ }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ captures: true, autoProjectChats: true }),
      expect.any(Number)
    );
    expect(onFirstEnableRun).toHaveBeenCalledTimes(1);
  });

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
