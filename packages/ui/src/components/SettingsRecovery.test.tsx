import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApiProviderProfile, ProviderInfo, ScheduledTaskRecord } from "@veloom/shared";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../services/VeloomClient.js";
import { useChatActions, type UseChatActionsParams } from "../app/UseChatActions.js";
import { useDraftProviderDefaults } from "../app/UseAppRestoreSync.js";
import { useOverlayModals } from "../app/UseOverlayModals.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { SchedulesView } from "./SchedulesView.js";
import { SettingsModal } from "./SettingsModal.js";
import { SettingsProvidersSection } from "./SettingsProvidersSection.js";
import { EnginePicker } from "./EnginePicker.js";

let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});
const provider: ProviderInfo = {
  id: "api:talk",
  kind: "api",
  apiProfileId: "talk",
  label: "青松",
  vendor: "API",
  protocol: "api-openai",
  ready: true,
  cliPath: null,
  cliInstalled: true,
  cliVersion: "chat",
  launchCommand: null,
  launchArgs: [],
  adapterAvailable: true,
};
const dedicated: ProviderInfo = {
  ...provider,
  id: "api:organize",
  apiProfileId: "organize",
  label: "整理服务",
  cliVersion: "small",
};
const providers = [provider, dedicated];
const change = (node: HTMLElement, value: string) => fireEvent.change(node, { target: { value } });
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

it("keeps the login in sync through typing, erasing, replacing and pasting until the user edits it", () => {
  restore = installMockVeloomClient().restore;
  render(<OfficeConnectorsPanel mode="mail" />);
  const add = () => fireEvent.click(screen.getByRole("button", { name: "添加邮箱" }));
  add();
  const address = "alice@example.com";
  const email = screen.getByLabelText("邮箱地址");
  for (let n = 1; n <= address.length; n++) {
    change(email, address.slice(0, n));
    expect(value("登录账号")).toBe(address.slice(0, n));
  }
  change(email, address.slice(0, -1));
  expect(value("登录账号")).toBe(address.slice(0, -1));
  change(email, "b@example.org");
  expect(value("登录账号")).toBe("b@example.org");
  change(screen.getByLabelText("登录账号"), "other");
  change(email, "other");
  change(email, address);
  expect(value("登录账号")).toBe("other");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  add();
  change(screen.getByLabelText("邮箱地址"), address);
  expect(value("登录账号")).toBe(address);
});

function OnboardingHarness({ open }: { open: boolean }) {
  const [preferences, setPreferences] = useState(MOCK_DEFAULT_PREFERENCES);
  const draft = useDraftProviderDefaults(preferences);
  useChatActions({
    ...draft,
    preferences,
    providers,
    activeSessionId: null,
    currentProviderId: draft.draftProviderId,
    input: "",
    attachments: [],
    quickInput: "",
    quickAttachments: [],
    quickSources: [],
  } as unknown as UseChatActionsParams);
  return (
    <>
      <output data-testid="composer">{draft.draftProviderId}</output>
      <OnboardingWizard
        open={open}
        providers={providers}
        activeProject={null}
        preferences={preferences}
        onUpdatePreferences={async (patch) =>
          setPreferences(await window.veloom.settings.setPreferences(patch))
        }
        onOpenSettingsProviders={vi.fn()}
        onPickProject={vi.fn()}
        onComplete={vi.fn()}
        onClose={vi.fn()}
      />
    </>
  );
}

