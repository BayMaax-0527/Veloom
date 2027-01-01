import { type I18nKey, t, type VeloomLocale } from "@veloom/shared/I18n.js";

export type SettingsSection =
  | "general"
  | "notifications"
  | "speech"
  | "providers"
  | "chat"
  | "templates"
  | "websearch"
  | "loomi"
  | "loomi_sources"
  | "loomi_models"
  | "security"
  | "runtime"
  | "data";

export type SettingsModelsTab = "acp" | "api" | "usage" | "channels";
/** @deprecated Legacy alias retained only for external callers outside SettingsSectionMeta. */
export type SettingsDataTab = "storage" | "network";

export interface NormalizedSettingsTarget {
  section: SettingsSection;
  modelsTab?: SettingsModelsTab;
  /** @deprecated No longer populated; retained for external type compatibility. */
  dataTab?: SettingsDataTab;
}

export interface SettingsSearchEntry {
  id: string;
  title: string;
  section: SettingsSection;
  sectionLabel: string;
  keywords: string;
  modelsTab?: SettingsModelsTab;
}

export function normalizeSettingsSection(raw?: string | null): SettingsSection {
  if (raw === "loomi" || raw === "velo" || raw === "loom") return "loomi";
  if (raw === "loomi_sources" || raw === "sources") return "loomi_sources";
  if (raw === "loomi_models") return "loomi_models";
  if (raw === "engines" || raw === "providers" || raw === "models" || raw === "usage") return "providers";
  if (raw === "agent" || raw === "chat") return "chat";
  if (raw === "speech" || raw === "voice") return "speech";
  if (raw === "templates" || raw === "prompts") return "templates";
  if (raw === "websearch" || raw === "webSearch" || raw === "search") return "websearch";
  if (raw === "runtime" || raw === "network" || raw === "env") return "runtime";
  if (raw === "general" || raw === "security" || raw === "notifications" || raw === "data") return raw;
  return "general";
}

export function normalizeSettingsTarget(raw?: string | null): NormalizedSettingsTarget {
  if (raw === "usage") return { section: "providers", modelsTab: "usage" };
  if (raw === "network" || raw === "runtime") return { section: "runtime" };
  return { section: normalizeSettingsSection(raw) };
}

interface SettingsSearchSpec {
  id: string;
  titleKey: I18nKey;
  section: SettingsSection;
  sectionLabelKey: I18nKey;
  keywords: string;
  modelsTab?: SettingsModelsTab;
}

