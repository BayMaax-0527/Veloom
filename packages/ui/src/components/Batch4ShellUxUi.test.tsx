import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  ConversationOrganization,
  ProjectRecord,
  ProviderInfo,
  ScheduledTaskRecord,
  SessionRecord,
  SpeechRuntimeStatus,
} from "@veloom/shared";
import type { ConnectorReadGrant, ConnectorReadOption } from "@veloom/shared/ConnectorReadTypes";
import { extractI18nPlaceholders, setActiveLocale } from "@veloom/shared/I18n.js";
import { EN_US_MESSAGES } from "@veloom/shared/i18n/EnUs.js";
import { ZH_CN_MESSAGES } from "@veloom/shared/i18n/ZhCn.js";
import {
  cloneDefaultPromptTemplates,
  detectPromptTemplateConflicts,
  KNOWN_BUILTIN_SLASH_COMMANDS,
  type PromptTemplateItem,
} from "@veloom/shared/PromptTemplates.js";
import type React from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import { AppModalsHost } from "../app/AppModalsHost.js";
import { AppUnifiedSidebar } from "../app/AppUnifiedSidebar.js";
import type { AppState } from "../app/UseAppState.js";
import { recordRecentPaletteItem } from "../app/WorkspaceSessionStorage.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import { API_VENDOR_CATALOG } from "./ApiProviderCatalog.js";
import { CommandPalette, type PaletteAction } from "./CommandPalette.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { LoomiScopeAddDrawer } from "./LoomiScopeAddDrawer.js";
import { eventToElectronAccelerator, formatAcceleratorLabel, LoomiShortcut } from "./LoomiShortcut.js";
import { OnboardingEngineStep } from "./OnboardingEngineStep.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { SchedulesView } from "./SchedulesView.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { SettingsModal } from "./SettingsModal.js";
import { SettingsProvidersSection } from "./SettingsProvidersSection.js";
import { SettingsView } from "./SettingsView.js";
import { UnifiedSidebarGroupMenu } from "./UnifiedSidebarOrgMenu.js";
import { UnifiedSidebarSessionRow } from "./UnifiedSidebarSessionRow.js";

const ORIGINAL_PLATFORM = Object.getOwnPropertyDescriptor(window.navigator, "platform");
const noopAsync = async () => {};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockNavigatorPlatform(platform: string) {
  Object.defineProperty(window.navigator, "platform", { value: platform, configurable: true });
}

function makeProject(id = "p1", name = "工作区"): ProjectRecord {
  return {
    id,
    name,
    path: `/${id}`,
    createdAt: "2026-01-01T00:00:00Z",
    lastOpenedAt: "2026-01-01T00:00:00Z",
  };
}

function makeSession(id: string, title: string): SessionRecord {
  return {
    id,
    projectId: "p1",
    title,
    providerId: "openai",
    pinned: false,
    archived: false,
    groupId: null,
    sortOrder: 0,
    loomReferenceEnabled: false,
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as SessionRecord;
}

function makeFns<K extends string>(...keys: K[]) {
  return Object.fromEntries(keys.map((k) => [k, vi.fn(noopAsync)])) as Record<K, ReturnType<typeof vi.fn>>;
}

function makeFnProxy(overrides: Record<string, unknown> = {}) {
  return new Proxy(overrides, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (
        typeof prop === "string" &&
        /^(set|on|handle|open|refresh|write|read|request|navigate|focus|edit|remove|select)/.test(prop)
      ) {
        const fn = vi.fn(noopAsync);
        target[prop] = fn;
        return fn;
      }
      return undefined;
    },
  });
}

