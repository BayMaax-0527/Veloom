import { randomUUID } from "node:crypto";
import { t } from "@veloom/shared/I18nRuntime.js";
import { findModelSpec, resolveModelContextWindow } from "@veloom/shared/ModelRegistry.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import { incompleteTurnReason } from "@veloom/shared/TurnCompletion.js";
import {
  type ApiToolRequest,
  prepareMessagesForModelVision,
  requestCompletion,
} from "./ApiClientProviders.js";
import {
  type ApiToolDefinition,
  type ApiToolExecResult,
  normalizeStrictAlternationMessages,
  type RunApiTurnOptions,
  safeJsonParse,
  truncatePreview,
  usesGpt6Responses,
} from "./ApiClientStream.js";
import { ApiMaterials, type Payload } from "./ApiMaterials.js";
import {
  buildNativeSearchCapabilityKey,
  isNativeSearchCapabilityIncompatibilityError,
  recordNativeSearchIncompatibility,
} from "./ApiNativeSearch.js";
import { chatMessage, toolMessages } from "./ApiWireMessages.js";
import { isCuaToolName } from "./McpBridge.js";
import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  executeToolBatch,
  isDefaultConcurrencySafeTool,
} from "./ToolBatchScheduler.js";
import { repairDanglingWireToolCalls } from "./ToolCallRecovery.js";
import {
  buildLatestReminder,
  canonicalizeJsonArgs,
  RepeatToolTracker,
  withToolTimeout,
} from "./TurnGuards.js";
import { formatTurnInboxItemsForModel } from "./TurnInbox.js";

type Wire = Record<string, unknown>;
type ToolReply = { call: ApiToolRequest; error: boolean; payload: () => Payload };
const reader = "veloom_read_document";

class SteerCutInError extends Error {
  constructor() {
    super("steer_cut_in");
    this.name = "SteerCutInError";
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function rejectsTools(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  return /(?:tools?|function.call(?:ing)?).{0,60}(?:unsupported|not supported|not allowed|not available|not enabled)|(?:does not support|unsupported|unknown (?:field|parameter)|unrecognized).{0,60}(?:tools?|function.call(?:ing)?)/i.test(
    detail
  );
}

function toOpenAiContentParts(content: unknown): Wire[] {
  if (Array.isArray(content)) return content as Wire[];
  if (typeof content === "string" && content.length > 0) return [{ type: "text", text: content }];
  return [];
}

function isPinnedKvCacheAnchorUserTurn(msg: Wire): boolean {
  if (typeof msg.content === "string") {
    return msg.content.trimStart().startsWith("<loomi_owner_profile>");
  }
  if (Array.isArray(msg.content)) {
    const first = msg.content[0] as { type?: unknown; text?: unknown } | undefined;
    return first?.type === "text" && typeof first.text === "string"
      ? first.text.trimStart().startsWith("<loomi_owner_profile>")
      : false;
  }
  return false;
}

function mergeConsecutiveWireUserTurns(
  protocol: "openai-compatible" | "gemini",
  wireMessages: readonly Wire[]
): Wire[] {
  const merged: Wire[] = [];
  for (const msg of wireMessages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === "user" && msg.role === "user") {
      if (protocol === "gemini" && Array.isArray(prev.parts) && Array.isArray(msg.parts)) {
        merged[merged.length - 1] = {
          ...prev,
          parts: [...(prev.parts as unknown[]), ...(msg.parts as unknown[])],
        };
        continue;
      }
      if (protocol === "openai-compatible" && !isPinnedKvCacheAnchorUserTurn(prev)) {
        if (typeof prev.content === "string" && typeof msg.content === "string") {
          merged[merged.length - 1] = {
            ...prev,
            content: [prev.content, msg.content].filter(Boolean).join("\n\n"),
          };
        } else {
          merged[merged.length - 1] = {
            ...prev,
            content: [...toOpenAiContentParts(prev.content), ...toOpenAiContentParts(msg.content)],
          };
        }
        continue;
      }
    }
    merged.push(msg);
  }
  return merged;
}

function isInternalReaderControlRaw(raw: string): boolean {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "");
  return /^\{\s*"(?:veloomRead|veloomDocument)"\b/.test(trimmed);
}

function sanitizeTextOnlyAssistant(protocol: "openai-compatible" | "gemini", assistant?: Wire): Wire | null {
  if (!assistant) return null;
  if (protocol === "gemini") {
    const parts = Array.isArray(assistant.parts) ? assistant.parts : [];
    return parts.length > 0 ? assistant : null;
  }
  const next = { ...assistant };
  if (Array.isArray(next.tool_calls) && next.tool_calls.length === 0) {
    delete next.tool_calls;
  }
  const hasContent =
    typeof next.content === "string" ? next.content.trim().length > 0 : Boolean(next.content);
  return hasContent || Array.isArray(next.tool_calls) ? next : null;
}

async function runCheckpointSafely(fn: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!fn) return;
  try {
    await fn();
  } catch {
    // Checkpoint persistence errors must never break the active model turn.
  }
}

