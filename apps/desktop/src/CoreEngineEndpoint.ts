import { buildOpenAiUrl } from "../../../packages/acp-gateway/src/ApiClientStream.js";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile } from "../../../packages/shared/src/CoreTypes.js";

/** Shared by the plan preflight and the final transport. Never serialize the returned headers. */
export function coreApiTarget(profile: ApiProviderProfile, model: string) {
  check(profile.enabled && profile.protocol === "openai-compatible", "本阶段支持已启用的 OpenAI 兼容接口，未切换引擎");
  check(!profile.credentialsUnavailable, "所选模型的凭据不可用，请在模型设置中核对密钥和请求头");
  check(model.trim(), "请在模型设置中指定要使用的模型");
  check(profile.baseUrl.trim(), "请在设置中填写所选模型的服务地址");
  let url: URL;
  try { url = new URL(buildOpenAiUrl(profile.baseUrl, "/chat/completions")); }
  catch { throw new Error("所选模型的服务地址无效"); }
  check(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)),
    "模型需要使用 HTTPS 或本机服务");
  check(!url.username && !url.password, "模型地址不能包含账号和密码");
  let headers: Headers;
  try {
    headers = new Headers(profile.headers);
    headers.set("Content-Type", "application/json");
    if (profile.apiKey.trim()) headers.set("Authorization", "Bearer " + profile.apiKey.trim());
  } catch { throw new Error("模型服务的请求头配置无效"); }
  return { url, headers };
}
