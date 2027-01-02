import type { ContentBlock } from "@agentclientprotocol/sdk";
import type {
  ApiChatTurnMessage,
  ApiToolDefinition,
  ApiToolExecResult,
  ApiTurnCallbacks,
} from "@veloom/acp-gateway";
import { runApiTurn } from "@veloom/acp-gateway";
import { resolveModelThoughtLevels } from "@veloom/shared/ModelRegistry.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { promptImages, promptMaterials, promptText } from "./MainPromptBuilder.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import {
  resolveConfiguredVisionFallbackTarget,
  resolveFailoverCandidates,
  runWithSamePrivacyFailover,
} from "./ModelFailoverRouter.js";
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

function messagesContainImages(messages: readonly ApiChatTurnMessage[]): boolean {
  return messages.some((m) => (m.images?.length ?? 0) > 0);
}

export async function executeDirect(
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
  const routing = rt.cachedPreferences.modelRouting;
  const hasImages = messagesContainImages(params.messages);
  const hasRoutingConfig = Boolean(
    !brief &&
      routing &&
      ((routing.fallbackChain?.length ?? 0) > 0 || (hasImages && routing.visionFallbackProfileId)) &&
      typeof rt.configStore?.listApiProfiles === "function"
  );

  if (!hasRoutingConfig) {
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

  const allProfiles = await rt.configStore.listApiProfiles().catch(() => [profile]);
  const visionTarget = resolveConfiguredVisionFallbackTarget({
    primaryProfile: profile,
    primaryModelId: model.modelId,
    allProfiles,
    routing,
    hasImages,
  });
  const effectiveProfile = visionTarget?.profile ?? profile;
  const effectiveModelId = visionTarget?.modelId ?? model.modelId;
  if (visionTarget) {
    options.callbacks.onStage?.("waiting_response", `已自动路由至视觉模型 ${visionTarget.modelId}`);
  }
  const candidates = resolveFailoverCandidates({
    primaryProfile: effectiveProfile,
    primaryModelId: effectiveModelId,
    allProfiles,
    routing,
  });
  if (candidates.length <= 1) {
    const chosenProfile = candidates[0]?.profile ?? effectiveProfile;
    const chosenModelId = candidates[0]?.modelId || effectiveModelId;
    const compatibleThought =
      chosenProfile.id === profile.id && chosenModelId === model.modelId
        ? model.thoughtLevel
        : (() => {
            if (!model.thoughtLevel) return null;
            const supported =
              chosenProfile.thoughtLevels && chosenProfile.thoughtLevels.length > 0
                ? chosenProfile.thoughtLevels
                : resolveModelThoughtLevels(chosenModelId, chosenProfile.protocol);
            return supported.some((lvl) => lvl.toLowerCase() === model.thoughtLevel!.toLowerCase())
              ? model.thoughtLevel
              : null;
          })();
    return runApiTurn({
      profile: chosenProfile,
      modelId: chosenModelId,
      thoughtLevel: compatibleThought,
      toolDispatchBudget: baseRounds,
      cuaToolDispatchBudget: Math.max(36, baseRounds),
      maxParallelToolCalls,
      defaultToolTimeoutMs: 120_000,
      injectLatestReminder: !brief,
      locale: rt.cachedPreferences.locale,
      breaker: rt.llmCircuitBreaker,
      fetchImpl: electronFetch,
      ...options,
    });
  }

  let attemptMutated = false;
  const outcome = await runWithSamePrivacyFailover(
    candidates,
    async (candidate) => {
      attemptMutated = false;
      const isOriginalModel =
        candidate.profile.id === profile.id && candidate.modelId === (model.modelId ?? "");
      const candidateThought = isOriginalModel
        ? model.thoughtLevel
        : (() => {
            if (!model.thoughtLevel) return null;
            const supported =
              candidate.profile.thoughtLevels && candidate.profile.thoughtLevels.length > 0
                ? candidate.profile.thoughtLevels
                : resolveModelThoughtLevels(candidate.modelId, candidate.profile.protocol);
            return supported.some((lvl) => lvl.toLowerCase() === model.thoughtLevel!.toLowerCase())
              ? model.thoughtLevel
              : null;
          })();
      return runApiTurn({
        profile: candidate.profile,
        modelId: candidate.modelId,
        thoughtLevel: candidateThought,
        toolDispatchBudget: baseRounds,
        cuaToolDispatchBudget: Math.max(36, baseRounds),
        maxParallelToolCalls,
        defaultToolTimeoutMs: 120_000,
        injectLatestReminder: !brief,
        locale: rt.cachedPreferences.locale,
        breaker: rt.llmCircuitBreaker,
        fetchImpl: electronFetch,
        ...options,
        executeTool: options.executeTool
          ? async (toolName, toolArgs, toolSignal) => {
              attemptMutated = true;
              return options.executeTool!(toolName, toolArgs, toolSignal);
            }
          : undefined,
        callbacks: {
          ...options.callbacks,
          onTextDelta: (chunk) => {
            if (chunk) attemptMutated = true;
            options.callbacks.onTextDelta?.(chunk);
          },
          onThoughtDelta: (chunk) => {
            if (chunk) attemptMutated = true;
            options.callbacks.onThoughtDelta?.(chunk);
          },
          onToolCall: (info) => {
            attemptMutated = true;
            options.callbacks.onToolCall?.(info);
          },
          onWebGrounding: (grounding) => {
            attemptMutated = true;
            options.callbacks.onWebGrounding?.(grounding);
          },
        },
      });
    },
    {
      signal: params.signal,
      canFailover: () => !attemptMutated,
      onSwitch: (from, to) => {
        options.callbacks.onStage?.(
          "waiting_response",
          `${from.modelId} 暂时不可用，已切换至同隐私级别备用模型 ${to.modelId}`
        );
      },
    }
  );
  return outcome.value;
}