function makeMockApp(overrides: Record<string, unknown> = {}): AppState {
  const base: Record<string, unknown> = {
    paletteInitialMode: "all",
    paletteInitialQuery: "",
    onboardingInitialStep: 1,
    projects: [],
    sessions: [],
    navTab: "chat",
    input: "",
    quickInput: "",
    attachments: [],
    quickAttachments: [],
    quickSources: [],
    pendingJumpSessionIdRef: { current: null },
    currentProviderId: "openai",
    currentModelId: "gpt-4.1",
    stream: { commandsBySession: {}, liveTurns: {} },
    ext: { skills: [] },
    loom: makeFnProxy({ loomEnabled: false, loom2Snapshot: null, loom2RefreshSignal: 0 }),
    prefs: makeFnProxy({ theme: "light", themePreference: "light", preferences: MOCK_DEFAULT_PREFERENCES }),
    actions: makeFnProxy({
      handleToggleLoomReference: vi.fn(async () => true),
      handleSelectProvider: vi.fn(async () => true),
    }),
    nav: makeFnProxy({
      setNavTab: vi.fn(async () => true),
      selectProject: vi.fn(async () => true),
    }),
    chatMemory: makeFnProxy({ activeQueuedItems: [] }),
    agent: makeFnProxy(),
    draftScopeKey: "draft:test",
    quickDraftScopeKey: "quick:test",
    readScopedDraft: vi.fn(() => ""),
    readQuickScopedDraft: vi.fn(() => ""),
    settingsSection: "general",
    settingsProvidersTab: "acp",
    settingsDataTab: "storage",
    settingsNavSeq: 0,
    providers: [],
    pendingElicitationCount: 0,
    ...overrides,
  };
  return makeFnProxy(base) as unknown as AppState;
}

async function verifyDangerConfirm(opts: {
  trigger: () => void;
  titlePattern: RegExp;
  confirmLabel: string;
  cancelLabel?: string;
  assertCanceled: () => void;
  assertConfirmed: () => Promise<void>;
}) {
  opts.trigger();
  await screen.findByText(opts.titlePattern);
  fireEvent.click(screen.getByRole("button", { name: opts.cancelLabel ?? "取消" }));
  await waitFor(() => expect(screen.queryByText(opts.titlePattern)).toBeNull());
  opts.assertCanceled();

  opts.trigger();
  await screen.findByText(opts.titlePattern);
  fireEvent.click(screen.getAllByRole("button", { name: opts.confirmLabel }).at(-1)!);
  await opts.assertConfirmed();
}

let restoreClient: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restoreClient?.();
  restoreClient = undefined;
  if (ORIGINAL_PLATFORM) Object.defineProperty(window.navigator, "platform", ORIGINAL_PLATFORM);
  window.localStorage.clear();
  setActiveLocale("zh-CN");
  vi.restoreAllMocks();
});

