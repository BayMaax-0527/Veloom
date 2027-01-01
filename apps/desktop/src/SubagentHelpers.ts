import { randomUUID } from "node:crypto";
import {
  type ApiChatTurnMessage,
  type EndpointCircuitBreaker,
  extractApiProfileId,
  formatTurnInboxItemsForModel,
  isApiProviderId,
  runApiTurn,
  type TurnInbox,
} from "@veloom/acp-gateway";
import {
  assertAllowedApiProfile,
  assertAllowedApiRequest,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type {
  ApiProviderProfile,
  MessageRecord,
  ProviderId,
  SessionRecord,
  SubagentMessage,
  SubagentProviderKind,
  SubagentStatus,
  SubagentSummary,
  UsageEventInput,
} from "@veloom/shared/Types.js";
import {
  type HistoryScope,
  isCancelledAssistantMessage,
  isFailedUserTurnMessage,
} from "./ConversationHistory.js";
import { DirectUsageCounter, resolveTurnCostsByCurrency } from "./DirectUsageCounter.js";
import { isLocalOnlyModelEndpoint, verifyHistoryScopeForTarget } from "./HistoryScopeGuard.js";

export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 4;
export const DEFAULT_SUBAGENT_MAX_DEPTH = 3;
export const MAX_PREVIEW_CHARS = 240;
export const MAX_NOTICE_CHARS = 1800;

export interface SubagentDirectRunParams {
  agentId: string;
  name: string;
  role: string;
  parentSessionId: string;
  rootSessionId: string;
  depth: number;
  maxDepth: number;
  projectRoot: string;
  projectName: string;
  providerId: ProviderId;
  profile: ApiProviderProfile;
  modelId: string;
  systemPrompt: string;
  messages: ApiChatTurnMessage[];
  inbox: TurnInbox;
  access?: TaskAccess;
  localOnly?: boolean;
  signal: AbortSignal;
}

export interface SubagentAcpRunParams {
  agentId: string;
  name: string;
  role: string;
  parentSessionId: string;
  rootSessionId: string;
  providerId?: ProviderId;
  modelId?: string;
  projectRoot: string;
  systemPrompt: string;
  promptText: string;
  access?: TaskAccess;
  localOnly?: boolean;
  signal: AbortSignal;
}

export interface SubagentServiceOptions {
  getSession: (sessionId: string) => SessionRecord | null | undefined;
  getProject: (projectId: string) => { id: string; name: string; path: string } | null | undefined;
  listMessages: (sessionId: string) => MessageRecord[];
  getHistoryScope?: (sessionId: string) => HistoryScope | null | undefined;
  isProjectLocalOnly?: (projectId: string) => boolean | Promise<boolean>;
  isPrivacyModeEnabled?: () => boolean;
  isSessionPrivacyTainted?: (sessionId: string) => boolean;
  listApiProfiles: () => Promise<ApiProviderProfile[]>;
  getDefaultProviderId?: () => ProviderId | null | undefined;
  getMaxConcurrent?: () => number;
  getAllowedModels?: () => readonly string[] | undefined;
  maxDepth?: number;
  getInbox?: (sessionId: string) => TurnInbox | undefined;
  isTurnActive?: (sessionId: string) => boolean;
  onIdleSubagentSettled?: (rootSessionId: string) => void;
  onSubagentsUpdated?: (payload: { parentSessionId: string; subagents: SubagentSummary[] }) => void;
  runDirectSubagent?: (params: SubagentDirectRunParams) => Promise<{ text: string; stopReason: string }>;
  runAcpSubagent?: (
    params: SubagentAcpRunParams
  ) => Promise<{ text: string; stopReason: string; modelId?: string }>;
  recordUsageEvent?: (input: UsageEventInput) => void;
  fetchImpl?: typeof fetch;
  breaker?: EndpointCircuitBreaker;
}

export interface LaunchSubagentInput {
  parentSessionId: string;
  prompt: string;
  name?: string;
  role?: string;
  providerKind?: SubagentProviderKind;
  providerId?: ProviderId;
  modelId?: string;
  access?: TaskAccess;
  localOnly?: boolean;
}

export interface WaitSubagentResult {
  ok: boolean;
  reason: "settled" | "steer" | "aborted" | "timeout" | "already_settled" | "not_found";
  agents: SubagentSummary[];
  error?: string;
}

export interface InternalSubagent {
  id: string;
  name: string;
  parentSessionId: string;
  rootSessionId: string;
  providerKind: SubagentProviderKind;
  role: string;
  providerId?: ProviderId;
  profile?: ApiProviderProfile;
  modelId?: string;
  projectRoot: string;
  projectName: string;
  status: SubagentStatus;
  depth: number;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview?: string;
  prefixMessages: ApiChatTurnMessage[];
  transcript: SubagentMessage[];
  inbox: TurnInbox;
  access?: TaskAccess;
  localOnly?: boolean;
  activeAbort: AbortController | null;
  activeRunPromise: Promise<void> | null;
  pendingParentMessageIds: Map<string, string>;
}

export function prepareSubagentContinuationFromInbox(
  agent: InternalSubagent,
  completedTurnText: string
): boolean {
  if (!agent.inbox.hasPending) return false;
  const drained = agent.inbox.drainWhere(() => true);
  if (drained.length === 0) return false;

  const pendingTranscriptIds = new Set<string>();
  const extraInboxItems = [];
  for (const item of drained) {
    const transcriptId = agent.pendingParentMessageIds.get(item.id);
    if (transcriptId) {
      pendingTranscriptIds.add(transcriptId);
      agent.pendingParentMessageIds.delete(item.id);
    } else {
      extraInboxItems.push(item);
    }
  }

  const trimmedReply = completedTurnText.trim();
  if (trimmedReply) {
    const assistantMsg: SubagentMessage = {
      id: `sm_${randomUUID().slice(0, 8)}`,
      role: "assistant",
      text: trimmedReply,
      createdAt: Date.now(),
    };
    const firstPendingIdx =
      pendingTranscriptIds.size > 0 ? agent.transcript.findIndex((m) => pendingTranscriptIds.has(m.id)) : -1;
    if (firstPendingIdx >= 0) {
      agent.transcript.splice(firstPendingIdx, 0, assistantMsg);
    } else {
      agent.transcript.push(assistantMsg);
    }
    agent.lastMessagePreview = makeSubagentPreview(trimmedReply);
  }

  if (extraInboxItems.length > 0) {
    const formatted = formatTurnInboxItemsForModel(extraInboxItems);
    if (formatted) {
      agent.transcript.push({
        id: `sm_${randomUUID().slice(0, 8)}`,
        role: "user",
        text: formatted,
        createdAt: Date.now(),
      });
      agent.lastMessagePreview = makeSubagentPreview(formatted);
    }
  }

  agent.updatedAt = Date.now();
  return true;
}

export function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function makeSubagentPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > MAX_PREVIEW_CHARS ? `${flat.slice(0, MAX_PREVIEW_CHARS)}…` : flat;
}

