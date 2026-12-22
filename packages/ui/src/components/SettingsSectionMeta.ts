import { type I18nKey, t, type VeloomLocale } from "@veloom/shared/I18n.js";

export type SettingsSection =
  "general" | "loomi" | "chat" | "providers" | "security" | "notifications" | "data";

export type SettingsModelsTab = "channels" | "usage";
export type SettingsDataTab = "storage" | "network";

export interface NormalizedSettingsTarget {
  section: SettingsSection;
  modelsTab?: SettingsModelsTab;
  dataTab?: SettingsDataTab;
}

export interface SettingsSearchEntry {
  id: string;
  title: string;
  section: SettingsSection;
  sectionLabel: string;
  keywords: string;
  modelsTab?: SettingsModelsTab;
  dataTab?: SettingsDataTab;
}

export function normalizeSettingsSection(raw?: string | null): SettingsSection {
  if (raw === "loomi" || raw === "velo" || raw === "loom") return "loomi";
  if (raw === "engines" || raw === "providers" || raw === "models" || raw === "usage") return "providers";
  if (raw === "agent" || raw === "chat" || raw === "speech") return "chat";
  if (raw === "network" || raw === "data") return "data";
  if (raw === "general" || raw === "security" || raw === "notifications") return raw;
  return "general";
}

export function normalizeSettingsTarget(raw?: string | null): NormalizedSettingsTarget {
  if (raw === "usage") return { section: "providers", modelsTab: "usage" };
  if (raw === "network") return { section: "data", dataTab: "network" };
  return { section: normalizeSettingsSection(raw) };
}

interface SettingsSearchSpec {
  id: string;
  titleKey: I18nKey;
  section: SettingsSection;
  sectionLabelKey: I18nKey;
  keywords: string;
  modelsTab?: SettingsModelsTab;
  dataTab?: SettingsDataTab;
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
    id: "loomi-status",
    titleKey: "settings.search.loomiStatus",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "loomi loom avatar spirit species palette 脉络 智能体 形象 头像 启用 灵体", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-models",
    titleKey: "settings.search.loomiModels",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "loomi model screen organize reader 初筛 整理 模型 来源 路由", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-shortcut",
    titleKey: "settings.search.loomiShortcut",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "shortcut quick chat popup hotkey ⌥Space 小窗 热键 快捷键 速记", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-external-selection",
    titleKey: "settings.search.loomiExternalSelection",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "external selection accessibility macos hotkey text 选区 划词 辅助功能 带入 外部", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-background",
    titleKey: "settings.search.loomiBackground",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "background independent daemon 后台 驻留 常驻 独立", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-reminders",
    titleKey: "settings.search.loomiReminders",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "digest reminder notification cadence 简报 汇总 提醒 推送 节拍", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-ref-domain",
    titleKey: "settings.search.loomiRefDomain",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "reference todo domain work personal 引用 待办 归属域 工作 个人", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "loomi-outbound",
    titleKey: "settings.search.loomiOutbound",
    section: "loomi",
    sectionLabelKey: "settings.section.loomi",
    keywords: "outbound block mail draft safety 外发 邮件 草稿 禁止 安全", // i18n-allow-cjk: bilingual-search-keywords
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
    id: "chat-prompt-templates",
    titleKey: "settings.search.chatTemplates",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "prompt template slash trigger weekly email contract 常用 提示词 模板 周报 邮件 合同 快捷", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-speech",
    titleKey: "settings.search.chatSpeech",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "speech mic voice sensevoice whisper 语音 麦克风 转写 离线 识别", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "chat-compact",
    titleKey: "settings.search.chatCompact",
    section: "chat",
    sectionLabelKey: "settings.section.chat",
    keywords: "compact summary rounds tool context 压缩 摘要 步数 上下文", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "providers-channels",
    titleKey: "settings.search.providersChannels",
    section: "providers",
    sectionLabelKey: "settings.section.providers",
    modelsTab: "channels",
    keywords: "acp cli api key openai gemini deepseek ollama account 模型 服务 通道 密钥 账号", // i18n-allow-cjk: bilingual-search-keywords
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
    id: "notifications-events",
    titleKey: "settings.search.notificationsEvents",
    section: "notifications",
    sectionLabelKey: "settings.section.notifications",
    keywords: "notify quiet hours schedule todo dnd 通知 勿扰 提醒 待办 定时任务", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-storage",
    titleKey: "settings.search.dataStorage",
    section: "data",
    sectionLabelKey: "settings.section.data",
    dataTab: "storage",
    keywords: "storage backup export restore diagnostics inbox 存储 备份 导出 恢复 清理 收集箱 诊断", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-network",
    titleKey: "settings.search.dataNetwork",
    section: "data",
    sectionLabelKey: "settings.section.data",
    dataTab: "network",
    keywords: "proxy network env path node python 代理 网络 环境变量 工具链 自检", // i18n-allow-cjk: bilingual-search-keywords
  },
  {
    id: "data-web-search",
    titleKey: "settings.search.dataWebSearch",
    section: "data",
    sectionLabelKey: "settings.section.data",
    dataTab: "network",
    keywords: "web search brave tavily exa searxng duckduckgo google cse grounding 联网 搜索 公开资料 引文", // i18n-allow-cjk: bilingual-search-keywords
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
    ...(spec.dataTab ? { dataTab: spec.dataTab } : {}),
  }));
}

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = getSettingsSearchIndex("zh-CN");
