import { writeStateJson } from "@veloom/shared/StateFiles.js";
import {
  createDefaultWebSearchStoredConfig,
  WEB_SEARCH_PROVIDER_ORDER,
  type WebSearchChannelPreference,
  type WebSearchConfigPatch,
  type WebSearchProviderId,
  type WebSearchProviderPublicEntry,
  type WebSearchProviderSecretEntry,
  type WebSearchPublicConfig,
  type WebSearchStoredConfig,
} from "@veloom/shared/WebSearchTypes.js";
import { decryptSecret, ENCRYPTED_PREFIX, encryptSecret, type SecretCodec } from "./StoreHelpers.js";
import { readJsonOrQuarantine } from "./StoreQuarantine.js";

const VALID_CHANNELS = new Set<WebSearchChannelPreference>(["auto", "native", "mcp", "host"]);
const VALID_PROVIDERS = new Set<WebSearchProviderId>(WEB_SEARCH_PROVIDER_ORDER);

function normalizeProviderEntry(raw: unknown): WebSearchProviderSecretEntry {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const apiKey = typeof rec.apiKey === "string" ? rec.apiKey.trim() : "";
  const baseUrl = typeof rec.baseUrl === "string" ? rec.baseUrl.trim() : undefined;
  const searchEngineId = typeof rec.searchEngineId === "string" ? rec.searchEngineId.trim() : undefined;
  return {
    enabled: rec.enabled === true,
    ...(apiKey ? { apiKey } : {}),
    ...(rec.requiresKey === true ? { requiresKey: true } : {}),
    ...(rec.credentialsUnavailable === true ? { credentialsUnavailable: true } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(searchEngineId !== undefined ? { searchEngineId } : {}),
  };
}

function normalizeStoredConfig(raw: unknown): WebSearchStoredConfig {
  const defaults = createDefaultWebSearchStoredConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const rec = raw as Record<string, unknown>;
  const rawChannel = rec.preferredChannel;
  const preferredChannel: WebSearchChannelPreference =
    typeof rawChannel === "string" && VALID_CHANNELS.has(rawChannel as WebSearchChannelPreference)
      ? (rawChannel as WebSearchChannelPreference)
      : defaults.preferredChannel;
  const rawHost = rec.preferredHostProvider;
  const preferredHostProvider: WebSearchProviderId =
    typeof rawHost === "string" && VALID_PROVIDERS.has(rawHost as WebSearchProviderId)
      ? (rawHost as WebSearchProviderId)
      : defaults.preferredHostProvider;
  const rawProviders =
    rec.providers && typeof rec.providers === "object" && !Array.isArray(rec.providers)
      ? (rec.providers as Record<string, unknown>)
      : {};
  const providers = { ...defaults.providers };
  for (const id of WEB_SEARCH_PROVIDER_ORDER) {
    if (Object.hasOwn(rawProviders, id)) {
      providers[id] = { ...defaults.providers[id], ...normalizeProviderEntry(rawProviders[id]) };
    }
  }
  return {
    preferredChannel,
    preferredHostProvider,
    allowControlledFallback: rec.allowControlledFallback === true,
    providers,
  };
}

function decodeEntry(entry: WebSearchProviderSecretEntry, codec?: SecretCodec): WebSearchProviderSecretEntry {
  const rawKey = entry.apiKey ?? "";
  const decrypted = rawKey ? decryptSecret(codec, rawKey) : "";
  const unreadable = Boolean(entry.credentialsUnavailable || (rawKey && !decrypted));
  return {
    ...entry,
    apiKey: decrypted || undefined,
    ...(unreadable
      ? { credentialsUnavailable: true, requiresKey: true }
      : { credentialsUnavailable: undefined }),
  };
}

async function saveRawWebSearchConfig(
  filePath: string,
  codec: SecretCodec | undefined,
  config: WebSearchStoredConfig
): Promise<void> {
  const persistedProviders = { ...config.providers };
  for (const id of WEB_SEARCH_PROVIDER_ORDER) {
    const entry = config.providers[id];
    persistedProviders[id] = {
      enabled: entry.enabled,
      ...(entry.apiKey ? { apiKey: encryptSecret(codec, entry.apiKey) } : {}),
      ...(entry.requiresKey && !entry.apiKey ? { requiresKey: true } : {}),
      ...(entry.credentialsUnavailable && !entry.apiKey ? { credentialsUnavailable: true } : {}),
      ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
      ...(entry.searchEngineId !== undefined ? { searchEngineId: entry.searchEngineId } : {}),
    };
  }
  await writeStateJson(filePath, {
    preferredChannel: config.preferredChannel,
    preferredHostProvider: config.preferredHostProvider,
    allowControlledFallback: config.allowControlledFallback,
    providers: persistedProviders,
  });
}

export function toPublicWebSearchConfig(config: WebSearchStoredConfig): WebSearchPublicConfig {
  const providers = {} as Record<WebSearchProviderId, WebSearchProviderPublicEntry>;
  for (const id of WEB_SEARCH_PROVIDER_ORDER) {
    const entry = config.providers[id];
    providers[id] = {
      enabled: entry.enabled,
      hasApiKey: Boolean(entry.apiKey?.trim()),
      ...(entry.requiresKey ? { requiresKey: true } : {}),
      ...(entry.credentialsUnavailable ? { credentialsUnavailable: true } : {}),
      ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
      ...(entry.searchEngineId !== undefined ? { searchEngineId: entry.searchEngineId } : {}),
    };
  }
  return {
    preferredChannel: config.preferredChannel,
    preferredHostProvider: config.preferredHostProvider,
    allowControlledFallback: config.allowControlledFallback,
    providers,
  };
}

export async function readWebSearchConfigOp(
  filePath: string,
  codec: SecretCodec | undefined
): Promise<WebSearchStoredConfig> {
  const raw = await readJsonOrQuarantine<unknown>(filePath, {
    label: "联网搜索配置",
  });
  const normalized = normalizeStoredConfig(raw);
  const decodedProviders = { ...normalized.providers };
  let hasPlaintext = false;
  for (const id of WEB_SEARCH_PROVIDER_ORDER) {
    const rawKey = normalized.providers[id].apiKey ?? "";
    if (rawKey && !rawKey.startsWith(ENCRYPTED_PREFIX)) hasPlaintext = true;
    decodedProviders[id] = decodeEntry(normalized.providers[id], codec);
  }
  const decoded: WebSearchStoredConfig = {
    ...normalized,
    providers: decodedProviders,
  };
  if (codec?.isAvailable() && hasPlaintext) {
    await saveRawWebSearchConfig(filePath, codec, decoded).catch(() => {});
  }
  return decoded;
}

export function updateWebSearchConfigOp(
  filePath: string,
  codec: SecretCodec | undefined,
  serialize: <T>(op: () => Promise<T>) => Promise<T>,
  patch: WebSearchConfigPatch
): Promise<WebSearchPublicConfig> {
  return serialize(async () => {
    const rawStored = normalizeStoredConfig(
      await readJsonOrQuarantine<unknown>(filePath, {
        quarantine: true,
        throwOnCorrupt: true,
        label: "联网搜索配置",
      })
    );
    const current = await readWebSearchConfigOp(filePath, codec);
    const next: WebSearchStoredConfig = {
      preferredChannel:
        patch.preferredChannel && VALID_CHANNELS.has(patch.preferredChannel)
          ? patch.preferredChannel
          : current.preferredChannel,
      preferredHostProvider:
        patch.preferredHostProvider && VALID_PROVIDERS.has(patch.preferredHostProvider)
          ? patch.preferredHostProvider
          : current.preferredHostProvider,
      allowControlledFallback:
        typeof patch.allowControlledFallback === "boolean"
          ? patch.allowControlledFallback
          : current.allowControlledFallback,
      providers: { ...current.providers },
    };
    const nextForDisk: WebSearchStoredConfig = {
      ...next,
      providers: { ...rawStored.providers },
    };
    for (const id of WEB_SEARCH_PROVIDER_ORDER) {
      const providerPatch = patch.providers?.[id];
      if (!providerPatch) continue;
      const prev = current.providers[id];
      const prevRaw = rawStored.providers[id];
      let nextApiKey = prev.apiKey;
      let nextDiskApiKey = prevRaw.apiKey;
      let nextUnavailable = prev.credentialsUnavailable;
      let nextRequiresKey = prev.requiresKey;
      if (providerPatch.clearApiKey) {
        nextApiKey = undefined;
        nextDiskApiKey = undefined;
        nextUnavailable = undefined;
        nextRequiresKey = undefined;
      } else if (typeof providerPatch.apiKey === "string") {
        const trimmed = providerPatch.apiKey.trim();
        if (trimmed) {
          nextApiKey = trimmed;
          nextDiskApiKey = encryptSecret(codec, trimmed);
          nextUnavailable = undefined;
          nextRequiresKey = undefined;
        }
      }
      const sharedMeta = {
        enabled: typeof providerPatch.enabled === "boolean" ? providerPatch.enabled : prev.enabled,
        ...(nextRequiresKey ? { requiresKey: true } : {}),
        ...(nextUnavailable ? { credentialsUnavailable: true } : {}),
        ...(providerPatch.baseUrl !== undefined
          ? { baseUrl: providerPatch.baseUrl.trim() }
          : prev.baseUrl !== undefined
            ? { baseUrl: prev.baseUrl }
            : {}),
        ...(providerPatch.searchEngineId !== undefined
          ? { searchEngineId: providerPatch.searchEngineId.trim() }
          : prev.searchEngineId !== undefined
            ? { searchEngineId: prev.searchEngineId }
            : {}),
      };
      next.providers[id] = {
        ...sharedMeta,
        ...(nextApiKey ? { apiKey: nextApiKey } : {}),
      };
      nextForDisk.providers[id] = {
        ...sharedMeta,
        ...(nextDiskApiKey ? { apiKey: nextDiskApiKey } : {}),
      };
    }
    await saveRawWebSearchConfig(filePath, codec, nextForDisk);
    return toPublicWebSearchConfig(next);
  });
}
