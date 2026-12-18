import type { ApiProtocol } from "../../../shared/src/Types.js";
import type { ProviderBrandId } from "./ProviderBrandResolver.js";

export type ApiVendorGroup = "domestic" | "global" | "local" | "custom";

export interface ApiVendorPreset {
  id: string;
  label: string;
  name: string;
  group: ApiVendorGroup;
  description: string;
  protocol: ApiProtocol;
  baseUrl: string;
  models: string[];
  thoughtLevels?: string[];
  brandId?: ProviderBrandId;
  requiresApiKey?: boolean;
  isCustom?: boolean;
  apiKeyHint?: string;
  keywords?: string;
}

export const API_VENDOR_GROUPS: ReadonlyArray<{ id: ApiVendorGroup; label: string }> = [
  { id: "domestic", label: "国内主流" },
  { id: "global", label: "国际官方与聚合" },
  { id: "local", label: "本地运行" },
  { id: "custom", label: "自定义接入" },
];

export const API_VENDOR_CATALOG: ReadonlyArray<ApiVendorPreset> = [
  // 国内主流
  {
    id: "deepseek",
    label: "DeepSeek",
    name: "DeepSeek",
    group: "domestic",
    description: "deepseek-chat / reasoner / flash",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash"],
    brandId: "deepseek",
    apiKeyHint: "sk-…",
    keywords: "深度求索 r1 v3 v4 flash 多模态",
  },
  {
    id: "qwen",
    label: "通义千问",
    name: "通义千问 (DashScope)",
    group: "domestic",
    description: "阿里云百炼兼容模式",
    protocol: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-plus", "qwen-max", "qwen-turbo", "qwq-plus"],
    brandId: "qwen",
    apiKeyHint: "sk-…",
    keywords: "aliyun dashscope bailian qwen 百炼 阿里 千问",
  },
  {
    id: "moonshot",
    label: "Kimi (Moonshot)",
    name: "Moonshot Kimi",
    group: "domestic",
    description: "月之暗面 Kimi 长上下文",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
    brandId: "kimi",
    apiKeyHint: "sk-…",
    keywords: "月之暗面 kimi moonshot",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    name: "智谱 GLM",
    group: "domestic",
    description: "BigModel 开放平台",
    protocol: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-4.5", "glm-4.5-air", "glm-4-plus"],
    brandId: "zhipu",
    apiKeyHint: "智谱 API Key",
    keywords: "zhipu bigmodel chatglm glm",
  },
  {
    id: "doubao",
    label: "火山方舟 / 豆包",
    name: "火山方舟 (豆包)",
    group: "domestic",
    description: "字节跳动方舟推理接入点",
    protocol: "openai-compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-seed-1-6-250615", "deepseek-v3-250324"],
    brandId: "doubao",
    apiKeyHint: "Ark API Key",
    keywords: "volcengine ark bytedance 字节 火山 豆包",
  },
  {
    id: "siliconcloud",
    label: "硅基流动",
    name: "硅基流动 (SiliconFlow)",
    group: "domestic",
    description: "聚合 DeepSeek / Qwen 等开源模型",
    protocol: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-72B-Instruct"],
    brandId: "siliconcloud",
    apiKeyHint: "sk-…",
    keywords: "siliconflow siliconcloud 硅基",
  },
  {
    id: "minimax",
    label: "MiniMax",
    name: "MiniMax",
    group: "domestic",
    description: "MiniMax 开放平台",
    protocol: "openai-compatible",
    baseUrl: "https://api.minimax.chat/v1",
    models: ["MiniMax-M1", "MiniMax-Text-01"],
    brandId: "minimax",
    apiKeyHint: "MiniMax API Key",
    keywords: "minimax abab",
  },
  {
    id: "hunyuan",
    label: "腾讯混元",
    name: "腾讯混元",
    group: "domestic",
    description: "腾讯云混元兼容接口",
    protocol: "openai-compatible",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    models: ["hunyuan-turbos-latest", "hunyuan-t1-latest"],
    brandId: "hunyuan",
    apiKeyHint: "sk-…",
    keywords: "tencent hunyuan 腾讯 混元",
  },
  {
    id: "stepfun",
    label: "阶跃星辰",
    name: "阶跃星辰",
    group: "domestic",
    description: "Step 系列多模态与推理模型",
    protocol: "openai-compatible",
    baseUrl: "https://api.stepfun.com/v1",
    models: ["step-2-16k", "step-1-8k"],
    brandId: "stepfun",
    apiKeyHint: "StepFun API Key",
    keywords: "stepfun 阶跃",
  },

  // 国际官方与聚合
  {
    id: "openai",
    label: "OpenAI",
    name: "OpenAI",
    group: "global",
    description: "GPT-4.1 / GPT-4o / o3 系列",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4.1", "gpt-4o", "o3-mini"],
    thoughtLevels: ["low", "medium", "high"],
    brandId: "openai",
    apiKeyHint: "sk-proj-…",
    keywords: "gpt chatgpt o1 o3 o4",
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    name: "Anthropic Claude",
    group: "global",
    description: "Claude Messages 原生接口",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-3-7-sonnet-latest"],
    thoughtLevels: ["off", "low", "medium", "high"],
    brandId: "anthropic",
    apiKeyHint: "sk-ant-…",
    keywords: "claude sonnet opus haiku",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    name: "Google Gemini",
    group: "global",
    description: "Gemini Developer 原生接口",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    thoughtLevels: ["off", "low", "medium", "high"],
    brandId: "gemini",
    apiKeyHint: "AIza…",
    keywords: "google ai studio gemini flash pro",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    name: "OpenRouter",
    group: "global",
    description: "统一网关调用全球主流模型",
    protocol: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "deepseek/deepseek-r1"],
    brandId: "openrouter",
    apiKeyHint: "sk-or-v1-…",
    keywords: "router aggregator 聚合 中转",
  },
  {
    id: "xai",
    label: "xAI Grok",
    name: "xAI Grok",
    group: "global",
    description: "Grok 系列模型",
    protocol: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    models: ["grok-3", "grok-3-mini"],
    brandId: "xai",
    apiKeyHint: "xai-…",
    keywords: "grok xai",
  },
  {
    id: "mistral",
    label: "Mistral",
    name: "Mistral AI",
    group: "global",
    description: "Mistral / Codestral",
    protocol: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    models: ["mistral-large-latest", "codestral-latest"],
    brandId: "mistral",
    apiKeyHint: "Mistral API Key",
    keywords: "mistral codestral",
  },
  {
    id: "opencode",
    label: "OpenCode",
    name: "OpenCode Zen",
    group: "global",
    description: "OpenCode 官方聚合接口",
    protocol: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/v1",
    models: ["claude-sonnet-4-5", "gpt-5"],
    brandId: "opencode",
    apiKeyHint: "OpenCode API Key",
    keywords: "opencode zen go",
  },

  // 本地运行
  {
    id: "ollama",
    label: "Ollama 本地",
    name: "Ollama Local",
    group: "local",
    description: "本机 11434 端口，无需密钥",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: ["qwen2.5:14b", "deepseek-r1:14b"],
    brandId: "ollama",
    requiresApiKey: false,
    apiKeyHint: "本地免密钥（可留空）",
    keywords: "local ollama 离线 本地",
  },
  {
    id: "lmstudio",
    label: "LM Studio 本地",
    name: "LM Studio",
    group: "local",
    description: "本机 1234 端口，无需密钥",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    models: ["local-model"],
    requiresApiKey: false,
    apiKeyHint: "本地免密钥（可留空）",
    keywords: "local lmstudio 离线 本地",
  },

  // 自定义接入
  {
    id: "custom-openai",
    label: "自定义 OpenAI 兼容",
    name: "",
    group: "custom",
    description: "自建网关、中转站或企业内网兼容接口",
    protocol: "openai-compatible",
    baseUrl: "",
    models: [],
    isCustom: true,
    apiKeyHint: "填写网关 API Key",
    keywords: "custom relay proxy oneapi newapi 中转 自定义 网关",
  },
  {
    id: "custom-anthropic",
    label: "自定义 Anthropic",
    name: "",
    group: "custom",
    description: "兼容 Anthropic Messages 协议的自定义地址",
    protocol: "anthropic",
    baseUrl: "",
    models: [],
    thoughtLevels: ["off", "low", "medium", "high"],
    isCustom: true,
    apiKeyHint: "填写 Anthropic 协议密钥",
    keywords: "custom claude anthropic 中转 自定义",
  },
  {
    id: "custom-gemini",
    label: "自定义 Gemini",
    name: "",
    group: "custom",
    description: "兼容 Google Gemini REST 协议的自定义地址",
    protocol: "gemini",
    baseUrl: "",
    models: [],
    thoughtLevels: ["off", "low", "medium", "high"],
    isCustom: true,
    apiKeyHint: "填写 Gemini 协议密钥",
    keywords: "custom gemini google 中转 自定义",
  },
];

