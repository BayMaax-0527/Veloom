import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import {
  API_VENDOR_CATALOG,
  API_VENDOR_GROUPS,
  detectProtocolFromUrl,
  sanitizeDraftBaseUrl,
} from "../packages/ui/src/components/ApiProviderCatalog.js";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith(".css")
      ? { url: "data:text/javascript,export default {};", shortCircuit: true }
      : next(specifier, context);
  },
});

const { normalizeSettingsSection } = await import("../packages/ui/src/components/SettingsView.js");
const { SettingsProvidersSection } = await import(
  "../packages/ui/src/components/SettingsProvidersSection.js"
);
const { SettingsChatAgentSection } = await import(
  "../packages/ui/src/components/SettingsChatAgentSection.js"
);
const { SettingsGeneralSection } = await import("../packages/ui/src/components/SettingsGeneralSection.js");
const { SettingsSpeechSection } = await import("../packages/ui/src/components/SettingsSpeechSection.js");
const { SettingsNotificationsSection } = await import(
  "../packages/ui/src/components/SettingsNotificationsSection.js"
);
const { SettingsApiProfileForm } = await import("../packages/ui/src/components/SettingsApiProfileForm.js");
hooks.deregister();

test("normalizeSettingsSection maps legacy section ids and preserves all redesigned sections", () => {
  assert.equal(normalizeSettingsSection("engines"), "providers");
  assert.equal(normalizeSettingsSection("agent"), "chat");
  assert.equal(normalizeSettingsSection("providers"), "providers");
  assert.equal(normalizeSettingsSection("chat"), "chat");
  assert.equal(normalizeSettingsSection("loom"), "providers");
  assert.equal(normalizeSettingsSection("speech"), "speech");
  assert.equal(normalizeSettingsSection("unknown"), "general");
  assert.equal(normalizeSettingsSection(undefined), "general");
});

test("SettingsProvidersSection exposes Velo models with ACP and API without duplicating chat preferences", () => {
  const acpHtml = renderToStaticMarkup(
    createElement(SettingsProvidersSection, {
      initialTab: "acp",
      preferences: DEFAULT_APP_PREFERENCES,
      providers: [],
      onUpdatePreferences: async () => {},
      onRefreshProviders: async () => {},
      onNotice: () => {},
    })
  );
  assert.match(acpHtml, /本机 CLI \(ACP\)/);
  assert.match(acpHtml, /直连 API/);
  assert.match(acpHtml, /Velo 模型.*初筛模型.*整理模型/);
  assert.doesNotMatch(acpHtml, /设置为默认引擎/);
  assert.doesNotMatch(acpHtml, /脉络整理模型/);
  assert.doesNotMatch(acpHtml, /对话摘要与上下文压缩专用模型/);

  const apiHtml = renderToStaticMarkup(
    createElement(SettingsProvidersSection, {
      initialTab: "api",
      preferences: DEFAULT_APP_PREFERENCES,
      providers: [],
      onUpdatePreferences: async () => {},
      onRefreshProviders: async () => {},
      onNotice: () => {},
    })
  );
  assert.match(apiHtml, /DeepSeek/);
  assert.match(apiHtml, /智谱 GLM/);
  assert.match(apiHtml, /查看全部 20\+ 厂商或接入自定义兼容网关/);
});

test("SettingsChatAgentSection unites chat defaults, instructions, compaction, and summary model", () => {
  const html = renderToStaticMarkup(
    createElement(SettingsChatAgentSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      providers: [],
      onUpdatePreferences: async () => {},
      onOpenProviders: () => {},
    })
  );
  assert.match(html, /默认对话模型/);
  assert.match(html, /管理模型服务/);
  assert.match(html, /全局自定义指令/);
  assert.match(html, /自动上下文压缩/);
  assert.match(html, /对话摘要与上下文压缩专用模型/);
  assert.match(html, /单轮最大工具调用步数/);
  assert.doesNotMatch(html, /脉络整理模型/);
  assert.doesNotMatch(html, /快捷新建待办默认归属域/);
});

test("SettingsGeneralSection owns default todo domain; Speech removes dead glossary switch; Notifications owns Velo delivery timing", () => {
  const generalHtml = renderToStaticMarkup(
    createElement(SettingsGeneralSection, {
      themePreference: "system",
      onChangeThemePreference: () => {},
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
    })
  );
  assert.match(generalHtml, /快捷新建待办默认归属域/);

  const speechHtml = renderToStaticMarkup(
    createElement(SettingsSpeechSection, {
      preferences: {
        ...DEFAULT_APP_PREFERENCES,
        speech: { ...DEFAULT_APP_PREFERENCES.speech!, engine: "cloud_api" },
      },
      onUpdatePreferences: async () => {},
      onOpenApiProviders: () => {},
    })
  );
  assert.doesNotMatch(speechHtml, /脉络术语词表增强/);
  assert.match(speechHtml, /前往模型服务/);

  const notifHtml = renderToStaticMarkup(
    createElement(SettingsNotificationsSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
    })
  );
  assert.match(notifHtml, /Velo 提醒.*及时提醒.*每天汇总.*Velo 桌面提醒/);
  assert.doesNotMatch(notifHtml, /前往设置/);
});

test("ApiProviderCatalog and SettingsApiProfileForm provide grouped vendors, URL normalization, and progressive disclosure", () => {
  assert.equal(API_VENDOR_GROUPS.length, 4);
  assert.ok(API_VENDOR_CATALOG.length >= 18);
  assert.equal(detectProtocolFromUrl("https://api.anthropic.com/v1/messages"), "anthropic");
  assert.equal(detectProtocolFromUrl("https://generativelanguage.googleapis.com/v1beta/models"), "gemini");
  assert.equal(detectProtocolFromUrl("https://example.test/v1/chat/completions"), "openai-compatible");
  assert.deepEqual(sanitizeDraftBaseUrl("https://api.openai.com/v1/chat/completions", "openai-compatible"), {
    url: "https://api.openai.com/v1",
    stripped: "/chat/completions",
  });

  const pickerHtml = renderToStaticMarkup(
    createElement(SettingsApiProfileForm, {
      initialProfile: null,
      keychainEncrypted: true,
      onCancel: () => {},
      onSaved: async () => {},
      onNotice: () => {},
    })
  );
  assert.match(pickerHtml, /选择模型服务厂商/);
  assert.match(pickerHtml, /国内主流/);
  assert.match(pickerHtml, /硅基流动/);
  assert.match(pickerHtml, /LM Studio/);

  const deepseek = API_VENDOR_CATALOG.find((v) => v.id === "deepseek")!;
  const configHtml = renderToStaticMarkup(
    createElement(SettingsApiProfileForm, {
      initialProfile: null,
      initialPreset: deepseek,
      keychainEncrypted: true,
      onCancel: () => {},
      onSaved: async () => {},
      onNotice: () => {},
    })
  );
  assert.match(configHtml, /拉取可用模型/);
  assert.match(configHtml, /deepseek-chat/);
  assert.match(configHtml, /高级连接设置/);
  // Preset collapses advanced details by default
  assert.doesNotMatch(configHtml, /<details[^>]*class="[^"]*vl-api-advanced[^"]*"[^>]*open/);
});