describe("R4-P2-17: Cross-platform shortcut labels & accelerator recorder", () => {
  it("renders Windows/Linux Ctrl/Alt/Shift labels and normalizes Ctrl+Shift+Space to built-in preset", async () => {
    mockNavigatorPlatform("Win32");
    expect(formatAcceleratorLabel("Alt+Space")).toBe("Alt+Space");
    expect(formatAcceleratorLabel("CommandOrControl+Shift+Space")).toBe("Ctrl+Shift+Space");
    expect(formatAcceleratorLabel("CommandOrControl+Enter")).toBe("Ctrl+Enter");

    const winEvt = new KeyboardEvent("keydown", { code: "Space", key: " ", ctrlKey: true, shiftKey: true });
    expect(eventToElectronAccelerator(winEvt)).toBe("CommandOrControl+Shift+Space");

    const updates: AppPreferencesPatch[] = [];
    const onNotice = vi.fn();
    function ShortcutHost() {
      const [prefs, setPrefs] = useState<AppPreferences>({
        ...MOCK_DEFAULT_PREFERENCES,
        globalShortcut: "Alt+Space",
      });
      return (
        <LoomiShortcut
          preferences={prefs}
          onNotice={onNotice}
          onUpdatePreferences={async (patch) => {
            updates.push(patch);
            setPrefs((prev) => ({
              ...prev,
              ...(patch.globalShortcut !== undefined ? { globalShortcut: patch.globalShortcut } : {}),
            }));
          }}
        />
      );
    }

    render(<ShortcutHost />);
    expect(screen.getByRole("tab", { name: "Alt+Space" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Ctrl+Shift+Space" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "录制" }));
    fireEvent.keyDown(window, { code: "Space", key: " ", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(updates.at(-1)).toEqual({ globalShortcut: "CommandOrControl+Shift+Space" }));
    expect(screen.getByRole("tab", { name: "Ctrl+Shift+Space" }).getAttribute("aria-selected")).toBe("true");
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("Ctrl+Shift+Space"));

    cleanup();
    render(
      <SettingsGeneralSection
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={{ ...MOCK_DEFAULT_PREFERENCES, globalShortcut: "CommandOrControl+Shift+Space" }}
        onUpdatePreferences={vi.fn(noopAsync)}
      />
    );
    expect(screen.getByRole("tab", { name: "Ctrl+Enter" })).toBeTruthy();
    expect(screen.getByText(/Ctrl\+K 搜索 · Ctrl\+N 新对话 · Ctrl\+Shift\+Space/)).toBeTruthy();
    expect(screen.getByText("Ctrl+Shift+F")).toBeTruthy();
    expect(screen.queryByText("⌘Enter")).toBeNull();

    cleanup();
    mockNavigatorPlatform("Linux x86_64");
    restoreClient = installMockVeloomClient().restore;
    render(
      <OnboardingWizard
        open
        initialStep={2}
        providers={[]}
        activeProject={null}
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={{ ...MOCK_DEFAULT_PREFERENCES, enterKeyMode: "cmd_enter" }}
        onUpdatePreferences={vi.fn(noopAsync)}
        onOpenSettingsProviders={vi.fn()}
        onPickProject={vi.fn(noopAsync)}
        onComplete={vi.fn(noopAsync)}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByRole("button", { name: "Ctrl+Enter" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Ctrl+Enter 发送，Enter 换行")).toBeTruthy();
  });

  it("preserves compact macOS glyphs on darwin/MacIntel", () => {
    mockNavigatorPlatform("MacIntel");
    expect(formatAcceleratorLabel("Alt+Space")).toBe("⌥Space");
    expect(formatAcceleratorLabel("CommandOrControl+Shift+Space")).toBe("⌘⇧Space");
    expect(formatAcceleratorLabel("CommandOrControl+Enter")).toBe("⌘Enter");
  });
});

describe("R4-P2-18: Chinese IME guards on all 5 shell inputs", () => {
  it("blocks Escape while composing in SchedulesView drawer & search input", async () => {
    const apiProvider = {
      id: "api:demo",
      apiProfileId: "demo",
      label: "Demo API",
      vendor: "Demo",
      protocol: "api-openai",
      kind: "api",
      ready: true,
    } as unknown as ProviderInfo;
    const task = {
      id: "task-1",
      projectId: "p1",
      name: "晨报任务",
      prompt: "整理今日重点",
      cron: "0 9 * * 1-5",
      enabled: true,
      providerId: "api:demo",
      permissions: {
        projectWrites: false,
        commands: false,
        externalMcp: false,
        nativeAgent: false,
        loomWrites: false,
      },
      docPaths: [],
      externalPaths: [],
    } as unknown as ScheduledTaskRecord;

    restoreClient = installMockVeloomClient({
      schedules: {
        list: async () => [task],
        listProjectRuns: async () => [],
        previewCron: async () => ({ valid: true, nextRunAt: "2026-12-26T09:00:00Z" }),
      },
      loom2: { core: { overview: async () => createEmptyCoreState() } },
    }).restore;

    render(
      <SchedulesView
        project={makeProject()}
        providers={[apiProvider]}
        activeView="all"
        selectedTaskId={null}
        createSignal={0}
        latestRunUpdate={null}
      />
    );

    const searchInput = (await screen.findByPlaceholderText("搜索任务")) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "晨报" } });
    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(searchInput.value).toBe("晨报");
    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: false, keyCode: 27 });
    expect(searchInput.value).toBe("");

    fireEvent.click(await screen.findByRole("button", { name: "编辑 晨报任务" }));
    const nameInput = (await screen.findByLabelText("任务名称")) as HTMLInputElement;
    fireEvent.keyDown(nameInput, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(screen.getByLabelText("任务名称")).toBeTruthy();

    fireEvent.keyDown(nameInput, { key: "Escape", isComposing: false, keyCode: 27 });
    await waitFor(() => expect(screen.queryByLabelText("任务名称")).toBeNull());
  });

  it("blocks Escape while composing in SettingsModal search input", () => {
    restoreClient = installMockVeloomClient().restore;
    const onOpenChange = vi.fn();
    render(
      <SettingsModal
        open
        onOpenChange={onOpenChange}
        section="general"
        onChangeSection={vi.fn()}
        themePreference="light"
        onChangeThemePreference={vi.fn()}
        preferences={MOCK_DEFAULT_PREFERENCES}
        onUpdatePreferences={vi.fn(noopAsync)}
        project={null}
        providers={[]}
        onRefreshProviders={vi.fn(noopAsync)}
      />
    );

    const searchInput = screen.getByPlaceholderText(/搜索设置/) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "语音" } });
    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true, keyCode: 229, bubbles: true });
    expect(searchInput.value).toBe("语音");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: false, keyCode: 27, bubbles: true });
    expect(searchInput.value).toBe("");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("blocks Enter while composing in OnboardingEngineStep & SettingsApiProfileForm manual model input", async () => {
    const testApiProfile = vi.fn(async () => ({ ok: true, latencyMs: 12, replyPreview: "ok" }));
    restoreClient = installMockVeloomClient({
      providers: { listApiProfiles: async () => [], testApiProfile, upsertApiProfile: vi.fn(async () => []) },
    }).restore;

    render(
      <OnboardingEngineStep
        active={false}
        providers={[]}
        preferences={MOCK_DEFAULT_PREFERENCES}
        onUpdatePreferences={vi.fn(noopAsync)}
        onRefreshProviders={vi.fn(noopAsync)}
        onOpenSettingsProviders={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const keyInput = screen.getByLabelText("API Key") as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: "sk-test-123" } });
    fireEvent.keyDown(keyInput, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(testApiProfile).not.toHaveBeenCalled();

    fireEvent.keyDown(keyInput, { key: "Enter", isComposing: false, keyCode: 13 });
    await waitFor(() => expect(testApiProfile).toHaveBeenCalledTimes(1));

    cleanup();
    const deepseek = API_VENDOR_CATALOG.find((v) => v.id === "deepseek")!;
    render(
      <SettingsApiProfileForm
        initialProfile={null}
        initialPreset={deepseek}
        keychainEncrypted
        onCancel={vi.fn()}
        onSaved={vi.fn(noopAsync)}
        onNotice={vi.fn()}
      />
    );
    const manualInput = screen.getByLabelText("手动添加模型 ID") as HTMLInputElement;
    fireEvent.change(manualInput, { target: { value: "deepseek-custom-v9" } });
    fireEvent.keyDown(manualInput, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(screen.queryByText("deepseek-custom-v9")).toBeNull();

    fireEvent.keyDown(manualInput, { key: "Enter", isComposing: false, keyCode: 13 });
    expect(screen.getByText("deepseek-custom-v9")).toBeTruthy();
  });
});