export function buildForkPrefixFromSessionMessages(messages: readonly MessageRecord[]): ApiChatTurnMessage[] {
  const out: ApiChatTurnMessage[] = [];
  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    if (isFailedUserTurnMessage(msg) || isCancelledAssistantMessage(msg)) continue;
    const text = msg.content.trim();
    if (!text) continue;
    out.push({ role: msg.role, content: text });
  }
  return out;
}

export function buildSubagentSystemPrompt(agent: {
  name: string;
  role: string;
  depth: number;
  maxDepth: number;
  providerKind?: "api" | "acp";
}): string {
  const toolLine =
    agent.providerKind === "acp"
      ? "Work strictly from the provided context and instructions; do not assume write tools or interactive approval are available."
      : "Focus strictly on your assigned task. Use workspace tools directly to verify facts, make requested edits, or gather evidence.";
  return [
    `You are subagent "${agent.name}" (role: ${agent.role}, depth: ${agent.depth}/${agent.maxDepth}) operating inside Veloom.`,
    toolLine,
    "Return a concise, factual final summary with exact file paths, findings, or outputs so the parent agent can act immediately.",
  ].join("\n");
}

export function formatAcpSubagentPrompt(
  prefix: readonly ApiChatTurnMessage[],
  transcript: readonly SubagentMessage[]
): string {
  const parts: string[] = [];
  if (prefix.length > 0) {
    parts.push(
      "<parent_context>\n" +
        prefix
          .slice(-12)
          .map((m) => `[${m.role}]: ${m.content}`)
          .join("\n\n") +
        "\n</parent_context>"
    );
  }
  if (transcript.length > 0) {
    parts.push(transcript.map((m) => `[${m.role}]: ${m.text}`).join("\n\n"));
  }
  return parts.join("\n\n");
}

