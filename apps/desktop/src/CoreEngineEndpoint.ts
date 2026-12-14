import {
  buildAnthropicUrl,
  buildGeminiUrl,
  buildOpenAiUrl,
} from "../../../packages/acp-gateway/src/ApiClientStream.js";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { ApiProtocol, ApiProviderProfile } from "../../../packages/shared/src/CoreTypes.js";

const SUPPORTED_PROTOCOLS = new Set<ApiProtocol>(["openai-compatible", "anthropic", "gemini"]);

/** Shared by the plan preflight and the final transport. Never serialize the returned headers. */
export function coreApiTarget(profile: ApiProviderProfile, model: string) {
  check(
    profile.enabled && SUPPORTED_PROTOCOLS.has(profile.protocol),
    "所选模型接口未启用或协议不受支持，未切换引擎"
  );
  check(!profile.credentialsUnavailable, "所选模型的凭据不可用，请在模型设置中核对密钥和请求头");
  check(model.trim(), "请在模型设置中指定要使用的模型");
  check(profile.baseUrl.trim(), "请在设置中填写所选模型的服务地址");
  let rawUrl: string;
  if (profile.protocol === "anthropic") {
    rawUrl = buildAnthropicUrl(profile.baseUrl, "/v1/messages");
  } else if (profile.protocol === "gemini") {
    rawUrl = buildGeminiUrl(
      profile.baseUrl,
      `/models/${encodeURIComponent(model.trim())}:generateContent`,
      ""
    );
  } else {
    rawUrl = buildOpenAiUrl(profile.baseUrl, "/chat/completions");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("所选模型的服务地址无效");
  }
  check(
    url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)),
    "模型需要使用 HTTPS 或本机服务"
  );
  check(!url.username && !url.password, "模型地址不能包含账号和密码");
  let headers: Headers;
  try {
    headers = new Headers(profile.headers);
    headers.set("Content-Type", "application/json");
    const apiKey = profile.apiKey.trim();
    if (profile.protocol === "anthropic") {
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
      if (apiKey) headers.set("x-api-key", apiKey);
    } else if (profile.protocol === "gemini") {
      if (apiKey) headers.set("x-goog-api-key", apiKey);
    } else if (apiKey) {
      headers.set("Authorization", "Bearer " + apiKey);
    }
  } catch {
    throw new Error("模型服务的请求头配置无效");
  }
  return { url, headers, protocol: profile.protocol };
}