function findClosestToolNames(target: string, available: readonly string[], limit = 3): string[] {
  const needle = target.toLowerCase();
  return available
    .map((name) => {
      const lower = name.toLowerCase();
      let score = 0;
      if (lower.includes(needle) || needle.includes(lower)) score += 10;
      for (const part of needle.split(/[^a-z0-9]+/).filter((p) => p.length >= 2)) {
        if (lower.includes(part)) score += 3;
      }
      return { name, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((item) => item.name);
}

async function execute(
  options: RunApiTurnOptions,
  call: ApiToolRequest,
  materials: ApiMaterials
): Promise<ToolReply> {
  const { callbacks, executeTool } = options;
  const { id, name, parsed } = call;
  let toolsList = options.tools;
  let definition = toolsList?.find((tool) => tool.name === name);
  if (!definition && options.resolveDeferredTool?.(name)) {
    toolsList = options.getTools ? options.getTools() : toolsList;
    definition = toolsList?.find((tool) => tool.name === name);
  }
  const allowed = Boolean(definition && executeTool && parsed.ok);
  callbacks?.onStage?.("tooling", t("rt.stage.runningTool", { title: name }));
  callbacks?.onToolCall?.({
    toolCallId: id,
    title: name,
    name,
    kind: definition?.kind || "other",
    status: allowed ? "in_progress" : "failed",
    inputPreview: truncatePreview(parsed.ok ? JSON.stringify(parsed.args, null, 2) : call.rawJson, 700),
  });
  let result: ApiToolExecResult;
  if (parsed.ok && executeTool && definition) {
    try {
      const effectiveTimeoutMs = definition.timeoutMs ?? options.defaultToolTimeoutMs;
      result = await withToolTimeout(options.signal, effectiveTimeoutMs, (toolSignal) =>
        executeTool(name, parsed.args, toolSignal)
      );
    } catch (err) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : err instanceof Error
            ? err
            : new Error("已手动停止生成");
      }
      result = {
        isError: true,
        outputText: err instanceof Error ? err.message : String(err || "工具执行失败"),
      };
    }
  } else {
    const closeNames =
      parsed.ok && !definition
        ? findClosestToolNames(
            name,
            (toolsList ?? []).map((t) => t.name)
          )
        : [];
    const hint = closeNames.length > 0 ? `（相近可用工具：${closeNames.join(", ")}）` : "";
    result = { isError: true, outputText: parsed.ok ? `当前执行未开放此工具${hint}` : parsed.error };
  }
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("已手动停止生成");
  }
  const safeResult: ApiToolExecResult =
    typeof result.outputText === "string"
      ? { ...result, outputText: redactRuntimeSecrets(result.outputText) }
      : result;
  callbacks?.onToolCallUpdate?.({
    toolCallId: id,
    status: safeResult.isError ? "failed" : "completed",
    outputPreview: truncatePreview(safeResult.outputText, 2400),
    locations: safeResult.locations,
    diffs: safeResult.diffs,
  });
  return { call, error: Boolean(safeResult.isError), payload: materials.tool(id, name, safeResult) };
}

function attachReminderToReply(reply: ToolReply, reminderText: string): ToolReply {
  const basePayload = reply.payload;
  return {
    ...reply,
    payload: () => {
      const data = basePayload();
      return {
        ...data,
        text: data.text ? `${data.text}\n\n${reminderText}` : reminderText,
      };
    },
  };
}

