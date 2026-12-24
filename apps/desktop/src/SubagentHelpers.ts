import {
  extractApiProfileId,
  isApiProviderId,
  runApiTurn,
  type ApiChatTurnMessage,
  type EndpointCircuitBreaker,
  type TurnInbox,
} from "@veloom/acp-gateway";
import {
  assertAllowedApiProfile,
  assertAllowedApiRequest,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type {
  ApiProviderProfile,
  MessageRecord,
  ProviderId,
  SessionRecord,
  SubagentMessage,
  SubagentProviderKind,
  SubagentStatus,
  SubagentSummary,
} from "@veloom/shared/Types.js";
import { isCancelledAssistantMessage, isFailedUserTurnMessage } from "./ConversationHistory.js";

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
  signal: AbortSignal;
}

export interface SubagentServiceOptions {
  getSession: (sessionId: string) => SessionRecord | null | undefined;
  getProject: (projectId: string) => { id: string; name: string; path: string } | null | undefined;
  listMessages: (sessionId: string) => MessageRecord[];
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
  activeAbort: AbortController | null;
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
}): string {
  return [
    `You are subagent "${agent.name}" (role: ${agent.role}, depth: ${agent.depth}/${agent.maxDepth}) operating inside Veloom.`,
    "Focus strictly on your assigned task. Use workspace tools directly to verify facts, make requested edits, or gather evidence.",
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
  requestedModel?: string;
  allowedModels?: readonly string[];
}): Promise<
  | { ok: true; profile: ApiProviderProfile; providerId: ProviderId; modelId: string }
  | { ok: false; error: string }
> {
  const rawProfiles = await params.listApiProfiles().catch(() => []);
  const profiles = rawProfiles.filter((p) => {
    if (!p.enabled || p.credentialsUnavailable) return false;
    try {
      assertAllowedApiProfile(p);
      return true;
    } catch {
      return false;
    }
  });

  if (profiles.length === 0) {
    return { ok: false, error: "No enabled Direct API profile is available for subagent execution." };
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

  if (params.requestedModel) {
    const hosting = profiles.find(
      (p) => p.defaultModel === params.requestedModel || p.models.includes(params.requestedModel!)
    );
    const chosen = hosting ?? params.parentAgent?.profile ?? profiles[0]!;
    try {
      assertAllowedApiRequest({
        protocol: chosen.protocol,
        baseUrl: chosen.baseUrl,
        modelId: params.requestedModel,
        headers: chosen.headers,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    return {
      ok: true,
      profile: chosen,
      providerId: `api:${chosen.id}` as ProviderId,
      modelId: params.requestedModel,
    };
  }

  if (
    params.parentAgent?.profile &&
    params.parentAgent.modelId &&
    isModelPermitted(params.parentAgent.modelId)
  ) {
    return {
      ok: true,
      profile: params.parentAgent.profile,
      providerId: params.parentAgent.providerId ?? (`api:${params.parentAgent.profile.id}` as ProviderId),
      modelId: params.parentAgent.modelId,
    };
  }

  if (params.rootSession && isApiProviderId(params.rootSession.providerId)) {
    const exact = profiles.find((p) => p.id === extractApiProfileId(params.rootSession!.providerId));
    if (exact) {
      const model = pickModel(exact, params.rootSession.modelId);
      if (model) {
        return { ok: true, profile: exact, providerId: params.rootSession.providerId, modelId: model };
      }
    }
  }

  const defaultProv = params.getDefaultProviderId?.();
  if (defaultProv && isApiProviderId(defaultProv)) {
    const match = profiles.find((p) => p.id === extractApiProfileId(defaultProv));
    if (match) {
      const model = pickModel(match);
      if (model) return { ok: true, profile: match, providerId: defaultProv, modelId: model };
    }
  }

  for (const profile of profiles) {
    const model = pickModel(profile);
    if (model) {
      return { ok: true, profile, providerId: `api:${profile.id}` as ProviderId, modelId: model };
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
      signal,
    });
  }

  let acc = "";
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
    },
  });
  return { text: acc, stopReason: turnRes.stopReason };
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