describe("R4-P2-20: Bilingual i18n parity, obsolete key removal & navigation alignment", () => {
  it("maintains 100% zh/en key & placeholder parity, removes obsolete keys, and aligns navigation paths", () => {
    const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
    expect(zhKeys).toEqual(Object.keys(EN_US_MESSAGES).sort());
    for (const key of zhKeys as Array<keyof typeof ZH_CN_MESSAGES>) {
      expect(extractI18nPlaceholders(ZH_CN_MESSAGES[key])).toEqual(
        extractI18nPlaceholders(EN_US_MESSAGES[key])
      );
    }
    for (const removed of ["settings.group.engines", "settings.section.loomi"]) {
      expect(removed in ZH_CN_MESSAGES).toBe(false);
      expect(removed in EN_US_MESSAGES).toBe(false);
    }
    expect(ZH_CN_MESSAGES["sp.usage.cliNotInPath"]).toContain("设置 → 模型与用量");
    expect(ZH_CN_MESSAGES["cc.speech.noCloudProfile"]).toContain("设置 → 模型与用量");
    expect(EN_US_MESSAGES["cc.speech.noCloudProfile"]).toContain("Settings → Models & Usage");
    expect(ZH_CN_MESSAGES["onboarding.enableLoomDeferred"]).toContain("设置 → Loomi → 模型与阅读器");
    expect(EN_US_MESSAGES["onboarding.enableLoomDeferred"]).toContain("Settings → Loomi → Models & Readers");
  });
});

