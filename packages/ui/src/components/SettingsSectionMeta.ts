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

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = [
  {
    id: "general-theme",
    title: "界面外观（浅色 / 深色 / 跟随系统）",
    section: "general",
    sectionLabel: "常规",
    keywords: "theme appearance light dark 主题 暗黑 浅色 深色 外观",
  },
  {
    id: "general-font",
    title: "正文字号与代码字号",
    section: "general",
    sectionLabel: "常规",
    keywords: "font size typography 字体 字号 缩放 排版",
  },
  {
    id: "general-window",
    title: "托盘常驻、关闭主窗口与开机自动启动",
    section: "general",
    sectionLabel: "常规",
    keywords: "tray quit login startup 关闭 窗口 退出 托盘 开机",
  },
  {
    id: "general-shortcuts",
    title: "发送快捷键与全部键盘快捷键",
    section: "general",
    sectionLabel: "常规",
    keywords: "enter cmd shortcut 快捷键 发送 键盘",
  },
  {
    id: "general-onboarding",
    title: "重新打开欢迎引导向导",
    section: "general",
    sectionLabel: "常规",
    keywords: "onboarding wizard guide 首次 引导 向导 欢迎",
  },
  {
    id: "loomi-status",
    title: "Loomi 总开关、灵体配色与形象",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "loomi loom avatar spirit species palette 脉络 智能体 形象 头像 启用 灵体",
  },
  {
    id: "loomi-models",
    title: "Loomi 初筛模型、整理模型与按来源路由",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "loomi model screen organize reader 初筛 整理 模型 来源 路由",
  },
  {
    id: "loomi-shortcut",
    title: "Loomi 对话小窗全局快捷键",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "shortcut quick chat ⌥Space 小窗 热键 快捷键 速记",
  },
  {
    id: "loomi-background",
    title: "退出 Veloom 后独立后台运行 Loomi",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "background independent 后台 驻留 常驻 独立",
  },
  {
    id: "loomi-reminders",
    title: "Loomi 提醒节拍（及时提醒 / 每天汇总）与桌面提醒",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "digest reminder notification 简报 汇总 提醒 推送 节拍",
  },
  {
    id: "loomi-ref-domain",
    title: "新对话默认开启 Loomi 引用与快捷待办默认归属域",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "reference todo domain work personal 引用 待办 归属域 工作 个人",
  },
  {
    id: "loomi-outbound",
    title: "禁止 Loomi 外发消息和邮件",
    section: "loomi",
    sectionLabel: "Loomi",
    keywords: "outbound block mail draft 外发 邮件 草稿 禁止 安全",
  },
  {
    id: "chat-default-model",
    title: "默认对话引擎、模型、思考强度与 ACP 模式",
    section: "chat",
    sectionLabel: "对话与输入",
    keywords: "default provider model thought codex gemini deepseek 默认 引擎 模型 思考",
  },
  {
    id: "chat-instructions",
    title: "全局自定义指令与预设模板",
    section: "chat",
    sectionLabel: "对话与输入",
    keywords: "prompt system instructions preset 全局 指令 提示词 预设",
  },
  {
    id: "chat-prompt-templates",
    title: "常用提示词模板（/trigger 快捷展开与变量槽位）",
    section: "chat",
    sectionLabel: "对话与输入",
    keywords: "prompt template slash trigger weekly email contract 常用 提示词 模板 周报 邮件 合同 快捷",
  },
  {
    id: "chat-speech",
    title: "语音输入（本机离线 SenseVoice / 云端直连转写）",
    section: "chat",
    sectionLabel: "对话与输入",
    keywords: "speech mic voice sensevoice whisper 语音 麦克风 转写 离线 识别",
  },
  {
    id: "chat-compact",
    title: "自动上下文压缩、摘要专用模型与单轮工具步数上限",
    section: "chat",
    sectionLabel: "对话与输入",
    keywords: "compact summary rounds tool context 压缩 摘要 步数 上下文",
  },
  {
    id: "providers-channels",
    title: "本机 CLI (ACP) 与直连 API 接入通道",
    section: "providers",
    sectionLabel: "模型与用量",
    modelsTab: "channels",
    keywords: "acp cli api key openai gemini deepseek ollama 模型 服务 通道 密钥",
  },
  {
    id: "providers-usage",
    title: "Token 用量统计、各引擎占比与费用预算上限",
    section: "providers",
    sectionLabel: "模型与用量",
    modelsTab: "usage",
    keywords: "usage token cost budget ledger 用量 费用 预算 账本 统计",
  },
  {
    id: "security-presets",
    title: "安全档位预设与基础工作区读写策略",
    section: "security",
    sectionLabel: "权限与安全",
    keywords: "security permission read write approve 权限 安全 预设 审批 自动放行",
  },
  {
    id: "security-shell",
    title: "Shell 命令黑 / 白名单与受保护敏感文件规则",
    section: "security",
    sectionLabel: "权限与安全",
    keywords: "shell allow deny env pem key secret 黑名单 白名单 敏感文件",
  },
  {
    id: "security-mcp",
    title: "外部 MCP 工具边界与项目外只读信任目录",
    section: "security",
    sectionLabel: "权限与安全",
    keywords: "mcp external trusted dir 目录 外部 信任",
  },
  {
    id: "notifications-events",
    title: "桌面事件通知（对话 / 定时任务 / 审批 / 待办）与勿扰时段",
    section: "notifications",
    sectionLabel: "通知与勿扰",
    keywords: "notify quiet hours schedule todo 通知 勿扰 提醒 待办 定时任务",
  },
  {
    id: "data-storage",
    title: "本地存储占用、清理缓存、自动脱敏备份与 Loomi 本机记录",
    section: "data",
    sectionLabel: "数据与环境",
    dataTab: "storage",
    keywords: "storage backup export restore diagnostics inbox 存储 备份 导出 恢复 清理 收集箱 诊断",
  },
  {
    id: "data-network",
    title: "网络代理、本机运行环境自检、PATH 与自定义环境变量",
    section: "data",
    sectionLabel: "数据与环境",
    dataTab: "network",
    keywords: "proxy network env path node python 代理 网络 环境变量 工具链 自检",
  },
  {
    id: "data-web-search",
    title: "公开资料联网搜索与搜索源配置（Brave / Tavily / Exa / SearXNG / 免 Key）",
    section: "data",
    sectionLabel: "数据与环境",
    dataTab: "network",
    keywords: "web search brave tavily exa searxng duckduckgo google cse grounding 联网 搜索 公开资料 引文",
  },
];