export function formatSubagentCompletionNotice(
  agent: Pick<InternalSubagent, "id" | "name" | "role" | "providerKind" | "status">,
  finalText: string
): string {
  const trimmed = finalText.trim();
  const body =
    trimmed.length > MAX_NOTICE_CHARS ? `${trimmed.slice(0, MAX_NOTICE_CHARS)}\n...[truncated]` : trimmed;
  return [
    `<subagent_completed id="${escapeXmlAttr(agent.id)}" name="${escapeXmlAttr(agent.name)}" role="${escapeXmlAttr(agent.role)}" provider_kind="${agent.providerKind}" status="${agent.status}">`,
    body || "(no output)",
    "</subagent_completed>",
  ].join("\n");
}

export function toSubagentSummary(agent: InternalSubagent): SubagentSummary {
  return {
    id: agent.id,
    name: agent.name,
    parentSessionId: agent.parentSessionId,
    providerKind: agent.providerKind,
    role: agent.role,
    ...(agent.modelId ? { modelId: agent.modelId } : {}),
    status: agent.status,
    depth: agent.depth,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    ...(agent.lastMessagePreview ? { lastMessagePreview: agent.lastMessagePreview } : {}),
    transcript: agent.transcript.map((m) => ({ ...m })),
  };
}

export async function resolveDirectSubagentProfile(params: {
  listApiProfiles: () => Promise<ApiProviderProfile[]>;
  getDefaultProviderId?: () => ProviderId | null | undefined;
  rootSession: SessionRecord | null | undefined;
  parentAgent: InternalSubagent | undefined;
  providerKind?: SubagentProviderKind;
  requestedModel?: string;
  allowedModels?: readonly string[];
  historyScope?: HistoryScope | null;
  hasForkHistory?: boolean;
  localOnly?: boolean;
  privacyModeEnabled?: boolean;
}): Promise<
  | { ok: true; profile: ApiProviderProfile; providerId: ProviderId; modelId: string }
  | { ok: false; error: string }
