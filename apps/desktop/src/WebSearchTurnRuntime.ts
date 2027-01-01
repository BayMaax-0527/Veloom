import { type ApiNativeSearchTurnOptions, isApiProviderId } from "@veloom/acp-gateway";
import { permitted } from "@veloom/context-loom/lite/LoomWork";
import { isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import type {
  ApiProviderProfile,
  PromptAttachment,
  ProviderId,
  ScheduledTaskRecord,
  WebSearchGroundingPayload,
  WebSearchStatusSnapshot,
  WebSearchTurnRequest,
} from "@veloom/shared/Types.js";
import { createDefaultWebSearchStoredConfig } from "@veloom/shared/WebSearchTypes.js";
import type { MainRuntime } from "./MainRuntime.js";
import { inspectChatQuoteSources } from "./SelectionQuoteHost.js";
import {
  buildAccountFingerprint,
  buildModelInstanceKey,
  buildWebSearchStatusSnapshot,
  type ResolvedWebSearchPlan,
  resolveWebSearchTurnPlan,
  type SearchMcpServerInspection,
  type WebSearchGrantScope,
} from "./WebSearchPolicy.js";
import type { WorkspaceWebSearchBinding } from "./WorkspaceTools.js";

export function canonicalLoomiWebSearchScope(
  sessionId: string,
  projectId: string
): { sessionId: string; projectId: string; isLoomi: boolean } {
  const isLoomi = sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-web:");
  if (!isLoomi) return { sessionId, projectId, isLoomi: false };
  const normalizedProjectId = projectId.trim() || "loomi-managed";
  return {
    sessionId: `loomi-web:${normalizedProjectId}`,
    projectId: normalizedProjectId,
    isLoomi: true,
  };
}

export function buildTurnWebSearchScope(params: {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  providerId: ProviderId;
  modelId?: string | null;
  profile?: ApiProviderProfile | null;
}): WebSearchGrantScope {
  const canon = canonicalLoomiWebSearchScope(params.sessionId, params.projectId);
  return {
    accountFingerprint: buildAccountFingerprint(params.profile, params.providerId),
    projectId: canon.projectId,
    sessionId: canon.sessionId,
    modelInstanceKey: buildModelInstanceKey(params.providerId, params.modelId, params.profile),
    permissionRevision: params.rt.liveSessionRevision,
  };
}

export async function hasLocalOnlyTurnMaterial(
  rt: MainRuntime,
  projectId: string,
  attachments: readonly PromptAttachment[] = []
): Promise<boolean> {
  if (!isPrivacyModeEnabled(rt.cachedPreferences)) return false;
  try {
    const overview = await rt.loomCore?.overview?.();
    const sources = overview?.options?.sources ?? [];
    if (sources.some((s) => s.category === "workspace" && s.account === projectId && s.localOnly)) {
      return true;
    }
    const loomDb = rt.loomCore?.loomDb;
    if (
      loomDb?.isOpen &&
      loomDb
        .prepare(
          "SELECT 1 FROM sources_cursor WHERE collection_state!='removed' AND (access_tier='local_only' OR collection_state='restored') AND category='workspace' AND project_scope_id=? LIMIT 1"
        )
        .get(projectId)
    ) {
      return true;
    }
    const localOnlySourceIds = new Set(sources.filter((s) => s.localOnly).map((s) => s.source));
    for (const att of attachments) {
      if (att.kind === "loom_note") {
        const docId = att.id?.startsWith("loom2:") ? att.id.slice("loom2:".length) : att.id;
        const doc = overview?.library?.find((d) => d.id === docId);
        if (doc?.localReadingOnly) return true;
        if (doc?.evidence?.some((e) => localOnlySourceIds.has(e.source))) return true;
        const matter = overview?.documents?.find((d) => d.id === docId);
        if (matter?.evidence?.some((e) => localOnlySourceIds.has(e.source))) return true;
      } else if (att.kind === "quote" && att.quote?.sourceKind === "loomi_turn" && loomDb?.isOpen) {
        const row = loomDb
          .prepare(
            "SELECT turn_id, domain, role, content_md, citations_json FROM agent_turns WHERE turn_id=?"
          )
          .get(att.quote.sourceId) as
          | { turn_id: string; domain: string; role: string; content_md: string; citations_json: string }
          | undefined;
        if (!row || !permitted(loomDb, row as Parameters<typeof permitted>[1], true)) {
          return true;
        }
      } else if (att.kind === "quote" && att.quote?.sourceKind === "chat_message") {
        const sessionId = att.quote.sessionId?.trim();
        if (!sessionId) return true;
        const session = rt.db?.getSession?.(sessionId);
        if (!session || session.archived) return true;
        if (
          sources.some(
            (s) =>
              s.localOnly &&
              ((s.category === "workspace" && s.account === session.projectId) ||
                (s.category === "chat" && s.account === session.id))
          )
        ) {
          return true;
        }
        if (loomDb?.isOpen && inspectChatQuoteSources(loomDb, session).localOnly) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function inspectSearchMcpServers(
  rt: MainRuntime,
  providerId: ProviderId
): Promise<SearchMcpServerInspection[]> {
  try {
    const servers = await rt.configStore.listMcpServersWithAuth(providerId);
    return servers.map((server) => {
      let authenticated = server.enabled;
      if (server.enabled && server.transport === "http") {
        const hasHeaderAuth = Object.entries(server.headers ?? {}).some(
          ([k, v]) => /authorization|api[-_]?key|x-subscription-token/i.test(k) && Boolean(v?.trim())
        );
        const requiresExplicitAuth = Boolean(server.oauthClientId);
        if (requiresExplicitAuth && !server.hasAuthToken && !server.hasOAuthToken && !hasHeaderAuth) {
          authenticated = false;
        }
      } else if (server.enabled && server.transport === "stdio" && server.env) {
        const keyEntries = Object.entries(server.env).filter(([k]) => /(?:API_KEY|TOKEN|SECRET)$/i.test(k));
        if (keyEntries.length > 0 && keyEntries.every(([, v]) => !v || !v.trim())) {
          authenticated = false;
        }
      }
      return {
        server,
        connected: server.enabled,
        authenticated,
      };
    });
  } catch {
    return [];
  }
}

async function readRuntimeWebSearchConfig(rt: MainRuntime) {
  const fn = (
    rt.configStore as
      | {
          getWebSearchConfigWithSecrets?: () => Promise<
            ReturnType<typeof createDefaultWebSearchStoredConfig>
          >;
        }
      | undefined
  )?.getWebSearchConfigWithSecrets;
  return typeof fn === "function" ? await fn.call(rt.configStore) : createDefaultWebSearchStoredConfig();
}

export async function resolveRuntimeWebSearchStatus(params: {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  providerId: ProviderId;
  modelId?: string | null;
  localOnlyMaterial: boolean;
  displayCompliant?: boolean;
}): Promise<WebSearchStatusSnapshot> {
  const [config, profiles, mcpServers] = await Promise.all([
    readRuntimeWebSearchConfig(params.rt),
    isApiProviderId(params.providerId) ? params.rt.configStore.listApiProfiles() : Promise.resolve([]),
    inspectSearchMcpServers(params.rt, params.providerId),
  ]);
  const profileId = isApiProviderId(params.providerId) ? params.providerId.slice(4) : null;
  const profile = profileId ? (profiles.find((p) => p.id === profileId && p.enabled) ?? null) : null;
  const effectiveModel = params.modelId || profile?.defaultModel || profile?.models?.[0] || null;
  const scope = buildTurnWebSearchScope({
    rt: params.rt,
    sessionId: params.sessionId,
    projectId: params.projectId,
    providerId: params.providerId,
    modelId: effectiveModel,
    profile,
  });
  const sessionGrant = params.rt.webSearchGrants?.getValidGrant(scope) ?? null;
  const proxyActive =
    Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY) ||
    (await import("./MainRuntimeSystem.js")
      .then((m) => m.resolveSystemProxyActive("https://www.google.com"))
      .catch(() => false));
  return buildWebSearchStatusSnapshot({
    providerId: params.providerId,
    modelId: effectiveModel,
    profile,
    config,
    mcpServers,
    sessionGrant,
    localOnlyMaterial: params.localOnlyMaterial,
    displayCompliant: params.displayCompliant,
    foregroundPolicy: "review",
    proxyActive,
  });
}

export async function prepareTurnWebSearch(params: {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  providerId: ProviderId;
  modelId?: string | null;
  profile?: ApiProviderProfile | null;
  foreground?: boolean;
  access?: import("@veloom/shared/TaskAccess.js").TaskAccess;
  request?: WebSearchTurnRequest | null;
  localOnlyMaterial?: boolean;
  resolveLocalOnlyMaterial?: () => Promise<boolean>;
  scheduledTask?: ScheduledTaskRecord | null;
  budgetPaused?: boolean;
  displayCompliant?: boolean;
  onGrounding?: (grounding: WebSearchGroundingPayload) => void;
}): Promise<{
  plan: ResolvedWebSearchPlan;
  workspaceBinding: WorkspaceWebSearchBinding;
  nativeSearchOptions: (
    activateFallback?: (service: NonNullable<ResolvedWebSearchPlan["fallbackService"]>) => Promise<{
      tools: import("@veloom/acp-gateway").ApiToolDefinition[];
      executeTool: (
        name: string,
        args: Record<string, unknown>
      ) => Promise<import("@veloom/acp-gateway").ApiToolExecResult>;
      fallbackLabel: string;
      fallbackProvider?: string;
      fallbackChannelKind?: "host" | "mcp";
    } | null>
  ) => ApiNativeSearchTurnOptions;
}> {
  const effectiveModel =
    params.modelId || params.profile?.defaultModel || params.profile?.models?.[0] || null;
  const scope = buildTurnWebSearchScope({
    rt: params.rt,
    sessionId: params.sessionId,
    projectId: params.projectId,
    providerId: params.providerId,
    modelId: effectiveModel,
    profile: params.profile,
  });
  const sessionGrant =
    params.scheduledTask || params.foreground
      ? null
      : (params.rt.webSearchGrants?.getValidGrant(scope, params.request?.preferredServiceId) ?? null);
  const searchRequested =
    params.foreground ||
    params.request?.enabled === true ||
    Boolean(sessionGrant) ||
    Boolean(params.scheduledTask?.permissions?.webSearch);
  const [config, mcpServers, resolvedLocalOnly] = await Promise.all([
    readRuntimeWebSearchConfig(params.rt),
    inspectSearchMcpServers(params.rt, params.providerId),
    params.localOnlyMaterial !== undefined
      ? Promise.resolve(params.localOnlyMaterial)
      : searchRequested && params.resolveLocalOnlyMaterial
        ? params.resolveLocalOnlyMaterial().catch(() => true)
        : Promise.resolve(false),
  ]);
  const proxyActive =
    Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY) ||
    (await import("./MainRuntimeSystem.js")
      .then((m) => m.resolveSystemProxyActive("https://www.google.com"))
      .catch(() => false));
  const plan = resolveWebSearchTurnPlan({
    providerId: params.providerId,
    modelId: effectiveModel,
    profile: params.profile,
    config,
    mcpServers,
    foregroundPolicy: params.foreground
      ? params.access?.noNetwork || params.request?.enabled === false
        ? "deny"
        : "review"
      : undefined,
    request: params.request,
    sessionGrant,
    localOnlyMaterial: resolvedLocalOnly,
    scheduledTask: params.scheduledTask,
    budgetPaused: params.budgetPaused,
    displayCompliant: params.displayCompliant ?? !params.scheduledTask,
    allowGroundingPersistence: false,
    proxyActive,
  });

  // If the user explicitly enabled search with approvalMode="session" for a non-local-only turn,
  // record the scoped session grant immediately under the current account/project/session/model/revision tuple.
  if (
    !params.scheduledTask &&
    !resolvedLocalOnly &&
    !params.foreground &&
    plan.allowed &&
    plan.selectedService &&
    params.request?.enabled === true &&
    params.request.approvalMode === "session" &&
    !sessionGrant
  ) {
    params.rt.webSearchGrants?.grant({
      scope,
      service: plan.selectedService,
      approvalMode: "session",
    });
  }

  const revision = params.rt.sessionRevisions?.get(params.sessionId);
  const expectedServiceId = plan.selectedService?.id;
  const isGrantStillValid = (): boolean => {
    if (params.scheduledTask) return params.scheduledTask.permissions.webSearch === true;
    if (
      revision !== params.rt.sessionRevisions?.get(params.sessionId) ||
      params.rt.liveSessionRevision !== scope.permissionRevision
    )
      return false;
    if (plan.approvalMode === "session" && expectedServiceId) {
      return Boolean(params.rt.webSearchGrants?.getValidGrant(scope, expectedServiceId));
    }
    return true;
  };

  const workspaceBinding: WorkspaceWebSearchBinding = {
    localOnly: params.foreground && (resolvedLocalOnly || params.request?.enabled === false),
    plan,
    config,
    isGrantStillValid,
    onGrounding: params.onGrounding,
  };

  return {
    plan,
    workspaceBinding,
    nativeSearchOptions: (activateFallback) => ({
      ...plan.nativeSearchOptions,
      ...(plan.nativeSearchOptions.allowFallback && plan.fallbackService && activateFallback
        ? {
            onCapabilityFallback: async () => {
              if (!isGrantStillValid()) return null;
              return activateFallback(plan.fallbackService!);
            },
          }
        : {}),
    }),
  };
}
