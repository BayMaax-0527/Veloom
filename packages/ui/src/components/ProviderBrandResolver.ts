import type { ProviderInfo } from "../../../shared/src/CoreTypes.js";

export type ProviderBrandId =
  | "antigravity"
  | "gemini"
  | "openai"
  | "anthropic"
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

export interface ProviderBrandInput {
  id?: string | null;
  label?: string | null;
  vendor?: string | null;
  protocol?: string | null;
  kind?: "acp" | "api" | null;
  baseUrl?: string | null;
  cliPath?: string | null;
  website?: string | null;
  modelId?: string | null;
}

const CLI_ID_BRAND_MAP: Record<string, ProviderBrandId> = {
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
  gemini: "gemini",
  "gemini-cli": "gemini",
  codex: "openai",
  "codex-acp": "openai",
  openai: "openai",
  claude: "anthropic",
  "claude-code": "anthropic",
  "claude-acp": "anthropic",
  anthropic: "anthropic",
  deepseek: "deepseek",
  qwen: "qwen",
  "qwen-code": "qwen",
  kimi: "kimi",
  "kimi-code": "kimi",
  "kimi-cli": "kimi",
  moonshot: "kimi",
  copilot: "copilot",
  "github-copilot-cli": "copilot",
  opencode: "opencode",
  "opencode-v2": "opencode",
  cursor: "cursor",
  "glm-acp-agent": "zhipu",
  "minimax-code": "minimax",
  "grok-build": "xai",
  "mistral-vibe": "mistral",
  openrouter: "openrouter",
  ollama: "ollama",
};

