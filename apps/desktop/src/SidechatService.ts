import { randomUUID } from "node:crypto";
import {
  type ApiChatTurnMessage,
  type EndpointCircuitBreaker,
  extractApiProfileId,
  isApiProviderId,
  runApiTurn,
} from "@veloom/acp-gateway";
import { assertAllowedApiProfile, assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import { resolveTurnCostsByCurrency } from "./DirectUsageCounter.js";
import { evaluatePrivacySignals, isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import type {
  ApiProviderProfile,
  MessageRecord,
  ProviderId,
  SessionRecord,
  SidechatCreateInput,
  SidechatMessage,
  SidechatStreamEvent,
  SidechatThread,
  UsageEventInput,
  UsageInfo,
} from "@veloom/shared/Types.js";
import { type HistoryScope, scopedHistory } from "./ConversationHistory.js";
import { DirectUsageCounter } from "./DirectUsageCounter.js";
import { verifyHistoryScopeForTarget } from "./HistoryScopeGuard.js";
import {
  buildParentHistorySnapshot,
  buildSidechatSystemPrompt,
  deriveSidechatTitle,
  formatAcpSidechatTranscript,
} from "./SidechatHelpers.js";

interface InternalSidechatThread {
  id: string;
  parentSessionId: string;
  projectId: string;
  projectPath: string;
  title: string;
  quoteText?: string;
  sourceMessageId?: string;
  providerId?: ProviderId;
  modelId?: string | null;
  createdAt: number;
  updatedAt: number;
  parentHistoryScope: HistoryScope | null;
  parentSnapshot: ApiChatTurnMessage[];
  messages: SidechatMessage[];
  activeAbort: AbortController | null;
  activeRunPromise?: Promise<void> | null;
}

export interface SidechatDirectRunnerParams {
  profile: ApiProviderProfile;
  modelId: string | null;
  thoughtLevel: string | null;
  systemPrompt: string;
  messages: ApiChatTurnMessage[];
  signal: AbortSignal;
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
  onUsage?: (usage: UsageInfo) => void;
}

export interface SidechatAcpRunnerParams {
  parentSessionId?: string;
  projectId?: string;
  providerId: ProviderId;
  modelId?: string | null;
  thoughtLevel?: string | null;
  projectPath: string;
  systemPrompt: string;
  promptText: string;
  signal: AbortSignal;
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
}

export const DEFAULT_MAX_SIDECHATS_PER_SESSION = 16;
export const DEFAULT_MAX_TOTAL_SIDECHATS = 64;

export interface SidechatServiceOptions {
  getSession: (sessionId: string) => SessionRecord | null | undefined;
  getProjectPath: (projectId: string) => string | null | undefined;
  listMessages: (sessionId: string) => MessageRecord[];
  getHistoryScope?: (sessionId: string) => HistoryScope | null | undefined;
  isProjectLocalOnly?: (projectId: string) => boolean | Promise<boolean>;
  isPrivacyModeEnabled?: () => boolean;
  isSessionPrivacyTainted?: (sessionId: string) => boolean;
  resolvePrivacyTarget?: (profiles: readonly ApiProviderProfile[]) => Promise<{
    configured: boolean;
    target: {
      providerId: ProviderId;
      modelId: string | null;
      profile: ApiProviderProfile | null;
    } | null;
    unavailableError?: string;
  } | null>;
  listApiProfiles: () => Promise<ApiProviderProfile[]>;
  getDefaultProviderId?: () => ProviderId | null | undefined;
  getCustomInstructions?: () => string;
  recordUsageEvent?: (input: UsageEventInput) => void;
  fetchImpl?: typeof fetch;
  breaker?: EndpointCircuitBreaker;
  onEvent?: (event: SidechatStreamEvent) => void;
  isAcpProviderReady?: (providerId: ProviderId) => Promise<boolean>;
  runDirectPrompt?: (params: SidechatDirectRunnerParams) => Promise<{ stopReason: string }>;
  runAcpPrompt?: (params: SidechatAcpRunnerParams) => Promise<{ stopReason: string }>;
  maxThreadsPerSession?: number;
  maxTotalThreads?: number;
}

/**
 * Clean-room native Sidechat backend:
 * - Creates lightweight multi-turn forked sidechat threads bound to `parentSessionId`.
 * - Inherits a bounded snapshot of parent completed history + optional `quoteText` / `sourceMessageId`.
 * - Works seamlessly for both Direct API and ACP parent sessions without returning "unsupported".
 * - Streams live text/thought deltas and supports stop, list, close, and session disposal.
 */
export class SidechatService {
  private readonly threads = new Map<string, InternalSidechatThread>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private disposeGeneration = 0;
  private readonly opts: SidechatServiceOptions;
  private readonly maxThreadsPerSession: number;
  private readonly maxTotalThreads: number;

  constructor(options: SidechatServiceOptions) {
    this.opts = options;
    this.maxThreadsPerSession = Math.max(
      1,
      Math.trunc(options.maxThreadsPerSession ?? DEFAULT_MAX_SIDECHATS_PER_SESSION)
    );
    this.maxTotalThreads = Math.max(
      this.maxThreadsPerSession,
      Math.trunc(options.maxTotalThreads ?? DEFAULT_MAX_TOTAL_SIDECHATS)
    );
  }

  private evictSettledThreads(parentSessionId?: string, protectThreadId?: string): void {
    const sortByLru = (a: InternalSidechatThread, b: InternalSidechatThread) =>
      a.updatedAt - b.updatedAt || a.createdAt - b.createdAt;
    const evictThread = (target: InternalSidechatThread) => {
      if (!this.threads.delete(target.id)) return;
      this.emit({
        type: "thread_closed",
        sidechatId: target.id,
        parentSessionId: target.parentSessionId,
      });
    };

    if (parentSessionId) {
      const sessionThreads = [...this.threads.values()].filter((t) => t.parentSessionId === parentSessionId);
      if (sessionThreads.length > this.maxThreadsPerSession) {
        const candidates = sessionThreads
          .filter((t) => !t.activeAbort && t.id !== protectThreadId)
          .sort(sortByLru);
        let overflow = sessionThreads.length - this.maxThreadsPerSession;
        for (const candidate of candidates) {
          if (overflow <= 0) break;
          evictThread(candidate);
          overflow -= 1;
        }
      }
    }

    if (this.threads.size > this.maxTotalThreads) {
      const candidates = [...this.threads.values()]
        .filter((t) => !t.activeAbort && t.id !== protectThreadId)
        .sort(sortByLru);
      let overflow = this.threads.size - this.maxTotalThreads;
      for (const candidate of candidates) {
        if (overflow <= 0) break;
        evictThread(candidate);
        overflow -= 1;
      }
    }
  }

  async createSidechat(
    input: SidechatCreateInput
  ): Promise<{ ok: boolean; thread?: SidechatThread; error?: string }> {
    const parentSessionId = input.parentSessionId?.trim();
    if (!parentSessionId) return { ok: false, error: "parentSessionId is required." };

    const parentSession = this.opts.getSession(parentSessionId);
    if (!parentSession) return { ok: false, error: `Parent session "${parentSessionId}" not found.` };

    const projectPath = this.opts.getProjectPath(parentSession.projectId) ?? process.cwd();
    const rawMessages = this.opts.listMessages(parentSessionId);
    let parentHistoryScope: HistoryScope | null = null;
    try {
      parentHistoryScope = this.opts.getHistoryScope?.(parentSessionId) ?? null;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "无法核验父会话历史范围。",
      };
    }
    const visibleMessages = scopedHistory(rawMessages, parentHistoryScope);
    const parentSnapshot = buildParentHistorySnapshot(visibleMessages, input.sourceMessageId);
    if (parentHistoryScope?.recipient === "unverified" && parentSnapshot.length > 0) {
      return {
        ok: false,
        error: "父会话历史接收方尚未核验，请先在主对话完成历史核对后再发起 Sidechat。",
      };
    }
    const now = Date.now();
    const quoteText = input.quoteText?.trim() || undefined;
    const sourceMessageId = input.sourceMessageId?.trim() || undefined;

    const thread: InternalSidechatThread = {
      id: `side_${randomUUID().slice(0, 12)}`,
      parentSessionId,
      projectId: parentSession.projectId,
      projectPath,
      title: deriveSidechatTitle(input),
      ...(quoteText ? { quoteText } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      providerId: parentSession.providerId,
      modelId: parentSession.modelId,
      createdAt: now,
      updatedAt: now,
      parentHistoryScope,
      parentSnapshot,
      messages: [],
      activeAbort: null,
    };

    this.threads.set(thread.id, thread);
    this.evictSettledThreads(parentSessionId, thread.id);
    const snapshot = this.toPublicThread(thread);
    this.emit({ type: "thread_created", thread: snapshot });

    if (input.initialPrompt?.trim()) {
      return await this.sendMessage(thread.id, input.initialPrompt.trim());
    }
    return { ok: true, thread: snapshot };
  }

  async sendMessage(
    sidechatId: string,
    rawText: string
  ): Promise<{ ok: boolean; thread?: SidechatThread; error?: string }> {
    const thread = this.threads.get(sidechatId);
    if (!thread) return { ok: false, error: `Sidechat thread "${sidechatId}" not found.` };

    const text = rawText.trim();
    if (!text) {
      return { ok: false, thread: this.toPublicThread(thread), error: "Sidechat message cannot be empty." };
    }
    if (thread.activeAbort) {
      return {
        ok: false,
        thread: this.toPublicThread(thread),
        error: "Sidechat is already generating a response.",
      };
    }

    const gen = this.disposeGeneration;
    const controller = new AbortController();
    thread.activeAbort = controller;
    let releaseExecution!: () => void;
    const executionDone = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    thread.activeRunPromise = executionDone;
    this.activeExecutions.add(executionDone);

    const releaseReservation = () => {
      if (thread.activeAbort === controller) thread.activeAbort = null;
      if (thread.activeRunPromise === executionDone) thread.activeRunPromise = null;
      this.activeExecutions.delete(executionDone);
      releaseExecution();
    };

    let resolved: Awaited<ReturnType<SidechatService["resolveRunner"]>>;
    const parentSession = this.opts.getSession(thread.parentSessionId);
    try {
      resolved = await this.resolveRunner(parentSession, thread);
    } catch (err) {
      releaseReservation();
      const error = err instanceof Error ? err.message : String(err);
      return { ok: false, thread: this.toPublicThread(thread), error };
    }

    if (
      gen !== this.disposeGeneration ||
      controller.signal.aborted ||
      this.threads.get(sidechatId) !== thread ||
      thread.activeAbort !== controller
    ) {
      releaseReservation();
      return { ok: false, error: "Sidechat was closed or cancelled before execution started." };
    }

    if (!resolved.ok) {
      releaseReservation();
      const error = resolved.error;
      this.emit({
        type: "message_error",
        sidechatId: thread.id,
        parentSessionId: thread.parentSessionId,
        error,
      });
      return { ok: false, thread: this.toPublicThread(thread), error };
    }
    const runner = resolved.runner;

    const userMsg: SidechatMessage = {
      id: `sm_${randomUUID().slice(0, 10)}`,
      role: "user",
      content: text,
      createdAt: Date.now(),
      status: "completed",
    };
    const assistantMsg: SidechatMessage = {
      id: `sm_${randomUUID().slice(0, 10)}`,
      role: "assistant",
      content: "",
      thought: "",
      createdAt: Date.now(),
      status: "streaming",
    };

    thread.messages.push(userMsg, assistantMsg);
    thread.providerId = runner.providerId;
    thread.modelId = runner.modelId;
    thread.updatedAt = Date.now();

    this.emit({
      type: "message_started",
      sidechatId: thread.id,
      parentSessionId: thread.parentSessionId,
      messageId: assistantMsg.id,
    });
    this.emit({ type: "thread_updated", thread: this.toPublicThread(thread) });

    const privacyEnabled = this.opts.isPrivacyModeEnabled ? this.opts.isPrivacyModeEnabled() : true;
    const allSidechatTexts = [
      thread.quoteText ?? "",
      ...thread.parentSnapshot.map((m) => m.content),
      ...thread.messages.map((m) => m.content),
    ].filter((s): s is string => typeof s === "string" && s.length > 0);
    const sidechatPrivacyEval = privacyEnabled
      ? evaluatePrivacySignals({
          texts: allSidechatTexts,
          priorTurnPrivacyMarked: Boolean(this.opts.isSessionPrivacyTainted?.(thread.parentSessionId)),
        })
      : { isPrivate: false };
    const isLocalRunner = runner.kind === "direct" && isLocalOnlyModelEndpoint(runner.profile.baseUrl);
    const shield =
      privacyEnabled && sidechatPrivacyEval.isPrivate && !isLocalRunner ? createReversiblePiiShield() : null;
    const textUnmasker = shield ? shield.createStreamUnmasker() : null;
    const thoughtUnmasker = shield ? shield.createStreamUnmasker() : null;

    const rawCustomInstructions = this.opts.getCustomInstructions?.().trim() ?? "";
    const maskedCustomInstructions =
      rawCustomInstructions && shield ? shield.mask(rawCustomInstructions).text : rawCustomInstructions;
    const baseSystemPrompt = buildSidechatSystemPrompt(
      shield && thread.quoteText ? shield.mask(thread.quoteText).text : thread.quoteText
    );
    const systemPrompt = maskedCustomInstructions
      ? `${baseSystemPrompt}\n\n<veloom_user_instructions>\n${maskedCustomInstructions}\n</veloom_user_instructions>`
      : baseSystemPrompt;
    const onTextDelta = (chunk: string) => {
      if (!chunk || controller.signal.aborted) return;
      const outChunk = textUnmasker ? textUnmasker.push(chunk) : chunk;
      if (!outChunk) return;
      assistantMsg.content += outChunk;
      thread.updatedAt = Date.now();
      this.emit({
        type: "text_delta",
        sidechatId: thread.id,
        parentSessionId: thread.parentSessionId,
        messageId: assistantMsg.id,
        text: outChunk,
      });
    };
    const onThoughtDelta = (chunk: string) => {
      if (!chunk || controller.signal.aborted) return;
      const outChunk = thoughtUnmasker ? thoughtUnmasker.push(chunk) : chunk;
      if (!outChunk) return;
      assistantMsg.thought = (assistantMsg.thought ?? "") + outChunk;
      thread.updatedAt = Date.now();
      this.emit({
        type: "thought_delta",
        sidechatId: thread.id,
        parentSessionId: thread.parentSessionId,
        messageId: assistantMsg.id,
        text: outChunk,
      });
    };

    let stopReason = "end_turn";
    let errorMessage: string | undefined;

    try {
      if (runner.kind === "direct") {
        const startedAt = Date.now();
        const usageCounter = new DirectUsageCounter();
        const priorSidechat: ApiChatTurnMessage[] = thread.messages
          .slice(0, -1)
          .filter((m) => m.status === "completed" && m.content.trim().length > 0)
          .map((m) => ({ role: m.role, content: m.content }));
        const rawMessages = [...thread.parentSnapshot, ...priorSidechat];
        const maskedMessages = shield
          ? rawMessages.map((m) => ({
              ...m,
              content: m.content ? shield.mask(m.content).text : m.content,
            }))
          : rawMessages;
        try {
          const res = await this.executeDirectRunner({
            profile: runner.profile,
            modelId: runner.modelId,
            thoughtLevel: parentSession?.thoughtLevel ?? null,
            systemPrompt,
            messages: maskedMessages,
            signal: controller.signal,
            onTextDelta,
            onThoughtDelta,
            onUsage: (usage) => usageCounter.add(usage),
          });
          stopReason = controller.signal.aborted ? "cancelled" : res.stopReason;
        } finally {
          const totals = usageCounter.totals;
          if (
            this.opts.recordUsageEvent &&
            this.opts.getSession(thread.parentSessionId) &&
            (totals.tokensReported ||
              totals.inputTokens > 0 ||
              totals.outputTokens > 0 ||
              totals.totalTokens > 0 ||
              Object.keys(totals.costsByCurrency).length > 0)
          ) {
            try {
              const { costsByCurrency, costEstimated } = resolveTurnCostsByCurrency({
                modelId: runner.modelId,
                protocol: runner.profile.protocol,
                baseUrl: runner.profile.baseUrl,
                inputTokens: totals.inputTokens,
                outputTokens: totals.outputTokens,
                thoughtTokens: totals.thoughtTokens,
                cachedTokens: totals.cachedTokens,
                costsByCurrency: totals.costsByCurrency,
              });
              this.opts.recordUsageEvent({
                sessionId: thread.parentSessionId,
                projectId: thread.projectId,
                source: "chat",
                providerId: runner.providerId,
                modelId: runner.modelId,
                tokensReported: totals.tokensReported,
                inputTokens: totals.inputTokens,
                outputTokens: totals.outputTokens,
                thoughtTokens: totals.thoughtTokens,
                cachedTokens: totals.cachedTokens,
                totalTokens: totals.totalTokens,
                contextUsed: totals.maxContextUsed,
                contextSize: totals.maxContextSize,
                costsByCurrency,
                costEstimated,
                actorKind: "sidechat",
                searchCount: 0,
                durationMs: Date.now() - startedAt,
              });
            } catch {
              // ignore usage ledger write failure
            }
          }
        }
      } else {
        const rawTranscript = formatAcpSidechatTranscript(
          thread.parentSnapshot,
          thread.messages.slice(0, -1)
        );
        const transcript = shield ? shield.mask(rawTranscript).text : rawTranscript;
        const res = await this.opts.runAcpPrompt!({
          parentSessionId: thread.parentSessionId,
          projectId: thread.projectId,
          providerId: runner.providerId,
          modelId: runner.modelId,
          thoughtLevel: parentSession?.thoughtLevel ?? null,
          projectPath: thread.projectPath,
          systemPrompt,
          promptText: transcript,
          signal: controller.signal,
          onTextDelta,
          onThoughtDelta,
        });
        stopReason = controller.signal.aborted ? "cancelled" : res.stopReason;
      }
      const trailingText = textUnmasker?.flush();
      if (trailingText && !controller.signal.aborted) {
        assistantMsg.content += trailingText;
        this.emit({
          type: "text_delta",
          sidechatId: thread.id,
          parentSessionId: thread.parentSessionId,
          messageId: assistantMsg.id,
          text: trailingText,
        });
      }
      const trailingThought = thoughtUnmasker?.flush();
      if (trailingThought && !controller.signal.aborted) {
        assistantMsg.thought = (assistantMsg.thought ?? "") + trailingThought;
        this.emit({
          type: "thought_delta",
          sidechatId: thread.id,
          parentSessionId: thread.parentSessionId,
          messageId: assistantMsg.id,
          text: trailingThought,
        });
      }
      checkTurnCompletion(stopReason);
    } catch (err) {
      if (controller.signal.aborted) stopReason = "cancelled";
      else errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      releaseReservation();
      thread.updatedAt = Date.now();
      const stillOpen = gen === this.disposeGeneration && this.threads.get(thread.id) === thread;
      if (errorMessage) {
        assistantMsg.status = "error";
        assistantMsg.error = errorMessage;
        if (stillOpen) {
          this.emit({
            type: "message_error",
            sidechatId: thread.id,
            parentSessionId: thread.parentSessionId,
            messageId: assistantMsg.id,
            error: errorMessage,
          });
        }
      } else {
        assistantMsg.status = stopReason === "cancelled" ? "cancelled" : "completed";
        if (!assistantMsg.thought) delete assistantMsg.thought;
        if (stillOpen) {
          this.emit({
            type: "message_completed",
            sidechatId: thread.id,
            parentSessionId: thread.parentSessionId,
            message: { ...assistantMsg },
            stopReason,
          });
        }
      }
      if (stillOpen) {
        this.emit({ type: "thread_updated", thread: this.toPublicThread(thread) });
        this.evictSettledThreads(thread.parentSessionId, thread.id);
      }
    }

    if (errorMessage) return { ok: false, thread: this.toPublicThread(thread), error: errorMessage };
    return { ok: true, thread: this.toPublicThread(thread) };
  }

  getParentSessionId(sidechatId: string): string | null {
    return this.threads.get(sidechatId)?.parentSessionId ?? null;
  }

  stopSidechat(sidechatId: string): { ok: boolean; stopped: boolean } {
    const thread = this.threads.get(sidechatId);
    if (!thread || !thread.activeAbort) return { ok: true, stopped: false };
    thread.activeAbort.abort(new Error("Sidechat stopped by user"));
    return { ok: true, stopped: true };
  }

  listSidechats(parentSessionId: string): SidechatThread[] {
    return [...this.threads.values()]
      .filter((t) => t.parentSessionId === parentSessionId)
      .map((t) => this.toPublicThread(t))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  closeSidechat(sidechatId: string): { ok: boolean; closed: boolean } {
    const thread = this.threads.get(sidechatId);
    if (!thread) return { ok: true, closed: false };
    thread.activeAbort?.abort(new Error("Sidechat closed"));
    this.threads.delete(sidechatId);
    this.emit({
      type: "thread_closed",
      sidechatId: thread.id,
      parentSessionId: thread.parentSessionId,
    });
    return { ok: true, closed: true };
  }

  async disposeSession(parentSessionId: string, timeoutMs = 2000): Promise<void> {
    const pendingRuns: Promise<void>[] = [];
    for (const thread of [...this.threads.values()]) {
      if (thread.parentSessionId === parentSessionId) {
        if (thread.activeRunPromise) pendingRuns.push(thread.activeRunPromise);
        this.closeSidechat(thread.id);
      }
    }
    if (pendingRuns.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pendingRuns),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(50, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  async disposeAll(): Promise<void> {
    this.disposeGeneration += 1;
    for (const id of [...this.threads.keys()]) this.closeSidechat(id);
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
  }

  private async resolveRunner(
    parentSession: SessionRecord | null | undefined,
    thread: InternalSidechatThread
  ): Promise<
    | {
        ok: true;
        runner:
          | { kind: "direct"; profile: ApiProviderProfile; providerId: ProviderId; modelId: string | null }
          | { kind: "acp"; providerId: ProviderId; modelId: string | null };
      }
    | { ok: false; error: string }
  > {
    const rawProfiles = await this.opts.listApiProfiles().catch(() => []);
    const profiles = rawProfiles.filter((p) => {
      if (!p.enabled || p.credentialsUnavailable) return false;
      try {
        assertAllowedApiProfile(p);
        return true;
      } catch {
        return false;
      }
    });
    const projectId = parentSession?.projectId ?? thread.projectId;
    const localOnly = projectId ? Boolean(await this.opts.isProjectLocalOnly?.(projectId)) : false;
    const liveScope = (() => {
      try {
        return this.opts.getHistoryScope?.(thread.parentSessionId) ?? thread.parentHistoryScope;
      } catch {
        return thread.parentHistoryScope;
      }
    })();
    const hasHistory = thread.parentSnapshot.length > 0;
    const privacyEnabled = this.opts.isPrivacyModeEnabled ? this.opts.isPrivacyModeEnabled() : true;
    const tainted = Boolean(this.opts.isSessionPrivacyTainted?.(thread.parentSessionId));
    const sidechatTexts = [
      thread.quoteText ?? "",
      ...thread.parentSnapshot.map((m) => m.content),
      ...thread.messages.map((m) => m.content),
    ].filter((s): s is string => typeof s === "string" && s.length > 0);
    const needsPrivacy =
      privacyEnabled &&
      (localOnly ||
        tainted ||
        evaluatePrivacySignals({
          texts: sidechatTexts,
          hasLocalOnlyMaterial: localOnly,
          priorTurnPrivacyMarked: tainted,
        }).isPrivate);
    let privacyOverride: { providerId: ProviderId; modelId: string | null } | null = null;
    if (needsPrivacy && this.opts.resolvePrivacyTarget) {
      const resolvedPrivacy = await this.opts.resolvePrivacyTarget(rawProfiles);
      if (resolvedPrivacy?.configured && !resolvedPrivacy.target) {
        return {
          ok: false,
          error: resolvedPrivacy.unavailableError || "隐私信息模型不可用，已阻止发送分支提问。",
        };
      }
      if (resolvedPrivacy?.target) {
        privacyOverride = {
          providerId: resolvedPrivacy.target.providerId,
          modelId: resolvedPrivacy.target.modelId,
        };
      }
    }
    const parentProviderId = privacyOverride?.providerId ?? thread.providerId ?? parentSession?.providerId;
    const parentModelId =
      privacyOverride !== null ? privacyOverride.modelId : (parentSession?.modelId ?? null);

    // Never silently fall back across providers when a parent provider is bound:
    // fail closed so local-only or recipient-locked history can never leak to an unrelated cloud provider.
    if (parentProviderId) {
      if (isApiProviderId(parentProviderId)) {
        const targetId = extractApiProfileId(parentProviderId);
        const exact = profiles.find((p) => p.id === targetId);
        if (!exact) {
          return {
            ok: false,
            error: `父会话所绑定的模型配置 (${parentProviderId}) 当前不可用，已拒绝自动切换到其他模型以保护会话隐私。`,
          };
        }
        const check = verifyHistoryScopeForTarget({
          scope: liveScope,
          hasHistory,
          targetProviderId: parentProviderId,
          targetProfile: exact,
          localOnly,
          privacyModeEnabled: privacyEnabled,
          privacyRoutedTargetAuthorized: Boolean(privacyOverride),
        });
        if (!check.ok) return check;
        return {
          ok: true,
          runner: {
            kind: "direct",
            profile: exact,
            providerId: parentProviderId,
            modelId: parentModelId || exact.defaultModel || exact.models[0] || null,
          },
        };
      }

      try {
        assertAllowedCliProvider({ providerId: parentProviderId });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!this.opts.runAcpPrompt) {
        return {
          ok: false,
          error: `父会话所绑定的 ACP 引擎 (${parentProviderId}) 暂不支持 Sidechat，已拒绝自动切换到其他模型。`,
        };
      }
      const acpReady = this.opts.isAcpProviderReady
        ? await this.opts.isAcpProviderReady(parentProviderId).catch(() => false)
        : true;
      if (!acpReady) {
        return {
          ok: false,
          error: `父会话所绑定的 ACP 引擎 (${parentProviderId}) 当前未就绪，已拒绝自动切换到其他模型以保护会话隐私。`,
        };
      }
      const check = verifyHistoryScopeForTarget({
        scope: liveScope,
        hasHistory,
        targetProviderId: parentProviderId,
        targetProfile: null,
        localOnly,
        privacyModeEnabled: this.opts.isPrivacyModeEnabled ? this.opts.isPrivacyModeEnabled() : true,
      });
      if (!check.ok) return check;
      return {
        ok: true,
        runner: {
          kind: "acp",
          providerId: parentProviderId,
          modelId: parentSession?.modelId ?? null,
        },
      };
    }

    return {
      ok: false,
      error: "No verified parent provider is bound for this sidechat thread.",
    };
  }

  private async executeDirectRunner(params: SidechatDirectRunnerParams): Promise<{ stopReason: string }> {
    if (this.opts.runDirectPrompt) return await this.opts.runDirectPrompt(params);
    return await runApiTurn({
      profile: params.profile,
      modelId: params.modelId,
      thoughtLevel: params.thoughtLevel,
      systemPrompt: params.systemPrompt,
      messages: params.messages,
      maxToolRounds: 0,
      toolDispatchBudget: 0,
      nativeSearch: { enabled: false, forceDisable: true },
      signal: params.signal,
      breaker: this.opts.breaker,
      fetchImpl: this.opts.fetchImpl,
      callbacks: {
        onTextDelta: params.onTextDelta,
        onThoughtDelta: params.onThoughtDelta,
        onUsage: params.onUsage,
      },
    });
  }

  private emit(event: SidechatStreamEvent): void {
    try {
      this.opts.onEvent?.(event);
    } catch {
      // Never let listener errors crash sidechat state transitions.
    }
  }

  private toPublicThread(thread: InternalSidechatThread): SidechatThread {
    return {
      id: thread.id,
      parentSessionId: thread.parentSessionId,
      title: thread.title,
      ...(thread.quoteText ? { quoteText: thread.quoteText } : {}),
      ...(thread.sourceMessageId ? { sourceMessageId: thread.sourceMessageId } : {}),
      ...(thread.providerId ? { providerId: thread.providerId } : {}),
      ...(thread.modelId !== undefined ? { modelId: thread.modelId } : {}),
      running: Boolean(thread.activeAbort),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      messages: thread.messages.map((m) => ({ ...m })),
    };
  }
}
