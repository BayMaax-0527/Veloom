import type { ProviderInfo } from "../../../packages/shared/src/Types.js";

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
