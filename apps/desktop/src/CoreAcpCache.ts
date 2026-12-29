import type { ProviderInfo } from "@veloom/shared";

export interface CoreAcpProviderCacheEntry {
  sig: string;
  expiresAt: number;
  value?: ProviderInfo[];
  inFlight?: Promise<ProviderInfo[]>;
}

export const coreAcpProviderCache = new WeakMap<object, CoreAcpProviderCacheEntry>();

export function invalidateCoreAcpProviderCache(rt: object): void {
  coreAcpProviderCache.delete(rt);
}