describe("R4-P2-21 & R5-P2-05: Prompt templates confirm delete, engineCommands forwarding, /side builtin & localized conflicts", () => {
  it("flags /side as builtin, localizes conflict labels in English, forwards engineCommands through SettingsView, and confirms deletion", async () => {
    expect(KNOWN_BUILTIN_SLASH_COMMANDS.has("side")).toBe(true);
    expect(detectPromptTemplateConflicts("side", { locale: "en-US" })).toEqual([
      expect.objectContaining({
        kind: "builtin",
        sourceKind: "builtin",
        name: "/side",
        sourceLabel: "Built-in command",
      }),
    ]);

    const enMulti = detectPromptTemplateConflicts("deploy", {
      engineCommands: [{ name: "deploy" }],
      skills: [{ name: "deploy", scope: "project" }],
      locale: "en-US",
    });
    expect(enMulti.map((c) => c.sourceLabel)).toEqual(["Engine command", "Workspace skill"]);
    for (const conflict of enMulti) expect(/[\u4e00-\u9fff]/.test(conflict.sourceLabel)).toBe(false);

    setActiveLocale("en-US");
    restoreClient = installMockVeloomClient().restore;
    const customTemplate: PromptTemplateItem = {
      id: "tpl-deploy",
      trigger: "deploy",
      title: "Release Checklist",
      description: "Pre-release steps",
      body: "Verify release for {{project}}",
      updatedAt: "2026-06-01T00:00:00.000Z",
    };

    function TemplatesHost() {
      const [prefs, setPrefs] = useState<AppPreferences>({
        ...MOCK_DEFAULT_PREFERENCES,
        promptTemplates: [...cloneDefaultPromptTemplates(), customTemplate],
      });
      return (
        <>
          <SettingsView
            section="templates"
            themePreference="light"
            onChangeThemePreference={vi.fn()}
            preferences={prefs}
            onUpdatePreferences={async (patch) => {
              setPrefs((prev) => ({
                ...prev,
                ...(patch.promptTemplates !== undefined ? { promptTemplates: patch.promptTemplates } : {}),
                ...(patch.promptTemplatesCustomized !== undefined
                  ? { promptTemplatesCustomized: patch.promptTemplatesCustomized }
                  : {}),
              }));
            }}
            project={null}
            providers={[]}
            engineCommands={[{ name: "deploy" }]}
            onRefreshProviders={vi.fn(noopAsync)}
          />
          <ConfirmDialogHost />
        </>
      );
    }

    render(<TemplatesHost />);
    expect(screen.getByText(/Name conflict · Engine command/)).toBeTruthy();

    await verifyDangerConfirm({
      trigger: () => fireEvent.click(screen.getByRole("button", { name: "Delete Release Checklist" })),
      titlePattern: /Delete prompt template “Release Checklist”\?/,
      confirmLabel: "Delete",
      cancelLabel: "Cancel",
      assertCanceled: () => expect(screen.getByText("/deploy")).toBeTruthy(),
      assertConfirmed: async () => await waitFor(() => expect(screen.queryByText("/deploy")).toBeNull()),
    });
  });
});

describe("R5-P2-06: LoomiScopeAddDrawer latest selection ref & mount/open guard", () => {
  const existingGrant: ConnectorReadGrant = {
    instance: `mcp:${"a".repeat(32)}`,
    kind: "mcp",
    account: "acct-a",
    tool: "read.notes",
    revision: `${"a".repeat(64)}.${"1".repeat(64)}.1`,
    domain: "work",
  };
  const newGrant: ConnectorReadGrant = {
    instance: `mcp:${"b".repeat(32)}`,
    kind: "mcp",
    account: "acct-b",
    tool: "read.docs",
    revision: `${"b".repeat(64)}.${"2".repeat(64)}.1`,
    domain: "work",
  };
  const baseOption: ConnectorReadOption = {
    instance: newGrant.instance,
    label: "Target Docs",
    kind: "mcp",
    inspect: true,
  };

  it("merges against latest options.selection instead of stale closure and ignores resolution after close", async () => {
    const inspectDeferred = createDeferred<ConnectorReadOption[]>();
    restoreClient = installMockVeloomClient({
      loom2: { core: { inspectConnector: vi.fn(() => inspectDeferred.promise) } },
    }).restore;

    const initialState = createEmptyCoreState();
    initialState.options.connectors = [baseOption];
    initialState.options.selection.connectors = [];

    const onPatch = vi.fn();
    const drawerBaseProps = {
      locked: false,
      writeOnlyInstances: new Set<string>(),
      onMarkWriteOnly: vi.fn(),
      onOpenMarketplace: vi.fn(),
    };
    const { rerender } = render(
      <LoomiScopeAddDrawer {...drawerBaseProps} options={initialState.options} onPatch={onPatch} />
    );

    fireEvent.click(screen.getByRole("button", { name: /添加 Target Docs/ }));
    rerender(
      <LoomiScopeAddDrawer
        {...drawerBaseProps}
        options={{
          ...initialState.options,
          selection: { ...initialState.options.selection, connectors: [existingGrant] },
        }}
        onPatch={onPatch}
      />
    );

    await act(async () => {
      inspectDeferred.resolve([{ ...baseOption, grant: newGrant }]);
      await inspectDeferred.promise;
    });

    expect(onPatch).toHaveBeenCalledTimes(1);
    expect(onPatch.mock.calls[0]?.[0]?.connectors ?? []).toEqual(
      expect.arrayContaining([existingGrant, newGrant])
    );

    cleanup();
    const inspectDeferred2 = createDeferred<ConnectorReadOption[]>();
    restoreClient();
    restoreClient = installMockVeloomClient({
      loom2: { core: { inspectConnector: vi.fn(() => inspectDeferred2.promise) } },
    }).restore;

    const onPatchClosed = vi.fn();
    const view2 = render(
      <LoomiScopeAddDrawer {...drawerBaseProps} open options={initialState.options} onPatch={onPatchClosed} />
    );
    fireEvent.click(screen.getByRole("button", { name: /添加 Target Docs/ }));
    view2.rerender(
      <LoomiScopeAddDrawer
        {...drawerBaseProps}
        open={false}
        options={initialState.options}
        onPatch={onPatchClosed}
      />
    );
    await act(async () => {
      inspectDeferred2.resolve([{ ...baseOption, grant: newGrant }]);
      await inspectDeferred2.promise;
    });
    expect(onPatchClosed).not.toHaveBeenCalled();
  });
});

