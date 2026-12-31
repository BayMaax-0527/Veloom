import type { ContentBlock } from "@agentclientprotocol/sdk";
import type {
  ApiChatTurnMessage,
  ApiToolDefinition,
  ApiToolExecResult,
  ApiTurnCallbacks,
} from "@veloom/acp-gateway";
import { runApiTurn } from "@veloom/acp-gateway";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { promptImages, promptMaterials, promptText } from "./MainPromptBuilder.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import type { TurnModel } from "./SharedTurn.js";

export function apiPrompt(blocks: ContentBlock[]): ApiChatTurnMessage {
  const images = promptImages(blocks);
  return {
    role: "user",
    content: promptText(blocks),
    images: images.length ? images : undefined,
    materials: promptMaterials(blocks),
  };
}

export function executeDirect(
  rt: MainRuntime,
  model: TurnModel,
  profile: ApiProviderProfile,
  params: {
    chatSessionKey: string;
    systemPrompt: string;
    messages: ApiChatTurnMessage[];
    tools?: ApiToolDefinition[];
    getTools?: () => ApiToolDefinition[];
    resolveDeferredTool?: (name: string) => boolean;
    executeTool?: (
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<ApiToolExecResult>;
    nativeSearch?: import("@veloom/acp-gateway").ApiNativeSearchTurnOptions;
    signal: AbortSignal;
    callbacks: ApiTurnCallbacks;
    inbox?: import("@veloom/acp-gateway").TurnInbox;
    abortOnMidStreamSteer?: boolean;
    resolveInboxItemsForModel?: (
      items: readonly import("@veloom/shared/Types.js").TurnInboxItem[]
    ) => Promise<ApiChatTurnMessage | null>;
    onBeforeLlmStep?: (info: { round: number; model: string }) => void | Promise<void>;
    onBeforeToolExecute?: (info: {
      round: number;
      calls: ReadonlyArray<{ id: string; name: string }>;
    }) => void | Promise<void>;
    onInboxClaimed?: (items: readonly import("@veloom/shared/Types.js").TurnInboxItem[]) => unknown;
    fetchImpl?: typeof fetch;
    brief?: boolean;
  }
) {
  const { brief, ...options } = params;
  const baseRounds = brief ? 0 : (rt.cachedPreferences.agent?.maxToolRounds ?? 12);
  const maxParallelToolCalls = rt.cachedPreferences.agentRuntime?.maxParallelToolCalls ?? 6;
  return runApiTurn({
    profile,
    modelId: model.modelId,
    thoughtLevel: model.thoughtLevel,
    toolDispatchBudget: baseRounds,
    cuaToolDispatchBudget: brief ? 0 : Math.max(36, baseRounds),
    maxParallelToolCalls,
    defaultToolTimeoutMs: 120_000,
    injectLatestReminder: !brief,
    locale: rt.cachedPreferences.locale,
    breaker: rt.llmCircuitBreaker,
    fetchImpl: electronFetch,
    ...options,
    ...(brief ? { nativeSearch: { enabled: false, forceDisable: true } } : {}),
  });
}