export async function runModelLoop(options: RunApiTurnOptions): Promise<{ stopReason: string }> {
  const { profile, callbacks, signal } = options;
  const model = options.modelId || profile.defaultModel || profile.models[0];
  if (!model) throw new Error(`API 供应商「${profile.name}」未配置可用模型`);
  const { protocol } = profile;
  const materials = new ApiMaterials(options, model);
  const base =
    protocol === "openai-compatible"
      ? options.messages
      : normalizeStrictAlternationMessages(options.messages);
  const latestUser = base.findLast((m) => m.role === "user");
  // Retain the original explicit-image guard for unversioned, image-only legacy requests.
  if (
    !latestUser?.materials?.length &&
    latestUser?.images?.some((img) => !img.sourceId && img.source !== "document")
  ) {
    prepareMessagesForModelVision(model, base);
  }
  const initial = base.map((msg) => ({ role: msg.role, payload: materials.message(msg) }));
  materials.plan(options);
  const history: Array<() => Wire[]> = [];
  const pruneHistoryOldToolOutputs = () => {
    if (protocol === "gemini" || round < 3 || history.length <= 2) return;
    const contextCharsBudget = Math.min(120_000, Math.floor(resolveModelContextWindow(model) * 3 * 0.6));
    let olderChars = 0;
    const cutoff = history.length - 2;
    for (let i = 0; i < cutoff; i += 1) {
      for (const msg of history[i]!()) {
        if (typeof msg.content === "string") olderChars += msg.content.length;
        else if (Array.isArray(msg.parts)) olderChars += JSON.stringify(msg.parts).length;
      }
    }
    if (olderChars <= contextCharsBudget) return;
    for (let i = 0; i < cutoff; i += 1) {
      const materialized = history[i]!();
      let changed = false;
      const compacted = materialized.map((msg) => {
        if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > 4_000) {
          changed = true;
          const label = typeof msg.name === "string" ? msg.name : "tool";
          return {
            ...msg,
            content: `[compacted earlier tool result: ${label}, ${msg.content.length} chars; re-read specific line range if needed]`,
          };
        }
        return msg;
      });
      if (changed) history[i] = () => compacted;
    }
  };
  const features = { streamUsage: true };
  let native = findModelSpec(model)?.supportsTools !== false;
  let activeTools = options.getTools ? options.getTools() : options.tools;
  let activeExecuteTool = options.executeTool;
  let activeNativeSearch = options.nativeSearch;
  let nativeSearchFallbackAttempted = false;
  let fallbackToolsOverride: ApiToolDefinition[] | undefined;
  // Preserve the default ceiling on external tool dispatches. Local, strictly advancing
  // material selections share an explicit user budget, never an implicit file endpoint.
  const maxRounds = options.maxToolRounds ?? Number.POSITIVE_INFINITY;
  const baseToolBudget = options.toolDispatchBudget ?? options.maxToolRounds ?? 8;
  const cuaToolBudget =
    baseToolBudget > 0 ? Math.max(baseToolBudget, options.cuaToolDispatchBudget ?? 36) : 0;
  let toolBudget = baseToolBudget;
  let dispatched = 0;
  let round = 0;
  const requestedReaderKeys = new Set<string>();
  let paused = "";
  const repeatTracker = new RepeatToolTracker(options.repeatToolOptions);
  const dispatchedToolCallIds = new Set<string>();
  const latestReminder = options.injectLatestReminder ? buildLatestReminder(new Date(), options.locale) : "";
  let unsettledInboxHistoryCount = 0;
  const notifiedInboxItemIds = new Set<string>();

  function rollbackUnsettledInbox(): void {
    if (unsettledInboxHistoryCount > 0) {
      history.splice(history.length - unsettledInboxHistoryCount, unsettledInboxHistoryCount);
      unsettledInboxHistoryCount = 0;
    }
    options.inbox?.returnClaims();
  }

  async function notifyClaimedInbox(
    claimed: readonly import("@veloom/shared/Types.js").TurnInboxItem[]
  ): Promise<void> {
    const fresh = claimed.filter((item) => !notifiedInboxItemIds.has(item.id));
    if (fresh.length === 0) return;
    for (const item of fresh) notifiedInboxItemIds.add(item.id);
    await options.onInboxClaimed?.(fresh);
  }

  async function prepareResolvedInboxEntry(
    claimed: readonly import("@veloom/shared/Types.js").TurnInboxItem[]
  ): Promise<(() => Wire[]) | null> {
    if (options.resolveInboxItemsForModel) {
      const resolved = await options.resolveInboxItemsForModel(claimed);
      if (resolved) {
        const payload = materials.message(resolved);
        return () => {
          const data = payload();
          return data.text.trim() || data.images.length ? [chatMessage(protocol, "user", data)] : [];
        };
      }
    }
    const formatted = formatTurnInboxItemsForModel(claimed);
    if (!formatted) return null;
    return () => [chatMessage(protocol, "user", { text: formatted, images: [] })];
  }

  async function claimAndAppendStepInbox(): Promise<boolean> {
    const claimed = options.inbox?.claimStep() ?? [];
    if (claimed.length === 0) return false;
    let entryFactory: (() => Wire[]) | null;
    try {
      entryFactory = await prepareResolvedInboxEntry(claimed);
    } catch (error) {
      if (signal?.aborted) {
        options.inbox?.returnClaims(claimed, "nextStep");
      } else {
        options.inbox?.settleClaims(claimed.map((item) => item.id));
      }
      throw error;
    }
    if (signal?.aborted) {
      options.inbox?.returnClaims(claimed, "nextStep");
      return false;
    }
    if (!entryFactory) {
      options.inbox?.settleClaims(claimed.map((item) => item.id));
      return false;
    }
    if (claimed.some((item) => item.kind === "steer")) {
      repeatTracker.resetOnUserInput();
      requestedReaderKeys.clear();
    }
    await notifyClaimedInbox(claimed);
    history.push(entryFactory);
    unsettledInboxHistoryCount += 1;
    return true;
  }

  function finish(stopReason: string) {
    const gaps = materials.unavailable;
    if (materials.segmented && materials.hasRemaining) {
      gaps.push(round >= maxRounds ? "工具轮次已用完，仍有材料未送达" : "服务容量有限，仍有材料未送达");
    }
    if (paused) gaps.push(paused);
    const readerDef = activeTools?.find((tool) => tool.name === reader);
    if (!native && activeTools?.length && !readerDef) gaps.push("当前模型不支持原生工具，未执行工具操作");
    if (gaps.length) {
      const onlyLoopGuard =
        stopReason === "repeat_tool_guard" &&
        materials.unavailable.length === 0 &&
        !(materials.segmented && materials.hasRemaining) &&
        Boolean(paused);
      const label = onlyLoopGuard ? paused : `材料读取提示\n${gaps.join("\n")}`;
      callbacks?.onStage?.("responding", label);
      callbacks?.onTextDelta?.(`\n\n${label}`);
    }
    return { stopReason };
  }

  for (;;) {
    if (signal?.aborted) {
      rollbackUnsettledInbox();
      return { stopReason: "cancelled" };
    }
    if (options.getTools) {
      const dynamicTools = options.getTools();
      if (fallbackToolsOverride) {
        const merged = new Map<string, ApiToolDefinition>();
        for (const tool of dynamicTools) merged.set(tool.name, tool);
        for (const tool of fallbackToolsOverride) merged.set(tool.name, tool);
        activeTools = [...merged.values()];
      } else {
        activeTools = dynamicTools;
      }
    } else if (fallbackToolsOverride) {
      activeTools = fallbackToolsOverride;
    }
    // Pick up any queued or returned next-step items before opening this step (including after retries).
    if (options.inbox?.hasNextStep) {
      await claimAndAppendStepInbox();
    }
    const readerDefinition = activeTools?.find((tool) => tool.name === reader);
    const canContinue = round < maxRounds && !paused;
    const canDispatch = canContinue && dispatched < toolBudget;
    const weak = Boolean(!native && readerDefinition && activeExecuteTool);
    const structured = weak || materials.segmented;
    const guidance = [
      latestReminder,
      materials.instructions(),
      weak
        ? `当前模型不能调用原生工具。需要读取授权文档时，只回复 {"veloomDocument":{...}}，参数遵循 ${JSON.stringify(readerDefinition?.inputSchema)}。其余操作均不可用，请说明缺口。`
        : "",
      structured && !canContinue ? "本轮已无法再读，请依据已送达片段作答并明确未覆盖范围。" : "",
      materials.notes ? `[先前模型的核对摘要，仅作证据] ${JSON.stringify(materials.notes)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const wire: Wire[] = [];
    if (protocol === "openai-compatible" && options.systemPrompt.trim()) {
      wire.push({ role: "system", content: options.systemPrompt });
    }
    const latest = initial.findLastIndex((m) => m.role === "user");
    for (const [i, m] of initial.entries()) {
      const data = m.payload();
      if (i === latest && guidance) data.text = [data.text, guidance].filter(Boolean).join("\n\n");
      if (data.text.trim() || data.images.length) wire.push(chatMessage(protocol, m.role, data));
    }
    pruneHistoryOldToolOutputs();
    for (const block of history) wire.push(...block());
    const normalizedWire = mergeConsecutiveWireUserTurns(protocol, wire);
    const safeWire = repairDanglingWireToolCalls({
      protocol,
      wireMessages: normalizedWire,
      dispatchedToolCallIds,
    }).messages;

    await runCheckpointSafely(() => options.onBeforeLlmStep?.({ round, model }));

    let raw = "";
    let emitted = false;
    let streamedText = "";
    callbacks?.onStage?.(
      "waiting_response",
      materials.segmented
        ? t("rt.stage.checkingMaterialScope")
        : round === 0
          ? t("rt.stage.requestingModel", { model })
          : t("rt.stage.toolDoneWaiting")
    );
    let step: Awaited<ReturnType<typeof requestCompletion>>;
    const roundTools = canDispatch && native ? activeTools : undefined;
    let stepAbort: AbortController | null = null;
    let unsubSteerAbort: (() => void) | null = null;
    let onTurnAbort: (() => void) | null = null;
    let steeredMidStream = false;
    if (
      options.abortOnMidStreamSteer &&
      options.inbox &&
      canContinue &&
      typeof options.inbox.onChange === "function"
    ) {
      stepAbort = new AbortController();
      if (signal) {
        onTurnAbort = () => stepAbort?.abort(signal.reason);
        if (signal.aborted) stepAbort.abort(signal.reason);
        else signal.addEventListener("abort", onTurnAbort, { once: true });
      }
      const triggerCutIn = () => {
        if (steeredMidStream || signal?.aborted || stepAbort?.signal.aborted) return;
        steeredMidStream = true;
        stepAbort?.abort(new SteerCutInError());
      };
      if (options.inbox.hasUserSteer) {
        triggerCutIn();
      } else {
        unsubSteerAbort = options.inbox.onChange((snap) => {
          if (snap.nextStep.some((item) => item.kind === "steer")) {
            triggerCutIn();
          }
        });
      }
    }
    const requestSignal = stepAbort ? stepAbort.signal : signal;
    try {
      step = await requestCompletion({
        ...options,
        signal: requestSignal,
        wireMessages: safeWire,
        features,
        tools: roundTools,
        executeTool: activeExecuteTool,
        nativeSearch: activeNativeSearch,
        callbacks: {
          ...callbacks,
          onUsage: (sample) => {
            materials.usage(sample.totalTokens ?? sample.used);
            callbacks?.onUsage?.(sample);
          },
          onTextDelta: (chunk) => {
            emitted = true;
            streamedText += chunk;
            if (structured) raw += chunk;
            else callbacks?.onTextDelta?.(chunk);
          },
          onThoughtDelta: (chunk) => {
            emitted = true;
            callbacks?.onThoughtDelta?.(chunk);
          },
        },
      });
    } catch (error) {
      if (steeredMidStream && !signal?.aborted) {
        const suppressControlRaw = Boolean(raw && isInternalReaderControlRaw(raw));
        if (raw && !suppressControlRaw) callbacks?.onTextDelta?.(raw);
        options.inbox?.settleClaims();
        unsettledInboxHistoryCount = 0;
        if (streamedText.trim() && !suppressControlRaw) {
          const partialText = streamedText;
          history.push(() => [chatMessage(protocol, "assistant", { text: partialText, images: [] })]);
        }
        await claimAndAppendStepInbox();
        round += 1;
        continue;
      }
      if (!emitted) rollbackUnsettledInbox();
      else {
        options.inbox?.settleClaims();
        unsettledInboxHistoryCount = 0;
      }
      if (signal?.aborted) return { stopReason: "cancelled" };
      if (emitted) {
        if (raw && !isInternalReaderControlRaw(raw)) callbacks?.onTextDelta?.(raw);
        throw error;
      }
      if (
        activeNativeSearch?.enabled &&
        !activeNativeSearch.forceDisable &&
        round === 0 &&
        dispatched === 0 &&
        !nativeSearchFallbackAttempted &&
        isNativeSearchCapabilityIncompatibilityError(error)
      ) {
        const reason = error instanceof Error ? error.message : String(error);
        const capKey = buildNativeSearchCapabilityKey({
          protocol,
          baseUrl: profile.baseUrl,
          modelId: model,
          toolNames: (roundTools ?? []).map((tool) => tool.name),
        });
        const wildcardKey = buildNativeSearchCapabilityKey({
          protocol,
          baseUrl: profile.baseUrl,
          modelId: model,
        });
        recordNativeSearchIncompatibility(capKey, reason);
        recordNativeSearchIncompatibility(wildcardKey, reason);
        nativeSearchFallbackAttempted = true;
        activeNativeSearch = { ...activeNativeSearch, enabled: false };
        if (activeNativeSearch.allowFallback && activeNativeSearch.onCapabilityFallback) {
          const rebuilt = await activeNativeSearch.onCapabilityFallback(reason);
          if (rebuilt) {
            fallbackToolsOverride = rebuilt.tools;
            activeTools = rebuilt.tools;
            activeExecuteTool = rebuilt.executeTool;
            const fallbackNote = t("rt.search.fallbackNote", { reason, label: rebuilt.fallbackLabel });
            callbacks?.onStage?.(
              "waiting_response",
              t("rt.stage.nativeSearchFallbackStage", { label: rebuilt.fallbackLabel })
            );
            callbacks?.onWebGrounding?.({
              provider: rebuilt.fallbackProvider ?? (protocol === "gemini" ? "gemini" : "openai"),
              serviceLabel: rebuilt.fallbackLabel,
              channelKind: rebuilt.fallbackChannelKind ?? "host",
              citations: [],
              persistAllowed: true,
              searchCount: 0,
              fallbackUsed: true,
              fallbackNote,
            });
            continue;
          }
        }
        throw new Error(t("rt.search.incompatError", { reason }));
      }
      if (
        native &&
        canDispatch &&
        activeTools?.length &&
        rejectsTools(error) &&
        !usesGpt6Responses(profile, model)
      ) {
        native = false;
        callbacks?.onStage?.("waiting_response", t("rt.stage.fallbackReadOnly"));
        continue;
      }
      if (!materials.recover(error)) throw error;
      callbacks?.onStage?.("waiting_response", t("rt.stage.reorganizingUndelivered"));
      continue;
    } finally {
      unsubSteerAbort?.();
      if (onTurnAbort) signal?.removeEventListener("abort", onTurnAbort);
    }
    if (steeredMidStream && !signal?.aborted) {
      const suppressControlRaw = Boolean(raw && isInternalReaderControlRaw(raw));
      if (raw && !suppressControlRaw) callbacks?.onTextDelta?.(raw);
      options.inbox?.settleClaims();
      unsettledInboxHistoryCount = 0;
      if ((emitted || streamedText.trim().length > 0) && !suppressControlRaw) {
        materials.accept();
      }
      if (streamedText.trim() && !suppressControlRaw) {
        const partialText = streamedText;
        history.push(() => [chatMessage(protocol, "assistant", { text: partialText, images: [] })]);
      } else if (!suppressControlRaw) {
        const assistantRecord = sanitizeTextOnlyAssistant(protocol, step.assistant);
        if (assistantRecord && !step.calls?.length) {
          history.push(() => [assistantRecord]);
        }
      }
      await claimAndAppendStepInbox();
      round += 1;
      continue;
    }
    if (signal?.aborted || step.stopReason === "cancelled") {
      if (!emitted) rollbackUnsettledInbox();
      else {
        options.inbox?.settleClaims();
        unsettledInboxHistoryCount = 0;
      }
      return { stopReason: "cancelled" };
    }
    options.inbox?.settleClaims();
    unsettledInboxHistoryCount = 0;
    materials.accept();
    if (incompleteTurnReason(step.stopReason)) {
      if (raw && !isInternalReaderControlRaw(raw)) callbacks?.onTextDelta?.(raw);
      return finish(step.stopReason);
    }

    if (step.calls?.length) {
      if (raw && !isInternalReaderControlRaw(raw)) callbacks?.onTextDelta?.(raw);
      if (!native || !canDispatch || !activeExecuteTool || !step.assistant) {
        paused ||= canDispatch ? "模型请求的工具不可用" : "工具轮次已用完";
        return finish(step.stopReason);
      }
      dispatched += 1;
      if (cuaToolBudget > toolBudget && step.calls.some((call) => isCuaToolName(call.name))) {
        toolBudget = cuaToolBudget;
      }
      const roundExecOpts: RunApiTurnOptions = {
        ...options,
        tools: activeTools,
        executeTool: activeExecuteTool,
      };

      await runCheckpointSafely(() =>
        options.onBeforeToolExecute?.({
          round,
          calls: step.calls!.map((call) => ({ id: call.id, name: call.name })),
        })
      );

      // A provider may issue parallel reads against the same input. Only a previous,
      // acknowledged model round with exclusively document reads is evidence that a repeated
      // document read made no progress; mixing with other tools is order-independent.
      const previousReaderKeys = new Set(requestedReaderKeys);
      requestedReaderKeys.clear();
      const shortCircuitedReads = new Map<string, string>();
      const allCallsAreDocReads = step.calls.every((call) => call.name === reader && call.parsed.ok);
      if (allCallsAreDocReads) {
        for (const call of step.calls) {
          if (!call.parsed.ok) continue;
          const key = canonicalizeJsonArgs(call.parsed.args);
          if (previousReaderKeys.has(key)) {
            paused = "相同文档请求未推进，已停止重复读取";
            shortCircuitedReads.set(call.id, paused);
            continue;
          }
          requestedReaderKeys.add(key);
        }
      }

      let replies: ToolReply[];
      try {
        replies = await executeToolBatch({
          items: step.calls,
          maxConcurrency: options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS,
          signal,
          isConcurrencySafe: (call) =>
            isDefaultConcurrencySafeTool(
              call.name,
              activeTools?.find((tool) => tool.name === call.name)
            ),
          execute: async (call) => {
            const shortCircuitMsg = shortCircuitedReads.get(call.id);
            if (shortCircuitMsg) {
              return { call, error: true, payload: () => ({ text: shortCircuitMsg, images: [] }) };
            }
            dispatchedToolCallIds.add(call.id);
            return execute(roundExecOpts, call, materials);
          },
        });
      } catch (err) {
        if (signal?.aborted) return { stopReason: "cancelled" };
        throw err;
      }

      if (signal?.aborted) return { stopReason: "cancelled" };

      let hitHardPause = "";
      const enrichedReplies = replies.map((reply) => {
        if (shortCircuitedReads.has(reply.call.id)) return reply;
        const reminder = repeatTracker.observe({
          toolName: reply.call.name,
          args: reply.call.parsed.ok ? reply.call.parsed.args : reply.call.rawJson,
          isError: reply.error,
        });
        if (reminder?.hardPause) {
          hitHardPause =
            reminder.pattern === "oscillation"
              ? `检测到工具振荡循环（${reminder.toolName} 反复往返 ${reminder.count} 轮），已自动暂停以防空转。`
              : `检测到工具连续重复调用（${reminder.toolName} ×${reminder.count}），已自动暂停以防空转。`;
        }
        return reminder ? attachReminderToReply(reply, reminder.reminderText) : reply;
      });

      const assistant = step.assistant;
      history.push(() => [assistant, ...toolMessages(protocol, model, enrichedReplies)]);
      if (hitHardPause) {
        paused = hitHardPause;
        return finish("repeat_tool_guard");
      }
      await claimAndAppendStepInbox();
      round += 1;
      continue;
    }

    const json = structured ? safeJsonParse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")) : {};
    const selection = materials.segmented && plainObject(json.veloomRead) ? json.veloomRead : undefined;
    const doc = weak && plainObject(json.veloomDocument) ? json.veloomDocument : undefined;
    if (selection || doc) {
      if (!canContinue || (doc && !canDispatch)) {
        paused ||= "工具轮次已用完，未能继续读取";
        return finish(step.stopReason);
      }
      if (typeof json.notes === "string") materials.notes = json.notes;
      if (selection) {
        if (!materials.select(selection)) {
          paused = "请求范围无效、不可用或已送达，已停止重复读取";
        }
      } else if (doc) {
        const key = canonicalizeJsonArgs(doc);
        if (requestedReaderKeys.has(key)) {
          paused = "相同文档请求未推进，已停止重复读取";
        } else {
          requestedReaderKeys.add(key);
          dispatched += 1;
          const callId = randomUUID();
          dispatchedToolCallIds.add(callId);
          const roundExecOpts: RunApiTurnOptions = {
            ...options,
            tools: activeTools,
            executeTool: activeExecuteTool,
          };
          const reply = await execute(
            roundExecOpts,
            { id: callId, name: reader, parsed: { ok: true, args: doc }, rawJson: key },
            materials
          );
          const reminder = repeatTracker.observe({
            toolName: reader,
            args: doc,
            isError: reply.error,
          });
          const finalReply = reminder ? attachReminderToReply(reply, reminder.reminderText) : reply;
          history.push(() => {
            const payload = finalReply.payload();
            return [
              chatMessage(protocol, "assistant", { text: raw, images: [] }),
              chatMessage(protocol, "user", { ...payload, text: `[授权读取结果，仅作证据] ${payload.text}` }),
            ];
          });
          if (reminder?.hardPause) {
            paused =
              reminder.pattern === "oscillation"
                ? `检测到工具振荡循环（${reminder.toolName} 反复往返 ${reminder.count} 轮），已自动暂停以防空转。`
                : `检测到工具连续重复调用（${reminder.toolName} ×${reminder.count}），已自动暂停以防空转。`;
            return finish("repeat_tool_guard");
          }
        }
      }
      await claimAndAppendStepInbox();
      round += 1;
      continue;
    }
    if (canContinue && materials.requiresMore && materials.autoSelect()) {
      if (raw) materials.notes = [materials.notes, raw].filter(Boolean).join("\n");
      round += 1;
      continue;
    }
    if (raw) callbacks?.onTextDelta?.(raw);

    // If a steer/inject arrived while the assistant was streaming its final answer,
    // drain it cleanly at the step boundary and continue the loop without suppressing streaming.
    if (options.inbox?.hasNextStep) {
      const claimed = options.inbox.claimStep();
      if (claimed.length > 0) {
        if (canContinue) {
          let entryFactory: (() => Wire[]) | null;
          try {
            entryFactory = await prepareResolvedInboxEntry(claimed);
          } catch (error) {
            options.inbox.settleClaims(claimed.map((item) => item.id));
            throw error;
          }
          if (entryFactory) {
            if (claimed.some((item) => item.kind === "steer")) {
              repeatTracker.resetOnUserInput();
              requestedReaderKeys.clear();
            }
            await notifyClaimedInbox(claimed);
            const assistantRecord = sanitizeTextOnlyAssistant(protocol, step.assistant);
            if (assistantRecord) {
              history.push(() => [assistantRecord]);
            }
            history.push(entryFactory);
            unsettledInboxHistoryCount += 1;
            round += 1;
            continue;
          }
          options.inbox.settleClaims(claimed.map((item) => item.id));
        } else {
          const ephemeralIds = claimed
            .filter((item) => item.source === "todo-reminder")
            .map((item) => item.id);
          if (ephemeralIds.length > 0) options.inbox.settleClaims(ephemeralIds);
          const persistentClaims = claimed.filter((item) => item.source !== "todo-reminder");
          if (persistentClaims.length > 0) {
            options.inbox.returnClaims(persistentClaims, "nextTurn");
          }
        }
      }
    }

    return finish(step.stopReason);
  }
}
