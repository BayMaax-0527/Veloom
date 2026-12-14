import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AcpGatewaySession } from "../../../packages/acp-gateway/src/Index.js";
import type { ProviderInfo, UsageInfo } from "../../../packages/shared/src/Types.js";
import {
  check,
  matchesReportedModel,
  type ModelResponse,
  type Request,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import type { CoreRoute } from "./CoreProvider.js";
import { engineSpawnEnv, type MainRuntime } from "./MainRuntime.js";

export type CoreCharge = { amount: number; currency: string };
export type CoreUsageReceipt = (response: ModelResponse, charge: CoreCharge | null) => void;

export type CoreAcpRunner = (
  route: CoreRoute,
  request: Request,
  signal: AbortSignal,
  onUsage?: CoreUsageReceipt,
  jpeg?: string
) => Promise<ModelResponse>;

const ACP_STAGE_TIMEOUT_MS = 180_000;
const MAX_ACP_REPLY_CHARS = 2 * 1024 * 1024;

function buildPureInferencePrompt(request: Request): string {
  return [
    "You are executing a single isolated Loom reasoning step.",
    "STRICT RULES:",
    "- Do NOT call any tools, read files, browse the web, or run shell commands.",
    "- Respond directly in plain text matching the exact requested JSON/output format.",
    "",
    "=== SYSTEM INSTRUCTIONS ===",
    request.system,
    "",
    "=== USER INPUT ===",
    request.input,
  ].join("\n");
}

function normalizeAcpModelChoice(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed || trimmed === "default") return null;
  return trimmed;
}

/**
 * Execute one isolated, zero-tool completion on any ready ACP CLI provider
 * (Antigravity, Codex, Claude Code, OpenCode, etc.).
 *
 * Security boundaries:
 * - Isolated empty sandbox cwd (`<dataDir>/loom-acp-sandbox`)
 * - Zero MCP servers and zero additional directories attached
 * - All permission requests are strictly cancelled (fail-closed)
 * - Clean process teardown on abort, timeout, or completion
 */
export async function runCoreAcpCompletion(
  rt: MainRuntime,
  route: CoreRoute,
  request: Request,
  signal: AbortSignal,
  onUsage?: CoreUsageReceipt,
  jpeg?: string
): Promise<ModelResponse> {
  signal.throwIfAborted();
  check(jpeg === undefined, "ACP CLI 引擎暂不支持直接传入图片帧，请对识图来源选用支持视觉的直连 API 模型");
  const provider: ProviderInfo | undefined = route.acpProvider;
  check(provider && provider.ready && provider.launchCommand,
    `CLI 引擎「${route.provider}」尚未就绪，请在模型设置中核对安装与登录状态`);

  const sandboxDir = join(rt.dataDir, "loom-acp-sandbox");
  await mkdir(sandboxDir, { recursive: true });
  signal.throwIfAborted();

  const env = await engineSpawnEnv(rt, provider);
  const timeoutSignal = AbortSignal.timeout(ACP_STAGE_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeoutSignal]);

  let text = "";
  let toolAttempted = false;
  let lastUsage: UsageInfo | null = null;
  let overflowed = false;

  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: provider.launchArgs,
    cwd: sandboxDir,
    env,
    onPermission: async () => {
      toolAttempted = true;
      return { outcome: { outcome: "cancelled" } };
    },
    onEvent: (event) => {
      if (event.type === "text_delta" && !overflowed) {
        if (text.length + event.text.length > MAX_ACP_REPLY_CHARS) {
          overflowed = true;
          void client.close().catch(() => {});
          return;
        }
        text += event.text;
      } else if (event.type === "tool_call") {
        toolAttempted = true;
      } else if (event.type === "usage_update") {
        lastUsage = event.usage;
      }
    },
  });

  const onAbort = () => {
    void client.close().catch(() => {});
  };
  combined.addEventListener("abort", onAbort, { once: true });

  try {
    await client.connect();
    combined.throwIfAborted();
    const created = await client.createSession({
      cwd: sandboxDir,
      mcpServers: [],
      additionalDirectories: [],
    });
    const requestedModel = normalizeAcpModelChoice(route.model);
    const config = await client.applySessionPreferences(
      {
        providerId: provider.id,
        modelId: requestedModel,
        thoughtLevel: route.thoughtLevel,
      },
      created.configOptions
    );
    combined.throwIfAborted();

    const promptResult = await client.prompt(buildPureInferencePrompt(request));
    combined.throwIfAborted();

    const extracted = extractAcpPromptUsage(promptResult, lastUsage);
    const reported = (config.currentModelId || requestedModel || provider.cliVersion || provider.id).slice(0, 256);
    const result: ModelResponse = {
      text,
      reported,
      tokens: extracted.tokensReported ? extracted.totalTokens : undefined,
      inputTokens: extracted.tokensReported ? extracted.inputTokens : undefined,
      outputTokens: extracted.tokensReported ? extracted.outputTokens : undefined,
    };

    if (overflowed) {
      result.text = "";
      result.rejected = "模型响应超出大小限制";
    } else if (promptResult.stopReason === "cancelled") {
      result.text = "";
      result.rejected = "CLI 引擎已中断本次执行";
    } else if (requestedModel && config.currentModelId && !matchesReportedModel(requestedModel, config.currentModelId)) {
      result.text = "";
      result.rejected = "无法核实响应模型，已保留断点";
    } else if (toolAttempted) {
      result.text = "";
      result.rejected = "模型输出不完整或附带工具调用，保留当前断点";
    } else if (!result.text.trim()) {
      result.text = "";
      result.rejected = "CLI 引擎未返回有效正文，保留当前断点";
    }

    const charge: CoreCharge | null =
      extracted.costAmount != null &&
      Number.isFinite(extracted.costAmount) &&
      extracted.costAmount >= 0 &&
      extracted.costCurrency &&
      /^[a-z]{3}$/i.test(extracted.costCurrency.trim())
        ? { amount: extracted.costAmount, currency: extracted.costCurrency.trim().toUpperCase() }
        : null;
    onUsage?.(result, charge);
    return result;
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (timeoutSignal.aborted) {
      throw new Error(`CLI 引擎「${provider.label}」响应超时，已保留断点`);
    }
    throw error;
  } finally {
    combined.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}
