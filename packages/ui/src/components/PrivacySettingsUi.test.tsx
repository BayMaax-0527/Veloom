// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AppPreferences, AppPreferencesPatch, ProviderInfo } from "@veloom/shared";
import { setActiveLocale, t } from "@veloom/shared/I18n.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import type { AppState } from "../app/UseAppState.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";

const PROVIDERS: ProviderInfo[] = [
  {
    id: "api:cloud-main",
    label: "Cloud OpenAI",
    vendor: "OpenAI",
    protocol: "api-openai",
    kind: "api",
    cliInstalled: true,
    cliPath: null,
    cliVersion: null,
    adapterAvailable: true,
    ready: true,
    launchCommand: null,
    launchArgs: [],
  },
  {
    id: "api:local-ollama",
    label: "Local Ollama",
    vendor: "Ollama",
    protocol: "api-openai",
    kind: "api",
    cliInstalled: true,
    cliPath: null,
    cliVersion: null,
    adapterAvailable: true,
    ready: true,
    launchCommand: null,
    launchArgs: [],
  },
  {
    id: "codex-cli",
    label: "Codex CLI",
    vendor: "OpenAI",
    protocol: "acp-native",
    kind: "acp",
    cliInstalled: true,
    cliPath: "/usr/local/bin/codex",
    cliVersion: "1.0.0",
    adapterAvailable: true,
    ready: true,
    launchCommand: "codex",
    launchArgs: [],
  },
];

const BASE_PREFS: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: "api:cloud-main",
  defaultModelId: "gpt-5",
  defaultThoughtLevel: null,
  privacyModeEnabled: true,
  privacyProviderId: null,
  privacyModelId: null,
  privacyThoughtLevel: null,
  loomPrivacyProviderId: null,
  loomPrivacyModelId: null,
  loomPrivacyThoughtLevel: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
    todoDueReminder: true,
    loomDecisionReady: true,
  },
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
};

let uninstallMock: (() => void) | null = null;

beforeEach(() => {
  setActiveLocale("zh-CN");
  uninstallMock = installMockVeloomClient({
    providers: {
      getConfig: async (providerId) => ({
        providerId,
        modelConfigId: "model",
        thoughtConfigId: null,
        currentModelId: providerId === "api:local-ollama" ? "qwen3:8b" : "gpt-5",
        currentThoughtLevel: null,
        models: [
          { value: "gpt-5", name: "GPT-5" },
          { value: "qwen3:8b", name: "Qwen3 8B" },
        ],
        thoughtLevels: [],
        modes: [],
        currentModeId: null,
        commands: [],
      }),
      listApiProfiles: async () => [],
    },
  }).restore;
});

afterEach(() => {
  cleanup();
  uninstallMock?.();
  uninstallMock = null;
});