describe("R5-P2-07: Destructive delete confirmations & AppUnifiedSidebar latest-ref fallbackId", () => {
  const sessionA = makeSession("s1", "第一条对话");
  const sessionB = makeSession("s2", "第二条对话");
  const sessionC = makeSession("s3", "第三条对话");
  const org: ConversationOrganization = {
    grouped: true,
    order: "updated",
    archive: "hide",
    groups: [{ id: "g1", projectId: "p1", name: "项目组", sortOrder: 0 }],
  };

  it("requires confirmAction before deleting a session row, group, or Direct API profile", async () => {
    const onDeleteSession = vi.fn(noopAsync);
    const onRemoveGroup = vi.fn(noopAsync);

    const rowProps = {
      ...makeFns(
        "onToggleRowMenu",
        "onCloseRowMenu",
        "onSelectSession",
        "onStartRename",
        "onTogglePin",
        "onToggleArchive",
        "onMoveToGroup",
        "onReorderSession"
      ),
      item: sessionA,
      isSelected: true,
      isRunning: false,
      organization: org,
      openRowMenu: { id: sessionA.id, top: 10, left: 10 },
      onDeleteSession,
    };
    const groupProps = {
      ...makeFns("onToggleGroupMenu", "onCloseGroupMenu", "onOpenEditGroup"),
      sectionId: "group:g1",
      group: org.groups[0]!,
      openGroupMenu: { id: "group:g1", top: 40, left: 10 },
      onRemoveGroup,
    };
    render(
      <>
        <UnifiedSidebarSessionRow {...(rowProps as React.ComponentProps<typeof UnifiedSidebarSessionRow>)} />
        <UnifiedSidebarGroupMenu {...(groupProps as React.ComponentProps<typeof UnifiedSidebarGroupMenu>)} />
        <ConfirmDialogHost />
      </>
    );

    await verifyDangerConfirm({
      trigger: () => fireEvent.click(screen.getByRole("menuitem", { name: "删除对话" })),
      titlePattern: /删除对话「第一条对话」/,
      confirmLabel: "删除对话",
      assertCanceled: () => expect(onDeleteSession).not.toHaveBeenCalled(),
      assertConfirmed: async () => await waitFor(() => expect(onDeleteSession).toHaveBeenCalledWith("s1")),
    });

    await verifyDangerConfirm({
      trigger: () => fireEvent.click(screen.getByRole("menuitem", { name: "删除分组" })),
      titlePattern: /删除分组「项目组」/,
      confirmLabel: "删除分组",
      assertCanceled: () => expect(onRemoveGroup).not.toHaveBeenCalled(),
      assertConfirmed: async () => await waitFor(() => expect(onRemoveGroup).toHaveBeenCalledWith("g1")),
    });

    cleanup();
    const profile: ApiProviderProfile = {
      id: "deepseek-work",
      name: "DeepSeek Work",
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-secret",
      defaultModel: "deepseek-chat",
      models: ["deepseek-chat"],
      enabled: true,
    };
    const deleteApiProfile = vi.fn(async () => []);
    restoreClient = installMockVeloomClient({
      providers: {
        listApiProfiles: async () => [profile],
        deleteApiProfile,
      },
    }).restore;

    render(
      <>
        <SettingsProvidersSection
          initialTab="api"
          preferences={MOCK_DEFAULT_PREFERENCES}
          providers={[]}
          onUpdatePreferences={vi.fn(noopAsync)}
          onRefreshProviders={vi.fn(noopAsync)}
          onNotice={vi.fn()}
        />
        <ConfirmDialogHost />
      </>
    );

    fireEvent.click(await screen.findByText("DeepSeek Work"));
    const deleteBtn = await screen.findByRole("button", { name: "删除 DeepSeek Work" });
    await verifyDangerConfirm({
      trigger: () => fireEvent.click(deleteBtn),
      titlePattern: /删除直连 API 配置「DeepSeek Work」/,
      confirmLabel: "删除",
      assertCanceled: () => expect(deleteApiProfile).not.toHaveBeenCalled(),
      assertConfirmed: async () =>
        await waitFor(() => expect(deleteApiProfile).toHaveBeenCalledWith("deepseek-work")),
    });
  });

  it("computes AppUnifiedSidebar fallbackId from latest sessions ref instead of stale closure", async () => {
    const deleteS1 = createDeferred<{ ok: boolean }>();
    const deleteSpy = vi.fn((id: string) => (id === "s1" ? deleteS1.promise : Promise.resolve({ ok: true })));
    restoreClient = installMockVeloomClient({ sessions: { delete: deleteSpy } }).restore;
    const project = makeProject("p1", "项目A");

    function SidebarHost() {
      const [sessions, setSessions] = useState<SessionRecord[]>([sessionA, sessionB, sessionC]);
      const [activeSessionId, setActiveSessionId] = useState<string | null>("s1");
      const [organization, setOrganization] = useState<ConversationOrganization>({
        grouped: false,
        order: "updated",
        archive: "hide",
        groups: [],
      });
      const sidebarProps = {
        ...makeFns(
          "onSelectNavTab",
          "onSearchQueryChange",
          "onSelectProject",
          "onPickProject",
          "onRemoveProject",
          "onNewSession",
          "onToggleTheme",
          "onOpenUsage",
          "onOpenSettings",
          "refreshSessions"
        ),
        navTab: "chat" as const,
        pendingTodoCount: 0,
        loomRunningCycle: false,
        theme: "light" as const,
        settingsOpen: false,
        projects: [project],
        activeProject: project,
        activeProjectId: project.id,
        sessions,
        activeSessionId,
        streamingSessionId: null,
        organization,
        searchQuery: "",
        onSelectSession: setActiveSessionId,
        setSessions,
        setActiveSessionId,
        setOrganization,
      };
      return (
        <>
          <div data-testid="active-session">{activeSessionId ?? "none"}</div>
          <AppUnifiedSidebar {...(sidebarProps as React.ComponentProps<typeof AppUnifiedSidebar>)} />
          <ConfirmDialogHost />
        </>
      );
    }

    render(<SidebarHost />);
    fireEvent.click(screen.getAllByRole("button", { name: "更多操作" })[0]!);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除对话" }));
    await screen.findByText(/删除对话「第一条对话」/);
    fireEvent.click(screen.getAllByRole("button", { name: "删除对话" }).at(-1)!);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith("s1"));

    fireEvent.click(screen.getAllByRole("button", { name: "更多操作" })[1]!);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除对话" }));
    await screen.findByText(/删除对话「第二条对话」/);
    fireEvent.click(screen.getAllByRole("button", { name: "删除对话" }).at(-1)!);
    await waitFor(() => expect(screen.queryByText("第二条对话")).toBeNull());

    await act(async () => {
      deleteS1.resolve({ ok: true });
      await deleteS1.promise;
    });
    await waitFor(() => expect(screen.getByTestId("active-session").textContent).toBe("s3"));
  });
});