const SETTINGS_SEARCH_SPECS: ReadonlyArray<SettingsSearchSpec> = [
  {
    id: "general-locale",
    titleKey: "settings.search.generalLocale",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "language locale english chinese zh-cn en-us i18n 语言 英文 中文 界面语言 双语", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "general-theme",
    titleKey: "settings.search.generalTheme",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "theme appearance light dark system 主题 暗黑 浅色 深色 外观", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "general-font",
    titleKey: "settings.search.generalFont",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "font size typography code 字体 字号 缩放 排版", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "general-window",
    titleKey: "settings.search.generalWindow",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "tray quit login startup close window 关闭 窗口 退出 托盘 开机", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "general-shortcuts",
    titleKey: "settings.search.generalShortcuts",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "enter cmd shortcut keymap keyboard 快捷键 发送 键盘", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "general-onboarding",
    titleKey: "settings.search.generalOnboarding",
    section: "general",
    sectionLabelKey: "settings.section.general",
    keywords: "onboarding wizard guide welcome 首次 引导 向导 欢迎", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "notifications-events",
    titleKey: "settings.search.notificationsEvents",
    section: "notifications",
    sectionLabelKey: "settings.section.notifications",
    keywords: "notify quiet hours schedule todo dnd 通知 勿扰 提醒 待办 定时任务", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-speech",
    titleKey: "settings.search.chatSpeech",
    section: "speech",
    sectionLabelKey: "settings.section.speech",
    keywords: "speech mic voice sensevoice paraformer whisper 语音 麦克风 转写 离线 识别", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "providers-acp",
    titleKey: "settings.search.providersAcp",
    section: "providers",
    sectionLabelKey: "settings.section.providers",
    modelsTab: "acp",
    keywords: "acp cli codex gemini opencode qwen agent terminal command 本机 命令行 通道", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "providers-api",
    titleKey: "settings.search.providersApi",
    section: "providers",
    sectionLabelKey: "settings.section.providers",
    modelsTab: "api",
    keywords: "api key openai gemini deepseek ollama qwen moonshot zhipu account 直连 密钥 账号 模型", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "providers-usage",
    titleKey: "settings.search.providersUsage",
    section: "providers",
    sectionLabelKey: "settings.section.providers",
    modelsTab: "usage",
    keywords: "usage token cost budget ledger 用量 费用 预算 账本 统计", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-default-model",
    titleKey: "settings.search.chatDefaultModel",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "default provider model thought codex gemini deepseek 默认 引擎 模型 思考", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-instructions",
    titleKey: "settings.search.chatInstructions",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "prompt system instructions preset 全局 指令 提示词 预设", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-privacy",
    titleKey: "sc.chat.privacyModeLabel",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "privacy redact sensitive mask local model 隐私 脱敏 敏感 遮蔽", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-compact",
    titleKey: "settings.search.chatCompact",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "compact summary rounds tool context parallel subagent 压缩 摘要 步数 上下文 并发", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-prompt-templates",
    titleKey: "settings.search.chatTemplates",
    section: "templates",
    sectionLabelKey: "settings.section.templates",
    keywords: "prompt template slash trigger weekly email contract 常用 提示词 模板 周报 邮件 合同 快捷", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-web-search",
    titleKey: "settings.search.dataWebSearch",
    section: "websearch",
    sectionLabelKey: "settings.section.websearch",
    keywords: "web search brave tavily exa searxng duckduckgo google cse grounding 联网 搜索 公开资料 引文", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-status",
    titleKey: "settings.search.loomiStatus",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "loomi loom avatar spirit species palette 脉络 智能体 形象 头像 启用 灵体", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-shortcut",
    titleKey: "settings.search.loomiShortcut",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "shortcut quick chat popup hotkey ⌥Space 小窗 热键 快捷键 速记", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-external-selection",
    titleKey: "settings.search.loomiExternalSelection",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "external selection accessibility macos hotkey text 选区 划词 辅助功能 带入 外部", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-research",
    titleKey: "sc.loomi.publicResearchLabel",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "web verification research search 联网求证 公开关键词 求证", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-background",
    titleKey: "settings.search.loomiBackground",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "background independent daemon 后台 驻留 常驻 独立", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-reminders",
    titleKey: "settings.search.loomiReminders",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "digest reminder notification cadence 简报 汇总 提醒 推送 节拍", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-ref-domain",
    titleKey: "settings.search.loomiRefDomain",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "reference todo domain work personal 引用 待办 归属域 工作 个人", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-memory",
    titleKey: "settings.search.loomiMemory",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "loomi memory preference fact forget recall 记忆 偏好 事实 忘记", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-outbound",
    titleKey: "settings.search.loomiOutbound",
    section: "loomi",
    sectionLabelKey: "settings.section.loomiOverview",
    keywords: "outbound block mail draft safety 外发 邮件 草稿 禁止 安全", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-sources",
    titleKey: "settings.search.loomiSources",
    section: "loomi_sources",
    sectionLabelKey: "settings.section.loomiSources",
    keywords: "loomi sources scope workspace mail calendar chat plugin sync 记忆 来源 范围 授权 邮箱 日历", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-models",
    titleKey: "settings.search.loomiModels",
    section: "loomi_models",
    sectionLabelKey: "settings.section.loomiModels",
    keywords: "loomi model screen organize reader 初筛 整理 模型 来源 路由 阅读器", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "security-presets",
    titleKey: "settings.search.securityPresets",
    section: "security",
    sectionLabelKey: "settings.section.security",
    keywords: "security permission read write approve 权限 安全 预设 审批 自动放行", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "security-shell",
    titleKey: "settings.search.securityShell",
    section: "security",
    sectionLabelKey: "settings.section.security",
    keywords: "shell allow deny env pem key secret 黑名单 白名单 敏感文件", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "security-mcp",
    titleKey: "settings.search.securityMcp",
    section: "security",
    sectionLabelKey: "settings.section.security",
    keywords: "mcp external trusted dir 目录 外部 信任", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "security-computer-use",
    titleKey: "settings.search.securityComputerUse",
    section: "security",
    sectionLabelKey: "settings.section.security",
    keywords: "computer use cua desktop gui screen mouse keyboard 电脑操控 桌面 自动化 屏幕", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-network",
    titleKey: "settings.search.dataNetwork",
    section: "runtime",
    sectionLabelKey: "settings.section.runtime",
    keywords: "runtime env path node python uv toolchain 环境 环境变量 工具链 自检 便携", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-storage",
    titleKey: "settings.search.dataStorage",
    section: "data",
    sectionLabelKey: "settings.section.data",
    keywords: "storage backup export restore diagnostics inbox 存储 备份 导出 恢复 清理 收集箱 诊断", // i18n-allow-cjk: bilingual-search-keywords
  },
];

export function getSettingsSearchIndex(locale?: VeloomLocale): ReadonlyArray<SettingsSearchEntry> {
  return SETTINGS_SEARCH_SPECS.map((spec) => ({
    id: spec.id,
    title: t(spec.titleKey, undefined, locale),
    section: spec.section,
    sectionLabel: t(spec.sectionLabelKey, undefined, locale),
    keywords: spec.keywords,
    ...(spec.modelsTab ? { modelsTab: spec.modelsTab } : {}),
  }));
}

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = getSettingsSearchIndex("zh-CN");