describe("VEL-DEEP-01 Privacy Mode & Privacy Model settings UI", () => {
  it("renders Privacy Mode enabled by default in SettingsChatAgentSection and toggles cleanly", async () => {
    const patches: AppPreferencesPatch[] = [];
    const onUpdatePreferences = vi.fn(async (patch: AppPreferencesPatch) => {
      patches.push(patch);
    });

    render(
      <SettingsChatAgentSection
        preferences={BASE_PREFS}
        providers={PROVIDERS}
        onUpdatePreferences={onUpdatePreferences}
      />
    );

    const toggle = screen.getByRole("switch", { name: "隐私模式" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    const engineSelect = screen.getByLabelText("隐私信息模型引擎") as HTMLSelectElement;
    expect(engineSelect.disabled).toBe(false);

    fireEvent.change(engineSelect, { target: { value: "api:local-ollama" } });
    await waitFor(() => {
      expect(patches.some((p) => p.privacyProviderId === "api:local-ollama")).toBe(true);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(patches.some((p) => p.privacyModeEnabled === false)).toBe(true);
    });
  });

  it("disables global and Loomi privacy model pickers when Privacy Mode is OFF", () => {
    const offPrefs: AppPreferences = {
      ...BASE_PREFS,
      privacyModeEnabled: false,
      privacyProviderId: "api:local-ollama",
    };

    const { rerender } = render(
      <SettingsChatAgentSection
        preferences={offPrefs}
        providers={PROVIDERS}
        onUpdatePreferences={async () => {}}
      />
    );
    const globalEngine = screen.getByLabelText("隐私信息模型引擎") as HTMLSelectElement;
    expect(globalEngine.disabled).toBe(true);

    rerender(
      <CoreSettingsModels
        providers={PROVIDERS}
        preferences={offPrefs}
        onUpdatePreferences={async () => {}}
        onNotice={() => {}}
      />
    );
    const loomiPrivacySelect = screen.getByLabelText("Loomi 隐私信息引擎") as HTMLSelectElement;
    expect(loomiPrivacySelect.disabled).toBe(true);
  });

  it("allows Loomi privacy model to inherit global or override independently", async () => {
    const patches: AppPreferencesPatch[] = [];
    render(
      <CoreSettingsModels
        providers={PROVIDERS}
        preferences={{ ...BASE_PREFS, privacyProviderId: "api:local-ollama" }}
        onUpdatePreferences={async (patch) => {
          patches.push(patch);
        }}
        onNotice={() => {}}
      />
    );

    const loomiPrivacySelect = screen.getByLabelText("Loomi 隐私信息引擎") as HTMLSelectElement;
    expect(loomiPrivacySelect.disabled).toBe(false);
    expect(loomiPrivacySelect.value).toBe("");

    fireEvent.change(loomiPrivacySelect, { target: { value: "codex-cli" } });
    await waitFor(() => {
      expect(patches.some((p) => p.loomPrivacyProviderId === "codex-cli")).toBe(true);
    });
  });

  it("shows auto-dismissing top floating toast when toggling per-turn composer privacy switch", async () => {
    const fakeApp = {
      prefs: { preferences: BASE_PREFS },
      ext: { skills: [] },
      loom: { loomEnabled: false, loom2Snapshot: null },
      stream: { commandsBySession: {} },
      nav: { quickVisible: false, rightbarVisible: false },
      actions: {
        sendingKey: null,
        handlePickProject: vi.fn(),
        handleToggleLoomReference: vi.fn(),
        handleSelectProvider: vi.fn(),
        handleSelectModel: vi.fn(),
        handleSelectThoughtLevel: vi.fn(),
        handleSelectMode: vi.fn(),
        handleSend: vi.fn(),
      },
      chatMemory: {
        activeQueuedItems: [],
        editQueuedFollowUp: vi.fn(),
        removeQueuedFollowUp: vi.fn(),
        enqueueFollowUp: vi.fn(),
      },
      agentWorkflow: null,
      agentCollab: null,
      providers: PROVIDERS,
      activeProject: null,
      activeProjectId: null,
      sessions: [],
      activeSession: null,
      activeSessionId: null,
      currentProviderId: "api:cloud-main",
      currentModelId: "gpt-5",
      currentThoughtLevel: null,
      currentModeId: null,
      currentProviderConfig: null,
      draftLoomRef: false,
      loadingConfig: false,
      isStreaming: false,
      input: "",
      setInput: vi.fn(),
      attachments: [],
      setAttachments: vi.fn(),
      quickInput: "",
      setQuickInput: vi.fn(),
      quickAttachments: [],
      setQuickAttachments: vi.fn(),
      quickSources: [],
      settingsOpen: false,
      navTab: "chat",
      pendingPermission: null,
      pendingElicitation: null,
      activeRightTabId: "",
      handlePreviewPlanReview: vi.fn(),
      handleStartSidechat: vi.fn(),
      handleControlSlashCommand: vi.fn(),
      openSettings: vi.fn(),
      taskMenu: undefined,
    } as unknown as AppState;

    render(
      <>
        <FloatingToastViewport scope="app" />
        {renderAppComposer(fakeApp, false)}
      </>
    );

    const privacySwitch = screen.getByRole("switch", { name: t("composer.privacyAria") });
    expect(privacySwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(privacySwitch);
    await waitFor(() => {
      expect(privacySwitch.getAttribute("aria-checked")).toBe("true");
      expect(screen.getByText(t("composer.privacyToastOn"))).toBeTruthy();
    });

    fireEvent.click(privacySwitch);
    await waitFor(() => {
      expect(privacySwitch.getAttribute("aria-checked")).toBe("false");
      expect(screen.getByText(t("composer.privacyToastOff"))).toBeTruthy();
    });

    for (const closeBtn of screen.getAllByRole("button", { name: t("cm.toast.closeNotice") })) {
      fireEvent.click(closeBtn);
    }
  });
});
