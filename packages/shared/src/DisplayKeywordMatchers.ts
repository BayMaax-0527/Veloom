export type SharedProviderBrandId =
  | "antigravity"
  | "gemini"
  | "openai"
  | "deepseek"
  | "qwen"
  | "kimi"
  | "copilot"
  | "opencode"
  | "openrouter"
  | "ollama"
  | "zhipu"
  | "minimax"
  | "xai"
  | "mistral"
  | "doubao"
  | "cursor"
  | "siliconcloud"
  | "hunyuan"
  | "spark"
  | "stepfun"
  | "baichuan";

interface BrandKeywordRule {
  brand: SharedProviderBrandId;
  wordTokens: readonly string[];
  substrings?: readonly string[];
}

const BRAND_KEYWORD_RULES: readonly BrandKeywordRule[] = [
  { brand: "antigravity", wordTokens: ["antigravity"] },
  { brand: "deepseek", wordTokens: ["deepseek"], substrings: ["深度求索"] },
  { brand: "openrouter", wordTokens: ["openrouter"] },
  { brand: "ollama", wordTokens: ["ollama"] },
  { brand: "copilot", wordTokens: ["copilot"] },
  { brand: "opencode", wordTokens: ["opencode"] },
  { brand: "cursor", wordTokens: ["cursor"] },
  { brand: "gemini", wordTokens: ["gemini"] },
  { brand: "openai", wordTokens: ["openai", "codex", "chatgpt"] },
  { brand: "qwen", wordTokens: ["qwen", "dashscope"], substrings: ["通义千问", "千问"] },
  { brand: "kimi", wordTokens: ["kimi", "moonshot"], substrings: ["月之暗面"] },
  { brand: "zhipu", wordTokens: ["zhipu", "chatglm", "glm"], substrings: ["智谱"] },
  { brand: "minimax", wordTokens: ["minimax"] },
  { brand: "xai", wordTokens: ["grok", "xai"] },
  { brand: "mistral", wordTokens: ["mistral"] },
  { brand: "doubao", wordTokens: ["doubao", "volcengine", "ark"], substrings: ["豆包", "火山方舟"] },
  { brand: "siliconcloud", wordTokens: ["siliconflow", "siliconcloud"], substrings: ["硅基流动"] },
  { brand: "hunyuan", wordTokens: ["hunyuan"], substrings: ["混元"] },
  { brand: "spark", wordTokens: ["spark"], substrings: ["讯飞星火", "星火"] },
  { brand: "stepfun", wordTokens: ["stepfun"], substrings: ["阶跃星辰"] },
  { brand: "baichuan", wordTokens: ["baichuan"], substrings: ["百川"] },
];

const ASCII_WORD_RE = /[a-z0-9]+/g;

export function matchProviderBrandByKeywords(text?: string | null): SharedProviderBrandId | null {
  if (!text) return null;
  const low = text.trim().toLowerCase();
  if (!low) return null;
  const words = new Set(low.match(ASCII_WORD_RE) ?? []);
  for (const rule of BRAND_KEYWORD_RULES) {
    if (rule.wordTokens.some((token) => words.has(token))) return rule.brand;
    if (rule.substrings?.some((sub) => low.includes(sub))) return rule.brand;
  }
  return null;
}

export type PluginUnifiedCategoryKey =
  | "pc.cat.cloud"
  | "pc.cat.design"
  | "pc.cat.knowledge"
  | "pc.cat.dev"
  | "pc.cat.collab"
  | "pc.cat.data"
  | "pc.cat.search"
  | "pc.cat.other";

const PLUGIN_CATEGORY_KEYWORDS: ReadonlyArray<{
  key: PluginUnifiedCategoryKey;
  substrings: readonly string[];
}> = [
  {
    key: "pc.cat.cloud",
    substrings: ["cloud", "infra", "devops", "security", "monitor", "运维", "安全", "云服务"],
  },
  {
    key: "pc.cat.design",
    substrings: [
      "design",
      "creativ",
      "media",
      "image",
      "video",
      "audio",
      "visual",
      "设计",
      "影音",
      "媒体",
      "创意",
    ],
  },
  {
    key: "pc.cat.knowledge",
    substrings: [
      "doc",
      "wiki",
      "knowledge",
      "note",
      "research",
      "education",
      "writing",
      "文档",
      "知识",
      "笔记",
      "研究",
    ],
  },
  {
    key: "pc.cat.dev",
    substrings: [
      "dev",
      "code",
      "coding",
      "engineer",
      "git",
      "terminal",
      "build",
      "test",
      "开发",
      "代码",
      "编程",
    ],
  },
  {
    key: "pc.cat.collab",
    substrings: [
      "productiv",
      "comm",
      "collab",
      "office",
      "mail",
      "calendar",
      "crm",
      "sales",
      "support",
      "business",
      "market",
      "办公",
      "工作效率",
      "协作",
    ],
  },
  {
    key: "pc.cat.data",
    substrings: ["data", "analytic", "sql", "finance", "payment", "数据", "分析", "金融"],
  },
  {
    key: "pc.cat.search",
    substrings: ["search", "web", "news", "travel", "map", "搜索", "联网", "地理"],
  },
];

export function matchPluginCategoryKey(rawCategory: string): PluginUnifiedCategoryKey {
  const low = (rawCategory || "").trim().toLowerCase();
  if (!low) return "pc.cat.other";
  for (const rule of PLUGIN_CATEGORY_KEYWORDS) {
    if (rule.substrings.some((sub) => low.includes(sub))) {
      return rule.key;
    }
  }
  return "pc.cat.other";
}