> {
  const enforceLocalOnly = Boolean(params.localOnly && params.privacyModeEnabled !== false);
  const rawProfiles = await params.listApiProfiles().catch(() => []);
  const profiles = rawProfiles.filter((p) => {
    if (!p.enabled || p.credentialsUnavailable) return false;
    if (enforceLocalOnly && !isLocalOnlyModelEndpoint(p.baseUrl)) return false;
    try {
      assertAllowedApiProfile(p);
      return true;
    } catch {
      return false;
    }
  });

  if (profiles.length === 0) {
    return {
      ok: false,
      error: enforceLocalOnly
        ? "项目或轮次受仅本机（localOnly）限制，当前没有可用的本机 Direct API 模型配置。"
        : "No enabled Direct API profile is available for subagent execution.",
    };
  }

  const allowedSet = new Set(params.allowedModels ?? []);
  const isModelPermitted = (model: string): boolean =>
    !isBlockedModelId(model) && (allowedSet.size === 0 || allowedSet.has(model));

  const pickModel = (profile: ApiProviderProfile, preferred?: string | null): string | null => {
    const candidates = [
      preferred?.trim(),
      profile.defaultModel?.trim(),
      ...profile.models.map((m) => m.trim()),
    ];
    for (const candidate of candidates) {
      if (candidate && isModelPermitted(candidate)) return candidate;
    }
    return null;
  };

  const isFork = params.providerKind === "fork";
  const validateResolved = (
    chosen: ApiProviderProfile,
    providerId: ProviderId,
    modelId: string
  ):
    | { ok: true; profile: ApiProviderProfile; providerId: ProviderId; modelId: string }
    | { ok: false; error: string } => {
    try {
      assertAllowedApiRequest({
        protocol: chosen.protocol,
        baseUrl: chosen.baseUrl,
        modelId,
        headers: chosen.headers,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const scopeCheck = verifyHistoryScopeForTarget({
      scope: params.historyScope,
      hasHistory: Boolean(isFork && params.hasForkHistory),
      targetProviderId: providerId,
      targetProfile: chosen,
      localOnly: params.localOnly,
      privacyModeEnabled: params.privacyModeEnabled,
    });
    if (!scopeCheck.ok) return scopeCheck;
    return { ok: true, profile: chosen, providerId, modelId };
  };

  // Pin to the parent Direct API profile whenever the parent is a Direct API agent/session
  // (or whenever providerKind === "fork"), so neither requestedModel nor unavailable parent profiles
  // can silently escape to an unrelated third-party cloud provider.
  const pinnedParentProfileId = params.parentAgent?.profile
    ? params.parentAgent.profile.id
    : params.rootSession && isApiProviderId(params.rootSession.providerId)
      ? extractApiProfileId(params.rootSession.providerId)
      : null;

  if (pinnedParentProfileId) {
    const exact = profiles.find((p) => p.id === pinnedParentProfileId);
    if (!exact) {
      return {
        ok: false,
        error: `父会话所绑定的模型配置 (api:${pinnedParentProfileId}) 当前不可用或不符合仅本机限制，已阻止子代理自动切换至其他模型提供方。`,
      };
    }
    const pinnedProviderId = `api:${exact.id}` as ProviderId;
    if (params.requestedModel) {
      const modelHostedOnParent =
        exact.defaultModel === params.requestedModel || exact.models.includes(params.requestedModel);
      if (!modelHostedOnParent && (isFork || params.localOnly || Boolean(params.historyScope))) {
        return {
          ok: false,
          error: `请求的子代理模型 "${params.requestedModel}" 不属于父会话所绑定的模型配置 (${pinnedProviderId})，已拒绝跨提供方路由。`,
        };
      }
      return validateResolved(exact, pinnedProviderId, params.requestedModel);
    }
    const preferred = params.parentAgent?.modelId ?? params.rootSession?.modelId;
    const model = pickModel(exact, preferred);
    if (!model) {
      return {
        ok: false,
        error:
          allowedSet.size > 0
            ? `父会话模型配置 (${pinnedProviderId}) 不包含允许的子代理模型 (${[...allowedSet].join(", ")})。`
            : `No allowed model found in parent Direct API profile (${pinnedProviderId}).`,
      };
    }
    return validateResolved(exact, pinnedProviderId, model);
  }

  // Forking an ACP (non-Direct-API) parent session into a Direct API provider would exfiltrate
  // parent conversation history across providers without user handoff confirmation: fail closed.
  if (isFork) {
    return {
      ok: false,
      error: "父会话未使用 Direct API 提供方，禁止 fork 子代理静默跨提供方发送父会话历史。",
    };
  }

  if (params.requestedModel) {
    const hosting = profiles.find(
      (p) => p.defaultModel === params.requestedModel || p.models.includes(params.requestedModel!)
    );
    if (!hosting) {
      return {
        ok: false,
        error: `Requested subagent model "${params.requestedModel}" is not available on any permitted Direct API profile.`,
      };
    }
    return validateResolved(hosting, `api:${hosting.id}` as ProviderId, params.requestedModel);
  }

  const defaultProv = params.getDefaultProviderId?.();
  if (defaultProv && isApiProviderId(defaultProv)) {
    const match = profiles.find((p) => p.id === extractApiProfileId(defaultProv));
    if (match) {
      const model = pickModel(match);
      if (model) return validateResolved(match, defaultProv, model);
    }
  }

  for (const profile of profiles) {
    const model = pickModel(profile);
    if (model) {
      return validateResolved(profile, `api:${profile.id}` as ProviderId, model);
    }
  }

  if (allowedSet.size > 0) {
    return {
      ok: false,
      error: `No enabled Direct API profile offers a model in subagentAllowedModels (${[...allowedSet].join(", ")}).`,
    };
  }

  return { ok: false, error: "No allowed model found in enabled Direct API profiles." };
}

export async function executeSubagentTurn(params: {
  agent: InternalSubagent;
  maxDepth: number;
  opts: SubagentServiceOptions;
  signal: AbortSignal;
}): Promise<{ text: string; stopReason: string; modelId?: string }> {
  const { agent, maxDepth, opts, signal } = params;
  const systemPrompt = buildSubagentSystemPrompt({
    name: agent.name,
    role: agent.role,
    depth: agent.depth,
    maxDepth,
  });

  if (agent.providerKind === "acp") {
    return await opts.runAcpSubagent!({
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      parentSessionId: agent.parentSessionId,
      rootSessionId: agent.rootSessionId,
      providerId: agent.providerId,
      modelId: agent.modelId,
      projectRoot: agent.projectRoot,
      systemPrompt,
      promptText: formatAcpSubagentPrompt(agent.prefixMessages, agent.transcript),
      access: agent.access,
      localOnly: agent.localOnly,
      signal,
    });
  }

  const transcriptMsgs: ApiChatTurnMessage[] = agent.transcript
    .filter((m): m is SubagentMessage & { role: "user" | "assistant" } => m.role !== "system")
    .map((m) => ({ role: m.role, content: m.text }));
  const messages = [...agent.prefixMessages, ...transcriptMsgs];

  if (opts.runDirectSubagent) {
    return await opts.runDirectSubagent({
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      parentSessionId: agent.parentSessionId,
      rootSessionId: agent.rootSessionId,
      depth: agent.depth,
      maxDepth,
      projectRoot: agent.projectRoot,
      projectName: agent.projectName,
      providerId: agent.providerId!,
      profile: agent.profile!,
      modelId: agent.modelId!,
      systemPrompt,
      messages,
      inbox: agent.inbox,
      access: agent.access,
      localOnly: agent.localOnly,
      signal,
    });
  }

  let acc = "";
  const startedAt = Date.now();
  const usageCounter = new DirectUsageCounter();
  try {
    const turnRes = await runApiTurn({
      profile: agent.profile!,
      modelId: agent.modelId!,
      thoughtLevel: null,
      systemPrompt,
      messages,
      inbox: agent.inbox,
      signal,
      breaker: opts.breaker,
      fetchImpl: opts.fetchImpl,
      callbacks: {
        onTextDelta: (chunk) => {
          acc += chunk;
        },
        onUsage: (usage) => {
          usageCounter.add(usage);
        },
      },
    });
    return { text: acc, stopReason: turnRes.stopReason };
  } finally {
    const totals = usageCounter.totals;
    if (
      opts.recordUsageEvent &&
      (totals.tokensReported ||
        totals.inputTokens > 0 ||
        totals.outputTokens > 0 ||
        totals.totalTokens > 0 ||
        Object.keys(totals.costsByCurrency).length > 0)
    ) {
      try {
        const rootSession = opts.getSession(agent.rootSessionId);
        const { costsByCurrency } = resolveTurnCostsByCurrency({
          modelId: agent.modelId ?? null,
          protocol: agent.profile?.protocol,
          baseUrl: agent.profile?.baseUrl,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          thoughtTokens: totals.thoughtTokens,
          cachedTokens: totals.cachedTokens,
          costsByCurrency: totals.costsByCurrency,
        });
        opts.recordUsageEvent({
          sessionId: agent.rootSessionId,
          projectId: rootSession?.projectId ?? null,
          source: "chat",
          providerId: agent.providerId!,
          modelId: agent.modelId ?? null,
          tokensReported: totals.tokensReported,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          thoughtTokens: totals.thoughtTokens,
          cachedTokens: totals.cachedTokens,
          totalTokens: totals.totalTokens,
          contextUsed: totals.maxContextUsed,
          contextSize: totals.maxContextSize,
          costsByCurrency,
          searchCount: 0,
          durationMs: Date.now() - startedAt,
        });
      } catch {
        // ignore usage ledger write failure
      }
    }
  }
}

export function waitForSubagentEvent(params: {
  settleListeners: Set<(agent: InternalSubagent) => void>;
  inbox?: TurnInbox;
  timeoutMs: number;
  matches: (settled: InternalSubagent) => boolean;
  signal?: AbortSignal;
}): Promise<"settled" | "steer" | "aborted" | "timeout"> {
  const { settleListeners, inbox, timeoutMs, matches, signal } = params;
  const initialSteerIds = new Set(
    (inbox?.snapshot().nextStep ?? []).filter((item) => item.kind === "steer").map((item) => item.id)
  );
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome: "settled" | "steer" | "aborted" | "timeout") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settleListeners.delete(onSettle);
      signal?.removeEventListener("abort", onAbort);
      unsubInbox?.();
      resolve(outcome);
    };
    const onSettle = (settled: InternalSubagent) => {
      if (matches(settled)) finish("settled");
    };
    const onAbort = () => finish("aborted");
    const unsubInbox = inbox?.onChange((snap) => {
      if (snap.nextStep.some((item) => item.kind === "steer" && !initialSteerIds.has(item.id))) {
        finish("steer");
      }
    });
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
    settleListeners.add(onSettle);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitForSubagentTreeIdle(params: {
  settleListeners: Set<(agent: InternalSubagent) => void>;
  rootSessionId: string;
  hasRunning: () => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const { settleListeners, rootSessionId, hasRunning, signal } = params;
  if (signal?.aborted || !hasRunning()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      settleListeners.delete(onSettle);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const onSettle = (settled: InternalSubagent) => {
      if (settled.rootSessionId !== rootSessionId && settled.parentSessionId !== rootSessionId) return;
      if (!hasRunning()) finish();
    };
    settleListeners.add(onSettle);
    signal?.addEventListener("abort", finish, { once: true });
    if (!hasRunning()) finish();
  });
}
