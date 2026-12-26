import type {
  ModelRetryExecuteRequest,
  ModelRetryPreviewRequest,
  ModelRetryTarget,
  ProviderId,
  WebSearchConfigPatch,
  WebSearchProviderId,
} from "@veloom/shared/Types.js";
import { createContinuationSession } from "./ChatHandoff.js";
import {
  executeModelSwitchRetry,
  previewModelSwitchRetry,
  rewindSessionWorkspaceFiles,
} from "./ChatBranchRetry.js";
import { electronFetch, invalidateTaskApprovals, type MainRuntime } from "./MainRuntime.js";
import { hasProxyEnvConfigured, resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { canonicalLoomiWebSearchScope, resolveRuntimeWebSearchStatus } from "./WebSearchTurnRuntime.js";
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

  handleMain("veloom:chat:previewModelRetry", async (_event, req: ModelRetryPreviewRequest) =>
    previewModelSwitchRetry(rt, req)
  );

  handleMain("veloom:chat:retryWithModel", async (event, req: ModelRetryExecuteRequest) =>
    executeModelSwitchRetry(rt, event, req)
  );

  handleMain("veloom:chat:rewindFiles", async (_event, req: { sessionId: string; messageId: string }) =>
    rewindSessionWorkspaceFiles(rt, req)
  );

  handleMain(
    "veloom:chat:createContinuationSession",
    (_event, req: { sessionId: string; title?: string; target?: ModelRetryTarget }) =>
      createContinuationSession(rt, req)
  );

  handleMain("veloom:sessions:listBranches", (_event, sessionId: string) =>
    rt.db.listChildBranches(sessionId)
  );
}
