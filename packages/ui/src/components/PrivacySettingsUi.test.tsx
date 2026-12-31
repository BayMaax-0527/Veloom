// @vitest-environment happy-dom

import type { AppPreferences, AppPreferencesPatch, ProviderInfo } from "@veloom/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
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
});
