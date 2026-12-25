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

const { normalizeSettingsSection, normalizeSettingsTarget } = await import(
  "../packages/ui/src/components/SettingsView.js"
);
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
const { SettingsLoomiModelsSection, SettingsLoomiSection } = await import(
  "../packages/ui/src/components/SettingsLoomiSection.js"
);
const { SettingsNetworkEnvSection } = await import(
  "../packages/ui/src/components/SettingsNetworkEnvSection.js"
);
const { SettingsApiProfileForm } = await import("../packages/ui/src/components/SettingsApiProfileForm.js");
hooks.deregister();

test("normalizeSettingsSection and normalizeSettingsTarget map legacy section ids cleanly to the 13-section 4-group IA", () => {
  assert.equal(normalizeSettingsSection("engines"), "providers");
  assert.equal(normalizeSettingsSection("providers"), "providers");
  assert.equal(normalizeSettingsSection("usage"), "providers");
  assert.equal(normalizeSettingsSection("agent"), "chat");
  assert.equal(normalizeSettingsSection("chat"), "chat");
  assert.equal(normalizeSettingsSection("speech"), "speech");
  assert.equal(normalizeSettingsSection("templates"), "templates");
  assert.equal(normalizeSettingsSection("websearch"), "websearch");
  assert.equal(normalizeSettingsSection("loom"), "loomi");
  assert.equal(normalizeSettingsSection("velo"), "loomi");
  assert.equal(normalizeSettingsSection("loomi"), "loomi");
  assert.equal(normalizeSettingsSection("loomi_sources"), "loomi_sources");
  assert.equal(normalizeSettingsSection("loomi_models"), "loomi_models");
  assert.equal(normalizeSettingsSection("network"), "runtime");
  assert.equal(normalizeSettingsSection("runtime"), "runtime");
  assert.equal(normalizeSettingsSection("data"), "data");
  assert.equal(normalizeSettingsSection("unknown"), "general");
  assert.equal(normalizeSettingsSection(undefined), "general");

  assert.deepEqual(normalizeSettingsTarget("usage"), { section: "providers", modelsTab: "usage" });
  assert.deepEqual(normalizeSettingsTarget("network"), { section: "runtime" });
  assert.deepEqual(normalizeSettingsTarget("loom"), { section: "loomi" });
});

test("SettingsLoomiSection and SettingsLoomiModelsSection cleanly separate Loomi overview/behavior from models/readers", () => {
  const overviewHtml = renderToStaticMarkup(
    createElement(SettingsLoomiSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
      onOpenLoomiScope: () => {},
      onNotice: () => {},
    })
  );
  assert.match(overviewHtml, /Loomi 主动助理/);
  assert.match(overviewHtml, /打开视野/);
  assert.match(overviewHtml, /提醒节拍.*及时提醒.*每天汇总/);
  assert.match(overviewHtml, /新对话默认开启「Loomi」引用/);
  assert.match(overviewHtml, /快捷新建待办默认归属域/);
  assert.match(overviewHtml, /禁止 Loomi 外发消息和邮件/);
  assert.doesNotMatch(overviewHtml, /Loomi 模型.*初筛模型/);

  const modelsHtml = renderToStaticMarkup(
    createElement(SettingsLoomiModelsSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      providers: [],
      onUpdatePreferences: async () => {},
      onOpenProviders: () => {},
      onNotice: () => {},
    })
  );
  assert.match(modelsHtml, /Loomi 模型.*初筛模型.*整理模型/);
  assert.match(modelsHtml, /管理接入通道/);
});

test("SettingsProvidersSection focuses cleanly on ACP, Direct API, and Usage without Loomi model clutter", () => {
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
  assert.match(acpHtml, /用量与预算/);
  assert.doesNotMatch(acpHtml, /Loomi 模型/);
  assert.doesNotMatch(acpHtml, /设置为默认引擎/);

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

test("SettingsChatAgentSection focuses on chat defaults, instructions, execution concurrency, and compaction without speech/template clutter", () => {
  const html = renderToStaticMarkup(
    createElement(SettingsChatAgentSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      providers: [],
      onUpdatePreferences: async () => {},
      onOpenProviders: () => {},
    })
  );
  assert.match(html, /默认对话模型/);
  assert.match(html, /管理接入通道/);
  assert.match(html, /全局自定义指令/);
  assert.doesNotMatch(html, /离线语音包状态/);
  assert.match(html, /长对话上下文与执行上限/);
  assert.match(html, /自动上下文压缩/);
  assert.match(html, /对话摘要与上下文压缩专用模型/);
  assert.match(html, /单轮最大工具调用步数/);
  assert.doesNotMatch(html, /脉络整理模型/);
  assert.doesNotMatch(html, /快捷新建待办默认归属域/);

  const runtimeHtml = renderToStaticMarkup(
    createElement(SettingsNetworkEnvSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
    })
  );
  assert.match(runtimeHtml, /运行环境/);
  assert.match(runtimeHtml, /本机运行环境自检/);
  assert.doesNotMatch(runtimeHtml, /网络代理|启用应用内网络代理/);
});

test("SettingsGeneralSection stays focused on appearance/window/shortcuts; Speech hides local pack in cloud mode; Notifications stays calm", () => {
  const generalHtml = renderToStaticMarkup(
    createElement(SettingsGeneralSection, {
      themePreference: "system",
      onChangeThemePreference: () => {},
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
    })
  );
  assert.match(generalHtml, /外观与排版/);
  assert.match(generalHtml, /窗口与交互/);
  assert.match(generalHtml, /全部键盘快捷键/);
  assert.doesNotMatch(generalHtml, /快捷新建待办默认归属域/);

  const speechHtml = renderToStaticMarkup(
    createElement(SettingsSpeechSection, {
      embedded: true,
      preferences: {
        ...DEFAULT_APP_PREFERENCES,
        speech: { ...DEFAULT_APP_PREFERENCES.speech!, engine: "cloud_api" },
      },
      onUpdatePreferences: async () => {},
      onOpenApiProviders: () => {},
    })
  );
  assert.doesNotMatch(speechHtml, /离线语音包状态/);
  assert.doesNotMatch(speechHtml, /脉络术语词表增强/);
  assert.match(speechHtml, /前往模型与用量/);

  const notifHtml = renderToStaticMarkup(
    createElement(SettingsNotificationsSection, {
      preferences: DEFAULT_APP_PREFERENCES,
      onUpdatePreferences: async () => {},
      onOpenLoomi: () => {},
    })
  );
  assert.match(notifHtml, /桌面事件通知/);
  assert.match(notifHtml, /勿扰时段/);
  assert.match(notifHtml, /前往 Loomi 设置/);
});

test("ApiProviderCatalog and SettingsApiProfileForm provide grouped vendors, URL normalization, and progressive disclosure", () => {
  assert.equal(API_VENDOR_GROUPS.length, 4);
  assert.ok(API_VENDOR_CATALOG.length >= 16);
  assert.equal(detectProtocolFromUrl("https://api.anthropic.com/v1/messages"), null);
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
  assert.doesNotMatch(pickerHtml, /Anthropic|Claude/i);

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
  assert.match(configHtml, /deepseek-flash/);
  assert.doesNotMatch(configHtml, /deepseek-chat|deepseek-reasoner/);
  assert.match(configHtml, /高级连接设置/);
  assert.doesNotMatch(configHtml, /<details[^>]*class="[^"]*vl-api-advanced[^"]*"[^>]*open/);
});
