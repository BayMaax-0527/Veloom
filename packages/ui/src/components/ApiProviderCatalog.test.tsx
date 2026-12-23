import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApiProviderProfile } from "@veloom/shared";
import { installMockVeloomClient, MOCK_DEFAULT_PREFERENCES } from "../services/VeloomClient.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { SettingsApiProfileForm } from "./SettingsApiProfileForm.js";

let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});

function mountForm(initialProfile: ApiProviderProfile | null = null) {
  const save = vi.fn(async (profile: ApiProviderProfile) => [profile]);
  restore = installMockVeloomClient({
    providers: {
      upsertApiProfile: save,
      fetchApiModels: async () => ({ ok: true, models: ["local-loaded-model"] }),
    },
  }).restore;
  render(
    <SettingsApiProfileForm
      initialProfile={initialProfile}
      keychainEncrypted
      onSaved={vi.fn()}
      onCancel={vi.fn()}
      onNotice={vi.fn()}
    />
  );
  return save;
}

it("finds vendors by current model ID and lets the user switch the new OpenAI default", async () => {
  const save = mountForm();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "gpt-6.2-sol" } });
  expect(screen.queryByText("DeepSeek")).toBeNull();
  fireEvent.click(screen.getByText("OpenAI"));
  expect(screen.getByLabelText("gpt-6-luna 是默认模型")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("将 gpt-6.2-sol 设为默认模型"));
  fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "fixture" } });
  fireEvent.click(screen.getByText("保存并启用"));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModel: "gpt-6.2-sol",
        models: ["gpt-6.2-sol", "gpt-6-luna", "gpt-6.3-astra"],
        baseUrl: "https://api.openai.com/v1",
      })
    )
  );
});

it("does not rewrite the address, credential or selected models when editing a legacy profile", async () => {
  const profile: ApiProviderProfile = {
    id: "custom-name",
    name: "Legacy",
    protocol: "openai-compatible",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    apiKey: "fixture",
    models: ["hunyuan-t1-latest", "private-id"],
    defaultModel: "hunyuan-t1-latest",
    enabled: true,
  };
  const save = mountForm(profile);
  fireEvent.click(screen.getByText("保存修改"));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining(profile)));
});

it("uses a model returned by LM Studio instead of saving a placeholder", async () => {
  const save = mountForm();
  fireEvent.click(screen.getByText(/LM Studio/));
  const button = screen.getByRole("button", { name: "保存并启用" });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByText("拉取可用模型"));
  await screen.findByLabelText("local-loaded-model 是默认模型");
  fireEvent.click(button);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ models: ["local-loaded-model"], defaultModel: "local-loaded-model" })
    )
  );
});

it("shows the built-in ACP names and connects to Ollama's OpenAI-compatible path", async () => {
  const testApiProfile = vi.fn(async () => ({ ok: true, latencyMs: 1, replyPreview: "OK" }));
  const save = vi.fn(async (profile: ApiProviderProfile) => [profile]);
  restore = installMockVeloomClient({ providers: { testApiProfile, upsertApiProfile: save } }).restore;
  render(
    <OnboardingWizard
      open
      providers={[]}
      activeProject={null}
      preferences={MOCK_DEFAULT_PREFERENCES}
      onOpenSettingsProviders={vi.fn()}
      onPickProject={vi.fn()}
      onComplete={vi.fn()}
      onClose={vi.fn()}
    />
  );
  expect(screen.getByText("Antigravity")).toBeTruthy();
  expect(screen.queryByText("Gemini CLI")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "OpenAI" }));
  expect(screen.getByText(/默认模型 gpt-6-luna/)).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Ollama 本地" }));
  fireEvent.change(screen.getByLabelText("Ollama 服务地址"), { target: { value: "http://127.0.0.1:11434" } });
  fireEvent.click(screen.getByText("验证并连接"));
  const expected = expect.objectContaining({
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    defaultModel: "qwen3:8b",
  });
  await waitFor(() => expect(save).toHaveBeenCalledWith(expected));
  expect(testApiProfile).toHaveBeenCalledWith(expected);
});