it("synchronizes the empty composer and preserves deferred and independent choices through wizard reopen", async () => {
  const mock = installMockVeloomClient({
    providers: {
      getConfig: async (providerId) => ({
        providerId,
        modelConfigId: "model",
        currentModelId: "small",
        models: [
          { value: "small", name: "small" },
          { value: "custom", name: "custom" },
        ],
        thoughtConfigId: null,
        currentThoughtLevel: null,
        thoughtLevels: [],
      }),
    },
  });
  restore = mock.restore;
  const { rerender } = render(<OnboardingHarness open />);
  const reopen = () => {
    rerender(<OnboardingHarness open={false} />);
    rerender(<OnboardingHarness open />);
  };
  fireEvent.click(screen.getByRole("radio", { name: /青松/ }));
  await screen.findByText("青松 · chat");
  await waitFor(() => expect(screen.getByTestId("composer").textContent).toBe("api:talk"));
  const share = () => screen.getByRole("switch", { name: "同时用于 Loomi 主动整理" });
  fireEvent.click(share());
  await screen.findByLabelText("Loomi 整理引擎");
  reopen();
  expect(share().getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText(/稍后配置 · 暂停整理/)).toBeTruthy();
  change(screen.getByLabelText("Loomi 整理引擎"), dedicated.id);
  await screen.findByRole("option", { name: "custom" });
  change(screen.getByLabelText("Loomi 整理模型"), "custom");
  await screen.findByText("整理服务 · custom");
  reopen();
  expect(value("Loomi 整理引擎")).toBe(dedicated.id);
  expect(value("Loomi 整理模型")).toBe("custom");
  fireEvent.click(share());
  await screen.findByText("青松 · chat");
  reopen();
  expect(share().getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByLabelText("Loomi 整理引擎")).toBeNull();
});

it("keeps Loomi off when disabled and does not trigger an initial run for a deferred model", async () => {
  const state = createEmptyCoreState();
  state.options.selection.projectIds = ["p"];
  const setEnabled = vi.fn(async (enabled: boolean) => {
    state.options.enabled = enabled;
  });
  const configure = vi.fn(async () => {});
  const firstRun = vi.fn();
  const complete = vi.fn(async () => {});
  restore = installMockVeloomClient({
    loom2: { core: { overview: async () => state, setEnabled, configure } },
  }).restore;
  const wizard = (open: boolean) => (
    <OnboardingWizard
      open={open}
      initialStep={3}
      providers={providers}
      activeProject={null}
      preferences={{
        ...MOCK_DEFAULT_PREFERENCES,
        defaultProviderId: provider.id,
        loomBackgroundDeferred: true,
      }}
      onOpenSettingsProviders={vi.fn()}
      onPickProject={vi.fn()}
      onComplete={complete}
      onFirstEnableRun={firstRun}
      onClose={vi.fn()}
    />
  );
  const view = render(wizard(true));
  const toggle = () => screen.getByRole("switch", { name: "启用 Loomi" });
  await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
  fireEvent.click(toggle());
  fireEvent.click(screen.getByText("先去对话"));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  expect(configure).toHaveBeenCalledWith(
    expect.objectContaining({ automation: expect.objectContaining({ digestTime: "09:00" }) }),
    expect.any(Number)
  );
  expect(firstRun).not.toHaveBeenCalled();
  view.rerender(wizard(false));
  view.rerender(wizard(true));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(toggle());
  fireEvent.click(screen.getByText("完成并开始使用"));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
  expect(setEnabled.mock.calls).toEqual([[true], [false]]);
  expect(firstRun).not.toHaveBeenCalled();
});

const restored: ApiProviderProfile = {
  id: "talk",
  name: "青松",
  protocol: "openai-compatible",
  enabled: true,
  apiKey: "",
  credentialsUnavailable: true,
  requiresKey: true,
  baseUrl: "https://test.invalid/v1",
  models: ["chat"],
  defaultModel: "chat",
};
const unavailable: ProviderInfo = { ...provider, credentialsUnavailable: true, ready: false };

