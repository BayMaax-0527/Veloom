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
  /** Match existing profiles for display only. Never redirect a saved endpoint or its credentials. */
  legacyBaseUrls?: readonly string[];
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
    description: "DeepSeek Flash / V4 Pro",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com",
    legacyBaseUrls: ["https://api.deepseek.com/v1"],
    models: ["deepseek-flash", "deepseek-v4-pro"],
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
    models: ["qwen3.8-flash", "qwen3.7-plus", "qwen4-max"],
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
    models: ["kimi-k3.1-pro", "kimi-k3"],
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
    models: ["glm-5.3-flash", "glm-5.4"],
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
    models: ["doubao-seed-2-0-lite-260428", "doubao-seed-2-0-mini-260428"],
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
    models: ["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4-Pro"],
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
    baseUrl: "https://api.minimax.cn/v1",
    legacyBaseUrls: ["https://api.minimax.chat/v1"],
    models: ["MiniMax-M3.1-Flash", "MiniMax-M4"],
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
    baseUrl: "https://tokenhub.tencentmaas.com/v1",
    legacyBaseUrls: ["https://api.hunyuan.cloud.tencent.com/v1"],
    models: ["hy4-flash", "hy4"],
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
    models: ["step-3.7-flash", "step-5"],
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
    models: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"],
    thoughtLevels: ["low", "medium", "high"],
    brandId: "openai",
    apiKeyHint: "sk-proj-…",
    keywords: "gpt chatgpt luna sol astra",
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
    // First connection should also work on a free-tier Gemini Developer API project.
    models: ["gemini-3.8-flash", "gemini-4-carbon", "gemini-4-neon"],
    thoughtLevels: ["off", "low", "medium", "high", "xhigh"],
    brandId: "gemini",
    apiKeyHint: "AIza…",
    keywords: "google ai studio gemini carbon neon flash pro",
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
    models: ["openai/gpt-6-luna", "google/gemini-4-carbon", "deepseek/deepseek-v4.1-flash"],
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
    baseUrl: "https://api.grok.com/v1",
    legacyBaseUrls: ["https://api.x.ai/v1"],
    models: ["grok-4.7"],
    brandId: "xai",
    apiKeyHint: "xai-…",
    keywords: "grok xai",
  },
  {
    id: "mistral",
    label: "Mistral",
    name: "Mistral AI",
    group: "global",
    description: "Mistral Large / Small",
    protocol: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    models: ["mistral-large-latest", "mistral-small-latest"],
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
    legacyBaseUrls: ["https://opencode.ai/zen/go/v1"],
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
    baseUrl: "https://opencode.ai/inference/openai/v1",
    legacyBaseUrls: ["https://opencode.ai/zen/v1"],
    models: ["deepseek-v4.1-flash", "glm-5.3-flash", "kimi-k3.1-pro"],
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
    models: ["qwen3:8b", "qwen3.5:9b"],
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
    models: [],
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
  return (
    exact ??
    API_VENDOR_CATALOG.find((p) =>
      p.legacyBaseUrls?.some((u) => u.trim().replace(/\/+$/, "").toLowerCase() === clean)
    )
  );
}

export function detectProtocolFromUrl(rawUrl: string): ApiProtocol | null {
  const trimmed = rawUrl.trim().toLowerCase();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    const path = parsed.pathname;
    if (
      /\/(?:chat\/completions|responses)\/?$/.test(path) ||
      (host === "generativelanguage.googleapis.com" && /\/openai(?:\/|$)/.test(path))
    ) {
      return "openai-compatible";
    }
    if (
      host === "generativelanguage.googleapis.com" ||
      host.endsWith(".googleapis.com") ||
      /\/v1beta\/models\b/.test(path)
    ) {
      return "gemini";
    }
  } catch {
    return null;
  }
  return null;
}

export { sanitizeApiBaseUrl as sanitizeDraftBaseUrl } from "@veloom/shared/ApiEndpoint.js";
