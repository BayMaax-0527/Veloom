import { type Binding, check, hash, key, type RunOptions } from "@veloom/context-loom/core/Contracts.js";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "@veloom/shared";
import type { CoreSelection } from "@veloom/shared/LoomCoreTypes.js";
import { coreApiTarget } from "./CoreEngineEndpoint.js";
import {
  type CoreRoute,
  coreProvider,
  coreRoute,
  sameCoreCredentials,
  sameCorePlanCredentials,
} from "./CoreProvider.js";

export function planReaders(
  prefs: AppPreferences,
  profiles: ApiProviderProfile[],
  selection: CoreSelection,
  bindings: Binding[],
  acpProviders?: readonly ProviderInfo[]
) {
  const approved = new Map<string, CoreRoute>();
  const assignments = new Map(selection.readers?.map((r) => [r.source, r]));
  check(assignments.size === (selection.readers?.length ?? 0), "同一来源有多项初筛设置");
  const active = bindings.filter((b) => !b.localOnly && !selection.paused?.includes(b.source));
  const useGlobal = active.some((b) => !assignments.has(b.source));
  const primary = coreProvider(
    useGlobal ? prefs : { ...prefs, loomLightProviderId: null },
    profiles,
    acpProviders
  );
  for (const b of active) {
    const choice = assignments.get(b.source);
    if (!choice || b.localOnly) continue;
    const route = coreProvider(
      {
        ...prefs,
        loomBackgroundProviderId: choice.provider,
        loomBackgroundModelId: choice.model,
        loomBackgroundThoughtLevel: choice.thoughtLevel ?? null,
        loomLightProviderId: null,
      },
      profiles,
      acpProviders
    );
    const chosenModel = choice.model || "default";
    check(
      route.provider === choice.provider && (route.model === choice.model || route.model === chosenModel),
      "初筛模型与选择不符"
    );
    approved.set(b.source, { ...route, provider: choice.provider });
  }
  const engine = approved.size
    ? hash(
        primary.engine,
        [...approved].map(([s, r]) => [s, r.engine])
      )
    : primary.engine;
  // The combined plan fences an in-flight run. Persist only the effective engine per stage
  // to invalidate the affected sources after a change, without storing credential hashes.
  const reasoning = primary.primaryEngine ?? primary.engine;
  const readers = Object.fromEntries(
    bindings
      .filter((b) => !b.localOnly)
      .map((b) => [b.source, approved.get(b.source)?.engine ?? primary.light?.engine ?? reasoning])
  );
  return { primary, approved, engine, models: { primary: reasoning, readers } };
}
export type ReadRoutes = ReturnType<typeof planReaders>;

export function sameReaders(before: ReadRoutes, after: ReadRoutes) {
  return (
    before.engine === after.engine &&
    sameCorePlanCredentials(before.primary, after.primary) &&
    [...before.approved].every(([s, b]) => {
      const a = after.approved.get(s);
      return !!a && a.engine === b.engine && sameCoreCredentials(a.profile, b.profile);
    })
  );
}

export function selectedReader(plan: ReadRoutes, source?: string) {
  const route = source && plan.approved.get(source);
  return route || coreRoute(plan.primary, "S1");
}

/** Match the credentials as sent. A display header or a URL spelling change must not
 * open a second lane on an account already busy with another source. */
export function laneIdentity(route: CoreRoute): string {
  if (route.kind === "acp") return "acp:" + route.provider;
  if (!route.profile || route.unavailable) return route.provider;
  const { url, headers } = coreApiTarget(route.profile, route.model);
  const credential =
    headers.get("authorization")?.replace(/^bearer\s+/i, "") ||
    headers.get("x-api-key") ||
    headers.get("x-goog-api-key") ||
    headers.get("api-key") ||
    headers.get("x-auth-token");
  if (credential) return key(url.origin, credential);
  // A custom gateway may use its own header name. Keep matching identical header sets.
  if (!Object.keys(route.profile.headers ?? {}).length) return route.provider;
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => {
    pairs.push([name, value]);
  });
  return key(url.origin, pairs);
}

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function routeLaneLimit(route: CoreRoute): number {
  if (route.kind === "acp" || !route.profile || route.unavailable) return 1;
  try {
    const { url } = coreApiTarget(route.profile, route.model);
    if (url.protocol !== "https:" || isLoopbackHost(url.hostname)) return 1;
    return 3;
  } catch {
    return 1;
  }
}