it("identifies missing credentials on the collapsed provider and on the active engine picker", async () => {
  restore = installMockVeloomClient({ providers: { listApiProfiles: async () => [restored] } }).restore;
  render(
    <>
      <SettingsProvidersSection
        providers={[unavailable]}
        initialTab="api"
        preferences={MOCK_DEFAULT_PREFERENCES}
        onUpdatePreferences={vi.fn()}
        onNotice={vi.fn()}
        onRefreshProviders={vi.fn()}
      />
      <EnginePicker
        providers={[unavailable]}
        providerId={provider.id}
        config={null}
        selectedModelId={null}
        selectedThoughtLevel={null}
        loadingConfig={false}
        onSelectProvider={vi.fn()}
        onSelectModel={vi.fn()}
        onSelectThoughtLevel={vi.fn()}
      />
    </>
  );
  const badge = await screen.findByText("待补密钥");
  expect(badge.closest("button")?.getAttribute("aria-expanded")).toBe("false");
  expect(badge.closest("button")?.querySelector(".vl-cred-dot.ready")).toBeNull();
  expect(screen.getByLabelText("测试 青松 连通性").hasAttribute("disabled")).toBe(true);
  expect(screen.getByText("青松 · 待补密钥")).toBeTruthy();
});

const project = { id: "p", name: "项目", path: "/mock", createdAt: "", lastOpenedAt: "" };
function RecoveryHarness() {
  const overlay = useOverlayModals();
  const [live, setLive] = useState([unavailable]);
  return (
    <>
      <SchedulesView
        project={project}
        providers={live}
        activeView="history"
        selectedTaskId={null}
        selectedRunId="run"
        createSignal={0}
        latestRunUpdate={null}
        onRepairCredentials={(repairProfileId) =>
          overlay.openSettings("providers", { providersTab: "api", repairProfileId })
        }
      />
      {overlay.settingsOpen && (
        <SettingsModal
          open
          onOpenChange={overlay.setSettingsOpen}
          section={overlay.settingsSection}
          onChangeSection={overlay.setSettingsSection}
          providersTab={overlay.settingsProvidersTab}
          repairProfileId={overlay.repairProfileId}
          themePreference="light"
          onChangeThemePreference={vi.fn()}
          preferences={MOCK_DEFAULT_PREFERENCES}
          onUpdatePreferences={vi.fn()}
          project={project}
          providers={live}
          onRefreshProviders={async () => setLive([provider])}
        />
      )}
    </>
  );
}

it("repairs the selected service, returns to the failed run and retries exactly once on request", async () => {
  const task = {
    id: "job",
    name: "简报",
    prompt: "汇总",
    enabled: false,
    projectId: project.id,
    providerId: provider.id,
    cron: "0 8 * * *",
    lastRunStatus: "failed",
  } as ScheduledTaskRecord;
  const run = {
    id: "run",
    taskId: task.id,
    taskName: task.name,
    projectId: project.id,
    providerId: provider.id,
    status: "failed" as const,
    startedAt: "2026-10-01T01:00:00Z",
    scheduledAt: null,
    finishedAt: null,
    summary: "",
    output: "",
    error: "凭据不可用",
  };
  const runNow = vi.fn(async () => ({ ok: true }));
  const toggle = vi.fn();
  const upsert = vi.fn(async (p: ApiProviderProfile) => [p]);
  restore = installMockVeloomClient({
    schedules: {
      list: async () => [task],
      listProjectRuns: async () => [run],
      listRuns: async () => [run],
      runNow,
      toggle,
    },
    providers: {
      listApiProfiles: async () => [{ ...restored, id: "other", name: "其他" }, restored],
      upsertApiProfile: upsert,
    },
  }).restore;
  render(<RecoveryHarness />);
  fireEvent.click(await screen.findByText("补齐密钥"));
  await screen.findByText("编辑：青松");
  const save = screen.getByRole("button", { name: "保存修改" });
  expect(save.hasAttribute("disabled")).toBe(true);
  change(screen.getByLabelText("API Key"), "fixture");
  fireEvent.click(save);
  const retry = await screen.findByRole("button", { name: "按当前任务配置重试一次" });
  expect(screen.queryByText("编辑：青松")).toBeNull();
  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: "talk", apiKey: "fixture" }));
  expect(runNow).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));
  expect(runNow).toHaveBeenCalledWith(task.id);
  expect(toggle).not.toHaveBeenCalled();
  expect(task.enabled).toBe(false);
});
