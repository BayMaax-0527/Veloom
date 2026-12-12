import type { ApiProviderProfile } from "../../../packages/shared/src/Types.js";
import { buildOpenAiUrl, openAiUsage } from "../../../packages/acp-gateway/src/ApiClientStream.js";
import { check, type ModelResponse, type Request } from "../../../packages/context-loom/src/core/Contracts.js";

const maxReplyBytes = 4 * 1024 * 1024;

// Limit the non-streaming envelope as well as the requested completion. Never persist provider error bodies.
async function readReply(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  check(reader, "模型响应为空");
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      if (signal.aborted) { stop(); signal.throwIfAborted(); }
      const part = await reader.read().catch(() => {
        signal.throwIfAborted();
        throw new Error("模型响应读取中断，保留当前断点");
      });
      signal.throwIfAborted();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxReplyBytes) {
        stop();
        throw new Error("模型响应超出大小限制");
      }
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Error("模型响应不是完整的 JSON"); }
}
const count = (value?: number) => value != null && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** One completion, no tool loop, no redirects, no alternative provider or model. */
export async function coreCompletion(
  profile: ApiProviderProfile,
  model: string,
  request: Request,
  signal: AbortSignal,
  send: typeof fetch,
  onUsage?: (response: ModelResponse) => void,
  thoughtLevel?: string | null,
): Promise<ModelResponse> {
  check(profile.enabled && profile.protocol === "openai-compatible", "本阶段支持已启用的 OpenAI 兼容接口，未切换引擎");
  check(!profile.credentialsUnavailable, "所选模型的凭据不可用，请在模型设置中核对密钥和请求头");
  check(model.trim(), "请在模型设置中指定要使用的模型");
  signal.throwIfAborted();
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
  const response = await send(url.href, {
    method: "POST", headers, signal, redirect: "error", credentials: "omit",
    body: JSON.stringify({
      model, stream: false,
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.input }],
      ...(thoughtLevel && !["none", "off", "disabled"].includes(thoughtLevel.toLowerCase()) ?
        { reasoning_effort: thoughtLevel } : {}),
      max_tokens: 8192,
    }),
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error("模型连接失败，请核对服务地址和网络");
  });
  if (response.redirected || !response.ok) {
    await response.body?.cancel().catch(() => {});
    check(!response.redirected, "模型服务发生重定向，已拒绝该响应");
    throw new Error("模型请求失败，HTTP " + response.status);
  }
  const data = await readReply(response, signal);
  signal.throwIfAborted();
  const usage = openAiUsage({
    prompt_tokens: count(data?.usage?.prompt_tokens), completion_tokens: count(data?.usage?.completion_tokens),
    total_tokens: count(data?.usage?.total_tokens),
  });
  const choice = data?.choices?.[0];
  const result: ModelResponse = {
    text: typeof choice?.message?.content === "string" ? choice.message.content : "",
    reported: typeof data?.model === "string" && data.model.length <= 256 ? data.model : "",
    tokens: count(usage?.totalTokens), inputTokens: count(usage?.inputTokens), outputTokens: count(usage?.outputTokens),
  };
  const tools = choice?.message?.tool_calls;
  if (result.reported !== model) {
    result.text = "";
    result.rejected = "无法核实响应模型，已保留断点";
  } else if (!Array.isArray(data?.choices) || data.choices.length !== 1 || !result.text.trim() ||
    (choice?.message?.role && choice.message.role !== "assistant") || choice?.message?.refusal ||
    (tools != null && (!Array.isArray(tools) || tools.length)) || choice?.message?.function_call ||
    choice?.finish_reason !== "stop") {
    result.text = "";
    result.rejected = choice?.finish_reason === "length" ? "模型输出截断，请限制关系数量和摘要篇幅" :
      "模型输出不完整或附带工具调用，保留当前断点";
  }
  onUsage?.(result);
  return result;
}
