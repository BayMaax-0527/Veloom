import { randomUUID } from "node:crypto";
import {
  type ApiChatTurnMessage,
  getCuratedCliRecipe,
  isApiProviderId,
  TurnInbox,
} from "@veloom/acp-gateway";
import {
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  filterAllowedModelIds,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import type {
  ApiProviderProfile,
  ProviderId,
  SubagentMessage,
  SubagentProviderKind,
  SubagentStatus,
  SubagentSummary,
} from "@veloom/shared/Types.js";
import { type HistoryScope, scopedHistory } from "./ConversationHistory.js";
import { mergeSubagentConstraints, type SubagentExecutionConstraints } from "./HistoryScopeGuard.js";
import {
  buildForkPrefixFromSessionMessages,
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  executeSubagentTurn,
  formatSubagentCompletionNotice,
  type InternalSubagent,
  type LaunchSubagentInput,
  makeSubagentPreview,
  prepareSubagentContinuationFromInbox,
  resolveDirectSubagentProfile,
  type SubagentAcpRunParams,
  type SubagentDirectRunParams,
  type SubagentServiceOptions,
  toSubagentSummary,
  type WaitSubagentResult,
  waitForSubagentEvent,
  waitForSubagentTreeIdle,
} from "./SubagentHelpers.js";
import { hydrateSubagentSnapshots, resolveHydratedSubagentRuntime } from "./SubagentHydration.js";
import { getActiveTaintGuard, type TurnTaintGuard } from "./TurnTaintGuard.js";

export {
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  type LaunchSubagentInput,
  type SubagentAcpRunParams,
  type SubagentDirectRunParams,
  type SubagentServiceOptions,
  type WaitSubagentResult,
};

export const DEFAULT_MAX_SETTLED_SUBAGENTS_PER_SESSION = 24;
export const DEFAULT_MAX_TOTAL_SUBAGENTS = 96;
const DEFAULT_MAX_SESSION_GENERATIONS = 1024;

export class SubagentService {
  private readonly agents = new Map<string, InternalSubagent>();
  private readonly sessionConstraints = new Map<string, SubagentExecutionConstraints>();
  private readonly sessionTaintGuards = new Map<string, TurnTaintGuard>();
  private readonly agentTaintedSources = new Map<string, Set<string>>();
  private readonly settleListeners = new Set<(agent: InternalSubagent) => void>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private globalDisposeGeneration = 0;
  private pendingLaunchCount = 0;
  private readonly opts: SubagentServiceOptions;
  readonly maxDepth: number;
  private readonly maxSettledPerSession: number;
  private readonly maxTotalAgents: number;
  private readonly maxSessionGenerations: number;

  constructor(
    options: SubagentServiceOptions & {
      maxSettledPerSession?: number;
      maxTotalAgents?: number;
      maxSessionGenerations?: number;
    }
  ) {
    this.opts = options;
    this.maxDepth = Math.max(1, Math.min(6, Math.round(options.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH)));
    this.maxSettledPerSession = Math.max(
      1,
      Math.trunc(options.maxSettledPerSession ?? DEFAULT_MAX_SETTLED_SUBAGENTS_PER_SESSION)
    );
    this.maxTotalAgents = Math.max(
      this.maxSettledPerSession,
      Math.trunc(options.maxTotalAgents ?? DEFAULT_MAX_TOTAL_SUBAGENTS)
    );
    this.maxSessionGenerations = Math.max(
      1,
      Math.trunc(options.maxSessionGenerations ?? DEFAULT_MAX_SESSION_GENERATIONS)
    );
  }

  private bumpSessionGeneration(rootSessionId: string): void {
    const next = (this.sessionGenerations.get(rootSessionId) ?? 0) + 1;
    if (this.sessionGenerations.has(rootSessionId)) this.sessionGenerations.delete(rootSessionId);
    this.sessionGenerations.set(rootSessionId, next);
    while (this.sessionGenerations.size > this.maxSessionGenerations) {
      const oldest = this.sessionGenerations.keys().next();
      if (oldest.done) break;
      this.sessionGenerations.delete(oldest.value);
    }
  }

  private hasRunningChild(agentId: string): boolean {
    for (const candidate of this.agents.values()) {
      if (candidate.parentSessionId === agentId && candidate.status === "running") return true;
    }
    return false;
  }

  private evictSettledAgents(rootSessionId: string, protectAgentId?: string): void {
    const sortByLru = (a: InternalSubagent, b: InternalSubagent) =>
      a.updatedAt - b.updatedAt || a.createdAt - b.createdAt;
    const isEvictable = (agent: InternalSubagent) =>
      agent.status !== "running" && agent.id !== protectAgentId && !this.hasRunningChild(agent.id);
    const affectedOtherRoots = new Set<string>();
    const dropAgent = (target: InternalSubagent) => {
      if (!this.agents.delete(target.id)) return;
      target.inbox.clear();
      target.pendingParentMessageIds.clear();
      this.agentTaintedSources.delete(target.id);
      if (target.rootSessionId !== rootSessionId) {
        affectedOtherRoots.add(target.rootSessionId);
      }
    };

    const sessionSettled = [...this.agents.values()].filter(
      (a) => a.rootSessionId === rootSessionId && a.status !== "running"
    );
    if (sessionSettled.length > this.maxSettledPerSession) {
      const candidates = sessionSettled.filter(isEvictable).sort(sortByLru);
      let overflow = sessionSettled.length - this.maxSettledPerSession;
      for (const candidate of candidates) {
        if (overflow <= 0) break;
        dropAgent(candidate);
        overflow -= 1;
      }
    }

    if (this.agents.size > this.maxTotalAgents) {
      const candidates = [...this.agents.values()].filter(isEvictable).sort(sortByLru);
      let overflow = this.agents.size - this.maxTotalAgents;
      for (const candidate of candidates) {
        if (overflow <= 0) break;
        dropAgent(candidate);
        overflow -= 1;
      }
    }

    for (const otherRoot of affectedOtherRoots) {
      this.emitUpdated(otherRoot);
    }
  }

  bindTurnConstraints(sessionId: string, constraints: SubagentExecutionConstraints | null): () => void {
    if (!constraints) {
      this.sessionConstraints.delete(sessionId);
      return () => {};
    }
    this.sessionConstraints.set(sessionId, constraints);
    return () => {
      if (this.sessionConstraints.get(sessionId) === constraints) {
        this.sessionConstraints.delete(sessionId);
      }
    };
  }

  bindTurnTaintGuard(sessionId: string, guard: TurnTaintGuard | null): () => void {
    if (!guard) {
      this.sessionTaintGuards.delete(sessionId);
      return () => {};
    }
    this.sessionTaintGuards.set(sessionId, guard);
    return () => {
      if (this.sessionTaintGuards.get(sessionId) === guard) {
        this.sessionTaintGuards.delete(sessionId);
      }
    };
  }

  recordTaintedSource(agentId: string, source: string): void {
    const clean = source.trim();
    if (!clean) return;
    let set = this.agentTaintedSources.get(agentId);
    if (!set) {
      set = new Set<string>();
      this.agentTaintedSources.set(agentId, set);
    }
    set.add(clean);
  }

  getTaintedSources(agentOrSessionId: string): string[] {
    const out = new Set<string>();
    const agentSources = this.agentTaintedSources.get(agentOrSessionId);
    if (agentSources) {
      for (const s of agentSources) out.add(s);
    }
    const guard = this.sessionTaintGuards.get(agentOrSessionId);
    if (guard) {
      for (const s of guard.getTaintedSources()) out.add(s);
    }
    return Array.from(out);
  }

  getMaxConcurrent(): number {
    const raw = this.opts.getMaxConcurrent?.();
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.max(1, Math.min(16, Math.round(raw)));
    }
    return DEFAULT_SUBAGENT_MAX_CONCURRENT;
  }

  getRunningCount(): number {
    let count = 0;
    for (const agent of this.agents.values()) {
      if (agent.status === "running") count += 1;
    }
    return count;
  }

  isSubagentSessionId(id: string): boolean {
    return this.agents.has(id);
  }

  getAgent(agentId: string): SubagentSummary | null {
    const agent = this.agents.get(agentId);
    return agent ? toSubagentSummary(agent) : null;
  }

  getRootSessionId(agentId: string): string | null {
    return this.agents.get(agentId)?.rootSessionId ?? null;
  }

  listSubagents(parentOrRootSessionId: string, directOnly = false): SubagentSummary[] {
    const out: SubagentSummary[] = [];
    for (const agent of this.agents.values()) {
      const matches = directOnly
        ? agent.parentSessionId === parentOrRootSessionId
        : agent.parentSessionId === parentOrRootSessionId || agent.rootSessionId === parentOrRootSessionId;
      if (!matches) continue;
      out.push(toSubagentSummary(agent));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  hydrateFromSnapshot(
    summaries: ReadonlyArray<{
      id: string;
      parentSessionId: string;
      label: string;
      status: string;
      summary: string;
      updatedAt: number;
    }>
  ): void {
    hydrateSubagentSnapshots(this.agents, summaries);
  }

  async launchSubagent(
    input: LaunchSubagentInput
  ): Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }> {
    const prompt = input.prompt.trim();
    if (!prompt) return { ok: false, error: "Subagent prompt must not be empty." };

    const providerKind: SubagentProviderKind =
      input.providerKind === "fork" || input.providerKind === "acp" ? input.providerKind : "spawn";

    const parentAgent = this.agents.get(input.parentSessionId);
    const childDepth = (parentAgent ? parentAgent.depth : 0) + 1;
    if (childDepth > this.maxDepth) {
      return {
        ok: false,
        error: `Subagent recursion limit reached (depth ${childDepth} exceeds maxDepth ${this.maxDepth}).`,
      };
    }

    const maxConcurrent = this.getMaxConcurrent();
    const running = this.getRunningCount() + this.pendingLaunchCount;
    if (running >= maxConcurrent) {
      return {
        ok: false,
        error: `Subagent concurrency limit reached (${running}/${maxConcurrent} running). Wait for an active subagent to finish or interrupt one first.`,
      };
    }

    const requestedProviderId = input.providerId?.trim() || undefined;
    const rawRequestedModel = input.modelId?.trim() || undefined;
    const requestedModel =
      rawRequestedModel && rawRequestedModel !== "default" ? rawRequestedModel : undefined;
    if (requestedProviderId && isBlockedCliProviderId(requestedProviderId)) {
      try {
        assertAllowedCliProvider({ providerId: requestedProviderId });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (requestedModel && (isBlockedModelId(requestedModel) || isBlockedCliProviderId(requestedModel))) {
      try {
        assertAllowedApiRequest({ modelId: requestedModel });
        assertAllowedCliProvider({ providerId: requestedModel });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const rootSessionId = parentAgent ? parentAgent.rootSessionId : input.parentSessionId;
    const rootGen = this.sessionGenerations.get(rootSessionId) ?? 0;
    const globalGen = this.globalDisposeGeneration;
    const inheritedTaintedSources = new Set<string>([
      ...(parentAgent ? this.getTaintedSources(parentAgent.id) : []),
      ...this.getTaintedSources(rootSessionId),
      ...(getActiveTaintGuard()?.getTaintedSources() ?? []),
      ...((input as { taintedSources?: readonly string[] }).taintedSources ?? []),
    ]);

    this.pendingLaunchCount += 1;
    try {
      const rootSession = this.opts.getSession(rootSessionId);
      const project = rootSession ? this.opts.getProject(rootSession.projectId) : null;
      const projectRoot = parentAgent?.projectRoot ?? project?.path ?? process.cwd();
      const projectName = parentAgent?.projectName ?? project?.name ?? "Workspace";

      const parentConstraints: SubagentExecutionConstraints | undefined = parentAgent
        ? { access: parentAgent.access, localOnly: parentAgent.localOnly }
        : this.sessionConstraints.get(rootSessionId);
      const projectLocalOnly = rootSession?.projectId
        ? Boolean(await this.opts.isProjectLocalOnly?.(rootSession.projectId))
        : false;
      const effectiveConstraints = mergeSubagentConstraints(parentConstraints, {
        access: input.access,
        localOnly: Boolean(input.localOnly || projectLocalOnly),
      });
      const effectiveAccess = effectiveConstraints?.access;
      const effectiveLocalOnly = Boolean(effectiveConstraints?.localOnly);

      let historyScope: HistoryScope | null = null;
      if (providerKind === "fork" && !parentAgent) {
        try {
          historyScope = this.opts.getHistoryScope?.(rootSessionId) ?? null;
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : "无法核验父会话历史范围。",
          };
        }
      }

      const prefixMessages: ApiChatTurnMessage[] =
        providerKind === "fork"
          ? parentAgent
            ? [
                ...parentAgent.prefixMessages,
                ...parentAgent.transcript
                  .filter((m): m is SubagentMessage & { role: "user" | "assistant" } => m.role !== "system")
                  .map((m) => ({ role: m.role, content: m.text })),
              ]
            : buildForkPrefixFromSessionMessages(
                scopedHistory(this.opts.listMessages(rootSessionId), historyScope)
              )
          : [];

      let resolvedProviderId: ProviderId | undefined;
      let resolvedProfile: ApiProviderProfile | undefined;
      let resolvedModelId: string | undefined = requestedModel;

      const allowedModels = filterAllowedModelIds(this.opts.getAllowedModels?.());
      if (providerKind === "acp") {
        if (!this.opts.runAcpSubagent) {
          return { ok: false, error: "ACP subagent runner is not available in this runtime." };
        }
        if (
          effectiveLocalOnly ||
          effectiveAccess?.noNetwork ||
          effectiveAccess?.noCommands ||
          effectiveAccess?.noExtensions ||
          effectiveAccess?.noDesktop
        ) {
          return {
            ok: false,
            error:
              "Cannot launch external ACP subagent under localOnly, noNetwork, noCommands, noExtensions, or noDesktop restrictions.",
          };
        }
        const rootAcpProvider =
          rootSession && !isApiProviderId(rootSession.providerId) ? rootSession.providerId : undefined;
        const rootAcpModel =
          rootAcpProvider && rootSession?.modelId && rootSession.modelId !== "default"
            ? rootSession.modelId
            : undefined;
        let candidateAcp: ProviderId | undefined;
        let candidateModel: string | undefined;

        if (requestedProviderId) {
          if (isApiProviderId(requestedProviderId)) {
            return {
              ok: false,
              error: `Invalid ACP providerId "${requestedProviderId}": expected a CLI ACP provider ID, not a Direct API provider.`,
            };
          }
          candidateAcp = requestedProviderId as ProviderId;
          candidateModel = requestedModel ?? (rootAcpProvider === candidateAcp ? rootAcpModel : undefined);
        } else if (requestedModel && getCuratedCliRecipe(requestedModel)) {
          // Legacy shorthand: modelId passed a known ACP provider ID (e.g. "codex") without providerId
          candidateAcp = requestedModel as ProviderId;
          candidateModel = rootAcpProvider === candidateAcp ? rootAcpModel : undefined;
        } else {
          candidateAcp = rootAcpProvider;
          candidateModel = requestedModel ?? rootAcpModel;
        }

        if (candidateAcp) {
          try {
            assertAllowedCliProvider({ providerId: candidateAcp });
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
        if (candidateModel && allowedModels.length > 0 && !allowedModels.includes(candidateModel)) {
          return {
            ok: false,
            error: `Requested subagent model "${candidateModel}" is not in subagentAllowedModels (${allowedModels.join(", ")}).`,
          };
        }
        resolvedProviderId = candidateAcp;
        resolvedModelId = allowedModels.length > 0 ? (candidateModel ?? allowedModels[0]) : candidateModel;
      } else {
        if (requestedModel && allowedModels.length > 0 && !allowedModels.includes(requestedModel)) {
          return {
            ok: false,
            error: `Requested subagent model "${requestedModel}" is not in subagentAllowedModels (${allowedModels.join(", ")}).`,
          };
        }
        const resolved = await resolveDirectSubagentProfile({
          listApiProfiles: this.opts.listApiProfiles,
          getDefaultProviderId: this.opts.getDefaultProviderId,
          rootSession,
          parentAgent,
          providerKind,
          requestedModel,
          allowedModels,
          historyScope,
          hasForkHistory: prefixMessages.length > 0,
          localOnly: effectiveLocalOnly,
          privacyModeEnabled: this.opts.isPrivacyModeEnabled ? this.opts.isPrivacyModeEnabled() : true,
        });
        if (!resolved.ok) return { ok: false, error: resolved.error };
        resolvedProviderId = resolved.providerId;
        resolvedProfile = resolved.profile;
        resolvedModelId = resolved.modelId;
      }

      if (
        globalGen !== this.globalDisposeGeneration ||
        rootGen !== (this.sessionGenerations.get(rootSessionId) ?? 0) ||
        (parentAgent && (this.agents.get(parentAgent.id) !== parentAgent || parentAgent.status !== "running"))
      ) {
        return { ok: false, error: "Parent session or subagent was disposed during launch." };
      }

      const now = Date.now();
      const id = `sub_${randomUUID().slice(0, 10)}`;
      const role = input.role?.trim() || "worker";
      const name =
        input.name?.trim().slice(0, 80) ||
        `${role}-${[...this.agents.values()].filter((a) => a.rootSessionId === rootSessionId).length + 1}`;

      const agent: InternalSubagent = {
        id,
        name,
        parentSessionId: input.parentSessionId,
        rootSessionId,
        providerKind,
        role,
        providerId: resolvedProviderId,
        profile: resolvedProfile,
        modelId: resolvedModelId,
        projectRoot,
        projectName,
        status: "running",
        depth: childDepth,
        createdAt: now,
        updatedAt: now,
        lastMessagePreview: makeSubagentPreview(prompt),
        prefixMessages,
        transcript: [{ id: `sm_${randomUUID().slice(0, 8)}`, role: "user", text: prompt, createdAt: now }],
        inbox: new TurnInbox(),
        ...(effectiveAccess ? { access: effectiveAccess } : {}),
        ...(effectiveLocalOnly ? { localOnly: true } : {}),
        activeAbort: null,
        activeRunPromise: null,
        pendingParentMessageIds: new Map(),
      };

      this.agents.set(id, agent);
      if (inheritedTaintedSources.size > 0) {
        this.agentTaintedSources.set(id, inheritedTaintedSources);
      }
      this.evictSettledAgents(rootSessionId, id);
      this.emitUpdated(rootSessionId);
      this.startBackgroundExecution(agent);
      return { ok: true, agent: toSubagentSummary(agent) };
    } finally {
      this.pendingLaunchCount = Math.max(0, this.pendingLaunchCount - 1);
    }
  }

  private isOwnedByCaller(agent: InternalSubagent, callerSessionId?: string): boolean {
    if (!callerSessionId) return true;
    return agent.parentSessionId === callerSessionId || agent.rootSessionId === callerSessionId;
  }

  async sendSubagentMessage(
    agentId: string,
    rawMessage: string,
    callerSessionId?: string
  ): Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }> {
    const agent = this.agents.get(agentId);
    if (!agent || !this.isOwnedByCaller(agent, callerSessionId)) {
      return { ok: false, error: `Subagent "${agentId}" not found.` };
    }
    const text = rawMessage.trim();
    if (!text) return { ok: false, agent: toSubagentSummary(agent), error: "Message must not be empty." };

    const msg: SubagentMessage = {
      id: `sm_${randomUUID().slice(0, 8)}`,
      role: "user",
      text,
      createdAt: Date.now(),
    };

    if (agent.status === "running") {
      agent.transcript.push(msg);
      agent.updatedAt = Date.now();
      agent.lastMessagePreview = makeSubagentPreview(text);
      const inboxItem = agent.inbox.steer(text, "parent-message");
      agent.pendingParentMessageIds.set(inboxItem.id, msg.id);
      this.emitUpdated(agent.rootSessionId);
      return { ok: true, agent: toSubagentSummary(agent) };
    }

    const maxConcurrent = this.getMaxConcurrent();
    const running = this.getRunningCount() + this.pendingLaunchCount;
    if (running >= maxConcurrent) {
      return {
        ok: false,
        agent: toSubagentSummary(agent),
        error: `Subagent concurrency limit reached (${running}/${maxConcurrent} running); cannot resume "${agent.name}".`,
      };
    }

    const needsHydrationResolve =
      !agent.projectRoot ||
      (agent.providerKind !== "acp" && (!agent.profile || !agent.providerId || !agent.modelId));
    if (needsHydrationResolve) {
      const rootGen = this.sessionGenerations.get(agent.rootSessionId) ?? 0;
      const globalGen = this.globalDisposeGeneration;
      this.pendingLaunchCount += 1;
      try {
        const res = await resolveHydratedSubagentRuntime({
          agent,
          opts: this.opts,
          parentConstraints: this.sessionConstraints.get(agent.rootSessionId),
          isDisposed: () =>
            globalGen !== this.globalDisposeGeneration ||
            rootGen !== (this.sessionGenerations.get(agent.rootSessionId) ?? 0) ||
            this.agents.get(agentId) !== agent,
        });
        if (!res.ok) {
          return { ok: false, agent: toSubagentSummary(agent), error: res.error };
        }
      } finally {
        this.pendingLaunchCount = Math.max(0, this.pendingLaunchCount - 1);
      }
      const liveAgent = this.agents.get(agentId);
      if (!liveAgent || liveAgent !== agent) {
        return { ok: false, error: "Subagent was disposed while resuming." };
      }
      if (liveAgent.status === "running") {
        return {
          ok: false,
          agent: toSubagentSummary(agent),
          error: `Subagent "${agent.name}" was already resumed concurrently.`,
        };
      }
    }

    const parentTainted = [
      ...this.getTaintedSources(agent.rootSessionId),
      ...(getActiveTaintGuard()?.getTaintedSources() ?? []),
    ];
    for (const src of parentTainted) this.recordTaintedSource(agent.id, src);

    agent.transcript.push(msg);
    agent.status = "running";
    agent.updatedAt = Date.now();
    agent.lastMessagePreview = makeSubagentPreview(text);
    this.emitUpdated(agent.rootSessionId);
    this.startBackgroundExecution(agent);
    return { ok: true, agent: toSubagentSummary(agent) };
  }

  interruptSubagent(
    agentId: string,
    callerSessionId?: string
  ): { ok: boolean; agent?: SubagentSummary; error?: string } {
    const agent = this.agents.get(agentId);
    if (!agent || !this.isOwnedByCaller(agent, callerSessionId)) {
      return { ok: false, error: `Subagent "${agentId}" not found.` };
    }

    for (const child of this.agents.values()) {
      if (child.parentSessionId === agentId && child.status === "running") {
        this.interruptSubagent(child.id);
      }
    }

    if (agent.status !== "running") return { ok: true, agent: toSubagentSummary(agent) };
    const controller = agent.activeAbort;
    agent.activeAbort = null;
    // Detach old inbox immediately so an unwinding turn cannot steal messages sent to a later resume.
    agent.inbox.clear();
    agent.inbox = new TurnInbox();
    agent.pendingParentMessageIds.clear();
    controller?.abort(new Error("Subagent interrupted"));
    this.settleAgent(agent, "interrupted", "Interrupted by parent or user.", false);
    return { ok: true, agent: toSubagentSummary(agent) };
  }

  async waitForAgentTeardown(agentId: string): Promise<void> {
    const pending: Promise<void>[] = [];
    const target = this.agents.get(agentId);
    if (target?.activeRunPromise) pending.push(target.activeRunPromise);
    for (const child of this.agents.values()) {
      if (child.parentSessionId === agentId && child.activeRunPromise) {
        pending.push(child.activeRunPromise);
      }
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  async waitForAgent(params: {
    parentSessionId: string;
    agentId?: string;
    timeoutSec?: number;
    signal?: AbortSignal;
  }): Promise<WaitSubagentResult> {
    const { parentSessionId, agentId, signal } = params;
    if (signal?.aborted) {
      return { ok: true, reason: "aborted", agents: this.listSubagents(parentSessionId, true) };
    }

    if (agentId) {
      const target = this.agents.get(agentId);
      if (
        !target ||
        (target.parentSessionId !== parentSessionId && target.rootSessionId !== parentSessionId)
      ) {
        return { ok: false, reason: "not_found", agents: [], error: `Subagent "${agentId}" not found.` };
      }
      if (target.status !== "running") {
        return { ok: true, reason: "already_settled", agents: [toSubagentSummary(target)] };
      }
    } else {
      const children = [...this.agents.values()].filter(
        (a) => a.parentSessionId === parentSessionId || a.rootSessionId === parentSessionId
      );
      if (!children.some((c) => c.status === "running")) {
        return { ok: true, reason: "already_settled", agents: children.map(toSubagentSummary) };
      }
    }

    const timeoutMs =
      Math.min(300, Math.max(1, typeof params.timeoutSec === "number" ? params.timeoutSec : 60)) * 1000;
    const parentAgent = this.agents.get(parentSessionId);
    const inbox = parentAgent ? parentAgent.inbox : this.opts.getInbox?.(parentSessionId);

    const reason = await waitForSubagentEvent({
      settleListeners: this.settleListeners,
      inbox,
      timeoutMs,
      signal,
      matches: (settled) =>
        agentId
          ? settled.id === agentId
          : settled.parentSessionId === parentSessionId || settled.rootSessionId === parentSessionId,
    });

    const agents = agentId
      ? [this.agents.get(agentId)].filter((a): a is InternalSubagent => Boolean(a)).map(toSubagentSummary)
      : this.listSubagents(parentSessionId);
    for (const summary of agents) {
      const internal = this.agents.get(summary.id);
      if (internal) {
        this.propagateTaintUpward(internal.id, internal.parentSessionId, internal.rootSessionId);
      }
    }
    return { ok: true, reason, agents };
  }

  async waitForTreeWork(rootSessionId: string, signal?: AbortSignal): Promise<void> {
    await waitForSubagentTreeIdle({
      settleListeners: this.settleListeners,
      rootSessionId,
      signal,
      hasRunning: () =>
        [...this.agents.values()].some(
          (a) =>
            (a.rootSessionId === rootSessionId || a.parentSessionId === rootSessionId) &&
            a.status === "running"
        ),
    });
  }

  async disposeSession(rootSessionId: string, timeoutMs = 2000): Promise<void> {
    this.sessionConstraints.delete(rootSessionId);
    this.sessionTaintGuards.delete(rootSessionId);
    this.bumpSessionGeneration(rootSessionId);
    const matching = [...this.agents.values()].filter(
      (a) => a.rootSessionId === rootSessionId || a.parentSessionId === rootSessionId
    );
    const pendingRuns: Promise<void>[] = [];
    for (const agent of matching) {
      if (agent.activeRunPromise) pendingRuns.push(agent.activeRunPromise);
      agent.activeAbort?.abort(new Error("Parent session disposed"));
      agent.activeAbort = null;
      agent.inbox.clear();
      agent.inbox = new TurnInbox();
      agent.pendingParentMessageIds.clear();
      this.agentTaintedSources.delete(agent.id);
      if (agent.status === "running") {
        agent.status = "interrupted";
        for (const listener of [...this.settleListeners]) listener(agent);
      }
      this.agents.delete(agent.id);
    }
    if (matching.length > 0) this.emitUpdated(rootSessionId);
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
    this.globalDisposeGeneration += 1;
    this.sessionConstraints.clear();
    this.sessionTaintGuards.clear();
    const roots = new Set([...this.agents.values()].map((a) => a.rootSessionId));
    await Promise.allSettled([...roots].map((rootId) => this.disposeSession(rootId)));
    if (this.activeExecutions.size > 0) {
      await Promise.allSettled([...this.activeExecutions]);
    }
  }

  private startBackgroundExecution(agent: InternalSubagent): void {
    const controller = new AbortController();
    const prevRun = agent.activeRunPromise;
    agent.activeAbort = controller;

    const run = (async () => {
      // R2-P1-05: Serialize strictly behind any unwinding previous run so interrupt + immediate resume
      // can never overlap execution, corrupt transcript ordering, or fight over TurnInbox.
      if (prevRun) {
        await prevRun.catch(() => {});
      }
      if (agent.activeAbort !== controller || controller.signal.aborted) return;

      try {
        const MAX_INBOX_CONTINUATIONS = 32;
        for (let continuation = 0; continuation <= MAX_INBOX_CONTINUATIONS; continuation += 1) {
          if (agent.activeAbort !== controller || controller.signal.aborted) return;

          // Drain parent messages that were appended to `agent.transcript` while awaiting `prevRun`
          // so the upcoming turn receives them once in `messages` without duplicating via `inbox`.
          const preIncluded = agent.inbox.drainWhere((item) => agent.pendingParentMessageIds.has(item.id));
          for (const item of preIncluded) {
            agent.pendingParentMessageIds.delete(item.id);
          }

          const res = await executeSubagentTurn({
            agent,
            maxDepth: this.maxDepth,
            opts: this.opts,
            signal: controller.signal,
          });
          // Guard BEFORE mutating `agent.modelId` or settling so a stale run never clobbers a newer run.
          if (agent.activeAbort !== controller) return;
          if (res.modelId) agent.modelId = res.modelId;

          if (controller.signal.aborted || res.stopReason === "cancelled") {
            agent.activeAbort = null;
            agent.inbox.clear();
            agent.pendingParentMessageIds.clear();
            this.settleAgent(agent, "interrupted", res.text || "Subagent execution cancelled.", false);
            return;
          }

          checkTurnCompletion(res.stopReason);
          // R1-P1-06: Drain any unconsumed queued/concurrent messages (e.g. ACP subagent follow-ups
          // or Direct subagent steers returned to nextTurn after maxRounds) in a continuation turn.
          if (
            continuation < MAX_INBOX_CONTINUATIONS &&
            prepareSubagentContinuationFromInbox(agent, res.text)
          ) {
            this.emitUpdated(agent.rootSessionId);
            continue;
          }

          agent.activeAbort = null;
          agent.pendingParentMessageIds.clear();
          this.settleAgent(agent, "completed", res.text.trim() || "(Completed without text output.)", true);
          return;
        }
      } catch (err) {
        if (agent.activeAbort !== controller) return;
        agent.activeAbort = null;
        agent.inbox.clear();
        agent.pendingParentMessageIds.clear();
        if (controller.signal.aborted) {
          this.settleAgent(agent, "interrupted", "Subagent execution cancelled.", false);
        } else {
          const message = err instanceof Error ? err.message : String(err);
          this.settleAgent(agent, "failed", `Subagent failed: ${message}`, true);
        }
      }
    })();
    agent.activeRunPromise = run;
    this.activeExecutions.add(run);
    void run.finally(() => {
      this.activeExecutions.delete(run);
      if (agent.activeRunPromise === run) {
        agent.activeRunPromise = null;
      }
    });
  }

  private settleAgent(
    agent: InternalSubagent,
    status: Exclude<SubagentStatus, "running" | "idle">,
    finalText: string,
    notifyIdleWakeup: boolean
  ): void {
    if (agent.status !== "running") return;
    agent.status = status;
    agent.updatedAt = Date.now();
    const role: SubagentMessage["role"] = status === "completed" ? "assistant" : "system";
    if (finalText.trim()) {
      agent.transcript.push({
        id: `sm_${randomUUID().slice(0, 8)}`,
        role,
        text: finalText.trim(),
        createdAt: agent.updatedAt,
      });
      agent.lastMessagePreview = makeSubagentPreview(finalText);
    }

    const notice = formatSubagentCompletionNotice(agent, finalText);
    this.propagateTaintUpward(agent.id, agent.parentSessionId, agent.rootSessionId);
    const parentAgent = this.agents.get(agent.parentSessionId);
    if (parentAgent && parentAgent.status === "running") {
      parentAgent.inbox.inject(notice, "subagent-completed");
    } else {
      const inbox = this.opts.getInbox?.(agent.rootSessionId);
      if (inbox) {
        if (this.opts.isTurnActive?.(agent.rootSessionId)) {
          inbox.inject(notice, "subagent-completed");
        } else {
          inbox.followup(notice, "subagent-completed");
          if (notifyIdleWakeup) this.opts.onIdleSubagentSettled?.(agent.rootSessionId);
        }
      }
    }

    for (const listener of [...this.settleListeners]) {
      try {
        listener(agent);
      } catch {
        // never crash settlement
      }
    }
    this.evictSettledAgents(agent.rootSessionId, agent.id);
    this.emitUpdated(agent.rootSessionId);
  }

  private propagateTaintUpward(agentId: string, parentSessionId: string, rootSessionId: string): void {
    const sources = this.agentTaintedSources.get(agentId);
    if (!sources || sources.size === 0) return;
    const parentAgent = this.agents.get(parentSessionId);
    const parentGuard = this.sessionTaintGuards.get(parentSessionId);
    const rootGuard = this.sessionTaintGuards.get(rootSessionId);
    for (const src of sources) {
      if (parentAgent) this.recordTaintedSource(parentAgent.id, src);
      parentGuard?.markTainted(src);
      rootGuard?.markTainted(src);
    }
  }

  private emitUpdated(rootSessionId: string): void {
    try {
      this.opts.onSubagentsUpdated?.({
        parentSessionId: rootSessionId,
        subagents: this.listSubagents(rootSessionId),
      });
    } catch {
      // ignore listener error
    }
  }
}
