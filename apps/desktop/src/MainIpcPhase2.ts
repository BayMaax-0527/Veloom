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
import type { MainRuntime } from "./MainRuntime.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { buildTurnWebSearchScope, resolveRuntimeWebSearchStatus } from "./WebSearchTurnRuntime.js";
import { testHostWebSearch } from "./WorkspaceWebSearch.js";

function isProxyConfigured(rt: MainRuntime): boolean {
  return Boolean(
    rt.cachedPreferences.networkProxy?.enabled ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.ALL_PROXY
  );
}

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
    rt.liveSessionRevision += 1;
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
      return testHostWebSearch({
        provider: input.providerId,
        config: {
          ...stored,
          providers: {
            ...stored.providers,
            [input.providerId]: mergedProvider,
          },
        },
        proxyActive: isProxyConfigured(rt),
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
      const localOnlyMaterial =
        input.localOnlyMaterial === true || (await isProjectLocalOnly(rt, input.projectId));
      return resolveRuntimeWebSearchStatus({
        rt,
        sessionId: input.sessionId,
        projectId: input.projectId,
        providerId: input.providerId,
        modelId: input.modelId ?? null,
        localOnlyMaterial,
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
      const localOnly = await isProjectLocalOnly(rt, input.projectId);
      if (localOnly) {
        return {
          ok: false,
          error: "仅本机资料项目不支持会话级自动搜索授权，请使用逐次确认并预览公开查询。",
        };
      }
      const status = await resolveRuntimeWebSearchStatus({
        rt,
        sessionId: input.sessionId,
        projectId: input.projectId,
        providerId: input.providerId,
        modelId: input.modelId ?? null,
        localOnlyMaterial: false,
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
        sessionId: input.sessionId,
        projectId: input.projectId,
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
      const revoked = rt.webSearchGrants.revokeSession(input.sessionId);
      return { ok: true, revokedCount: revoked ? 1 : 0 };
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
