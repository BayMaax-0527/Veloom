import { t } from "@veloom/shared/I18n.js";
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
  {
    id: "domestic",
    get label() {
      return t("cc.vendor.group.domestic");
    },
  },
  {
    id: "global",
    get label() {
      return t("cc.vendor.group.global");
    },
  },
  {
    id: "local",
    get label() {
      return t("cc.vendor.group.local");
    },
  },
  {
    id: "custom",
    get label() {
      return t("cc.vendor.group.custom");
    },
  },
];

export const API_VENDOR_CATALOG: ReadonlyArray<ApiVendorPreset> = [
  // Domestic mainstream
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
    get keywords() {
      return t("cc.vendor.deepseek.keywords");
    },
  },
  {
    id: "qwen",
    get label() {
      return t("cc.vendor.qwen.label");
    },
    get name() {
      return t("cc.vendor.qwen.name");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.qwen.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: ["qwen-plus", "qwen-max", "qwen-turbo", "qwq-plus"],
    brandId: "qwen",
    apiKeyHint: "sk-…",
    get keywords() {
      return t("cc.vendor.qwen.keywords");
    },
  },
  {
    id: "moonshot",
    label: "Kimi (Moonshot)",
    name: "Moonshot Kimi",
    group: "domestic",
    get description() {
      return t("cc.vendor.moonshot.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    models: ["kimi-k2-0711-preview", "moonshot-v1-128k"],
    brandId: "kimi",
    apiKeyHint: "sk-…",
    get keywords() {
      return t("cc.vendor.moonshot.keywords");
    },
  },
  {
    id: "zhipu",
    get label() {
      return t("cc.vendor.zhipu.label");
    },
    get name() {
      return t("cc.vendor.zhipu.label");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.zhipu.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: ["glm-4.5", "glm-4.5-air", "glm-4-plus"],
    brandId: "zhipu",
    get apiKeyHint() {
      return t("cc.vendor.zhipu.keyHint");
    },
    keywords: "zhipu bigmodel chatglm glm",
  },
  {
    id: "doubao",
    get label() {
      return t("cc.vendor.doubao.label");
    },
    get name() {
      return t("cc.vendor.doubao.name");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.doubao.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    models: ["doubao-seed-1-6-250615", "deepseek-v3-250324"],
    brandId: "doubao",
    apiKeyHint: "Ark API Key",
    get keywords() {
      return t("cc.vendor.doubao.keywords");
    },
  },
  {
    id: "siliconcloud",
    get label() {
      return t("cc.vendor.siliconcloud.label");
    },
    get name() {
      return t("cc.vendor.siliconcloud.name");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.siliconcloud.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-72B-Instruct"],
    brandId: "siliconcloud",
    apiKeyHint: "sk-…",
    get keywords() {
      return t("cc.vendor.siliconcloud.keywords");
    },
  },
  {
    id: "minimax",
    label: "MiniMax",
    name: "MiniMax",
    group: "domestic",
    get description() {
      return t("cc.vendor.minimax.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.minimax.chat/v1",
    models: ["MiniMax-M1", "MiniMax-Text-01"],
    brandId: "minimax",
    apiKeyHint: "MiniMax API Key",
    keywords: "minimax abab",
  },
  {
    id: "hunyuan",
    get label() {
      return t("cc.vendor.hunyuan.label");
    },
    get name() {
      return t("cc.vendor.hunyuan.label");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.hunyuan.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    models: ["hunyuan-turbos-latest", "hunyuan-t1-latest"],
    brandId: "hunyuan",
    apiKeyHint: "sk-…",
    get keywords() {
      return t("cc.vendor.hunyuan.keywords");
    },
  },
  {
    id: "stepfun",
    get label() {
      return t("cc.vendor.stepfun.label");
    },
    get name() {
      return t("cc.vendor.stepfun.label");
    },
    group: "domestic",
    get description() {
      return t("cc.vendor.stepfun.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.stepfun.com/v1",
    models: ["step-2-16k", "step-1-8k"],
    brandId: "stepfun",
    apiKeyHint: "StepFun API Key",
    get keywords() {
      return t("cc.vendor.stepfun.keywords");
    },
  },

  // Global official & gateways
  {
    id: "openai",
    label: "OpenAI",
    name: "OpenAI",
    group: "global",
    get description() {
      return t("cc.vendor.openai.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    models: ["gpt-4.1", "gpt-4o", "o3-mini"],
    thoughtLevels: ["low", "medium", "high"],
    brandId: "openai",
    apiKeyHint: "sk-proj-…",
    keywords: "gpt chatgpt o1 o3 o4",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    name: "Google Gemini",
    group: "global",
    get description() {
      return t("cc.vendor.gemini.desc");
    },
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
    get description() {
      return t("cc.vendor.openrouter.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["openai/gpt-4.1", "google/gemini-2.5-pro", "deepseek/deepseek-r1"],
    brandId: "openrouter",
    apiKeyHint: "sk-or-v1-…",
    get keywords() {
      return t("cc.vendor.openrouter.keywords");
    },
  },
  {
    id: "xai",
    label: "xAI Grok",
    name: "xAI Grok",
    group: "global",
    get description() {
      return t("cc.vendor.xai.desc");
    },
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
    id: "opencode-go",
    label: "OpenCode Go",
    name: "OpenCode Go",
    group: "global",
    get description() {
      return t("cc.vendor.opencodeGo.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    models: ["deepseek-v4.1-flash", "glm-5.3-flash"],
    brandId: "opencode",
    apiKeyHint: "OpenCode API Key",
    get keywords() {
      return t("cc.vendor.opencodeGo.keywords");
    },
  },
  {
    id: "opencode",
    label: "OpenCode Zen",
    name: "OpenCode Zen",
    group: "global",
    get description() {
      return t("cc.vendor.opencode.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "https://opencode.ai/zen/v1",
    models: ["gpt-5", "gemini-2.5-pro"],
    brandId: "opencode",
    apiKeyHint: "OpenCode API Key",
    get keywords() {
      return t("cc.vendor.opencode.keywords");
    },
  },

  // Local runtime
  {
    id: "ollama",
    get label() {
      return t("cc.vendor.ollama.label");
    },
    name: "Ollama Local",
    group: "local",
    get description() {
      return t("cc.vendor.ollama.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: ["qwen2.5:14b", "deepseek-r1:14b"],
    brandId: "ollama",
    requiresApiKey: false,
    get apiKeyHint() {
      return t("cc.vendor.localKeyHint");
    },
    get keywords() {
      return t("cc.vendor.ollama.keywords");
    },
  },
  {
    id: "lmstudio",
    get label() {
      return t("cc.vendor.lmstudio.label");
    },
    name: "LM Studio",
    group: "local",
    get description() {
      return t("cc.vendor.lmstudio.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    models: ["local-model"],
    requiresApiKey: false,
    get apiKeyHint() {
      return t("cc.vendor.localKeyHint");
    },
    get keywords() {
      return t("cc.vendor.lmstudio.keywords");
    },
  },

  // Custom endpoints
  {
    id: "custom-openai",
    get label() {
      return t("cc.vendor.customOpenai.label");
    },
    name: "",
    group: "custom",
    get description() {
      return t("cc.vendor.customOpenai.desc");
    },
    protocol: "openai-compatible",
    baseUrl: "",
    models: [],
    isCustom: true,
    get apiKeyHint() {
      return t("cc.vendor.customOpenai.keyHint");
    },
    get keywords() {
      return t("cc.vendor.customOpenai.keywords");
    },
  },
  {
    id: "custom-gemini",
    get label() {
      return t("cc.vendor.customGemini.label");
    },
    name: "",
    group: "custom",
    get description() {
      return t("cc.vendor.customGemini.desc");
    },
    protocol: "gemini",
    baseUrl: "",
    models: [],
    thoughtLevels: ["off", "low", "medium", "high"],
    isCustom: true,
    get apiKeyHint() {
      return t("cc.vendor.customGemini.keyHint");
    },
    get keywords() {
      return t("cc.vendor.customGemini.keywords");
    },
  },
];

export function findVendorPresetByBaseUrl(baseUrl?: string | null): ApiVendorPreset | undefined {
  if (!baseUrl) return undefined;
  const clean = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!clean) return undefined;
  const exact = API_VENDOR_CATALOG.find(
    (p) => !p.isCustom && p.baseUrl.replace(/\/+$/, "").toLowerCase() === clean
  );
  if (exact) return exact;
  if (clean === "https://opencode.ai/zen/go/v1") {
    return API_VENDOR_CATALOG.find((p) => p.id === "opencode-go");
  }
  return undefined;
}

export function detectProtocolFromUrl(rawUrl: string): ApiProtocol | null {
  const trimmed = rawUrl.trim().toLowerCase();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    const path = parsed.pathname;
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
    protocol === "gemini"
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