export function findVendorPresetByBaseUrl(baseUrl?: string | null): ApiVendorPreset | undefined {
  if (!baseUrl) return undefined;
  const clean = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!clean) return undefined;
  return API_VENDOR_CATALOG.find((p) => !p.isCustom && p.baseUrl.replace(/\/+$/, "").toLowerCase() === clean);
}

export function detectProtocolFromUrl(rawUrl: string): ApiProtocol | null {
  const trimmed = rawUrl.trim().toLowerCase();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    const path = parsed.pathname;
    if (host === "api.anthropic.com" || host.endsWith(".anthropic.com") || /\/messages\/?$/.test(path)) {
      return "anthropic";
    }
    if (
      host === "generativelanguage.googleapis.com" ||
      host.endsWith(".googleapis.com") ||
      /\/v1beta\/models\b/.test(path)
    ) {
      return "gemini";
    }
    if (/\/chat\/completions\/?$/.test(path) || /\/responses\/?$/.test(path)) {
      return "openai-compatible";
    }
  } catch {
    return null;
  }
  return null;
}

export function sanitizeDraftBaseUrl(
  rawUrl: string,
  protocol: ApiProtocol
): { url: string; stripped?: string } {
  const clean = rawUrl.trim().replace(/\/+$/, "");
  if (!clean) return { url: "" };
  const patterns =
    protocol === "anthropic"
      ? [/\/messages$/i, /\/models$/i]
      : protocol === "gemini"
        ? [/\/models\/[^/?#]+:(?:streamGenerateContent|generateContent)$/i, /\/models$/i]
        : [
            /\/chat\/completions$/i,
            /\/responses$/i,
            /\/completions$/i,
            /\/audio\/transcriptions$/i,
            /\/models$/i,
          ];
  for (const pattern of patterns) {
    const match = clean.match(pattern);
    if (match) {
      const next = clean.slice(0, clean.length - match[0].length).replace(/\/+$/, "");
      if (next) return { url: next, stripped: match[0] };
    }
  }
  return { url: clean };
}
