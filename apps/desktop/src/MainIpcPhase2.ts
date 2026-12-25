import { isApiProviderId } from "@veloom/acp-gateway";
import type {
  ModelRetryExecuteRequest,
  ModelRetryPreviewRequest,
  ProviderId,
  WebSearchApprovalMode,
  WebSearchConfigPatch,
  WebSearchProviderId,
} from "@veloom/shared/Types.js";
import { executeModelSwitchRetry, previewModelSwitchRetry } from "./ChatBranchRetry.js";
import {
  bumpSessionRevision,
  electronFetch,
  invalidateTaskApprovals,
  type MainRuntime,
} from "./MainRuntime.js";
import { hasProxyEnvConfigured, resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  buildTurnWebSearchScope,
  canonicalLoomiWebSearchScope,
  resolveRuntimeWebSearchStatus,
} from "./WebSearchTurnRuntime.js";
import { resolveWebSearchProbeUrl } from "./WorkspaceToolsExtra.js";
import { testHostWebSearch } from "./WorkspaceWebSearch.js";

async function isProjectLocalOnly(rt: MainRuntime, projectId: string): Promise<boolean> {
  try {
    const overview = await rt.loomCore?.overview?.();
    return Boolean(
      overview?.options?.sources?.some(
        (s) => s.category === "workspace" && s.account === projectId && s.localOnly
      )
    );
  } catch {
    return false;
  }
}

export function registerPhase2Ipc(rt: MainRuntime): void {
  const handleMain = createScopedIpcRegistrar(rt, "main-only");
  const handleMainOrLoomi = createScopedIpcRegistrar(rt, "main-or-loomi");

  handleMain("veloom:webSearch:getConfig", async () => rt.configStore.getWebSearchConfig());

  handleMain("veloom:webSearch:setConfig", async (_event, patch: WebSearchConfigPatch) => {
    const updated = await rt.configStore.setWebSearchConfig(patch);
    rt.webSearchGrants.invalidateAll();
    invalidateTaskApprovals(rt, true);
    return updated;
  });

  handleMain(
    "veloom:webSearch:testProvider",
    async (
      _event,
      input: {
        providerId: WebSearchProviderId;
        apiKey?: string;
        baseUrl?: string;
        searchEngineId?: string;
      }
    ) => {
      const stored = await rt.configStore.getWebSearchConfigWithSecrets();
      const existing = stored.providers[input.providerId];
      const mergedProvider = {
        ...existing,
        enabled: true,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey || undefined } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl || undefined } : {}),
        ...(input.searchEngineId !== undefined ? { searchEngineId: input.searchEngineId || undefined } : {}),
      };
      const mergedConfig = {
        ...stored,
        providers: {
          ...stored.providers,
          [input.providerId]: mergedProvider,
        },
      };
      const probeUrl = resolveWebSearchProbeUrl(input.providerId, mergedConfig);
      const proxyActive = probeUrl ? await resolveSystemProxyActive(probeUrl) : hasProxyEnvConfigured();
      return testHostWebSearch({
        provider: input.providerId,
        config: mergedConfig,
        proxyActive,
        fetchImpl: proxyActive ? electronFetch : undefined,
      });
    }
  );

  handleMainOrLoomi(
    "veloom:webSearch:getStatus",
    async (
      _event,
      input: {
        sessionId: string;
        projectId: string;
        providerId: ProviderId;
        modelId?: string | null;
        localOnlyMaterial?: boolean;
      }
    ) => {
      const canon = canonicalLoomiWebSearchScope(input.sessionId, input.projectId);
      const localOnlyMaterial =
        input.localOnlyMaterial === true || (await isProjectLocalOnly(rt, canon.projectId));
      return resolveRuntimeWebSearchStatus({
        rt,
        sessionId: canon.sessionId,
        projectId: canon.projectId,
        providerId: input.providerId,
        modelId: input.modelId ?? null,
        localOnlyMaterial,
        displayCompliant: !canon.isLoomi,
      });
    }
  );

  handleMainOrLoomi(
    "veloom:webSearch:grantSession",
    async (
      _event,
      input: {
        sessionId: string;
        projectId: string;
        providerId: ProviderId;
        modelId?: string | null;
        serviceId: string;
        approvalMode?: WebSearchApprovalMode;
      }
    ) => {
      const canon = canonicalLoomiWebSearchScope(input.sessionId, input.projectId);
      const localOnly = await isProjectLocalOnly(rt, canon.projectId);
      if (localOnly) {
        return {
          ok: false,
          error: "仅本机资料项目不支持会话级自动搜索授权，请使用逐次确认并预览公开查询。",
        };
      }
      const status = await resolveRuntimeWebSearchStatus({
        rt,
        sessionId: canon.sessionId,
        projectId: canon.projectId,
        providerId: input.providerId,
        modelId: input.modelId ?? null,
        localOnlyMaterial: false,
        displayCompliant: !canon.isLoomi,
      });
      const service = status.services.find((s) => s.id === input.serviceId && s.available);
      if (!service) {
        return { ok: false, error: "所选搜索服务当前不可用，无法授予会话级权限。" };
      }
      const profiles = isApiProviderId(input.providerId)
        ? await rt.configStore.listApiProfiles().catch(() => [])
        : [];
      const profileId = isApiProviderId(input.providerId) ? input.providerId.slice(4) : null;
      const profile = profileId ? (profiles.find((p) => p.id === profileId && p.enabled) ?? null) : null;
      const scope = buildTurnWebSearchScope({
        rt,
        sessionId: canon.sessionId,
        projectId: canon.projectId,
        providerId: input.providerId,
        modelId: input.modelId ?? profile?.defaultModel ?? null,
        profile,
      });
      const grant = rt.webSearchGrants.grant({
        scope,
        service,
        approvalMode: input.approvalMode ?? "session",
      });
      return { ok: true, grant };
    }
  );

  handleMainOrLoomi(
    "veloom:webSearch:revokeSession",
    async (
      _event,
      input: {
        sessionId: string;
        projectId?: string;
        providerId?: ProviderId;
        modelId?: string | null;
        serviceId?: string;
      }
    ) => {
      const canon = canonicalLoomiWebSearchScope(input.sessionId, input.projectId ?? "");
      bumpSessionRevision(rt, input.sessionId);
      if (canon.sessionId !== input.sessionId) {
        bumpSessionRevision(rt, canon.sessionId);
      }
      const revokedCanonical = rt.webSearchGrants.revokeSession(canon.sessionId);
      const revokedRaw =
        canon.sessionId !== input.sessionId ? rt.webSearchGrants.revokeSession(input.sessionId) : false;
      return { ok: true, revokedCount: (revokedCanonical ? 1 : 0) + (revokedRaw ? 1 : 0) };
    }
  );

  handleMain("veloom:chat:previewModelRetry", async (_event, req: ModelRetryPreviewRequest) =>
    previewModelSwitchRetry(rt, req)
  );

  handleMain("veloom:chat:retryWithModel", async (event, req: ModelRetryExecuteRequest) =>
    executeModelSwitchRetry(rt, event, req)
  );

  handleMain("veloom:sessions:listBranches", (_event, sessionId: string) =>
    rt.db.listChildBranches(sessionId)
  );
}
