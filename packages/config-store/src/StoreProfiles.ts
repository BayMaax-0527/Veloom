import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  CliOverrideConfig,
  MarketplaceSourceConfig,
  PermissionPolicy,
} from "@veloom/shared";
import { normalizeLoomiAppearance } from "@veloom/shared";
import {
  assertAllowedApiProfile,
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  filterAllowedModelIds,
  isBlockedApiProfile,
  isBlockedMarketplaceSource,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { apiCredentialIssue } from "@veloom/shared/CoreTypes.js";
import { isBlockedRuntimeEnvVarName } from "@veloom/shared/SecurityRules.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import {
  DEFAULT_MARKETPLACE_SOURCES,
  decryptRecord,
  decryptSecret,
  ENCRYPTED_PREFIX,
  encryptRecord,
  encryptSecret,
  isSecretUnreadable,
  MASKED_SECRET,
  marketplaceSourceIdentity,
  maskRecord,
  readJson,
  type SecretCodec,
  sanitizeCliOverrideEntry,
  sanitizePermissionPolicy,
  sanitizePreferences,
} from "./StoreHelpers.js";

function isEnoentError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
}

export async function getPermissionPolicyOp(
  permissionPolicyPath: string,
  throwOnCorrupt = false
): Promise<PermissionPolicy> {
  try {
    const raw = await readFile(permissionPolicyPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PermissionPolicy>;
    return sanitizePermissionPolicy(parsed);
  } catch (error) {
    if (isEnoentError(error)) return sanitizePermissionPolicy(null);
    if (throwOnCorrupt) {
      throw new Error(
        `读取权限策略文件失败，为避免覆盖现有配置已取消保存：${error instanceof Error ? error.message : String(error)}`
      );
    }
    return sanitizePermissionPolicy(null);
  }
}

export function setPermissionPolicyOp(
  permissionPolicyPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  policy: Partial<PermissionPolicy>
): Promise<PermissionPolicy> {
  return serialize(async () => {
    const current = await getPermissionPolicyOp(permissionPolicyPath, true);
    const clean = sanitizePermissionPolicy({
      ...current,
      ...policy,
    });
    await writeStateJson(permissionPolicyPath, clean);
    return clean;
  });
}

export function maskApiProfileForIpc(profile: ApiProviderProfile): ApiProviderProfile {
  return {
    ...profile,
    apiKey: profile.apiKey ? MASKED_SECRET : "",
    headers: maskRecord(profile.headers),
  };
}

interface RawCustomVarsMeta {
  raw: Record<string, string>;
  unreadableKeys: string[];
}

const RAW_CUSTOM_VARS_META = Symbol("veloom.rawCustomVarsMeta");

function attachRawCustomVarsMeta(prefs: AppPreferences, meta: RawCustomVarsMeta): AppPreferences {
  Object.defineProperty(prefs, RAW_CUSTOM_VARS_META, {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return prefs;
}

export function maskAppPreferencesForIpc(prefs: AppPreferences): AppPreferences {
  const meta = (prefs as { [RAW_CUSTOM_VARS_META]?: RawCustomVarsMeta })[RAW_CUSTOM_VARS_META];
  const rawVars = meta?.raw;
  const decodedVars = prefs.runtimeEnv?.customVars ?? {};
  const maskedVars: Record<string, string> = {};
  if (rawVars) {
    for (const key of new Set([...Object.keys(rawVars), ...Object.keys(decodedVars)])) {
      maskedVars[key] = rawVars[key] || decodedVars[key] ? MASKED_SECRET : "";
    }
  } else {
    Object.assign(maskedVars, maskRecord(decodedVars) ?? {});
  }
  const hasUnavailable = Boolean(meta && meta.unreadableKeys.length > 0);
  return {
    ...prefs,
    runtimeEnv: {
      customVars: maskedVars,
      extraPathDirs: [...(prefs.runtimeEnv?.extraPathDirs ?? [])],
      ...(hasUnavailable ? { credentialsUnavailable: true } : {}),
    },
  };
}

function decodePreferencesCustomVars(prefs: AppPreferences, secretCodec?: SecretCodec): AppPreferences {
  const rawVars = prefs.runtimeEnv?.customVars ?? {};
  const decoded = decryptRecord(secretCodec, rawVars) ?? {};
  const unreadableKeys = Object.entries(rawVars)
    .filter(([, value]) => isSecretUnreadable(secretCodec, value))
    .map(([key]) => key);
  const next: AppPreferences = {
    ...prefs,
    runtimeEnv: {
      customVars: decoded,
      extraPathDirs: [...(prefs.runtimeEnv?.extraPathDirs ?? [])],
    },
  };
  return attachRawCustomVarsMeta(next, {
    raw: { ...rawVars },
    unreadableKeys,
  });
}

async function readRawAppPreferencesOp(
  preferencesPath: string,
  throwOnCorrupt = false
): Promise<AppPreferences> {
  try {
    const parsed = await readJson<Partial<AppPreferences>>(preferencesPath);
    return sanitizePreferences(parsed);
  } catch (error) {
    if (isEnoentError(error)) return sanitizePreferences(null);
    if (throwOnCorrupt) {
      throw new Error(
        `读取偏好配置文件失败，为避免清空现有配置已取消保存：${error instanceof Error ? error.message : String(error)}`
      );
    }
    return sanitizePreferences(null);
  }
}

export async function quarantineCorruptPreferencesOp(
  preferencesPath: string
): Promise<{ quarantined: boolean; backupPath: string | null }> {
  let raw: string;
  try {
    raw = await readFile(preferencesPath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) return { quarantined: false, backupPath: null };
    throw error;
  }
  try {
    JSON.parse(raw);
    return { quarantined: false, backupPath: null };
  } catch {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${preferencesPath}.corrupt-${stamp}`;
    await renameWithWinRetry(preferencesPath, backupPath);
    return { quarantined: true, backupPath };
  }
}

export async function getAppPreferencesOp(
  preferencesPath: string,
  throwOnCorrupt = false,
  secretCodec?: SecretCodec
): Promise<AppPreferences> {
  const raw = await readRawAppPreferencesOp(preferencesPath, throwOnCorrupt);
  const rawCustomVars = raw.runtimeEnv?.customVars ?? {};
  const hasPlaintextCustomVars = Object.values(rawCustomVars).some(
    (value) => value && !value.startsWith(ENCRYPTED_PREFIX)
  );
  if (secretCodec?.isAvailable() && hasPlaintextCustomVars) {
    const encrypted: AppPreferences = {
      ...raw,
      runtimeEnv: {
        customVars: encryptRecord(secretCodec, rawCustomVars) ?? {},
        extraPathDirs: [...(raw.runtimeEnv?.extraPathDirs ?? [])],
      },
    };
    await writeStateJson(preferencesPath, encrypted).catch(() => {});
  }
  return decodePreferencesCustomVars(raw, secretCodec);
}

export type PreparePreferencesWrite = (next: AppPreferences) => { commit(): void; rollback(): void };

export function setHiddenCliProviderOp(
  preferencesPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  providerId: string,
  hidden: boolean,
  overridePatch?: CliOverrideConfig,
  secretCodec?: SecretCodec
): Promise<AppPreferences> {
  return serialize(async () => {
    const currentRaw = await readRawAppPreferencesOp(preferencesPath, true);
    const set = new Set(currentRaw.hiddenCliProviders);
    if (hidden) set.add(providerId);
    else set.delete(providerId);
    const nextCliOverrides: Record<string, CliOverrideConfig> = { ...currentRaw.cliOverrides };
    if (overridePatch) {
      const mergedEntry: CliOverrideConfig = { ...(nextCliOverrides[providerId] ?? {}), ...overridePatch };
      const cleaned = sanitizeCliOverrideEntry(mergedEntry);
      if (cleaned) nextCliOverrides[providerId] = cleaned;
      else delete nextCliOverrides[providerId];
    }
    const merged = sanitizePreferences({
      ...currentRaw,
      hiddenCliProviders: Array.from(set),
      cliOverrides: nextCliOverrides,
    });
    await writeStateJson(preferencesPath, merged);
    return decodePreferencesCustomVars(merged, secretCodec);
  });
}

export function setAppPreferencesOp(
  preferencesPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  patch: AppPreferencesPatch,
  prepare?: PreparePreferencesWrite,
  secretCodec?: SecretCodec
): Promise<AppPreferences> {
  return serialize(async () => {
    const currentRaw = await readRawAppPreferencesOp(preferencesPath, true);
    const current = decodePreferencesCustomVars(currentRaw, secretCodec);
    const nextCliOverrides: Record<string, CliOverrideConfig> = { ...current.cliOverrides };
    if (patch.cliOverrides) {
      for (const [k, v] of Object.entries(patch.cliOverrides)) {
        if (v === null) {
          delete nextCliOverrides[k];
          continue;
        }
        assertAllowedCliProvider({
          providerId: k,
          command: v.cliPath || v.launchCommand || v.binaryCmd || null,
          args: v.launchArgs ?? [],
        });
        const mergedEntry: CliOverrideConfig = { ...(nextCliOverrides[k] ?? {}), ...v };
        if (v.cliPath !== undefined && !v.cliPath.trim()) {
          delete mergedEntry.cliPath;
        }
        if (v.installDir !== undefined && !v.installDir.trim()) {
          delete mergedEntry.installDir;
        }
        if (v.launchCommand !== undefined && !v.launchCommand.trim()) {
          delete mergedEntry.launchCommand;
        }
        const cleaned = sanitizeCliOverrideEntry(mergedEntry);
        if (!cleaned) {
          delete nextCliOverrides[k];
        } else {
          assertAllowedCliProvider({
            providerId: k,
            command: cleaned.cliPath || cleaned.launchCommand || cleaned.binaryCmd || null,
            args: cleaned.launchArgs ?? [],
          });
          nextCliOverrides[k] = cleaned;
        }
      }
    }
    const nextDefaultModes: Record<string, string> = { ...(current.defaultModesByProvider ?? {}) };
    if (patch.defaultModesByProvider) {
      for (const [k, v] of Object.entries(patch.defaultModesByProvider)) {
        const cleanK = k.trim();
        if (!cleanK) continue;
        if (v === null || !v.trim()) delete nextDefaultModes[cleanK];
        else nextDefaultModes[cleanK] = v.trim();
      }
    }
    const merged = sanitizePreferences({
      ...current,
      ...patch,
      defaultModesByProvider: nextDefaultModes,
      notifications: patch.notifications
        ? { ...current.notifications, ...patch.notifications }
        : current.notifications,
      quietHours: patch.quietHours
        ? {
            enabled: patch.quietHours.enabled ?? current.quietHours?.enabled ?? false,
            start: patch.quietHours.start ?? current.quietHours?.start ?? "22:00",
            end: patch.quietHours.end ?? current.quietHours?.end ?? "08:30",
          }
        : current.quietHours,
      networkProxy: patch.networkProxy
        ? {
            enabled: patch.networkProxy.enabled ?? current.networkProxy?.enabled ?? false,
            url: patch.networkProxy.url ?? current.networkProxy?.url ?? "",
            bypass: patch.networkProxy.bypass ?? current.networkProxy?.bypass ?? "localhost,127.0.0.1,::1",
          }
        : current.networkProxy,
      agent: patch.agent ? { ...current.agent!, ...patch.agent } : current.agent,
      agentRuntime: patch.agentRuntime
        ? {
            busyEnterBehavior:
              patch.agentRuntime.busyEnterBehavior ?? current.agentRuntime?.busyEnterBehavior ?? "steer",
            maxParallelToolCalls:
              patch.agentRuntime.maxParallelToolCalls ?? current.agentRuntime?.maxParallelToolCalls ?? 6,
            ...(patch.agentRuntime.subagentMaxConcurrent !== undefined
              ? { subagentMaxConcurrent: patch.agentRuntime.subagentMaxConcurrent }
              : current.agentRuntime?.subagentMaxConcurrent !== undefined
                ? { subagentMaxConcurrent: current.agentRuntime.subagentMaxConcurrent }
                : {}),
            ...(patch.agentRuntime.subagentAllowedModels !== undefined
              ? { subagentAllowedModels: patch.agentRuntime.subagentAllowedModels }
              : current.agentRuntime?.subagentAllowedModels !== undefined
                ? { subagentAllowedModels: current.agentRuntime.subagentAllowedModels }
                : {}),
          }
        : current.agentRuntime,
      runtimeEnv: patch.runtimeEnv
        ? {
            customVars: (() => {
              const prevRawVars = currentRaw.runtimeEnv?.customVars ?? {};
              if (patch.runtimeEnv?.customVars === undefined) return prevRawVars;
              const nextRawVars: Record<string, string> = {};
              for (const [rawKey, rawVal] of Object.entries(patch.runtimeEnv.customVars)) {
                const cleanKey = rawKey.trim();
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
                if (isBlockedRuntimeEnvVarName(cleanKey)) {
                  throw new Error(`安全策略禁止配置高危环境变量：${cleanKey}`);
                }
                if (typeof rawVal !== "string") continue;
                if (rawVal === MASKED_SECRET) {
                  if (Object.hasOwn(prevRawVars, cleanKey)) {
                    nextRawVars[cleanKey] = prevRawVars[cleanKey]!;
                  }
                } else if (!rawVal) {
                  nextRawVars[cleanKey] = "";
                } else {
                  nextRawVars[cleanKey] = encryptSecret(secretCodec, rawVal.slice(0, 2000));
                }
              }
              return nextRawVars;
            })(),
            extraPathDirs:
              patch.runtimeEnv.extraPathDirs !== undefined
                ? patch.runtimeEnv.extraPathDirs
                : (current.runtimeEnv?.extraPathDirs ?? []),
          }
        : currentRaw.runtimeEnv,
      autoBackup: patch.autoBackup ? { ...current.autoBackup!, ...patch.autoBackup } : current.autoBackup,
      budget: patch.budget ? { ...current.budget!, ...patch.budget } : current.budget,
      loomCadence: patch.loomCadence
        ? {
            enabled: patch.loomCadence.enabled ?? current.loomCadence?.enabled ?? true,
            fastIntervalMinutes:
              patch.loomCadence.fastIntervalMinutes ?? current.loomCadence?.fastIntervalMinutes ?? 45,
            slowIntervalHours:
              patch.loomCadence.slowIntervalHours ?? current.loomCadence?.slowIntervalHours ?? 24,
            respectQuietHours:
              patch.loomCadence.respectQuietHours ?? current.loomCadence?.respectQuietHours ?? true,
          }
        : current.loomCadence,
      speech: patch.speech
        ? {
            engine: patch.speech.engine ?? current.speech?.engine ?? "local_sensevoice",
            ...(patch.speech.modelTier !== undefined
              ? { modelTier: patch.speech.modelTier }
              : current.speech?.modelTier !== undefined
                ? { modelTier: current.speech.modelTier }
                : {}),
            downloadSource: patch.speech.downloadSource ?? current.speech?.downloadSource ?? "auto",
            language: patch.speech.language ?? current.speech?.language ?? "auto",
            inputDeviceId:
              patch.speech.inputDeviceId !== undefined
                ? patch.speech.inputDeviceId
                : (current.speech?.inputDeviceId ?? null),
            cloudProfileId:
              patch.speech.cloudProfileId !== undefined
                ? patch.speech.cloudProfileId
                : (current.speech?.cloudProfileId ?? null),
            cloudModel: (() => {
              const candidate = (patch.speech.cloudModel ?? current.speech?.cloudModel ?? "").trim();
              return candidate && !isBlockedModelId(candidate) ? candidate : "";
            })(),
            injectLoomGlossary: patch.speech.injectLoomGlossary ?? current.speech?.injectLoomGlossary ?? true,
          }
        : current.speech,
      ...(patch.modelRouting !== undefined
        ? {
            modelRouting: {
              ...patch.modelRouting,
              ...(patch.modelRouting.lightModelId && isBlockedModelId(patch.modelRouting.lightModelId)
                ? { lightModelId: undefined }
                : {}),
              ...(patch.modelRouting.visionFallbackModelId &&
              isBlockedModelId(patch.modelRouting.visionFallbackModelId)
                ? { visionFallbackModelId: undefined }
                : {}),
              ...(Array.isArray(patch.modelRouting.fallbackChain)
                ? {
                    fallbackChain: patch.modelRouting.fallbackChain.filter(
                      (entry) => entry && !isBlockedModelId(entry.modelId)
                    ),
                  }
                : {}),
            },
          }
        : {}),
      loomiAppearance: patch.loomiAppearance
        ? normalizeLoomiAppearance(patch.loomiAppearance, normalizeLoomiAppearance(current.loomiAppearance))
        : current.loomiAppearance,
      ...(patch.promptTemplates !== undefined
        ? {
            promptTemplates: patch.promptTemplates,
            promptTemplatesCustomized: patch.promptTemplatesCustomized ?? true,
          }
        : {}),
      cliOverrides: nextCliOverrides,
    });
    const decoded = decodePreferencesCustomVars(merged, secretCodec);
    const change = prepare?.(decoded);
    try {
      await writeStateJson(preferencesPath, merged);
    } catch (error) {
      change?.rollback();
      throw error;
    }
    change?.commit();
    return decoded;
  });
}

async function saveApiProfiles(
  apiProvidersPath: string,
  secretCodec: SecretCodec | undefined,
  profiles: ApiProviderProfile[]
): Promise<void> {
  const persisted = profiles.map((p) => ({
    ...p,
    apiKey: encryptSecret(secretCodec, p.apiKey),
    headers: encryptRecord(secretCodec, p.headers),
  }));
  await writeStateJson(apiProvidersPath, { profiles: persisted });
}

/** Preserve the difference between intentional keyless access and an unreadable saved credential. */
export function decodeApiProfile(profile: ApiProviderProfile, codec?: SecretCodec): ApiProviderProfile {
  const apiKey = decryptSecret(codec, profile.apiKey);
  const headers = decryptRecord(codec, profile.headers);
  const missing =
    profile.credentialsUnavailable ||
    (profile.apiKey && !apiKey) ||
    Object.entries(profile.headers ?? {}).some(([key, v]) => Boolean(v) && !headers?.[key]);
  if (!missing) return { ...profile, apiKey, headers };
  return {
    ...profile,
    apiKey,
    headers,
    credentialsUnavailable: true,
    ...(profile.apiKey && !apiKey ? { requiresKey: true } : {}),
    ...(!profile.requiredHeaders && headers
      ? { requiredHeaders: Object.keys(headers).filter((key) => !headers[key]) }
      : {}),
  };
}

export async function readApiProfilesOp(
  apiProvidersPath: string,
  secretCodec: SecretCodec | undefined,
  preserveSecrets = false
): Promise<ApiProviderProfile[]> {
  const parsed = await readJson<{ profiles?: ApiProviderProfile[] }>(apiProvidersPath);
  if (!Array.isArray(parsed?.profiles)) return [];
  const list = parsed.profiles
    .filter((p) => {
      if (!p || typeof p.id !== "string" || typeof p.name !== "string") return false;
      return !isBlockedApiProfile({
        protocol: p.protocol as string | undefined,
        baseUrl: p.baseUrl,
        headers: p.headers,
      });
    })
    .map((p): ApiProviderProfile => {
      const cleanModels = filterAllowedModelIds(Array.isArray(p.models) ? p.models : []);
      const rawDefault = String(p.defaultModel ?? "").trim();
      const defaultModel = rawDefault && !isBlockedModelId(rawDefault) ? rawDefault : (cleanModels[0] ?? "");
      return {
        id: p.id,
        name: p.name,
        protocol: p.protocol === "gemini" ? "gemini" : "openai-compatible",
        baseUrl: String(p.baseUrl ?? "").trim(),
        apiKey: String(p.apiKey ?? ""),
        ...(p.credentialsUnavailable === true ? { credentialsUnavailable: true } : {}),
        ...(typeof p.requiresKey === "boolean" ? { requiresKey: p.requiresKey } : {}),
        ...(Array.isArray(p.requiredHeaders)
          ? { requiredHeaders: p.requiredHeaders.filter((key) => typeof key === "string") }
          : {}),
        defaultModel,
        models: cleanModels,
        thoughtLevels: Array.isArray(p.thoughtLevels)
          ? p.thoughtLevels.map((t) => String(t).trim()).filter(Boolean)
          : undefined,
        enabled: p.enabled !== false,
        headers: p.headers && typeof p.headers === "object" ? p.headers : undefined,
      };
    });
  if (preserveSecrets) return list;
  const decoded = list.map((profile) => decodeApiProfile(profile, secretCodec));
  const hasPlaintext = list.some((profile) =>
    [profile.apiKey, ...Object.values(profile.headers ?? {})].some(
      (value) => value && !String(value).startsWith(ENCRYPTED_PREFIX)
    )
  );
  if (secretCodec?.isAvailable() && hasPlaintext)
    await saveApiProfiles(apiProvidersPath, secretCodec, list).catch(() => {});
  return decoded;
}

export function canonicalizeApiProfileId(rawId: string | null | undefined): string {
  if (typeof rawId !== "string") return "";
  return rawId
    .trim()
    .toLowerCase()
    .replace(/^api:/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function allocateUniqueApiProfileId(baseId: string, existingIds: Iterable<string>): string {
  const used = new Set<string>();
  for (const raw of existingIds) {
    const normalized = raw.trim().toLowerCase().replace(/^api:/, "");
    if (normalized) used.add(normalized);
  }
  const base = canonicalizeApiProfileId(baseId) || `api-${randomUUID().slice(0, 6)}`;
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function upsertApiProfileOp(
  apiProvidersPath: string,
  secretCodec: SecretCodec | undefined,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  input: ApiProviderProfile & { createNew?: boolean }
): Promise<ApiProviderProfile[]> {
  return serialize(async () => {
    assertAllowedApiProfile({
      protocol: input.protocol as string | undefined,
      baseUrl: input.baseUrl,
      defaultModel: input.defaultModel,
      models: input.models,
      headers: input.headers,
    });
    const list = await readApiProfilesOp(apiProvidersPath, secretCodec, true);
    const rawId = typeof input.id === "string" ? input.id.trim() : "";
    const shouldAllocateUnique = Boolean(input.createNew) || !rawId;
    const baseId = rawId || input.name || `api-${randomUUID().slice(0, 6)}`;
    const cleanId = shouldAllocateUnique
      ? allocateUniqueApiProfileId(
          baseId,
          list.map((p) => p.id)
        )
      : canonicalizeApiProfileId(baseId) || `api-${randomUUID().slice(0, 6)}`;
    const cleanName = input.name.trim() || cleanId;
    const cleanModels = Array.from(
      new Set([
        ...(input.models ?? []).map((m) => m.trim()).filter(Boolean),
        ...(input.defaultModel?.trim() ? [input.defaultModel.trim()] : []),
      ])
    );
    const defaultModel = input.defaultModel?.trim() || cleanModels[0] || "";
    const normalized: ApiProviderProfile = {
      id: cleanId,
      name: cleanName,
      protocol: input.protocol === "gemini" ? "gemini" : "openai-compatible",
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
      apiKey: input.apiKey.trim(),
      defaultModel,
      models: cleanModels,
      thoughtLevels: input.thoughtLevels?.map((t) => t.trim()).filter(Boolean),
      enabled: input.enabled !== false,
      headers: input.headers,
    };
    const idx = list.findIndex((p) => p.id === cleanId);
    if (idx >= 0) {
      const prev = list[idx]!;
      const sameTarget = prev.protocol === normalized.protocol && prev.baseUrl === normalized.baseUrl;
      let resolvedApiKey = normalized.apiKey;
      if (resolvedApiKey === MASKED_SECRET) {
        if (!sameTarget || !prev.apiKey) {
          throw new Error("服务地址或协议已变更，请重新填写 API Key");
        }
        resolvedApiKey = prev.apiKey;
      }
      let resolvedHeaders: Record<string, string> | undefined;
      if (normalized.headers !== undefined) {
        const mergedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(normalized.headers)) {
          if (v === MASKED_SECRET) {
            if (!sameTarget || !prev.headers || !Object.hasOwn(prev.headers, k)) {
              throw new Error(`服务地址或协议已变更，请重新填写请求头 ${k}`);
            }
            mergedHeaders[k] = prev.headers[k]!;
          } else {
            mergedHeaders[k] = v;
          }
        }
        resolvedHeaders = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
      }
      const nextStored: ApiProviderProfile = {
        ...normalized,
        apiKey: resolvedApiKey,
        headers: resolvedHeaders,
      };
      const issue = apiCredentialIssue(
        decodeApiProfile(prev, secretCodec),
        decodeApiProfile(nextStored, secretCodec)
      );
      if (issue) throw new Error(issue);
      list[idx] = nextStored;
    } else {
      if (normalized.apiKey === MASKED_SECRET) {
        throw new Error("请填写有效的 API Key");
      }
      if (Object.values(normalized.headers ?? {}).some((v) => v === MASKED_SECRET)) {
        throw new Error("请填写有效的自定义请求头值");
      }
      list.push(normalized);
    }
    await saveApiProfiles(apiProvidersPath, secretCodec, list);
    return readApiProfilesOp(apiProvidersPath, secretCodec);
  });
}

export function deleteApiProfileOp(
  apiProvidersPath: string,
  secretCodec: SecretCodec | undefined,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  id: string
): Promise<ApiProviderProfile[]> {
  return serialize(async () => {
    const list = await readApiProfilesOp(apiProvidersPath, secretCodec, true);
    await saveApiProfiles(
      apiProvidersPath,
      secretCodec,
      list.filter((p) => p.id !== id)
    );
    return readApiProfilesOp(apiProvidersPath, secretCodec);
  });
}

export function toggleApiProfileOp(
  apiProvidersPath: string,
  secretCodec: SecretCodec | undefined,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  id: string,
  enabled: boolean
): Promise<ApiProviderProfile[]> {
  return serialize(async () => {
    const list = await readApiProfilesOp(apiProvidersPath, secretCodec, true);
    const target = list.find((p) => p.id === id);
    if (target) {
      if (enabled) assertAllowedApiProfile(target);
      target.enabled = enabled;
    }
    await saveApiProfiles(apiProvidersPath, secretCodec, list);
    return readApiProfilesOp(apiProvidersPath, secretCodec);
  });
}

export async function readMarketplaceSourcesOp(
  configDir: string,
  marketplacesPath: string
): Promise<MarketplaceSourceConfig[]> {
  const current = await readJson<{ sources?: MarketplaceSourceConfig[] }>(marketplacesPath);
  const parsed =
    current ??
    (await readJson<{ sources?: MarketplaceSourceConfig[] }>(join(configDir, "marketplaces.json")));
  const saved = Array.isArray(parsed?.sources) ? parsed.sources : [];
  const byId = new Map<string, MarketplaceSourceConfig>();
  for (const base of DEFAULT_MARKETPLACE_SOURCES) {
    byId.set(base.id, { ...base });
  }
  for (const item of saved) {
    if (
      !item ||
      typeof item.id !== "string" ||
      item.id === "dingtalk" ||
      item.kind === "dingtalk" ||
      isBlockedMarketplaceSource({ id: item.id, kind: item.kind as string | undefined, url: item.url })
    ) {
      continue;
    }
    const existing = byId.get(item.id);
    if (existing) {
      existing.enabled = item.enabled !== false;
    } else if (item.kind === "custom_json" && typeof item.url === "string" && item.url.trim()) {
      byId.set(item.id, {
        id: item.id,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "自定义市场",
        kind: "custom_json",
        url: item.url.trim(),
        enabled: item.enabled !== false,
        builtin: false,
      });
    }
  }
  const sources = [...byId.values()];
  if (!current && parsed) await writeStateJson(marketplacesPath, { sources });
  return sources;
}

export function addMarketplaceSourceOp(
  configDir: string,
  marketplacesPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  input: { name: string; url: string }
): Promise<MarketplaceSourceConfig[]> {
  return serialize(async () => {
    const cleanUrl = input.url.trim();
    if (!cleanUrl) throw new Error("市场源地址不能为空");
    if (isBlockedMarketplaceSource({ url: cleanUrl })) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    const list = await readMarketplaceSourcesOp(configDir, marketplacesPath);
    const [identity, ...existing] = await Promise.all(
      [cleanUrl, ...list.flatMap((source) => (source.url ? [source.url] : []))].map(marketplaceSourceIdentity)
    );
    if (existing.includes(identity)) {
      throw new Error("该市场源地址已存在");
    }
    const next: MarketplaceSourceConfig = {
      id: `custom:${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || "自定义市场",
      kind: "custom_json",
      url: cleanUrl,
      enabled: true,
      builtin: false,
    };
    list.push(next);
    await writeStateJson(marketplacesPath, { sources: list });
    return list;
  });
}

export function toggleMarketplaceSourceOp(
  configDir: string,
  marketplacesPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  id: string,
  enabled: boolean
): Promise<MarketplaceSourceConfig[]> {
  return serialize(async () => {
    const list = await readMarketplaceSourcesOp(configDir, marketplacesPath);
    for (const item of list) {
      if (item.id === id) item.enabled = enabled;
    }
    await writeStateJson(marketplacesPath, { sources: list });
    return list;
  });
}

export function removeMarketplaceSourceOp(
  configDir: string,
  marketplacesPath: string,
  serialize: <T>(operation: () => Promise<T>) => Promise<T>,
  id: string
): Promise<MarketplaceSourceConfig[]> {
  return serialize(async () => {
    const list = await readMarketplaceSourcesOp(configDir, marketplacesPath);
    const target = list.find((s) => s.id === id);
    if (target?.builtin) throw new Error("内置官方市场源不可删除，仅支持关闭停用");
    const next = list.filter((s) => s.id !== id);
    await writeStateJson(marketplacesPath, { sources: next });
    return next;
  });
}