export function sameRouteLane(left: CoreRoute, right: CoreRoute): boolean {
  if (left.unavailable || right.unavailable) return false;
  return laneIdentity(left) === laneIdentity(right);
}

/**
 * Pairs same-account `mail:<fp>` + `sent:<fp>` bindings ONLY when their effective reader
 * routes share identical `laneIdentity` (preventing cross-endpoint leakage under P1-7).
 */
export function pairedReaderSources(routes: ReadRoutes, bindings: readonly Binding[]): Map<string, string[]> {
  const privacyEnabled = routes.primary.privacyModeEnabled !== false;
  const groups = new Map<string, Binding[]>();
  for (const b of bindings) {
    if ((privacyEnabled && b.localOnly) || (b.category !== "mail" && b.category !== "sent")) continue;
    const accountKey = key(b.domain, b.fingerprint, b.account);
    const list = groups.get(accountKey) ?? [];
    list.push(b);
    groups.set(accountKey, list);
  }
  const paired = new Map<string, string[]>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const b of group) {
      const route = selectedReader(routes, b.source);
      const siblings = group
        .filter(
          (other) => other.source !== b.source && sameRouteLane(route, selectedReader(routes, other.source))
        )
        .map((other) => other.source);
      if (siblings.length > 0) paired.set(b.source, siblings);
    }
  }
  return paired;
}

/**
 * Identifies explicit per-source `readerSources` that share the exact same `laneIdentity`
 * (endpoint origin + credential) as the primary `S2` reasoning route.
 */
export function primaryLaneReaderSources(routes: ReadRoutes, bindings?: readonly Binding[]): Set<string> {
  const primaryRoute = coreRoute(routes.primary, "S2");
  if (primaryRoute.unavailable) return new Set();
  const privacyEnabled = routes.primary.privacyModeEnabled !== false;
  const localOnlySources =
    privacyEnabled && bindings
      ? new Set(bindings.filter((b) => b.localOnly).map((b) => b.source))
      : undefined;
  const matched = new Set<string>();
  for (const [source, readerRoute] of routes.approved) {
    if (localOnlySources?.has(source)) continue;
    if (sameRouteLane(readerRoute, primaryRoute)) matched.add(source);
  }
  return matched;
}

export function routeReceipt(routes: ReadRoutes, bindings: Binding[]): RunOptions {
  const readers: NonNullable<RunOptions["readers"]> = {};
  const lanes = new Map<string, string>();
  const privacyEnabled = routes.primary.privacyModeEnabled !== false;
  for (const binding of bindings) {
    if (privacyEnabled && binding.localOnly) continue;
    const route = selectedReader(routes, binding.source);
    const identity = laneIdentity(route);
    // Only an opaque number minted for this batch crosses the worker boundary.
    const lane = lanes.get(identity) ?? String(lanes.size);
    lanes.set(identity, lane);
    const maxConcurrency = routeLaneLimit(route);
    readers[binding.source] = {
      provider: route.provider,
      model: route.model,
      lane,
      ...(route.thoughtLevel ? { thoughtLevel: route.thoughtLevel } : {}),
      ...(maxConcurrency > 1 ? { maxConcurrency } : {}),
    };
  }
  const primaryConcurrency = routeLaneLimit(coreRoute(routes.primary, "S2"));
  return {
    provider: routes.primary.provider ?? "",
    ...(routes.primary.thoughtLevel ? { thoughtLevel: routes.primary.thoughtLevel } : {}),
    ...(primaryConcurrency > 1 ? { maxConcurrency: primaryConcurrency } : {}),
    readers,
  };
}