function parseUrlInfo(raw?: string | null): { host: string; port: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("http://") && !trimmed.startsWith("https://"))) return null;
  try {
    const u = new URL(trimmed);
    return { host: u.hostname.toLowerCase(), port: u.port };
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function matchBrandByUrl(rawUrl?: string | null): ProviderBrandId | null {
  const parsed = parseUrlInfo(rawUrl);
  if (!parsed) return null;
  const { host, port } = parsed;

  if (hostMatches(host, "deepseek.com")) return "deepseek";
  if (hostMatches(host, "openai.com") || hostMatches(host, "openai.azure.com")) return "openai";
  if (hostMatches(host, "anthropic.com") || hostMatches(host, "claude.ai")) return "anthropic";
  if (hostMatches(host, "antigravity.google")) return "antigravity";
  if (
    hostMatches(host, "googleapis.com") ||
    hostMatches(host, "ai.google.dev") ||
    hostMatches(host, "gemini.google.com")
  ) {
    return "gemini";
  }
  if (
    hostMatches(host, "dashscope.aliyuncs.com") ||
    hostMatches(host, "dashscope-intl.aliyuncs.com") ||
    hostMatches(host, "qwen.ai")
  ) {
    return "qwen";
  }
  if (hostMatches(host, "moonshot.cn") || hostMatches(host, "moonshot.ai") || hostMatches(host, "kimi.com"))
    return "kimi";
  if (hostMatches(host, "openrouter.ai")) return "openrouter";
  if (hostMatches(host, "bigmodel.cn") || hostMatches(host, "zhipuai.cn") || hostMatches(host, "z.ai"))
    return "zhipu";
  if (
    hostMatches(host, "minimax.chat") ||
    hostMatches(host, "minimaxi.com") ||
    hostMatches(host, "minimax.io")
  )
    return "minimax";
  if (hostMatches(host, "x.ai") || hostMatches(host, "grok.com")) return "xai";
  if (hostMatches(host, "mistral.ai")) return "mistral";
  if (
    hostMatches(host, "volces.com") ||
    hostMatches(host, "volcengine.com") ||
    hostMatches(host, "doubao.com")
  )
    return "doubao";
  if (hostMatches(host, "siliconflow.cn") || hostMatches(host, "siliconflow.com")) return "siliconcloud";
  if (hostMatches(host, "hunyuan.cloud.tencent.com")) return "hunyuan";
  if (hostMatches(host, "xf-yun.com") || hostMatches(host, "xfyun.cn")) return "spark";
  if (hostMatches(host, "stepfun.com")) return "stepfun";
  if (hostMatches(host, "baichuan-ai.com")) return "baichuan";
  if (hostMatches(host, "opencode.ai")) return "opencode";
  if (hostMatches(host, "cursor.com") || hostMatches(host, "cursor.sh")) return "cursor";
  if (hostMatches(host, "ollama.com") || hostMatches(host, "ollama.ai")) return "ollama";
  if (
    (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") &&
    port === "11434"
  ) {
    return "ollama";
  }
  return null;
}

function matchBrandByText(text?: string | null): ProviderBrandId | null {
  if (!text) return null;
  const s = text.trim().toLowerCase();
  if (!s) return null;

  if (/\bantigravity\b/.test(s)) return "antigravity";
  if (/\bdeepseek\b|深度求索/.test(s)) return "deepseek";
  if (/\bopenrouter\b/.test(s)) return "openrouter";
  if (/\bollama\b/.test(s)) return "ollama";
  if (/\bcopilot\b/.test(s)) return "copilot";
  if (/\bopencode\b/.test(s)) return "opencode";
  if (/\bcursor\b/.test(s)) return "cursor";
  if (/\bclaude\b|\banthropic\b/.test(s)) return "anthropic";
  if (/\bgemini\b/.test(s)) return "gemini";
  if (/\bopenai\b|\bcodex\b|\bchatgpt\b/.test(s)) return "openai";
  if (/\bqwen\b|\bdashscope\b|通义千问|千问/.test(s)) return "qwen";
  if (/\bkimi\b|\bmoonshot\b|月之暗面/.test(s)) return "kimi";
  if (/\bzhipu\b|\bchatglm\b|\bglm\b|智谱/.test(s)) return "zhipu";
  if (/\bminimax\b/.test(s)) return "minimax";
  if (/\bgrok\b|\bxai\b/.test(s)) return "xai";
  if (/\bmistral\b/.test(s)) return "mistral";
  if (/\bdoubao\b|\bvolcengine\b|\bark\b|豆包|火山方舟/.test(s)) return "doubao";
  if (/\bsiliconflow\b|\bsiliconcloud\b|硅基流动/.test(s)) return "siliconcloud";
  if (/\bhunyuan\b|混元/.test(s)) return "hunyuan";
  if (/\bspark\b|讯飞星火|星火/.test(s)) return "spark";
  if (/\bstepfun\b|阶跃星辰/.test(s)) return "stepfun";
  if (/\bbaichuan\b|百川/.test(s)) return "baichuan";
  return null;
}

export function matchBrandByModelId(modelId?: string | null): ProviderBrandId | null {
  if (!modelId) return null;
  const raw = modelId.trim().toLowerCase();
  if (!raw) return null;

  // Handle vendor-prefixed IDs such as "deepseek/deepseek-r1" or "anthropic/claude-sonnet-4"
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0) {
    const prefix = raw.slice(0, slashIdx);
    const byPrefix = matchBrandByText(prefix);
    if (byPrefix) return byPrefix;
    if (prefix === "google") return "gemini";
    if (prefix === "meta-llama") return null;
    if (prefix === "x-ai") return "xai";
    if (prefix === "mistralai") return "mistral";
  }

  const tail = slashIdx > 0 ? raw.slice(slashIdx + 1) : raw;
  if (/^deepseek/.test(tail)) return "deepseek";
  if (/^claude/.test(tail)) return "anthropic";
  if (/^gemini|^gemma/.test(tail)) return "gemini";
  if (/^(gpt-|o1\b|o1-|o3\b|o3-|o4\b|o4-|chatgpt-|codex)/.test(tail)) return "openai";
  if (/^(qwen|qwq|qvq)/.test(tail)) return "qwen";
  if (/^(kimi|moonshot)/.test(tail)) return "kimi";
  if (/^(glm-|chatglm)/.test(tail)) return "zhipu";
  if (/^(minimax|abab)/.test(tail)) return "minimax";
  if (/^grok/.test(tail)) return "xai";
  if (/^(mistral|mixtral|codestral|pixtral|ministral|devstral)/.test(tail)) return "mistral";
  if (/^doubao/.test(tail)) return "doubao";
  if (/^hunyuan/.test(tail)) return "hunyuan";
  if (/^spark/.test(tail)) return "spark";
  if (/^step-/.test(tail)) return "stepfun";
  if (/^baichuan/.test(tail)) return "baichuan";
  return null;
}

/**
 * Resolves the canonical built-in brand icon ID for either a local ACP CLI agent
 * or a direct Model API profile. Returns `null` when no built-in brand matches
 * (in which case callers can fall back to ACP Registry `iconUrl` or generic icon).
 */
export function resolveProviderBrand(
  input: ProviderBrandInput | ProviderInfo | null | undefined
): ProviderBrandId | null {
  if (!input) return null;

  const id = (input.id ?? "").trim().toLowerCase();
  const isApi = input.kind === "api" || id.startsWith("api:");

  if (!isApi) {
    if (id && CLI_ID_BRAND_MAP[id]) return CLI_ID_BRAND_MAP[id];
    const byWebsite = matchBrandByUrl(input.website);
    if (byWebsite) return byWebsite;
    const byLabel = matchBrandByText(input.label);
    if (byLabel) return byLabel;
    const byVendor = matchBrandByText(input.vendor);
    if (byVendor) return byVendor;
    return null;
  }

  // API provider resolution priority:
  // 1. Base URL hostname / local Ollama port (authoritative endpoint signal)
  const rawBaseUrl = "baseUrl" in input && input.baseUrl ? input.baseUrl : input.cliPath;
  const byBaseUrl = matchBrandByUrl(rawBaseUrl);
  if (byBaseUrl) return byBaseUrl;

  // 2. Native vendor-specific API protocol
  if (input.protocol === "api-anthropic" || input.protocol === "anthropic") return "anthropic";
  if (input.protocol === "api-gemini" || input.protocol === "gemini") return "gemini";

  // 3. Profile display name (e.g. "DeepSeek 中转", "Kimi 代理")
  const byLabel = matchBrandByText(input.label);
  if (byLabel) return byLabel;

  // 4. Active model ID (especially useful for unnamed generic OpenAI-compatible relays)
  const candidateModel = "modelId" in input && input.modelId ? input.modelId : null;
  const byModel = matchBrandByModelId(candidateModel);
  if (byModel) return byModel;

  return null;
}
