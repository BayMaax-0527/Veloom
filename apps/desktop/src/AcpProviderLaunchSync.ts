import { isApiProviderId } from "../../../packages/acp-gateway/src/Index.js";
import type { ProviderId, ProviderInfo } from "../../../packages/shared/src/Types.js";
import {
  computeProviderLaunchFingerprint,
  invalidateProviderLaunchCache,
  prepareInteractiveProviderLaunch,
} from "./AcpProviderLaunchRegistry.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { closeLiveSession, engineSpawnEnv } from "./MainRuntimeEnv.js";
import { invalidateProviderMentionCache } from "./ProviderMentionContext.js";

const STARTUP_SCAN_DELAY_MS = 1_500;

export async function computeRuntimeProviderFingerprint(
  rt: MainRuntime,
  providerId: string
): Promise<string> {
  if (!providerId || isApiProviderId(providerId)) return "";
  const customVars = rt.cachedPreferences?.runtimeEnv?.customVars;
  const codexHome = customVars?.CODEX_HOME;
  const installDir = rt.cachedPreferences?.cliOverrides?.[providerId]?.installDir ?? null;
  return computeProviderLaunchFingerprint(providerId, {
    codexHome,
    installDir,
  }).catch(() => "");
}

export async function closeIdleLiveSessionsForProvider(rt: MainRuntime, providerId: string): Promise<void> {
  const targets: string[] = [];
  for (const [sessionId, entry] of rt.liveSessions.entries()) {
    if (entry.providerId === providerId && !rt.activeTurns.has(sessionId)) {
      targets.push(sessionId);
    }
  }
  if (targets.length === 0) return;
  rt.liveSessionRevision++;
  await Promise.all(targets.map((sessionId) => closeLiveSession(rt, sessionId).catch(() => {})));
}

async function warmResolvedProvider(rt: MainRuntime, provider: ProviderInfo): Promise<void> {
  if (!provider.ready || !provider.launchCommand || isApiProviderId(provider.id)) return;
  const baseEnv = await engineSpawnEnv(rt, provider);
  await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });
}

export async function warmProviderLaunchSilently(rt: MainRuntime, providerId: string): Promise<void> {
  if (!providerId || isApiProviderId(providerId)) return;
  try {
    const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) return;
    await warmResolvedProvider(rt, provider);
  } catch {
    // Silent fail-open: never surface background pre-warm errors to user
  }
}

export function syncProviderAfterLifecycleChange(
  rt: MainRuntime,
  providerId: string,
  options: { closeIdleSessions?: boolean; warm?: boolean } = {}
): void {
  if (!providerId || isApiProviderId(providerId)) return;
  invalidateProviderLaunchCache(providerId);
  invalidateProviderMentionCache(providerId as ProviderId);
  const { closeIdleSessions = true, warm = true } = options;
  void (async () => {
    if (closeIdleSessions) {
      await closeIdleLiveSessionsForProvider(rt, providerId);
    }
    if (warm) {
      await warmProviderLaunchSilently(rt, providerId);
    }
  })().catch(() => {});
}

export function warmAllReadyProvidersSilently(rt: MainRuntime): void {
  void (async () => {
    const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true });
    const ready = providers.filter((p) => p.ready && Boolean(p.launchCommand) && !isApiProviderId(p.id));
    for (const provider of ready) {
      if (rt.isQuitting) break;
      await warmResolvedProvider(rt, provider).catch(() => {});
    }
  })().catch(() => {});
}

/**
 * Silent background startup scan fallback: inspects installed ACP providers and
 * known plugin/MCP directories shortly after window launch without blocking UI startup.
 */
export function scheduleStartupProviderLaunchScan(rt: MainRuntime): () => void {
  let canceled = false;
  const timer = setTimeout(() => {
    if (canceled || rt.isQuitting) return;
    warmAllReadyProvidersSilently(rt);
  }, STARTUP_SCAN_DELAY_MS);
  timer.unref();
  return () => {
    canceled = true;
    clearTimeout(timer);
  };
}