describe("R5-P2-08: CommandPalette focus retention & Loomi right pane expansion on recent Todo", () => {
  it("restores focus on Escape cancel but does not steal focus back after runEntry", () => {
    restoreClient = installMockVeloomClient({ search: { global: async () => [] } }).restore;
    const rafs: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafs.push(cb);
      return rafs.length;
    });
    const flushRaf = () => {
      while (rafs.length > 0) rafs.shift()?.(16);
    };

    function PaletteFocusHost() {
      const [open, setOpen] = useState(false);
      const actions: PaletteAction[] = [
        {
          id: "focus-target",
          label: "Jump to target editor",
          subtitle: "Focuses target input",
          keywords: "target",
          icon: "settings",
          group: "Actions",
          onRun: () => document.getElementById("palette-target-input")?.focus(),
        },
      ];
      return (
        <div>
          <button id="palette-trigger" type="button" onClick={() => setOpen(true)}>
            Open Palette
          </button>
          <input id="palette-target-input" aria-label="Target editor" />
          <CommandPalette
            open={open}
            onClose={() => setOpen(false)}
            projectId={null}
            projectRoot={null}
            theme="light"
            actions={actions}
            onOpenSearchItem={vi.fn()}
          />
        </div>
      );
    }

    render(<PaletteFocusHost />);
    const trigger = document.getElementById("palette-trigger") as HTMLButtonElement;
    const targetInput = document.getElementById("palette-target-input") as HTMLInputElement;

    trigger.focus();
    fireEvent.click(trigger);
    flushRaf();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    flushRaf();
    expect(document.activeElement).toBe(trigger);

    trigger.focus();
    fireEvent.click(trigger);
    flushRaf();
    fireEvent.click(screen.getByText("Jump to target editor"));
    flushRaf();
    expect(document.activeElement).toBe(targetInput);
  });

  it("expands Loomi right pane when opening a recent Todo from CommandPalette in AppModalsHost", async () => {
    restoreClient = installMockVeloomClient({ search: { global: async () => [] } }).restore;
    const snap = createEmptyCoreState();
    snap.options.enabled = true;
    snap.actions = [
      {
        actionId: "w-99",
        title: "签署季度采购审批",
        status: "open",
        origin: "user",
      } as unknown as (typeof snap.actions)[number],
    ];
    recordRecentPaletteItem({
      id: "todo:w-99",
      kind: "todo",
      title: "签署季度采购审批",
      subtitle: "工作待办",
      targetId: "w-99",
    });

    const setNavTab = vi.fn(async () => true);
    const setRightPaneOpenForScope = vi.fn();
    const focusWork = vi.fn();
    const mockApp = makeMockApp({
      paletteOpen: true,
      loom: makeFnProxy({
        loomEnabled: true,
        loom2Snapshot: snap,
        loom2RefreshSignal: 0,
        loom2RunningCycle: false,
      }),
      nav: makeFnProxy({ rightbarVisible: false, quickVisible: false, setNavTab }),
      agent: makeFnProxy({ focusWork }),
      setRightPaneOpenForScope,
    });

    render(<AppModalsHost app={mockApp} />);
    fireEvent.click(await screen.findByText("签署季度采购审批"));

    await waitFor(() => expect(setNavTab).toHaveBeenCalledWith("loom"));
    expect(setRightPaneOpenForScope).toHaveBeenCalledWith("loomi", true);
    expect(focusWork).toHaveBeenCalledWith("w-99");
  });
});

describe("R5-P2-09: Composer speech banner deep-links to Settings 'speech' instead of 'chat'", () => {
  it("opens Settings section 'speech' when clicking the voice setup banner link", async () => {
    const notInstalledStatus = {
      state: "not_installed",
      preferences: { engine: "local_sensevoice", modelTier: "paraformer_zh_en", language: "auto" },
      cloudProfiles: [],
      installedTiers: [],
    } as unknown as SpeechRuntimeStatus;

    restoreClient = installMockVeloomClient({
      speech: {
        getStatus: async () => notInstalledStatus,
        startSession: async () => ({ ok: false, needsInstall: true, error: "离线语音包尚未下载" }),
      },
    }).restore;

    const openSettings = vi.fn();
    render(<>{renderAppComposer(makeMockApp({ openSettings }), false, false)}</>);
    fireEvent.click(await screen.findByRole("button", { name: /语音输入/ }));
    fireEvent.click(await screen.findByRole("button", { name: /前往语音设置/ }));

    expect(openSettings).toHaveBeenCalledWith("speech");
    expect(openSettings).not.toHaveBeenCalledWith("chat");
  });
});
