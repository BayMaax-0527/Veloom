import { TurnInbox } from "@veloom/acp-gateway";
import { filterAllowedModelIds } from "@veloom/shared/BlockedProviders.js";
import type { SubagentStatus } from "@veloom/shared/Types.js";
import { mergeSubagentConstraints, type SubagentExecutionConstraints } from "./HistoryScopeGuard.js";
import {
  type InternalSubagent,
  resolveDirectSubagentProfile,
  type SubagentServiceOptions,
} from "./SubagentHelpers.js";

export function hydrateSubagentSnapshots(
  agents: Map<string, InternalSubagent>,
  summaries: ReadonlyArray<{
    id: string;
    parentSessionId: string;
    label: string;
    status: string;
    summary: string;
    updatedAt: number;
  }>
): void {
  const validStatuses = new Set<SubagentStatus>(["completed", "failed", "interrupted", "idle"]);
  for (const item of summaries) {
    if (!item.id || !item.parentSessionId || agents.has(item.id)) continue;
    const status: SubagentStatus = validStatuses.has(item.status as SubagentStatus)
      ? (item.status as SubagentStatus)
      : "interrupted";
    const ts = item.updatedAt || Date.now();
    const restored: InternalSubagent = {
      id: item.id,
      name: item.label || item.id,
      parentSessionId: item.parentSessionId,
      rootSessionId: item.parentSessionId,
      providerKind: "spawn",
      role: item.label || "subagent",
      projectRoot: "",
      projectName: "",
      status,
      depth: 1,
      createdAt: ts,
      updatedAt: ts,
      lastMessagePreview: item.summary || undefined,
      prefixMessages: [],
      transcript: item.summary
        ? [
            {
              id: `sm_hist_${item.id.slice(-8)}`,
              role: status === "completed" ? "assistant" : "system",
              text: item.summary,
              createdAt: ts,
            },
          ]
        : [],
      inbox: new TurnInbox(),
      activeAbort: null,
      activeRunPromise: null,
      pendingParentMessageIds: new Map(),
    };
    agents.set(item.id, restored);
  }
}

export async function resolveHydratedSubagentRuntime(params: {
  agent: InternalSubagent;
  opts: SubagentServiceOptions;
  parentConstraints?: SubagentExecutionConstraints;
  isDisposed: () => boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { agent, opts, parentConstraints, isDisposed } = params;
  const rootSession = opts.getSession(agent.rootSessionId);
  if (!rootSession) {
    return {
      ok: false,
      error: `Parent session "${agent.rootSessionId}" no longer exists; cannot resume subagent "${agent.name}".`,
    };
  }
  const project = opts.getProject(rootSession.projectId);
  if (!project?.path) {
    return {
      ok: false,
      error: `Project workspace for session "${agent.rootSessionId}" no longer exists; cannot resume subagent "${agent.name}".`,
    };
  }
  const projectLocalOnly = rootSession.projectId
    ? Boolean(await opts.isProjectLocalOnly?.(rootSession.projectId))
    : false;
  const merged = mergeSubagentConstraints(parentConstraints, {
    access: agent.access,
    localOnly: Boolean(agent.localOnly || projectLocalOnly),
  });
  const effectiveLocalOnly = Boolean(merged?.localOnly);
  if (agent.providerKind !== "acp") {
    const allowedModels = filterAllowedModelIds(opts.getAllowedModels?.());
    const resolved = await resolveDirectSubagentProfile({
      listApiProfiles: opts.listApiProfiles,
      getDefaultProviderId: opts.getDefaultProviderId,
      rootSession,
      parentAgent: undefined,
      providerKind: agent.providerKind,
      requestedModel: agent.modelId,
      allowedModels,
      localOnly: effectiveLocalOnly,
    });
    if (!resolved.ok) return { ok: false, error: resolved.error };
    if (isDisposed()) return { ok: false, error: "Subagent was disposed while resuming." };
    agent.providerId = resolved.providerId;
    agent.profile = resolved.profile;
    agent.modelId = resolved.modelId;
  } else if (isDisposed()) {
    return { ok: false, error: "Subagent was disposed while resuming." };
  }
  agent.projectRoot = project.path;
  agent.projectName = project.name || "Workspace";
  if (merged?.access) agent.access = merged.access;
  if (effectiveLocalOnly) agent.localOnly = true;
  return { ok: true };
}
