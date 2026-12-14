import type { CoreRoute } from "./CoreProvider.js";
import type { ApiProviderProfile } from "../../../packages/shared/src/Types.js";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import { openAiUsage } from "../../../packages/acp-gateway/src/ApiClientStream.js";
import { check, matchesReportedModel, type ModelResponse, type Request } from "../../../packages/context-loom/src/core/Contracts.js";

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

type Charge = { amount: number; currency: string };
type UsageReceipt = (response: ModelResponse, charge: Charge | null) => void;

// OpenAI-compatible endpoints do not share a billing unit. Accept only an explicit
// per-request amount AND currency in the provider's usage envelope. Never inspect
// answer text, assume bare numbers are dollars, or derive prices from token counts.
function reportedCharge(raw: unknown): Charge | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string,unknown>;
  if (usage.cumulative || usage.cost_type === "cumulative") return null;
  const amounts: unknown[] = [], currencies: unknown[] = [];
  if ("cost_usd" in usage) {
    amounts.push(usage.cost_usd);
    currencies.push("USD");
  }
  if ("cost" in usage) {
    const cost = usage.cost;
    if (cost && typeof cost === "object" && "amount" in cost && "currency" in cost) {
      if ("cumulative" in cost && cost.cumulative) return null;
      amounts.push(cost.amount);
      currencies.push(cost.currency);
    } else amounts.push(cost);
  }
  if ("cost_amount" in usage) amounts.push(usage.cost_amount);
  if ("cost_currency" in usage) currencies.push(usage.cost_currency);
  if ("currency" in usage) currencies.push(usage.currency);
  const amount = amounts[0];
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 ||
      amounts.some(n => n !== amount)) return null;
  const normalize = (value: unknown) => typeof value === "string" && /^[a-z]{3}$/i.test(value.trim())
    ? value.trim().toUpperCase() : "";
  const currency = normalize(currencies[0]);
  if (!currency || currencies.some(c => normalize(c) !== currency)) return null;
  return { amount, currency };
}

/** One completion, no tool loop, no redirects, no alternative provider or model. */
export async function coreCompletion(
  profile: ApiProviderProfile,
  model: string,
  request: Request,
  signal: AbortSignal,
  send: typeof fetch,
  onUsage?: UsageReceipt,
  thoughtLevel?: string | null,
  jpeg?: string,
): Promise<ModelResponse> {
  signal.throwIfAborted();
  const { url, headers } = coreApiTarget(profile, model);
  if (jpeg !== undefined) check(request.stage === "S1" && /^capture:(work|personal)$/.test(request.source ?? "") &&
    jpeg.length <= 2800000 && /^\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(jpeg), "图片仅可用于本轮已授权收集的识别");
  const content = jpeg ? [{ type:"text",text:request.input },
    { type:"image_url",image_url:{ url:"data:image/jpeg;base64," + jpeg } }] : request.input;
  const response = await send(url.href, {
    method: "POST", headers, signal, redirect: "error", credentials: "omit",
    body: JSON.stringify({
      model, stream: false,
      messages: [{ role: "system", content: request.system }, { role: "user", content }],
      ...(thoughtLevel && !["none", "off", "disabled"].includes(thoughtLevel.toLowerCase()) ?
        { reasoning_effort: thoughtLevel } : {}),
      max_tokens: jpeg ? 4096 : 8192,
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
  if (!matchesReportedModel(model, result.reported)) {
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
  // Even an unusable or substituted answer may have incurred a charge. Billing
  // metadata stays on the host and never participates in inference or caching.
  onUsage?.(result, reportedCharge(data?.usage));
  return result;
}

/** Dispatch only to the selected host route. A failed light stage must never be promoted. */
export async function coreEngineCompletion(
  route: CoreRoute,
  request: Request,
  signal: AbortSignal,
  send: typeof fetch,
  onUsage?: UsageReceipt,
  beforeSend?: () => Promise<void>,
  jpeg?: string,
): Promise<ModelResponse> {
  signal.throwIfAborted();
  check(!route.unavailable, route.unavailable ?? "所选模型不可用");
  const { provider, profile, model, thoughtLevel } = route;
  check(profile && provider === "api:" + profile.id, "所选模型与接口实例不匹配");
  if (beforeSend) await beforeSend();
  return coreCompletion(profile, model, request, signal, send, onUsage, thoughtLevel, jpeg);
}
