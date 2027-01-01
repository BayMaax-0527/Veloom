import { randomUUID } from "node:crypto";
import type {
  CalendarFeedConfig,
  CalendarFeedUpsertInput,
  MailAccountConfig,
  MailAccountUpsertInput,
} from "@veloom/shared/OfficeConnectorTypes.js";
import {
  hasSameMailCredentialBinding,
  normalizeMailConnection,
} from "@veloom/shared/OfficeConnectorTypes.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import {
  decryptSecret,
  ENCRYPTED_PREFIX,
  encryptSecret,
  isSecretUnreadable,
  MASKED_SECRET,
  type SecretCodec,
} from "./StoreHelpers.js";
import { readJsonOrQuarantine } from "./StoreQuarantine.js";

interface StoredMailAccount
  extends Omit<
    MailAccountConfig,
    "password" | "oauthAccessToken" | "oauthRefreshToken" | "hasPassword" | "hasOauthRefreshToken"
  > {
  encryptedPassword?: string;
  encryptedOauthAccessToken?: string;
  encryptedOauthRefreshToken?: string;
}

export interface StoreConnectorsContext {
  mailAccountsPath: string;
  calendarFeedsPath: string;
  secretCodec?: SecretCodec;
  serialize: <T>(op: () => Promise<T>) => Promise<T>;
}

function toPublicMailAccount(item: StoredMailAccount, secretCodec?: SecretCodec): MailAccountConfig {
  const isXoauth2 = item.authType === "xoauth2";
  const passwordUnreadable = isSecretUnreadable(secretCodec, item.encryptedPassword);
  const oauthAccessUnreadable = isSecretUnreadable(secretCodec, item.encryptedOauthAccessToken);
  const oauthRefreshUnreadable = isSecretUnreadable(secretCodec, item.encryptedOauthRefreshToken);
  const hasReadablePassword = Boolean(item.encryptedPassword) && !passwordUnreadable;
  const hasReadableOauthAccess = Boolean(item.encryptedOauthAccessToken) && !oauthAccessUnreadable;
  const hasReadableOauthRefresh = Boolean(item.encryptedOauthRefreshToken) && !oauthRefreshUnreadable;
  const hasReadableOauthCred = hasReadableOauthAccess || hasReadableOauthRefresh;
  const credentialsUnavailable = isXoauth2
    ? Boolean(
        oauthAccessUnreadable || oauthRefreshUnreadable || (!hasReadableOauthCred && passwordUnreadable)
      )
    : passwordUnreadable;
  const effectiveNeedsReauth = Boolean(item.oauthNeedsReauth || (isXoauth2 && credentialsUnavailable));
  const hasCred = isXoauth2
    ? Boolean(
        (hasReadableOauthCred || hasReadablePassword) && !effectiveNeedsReauth && !credentialsUnavailable
      )
    : hasReadablePassword;
  return {
    id: item.id,
    name: item.name,
    preset: item.preset,
    email: item.email,
    imapHost: item.imapHost,
    imapPort: item.imapPort,
    imapTls: item.imapTls,
    smtpHost: item.smtpHost,
    smtpPort: item.smtpPort,
    smtpTls: item.smtpTls,
    username: item.username,
    password: "",
    ...(item.authType ? { authType: item.authType } : {}),
    ...(item.oauthProvider ? { oauthProvider: item.oauthProvider } : {}),
    ...(item.oauthClientId ? { oauthClientId: item.oauthClientId } : {}),
    ...(item.oauthScopes?.length ? { oauthScopes: [...item.oauthScopes] } : {}),
    ...(item.oauthExpiresAt !== undefined ? { oauthExpiresAt: item.oauthExpiresAt } : {}),
    ...(hasReadableOauthRefresh ? { hasOauthRefreshToken: true } : {}),
    ...(effectiveNeedsReauth ? { oauthNeedsReauth: true } : {}),
    ...(credentialsUnavailable ? { credentialsUnavailable: true } : {}),
    ...(item.capabilities ? { capabilities: { ...item.capabilities } } : {}),
    hasPassword: hasCred,
    enabled: item.enabled,
    domainScope: item.domainScope === "personal" ? "personal" : "work",
    lastSyncAt: item.lastSyncAt ?? null,
    lastError: item.lastError ?? null,
  };
}

export async function listMailAccountsOp(
  ctx: StoreConnectorsContext,
  includeSecrets = false
): Promise<MailAccountConfig[]> {
  const raw = await readJsonOrQuarantine<StoredMailAccount[]>(ctx.mailAccountsPath, {
    label: "邮箱账号配置",
  });
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const pub = toPublicMailAccount(item, ctx.secretCodec);
    if (!includeSecrets) return pub;
    return {
      ...pub,
      password: item.encryptedPassword ? decryptSecret(ctx.secretCodec, item.encryptedPassword) : "",
      ...(item.encryptedOauthAccessToken
        ? { oauthAccessToken: decryptSecret(ctx.secretCodec, item.encryptedOauthAccessToken) }
        : {}),
      ...(item.encryptedOauthRefreshToken
        ? { oauthRefreshToken: decryptSecret(ctx.secretCodec, item.encryptedOauthRefreshToken) }
        : {}),
    };
  });
}

export async function upsertMailAccountOp(
  ctx: StoreConnectorsContext,
  input: MailAccountUpsertInput
): Promise<MailAccountConfig> {
  return ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<StoredMailAccount[]>(ctx.mailAccountsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "邮箱账号配置",
    });
    const safeList = Array.isArray(list) ? list : [];
    const existingIdx = input.id ? safeList.findIndex((x) => x.id === input.id) : -1;
    const prev = existingIdx >= 0 ? safeList[existingIdx] : null;
    const sameBinding = Boolean(prev && hasSameMailCredentialBinding(prev, input));
    const sameOAuthBinding =
      sameBinding &&
      (input.oauthProvider ?? prev?.oauthProvider) === prev?.oauthProvider &&
      (input.oauthClientId ?? prev?.oauthClientId ?? "") === (prev?.oauthClientId ?? "");
    const nextAuthType = input.authType ?? prev?.authType;
    const nextEncrypted =
      nextAuthType === "xoauth2"
        ? undefined
        : input.password && input.password.trim()
          ? encryptSecret(ctx.secretCodec, input.password.trim())
          : sameBinding
            ? prev!.encryptedPassword
            : undefined;
    const nextEncryptedOauth =
      input.oauthAccessToken && input.oauthAccessToken.trim()
        ? encryptSecret(ctx.secretCodec, input.oauthAccessToken.trim())
        : sameOAuthBinding
          ? prev!.encryptedOauthAccessToken
          : undefined;
    const nextEncryptedRefresh =
      input.oauthRefreshToken && input.oauthRefreshToken.trim()
        ? encryptSecret(ctx.secretCodec, input.oauthRefreshToken.trim())
        : sameOAuthBinding
          ? prev!.encryptedOauthRefreshToken
          : undefined;
    const nextOAuthProvider = input.oauthProvider ?? (sameOAuthBinding ? prev?.oauthProvider : undefined);
    const nextOAuthClientId =
      input.oauthClientId !== undefined
        ? input.oauthClientId.trim() || undefined
        : sameOAuthBinding
          ? prev?.oauthClientId
          : undefined;
    const nextOAuthScopes = input.oauthScopes ?? (sameOAuthBinding ? prev?.oauthScopes : undefined);
    const nextOAuthExpiresAt =
      input.oauthExpiresAt !== undefined
        ? input.oauthExpiresAt
        : sameOAuthBinding
          ? prev?.oauthExpiresAt
          : undefined;
    const freshOAuthCredSupplied = Boolean(input.oauthAccessToken?.trim() || input.oauthRefreshToken?.trim());
    const nextNeedsReauth =
      input.oauthNeedsReauth !== undefined
        ? input.oauthNeedsReauth
        : freshOAuthCredSupplied
          ? false
          : sameOAuthBinding
            ? prev?.oauthNeedsReauth
            : nextAuthType === "xoauth2" && !nextEncryptedOauth && !nextEncryptedRefresh;
    const nextCapabilities = input.capabilities ?? (sameBinding ? prev?.capabilities : undefined);

    const record: StoredMailAccount = {
      id: prev?.id ?? input.id ?? `mail-${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || input.email.trim(),
      preset: input.preset,
      ...normalizeMailConnection(input),
      ...(nextAuthType ? { authType: nextAuthType } : {}),
      ...(nextOAuthProvider ? { oauthProvider: nextOAuthProvider } : {}),
      ...(nextOAuthClientId ? { oauthClientId: nextOAuthClientId } : {}),
      ...(nextOAuthScopes?.length ? { oauthScopes: [...nextOAuthScopes] } : {}),
      ...(nextOAuthExpiresAt !== undefined ? { oauthExpiresAt: nextOAuthExpiresAt } : {}),
      ...(nextNeedsReauth ? { oauthNeedsReauth: true } : {}),
      ...(nextCapabilities ? { capabilities: { ...nextCapabilities } } : {}),
      encryptedPassword: nextEncrypted,
      ...(nextEncryptedOauth ? { encryptedOauthAccessToken: nextEncryptedOauth } : {}),
      ...(nextEncryptedRefresh ? { encryptedOauthRefreshToken: nextEncryptedRefresh } : {}),
      enabled: Boolean(input.enabled),
      domainScope:
        input.domainScope === "personal"
          ? "personal"
          : prev?.domainScope === "personal" && input.domainScope === undefined
            ? "personal"
            : "work",
      lastSyncAt: prev?.lastSyncAt ?? null,
      lastError: null,
    };

    if (existingIdx >= 0) safeList[existingIdx] = record;
    else safeList.push(record);
    await writeStateJson(ctx.mailAccountsPath, safeList);
    return toPublicMailAccount(record, ctx.secretCodec);
  });
}

export async function updateMailOAuthTokensOp(
  ctx: StoreConnectorsContext,
  id: string,
  patch: {
    oauthAccessToken?: string | null;
    oauthRefreshToken?: string | null;
    oauthExpiresAt?: string | null;
    oauthScopes?: string[];
    oauthNeedsReauth?: boolean;
    capabilities?: MailAccountConfig["capabilities"];
    lastError?: string | null;
  }
): Promise<MailAccountConfig | null> {
  return ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<StoredMailAccount[]>(ctx.mailAccountsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "邮箱账号配置",
    });
    if (!Array.isArray(list)) return null;
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return null;
    const prev = list[idx];
    const next: StoredMailAccount = { ...prev };
    if (patch.oauthAccessToken !== undefined) {
      if (patch.oauthAccessToken && patch.oauthAccessToken.trim()) {
        next.encryptedOauthAccessToken = encryptSecret(ctx.secretCodec, patch.oauthAccessToken.trim());
      } else {
        delete next.encryptedOauthAccessToken;
      }
    }
    if (patch.oauthRefreshToken !== undefined) {
      if (patch.oauthRefreshToken && patch.oauthRefreshToken.trim()) {
        next.encryptedOauthRefreshToken = encryptSecret(ctx.secretCodec, patch.oauthRefreshToken.trim());
      } else {
        delete next.encryptedOauthRefreshToken;
      }
    }
    if (patch.oauthExpiresAt !== undefined) next.oauthExpiresAt = patch.oauthExpiresAt;
    if (patch.oauthScopes !== undefined) next.oauthScopes = [...patch.oauthScopes];
    if (patch.oauthNeedsReauth !== undefined) {
      if (patch.oauthNeedsReauth) next.oauthNeedsReauth = true;
      else delete next.oauthNeedsReauth;
    }
    if (patch.capabilities !== undefined) next.capabilities = patch.capabilities;
    if (patch.lastError !== undefined) next.lastError = patch.lastError;
    list[idx] = next;
    await writeStateJson(ctx.mailAccountsPath, list);
    return toPublicMailAccount(next, ctx.secretCodec);
  });
}

export async function updateMailAccountStatusOp(
  ctx: StoreConnectorsContext,
  id: string,
  patch: {
    lastSyncAt?: string | null;
    lastError?: string | null;
    enabled?: boolean;
    capabilities?: MailAccountConfig["capabilities"];
    oauthNeedsReauth?: boolean;
  }
): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<StoredMailAccount[]>(ctx.mailAccountsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "邮箱账号配置",
    });
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return;
    list[idx] = {
      ...list[idx],
      ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
      ...(patch.oauthNeedsReauth !== undefined ? { oauthNeedsReauth: patch.oauthNeedsReauth } : {}),
    };
    await writeStateJson(ctx.mailAccountsPath, list);
  });
}

export async function deleteMailAccountOp(ctx: StoreConnectorsContext, id: string): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<StoredMailAccount[]>(ctx.mailAccountsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "邮箱账号配置",
    });
    const next = (Array.isArray(list) ? list : []).filter((x) => x.id !== id);
    await writeStateJson(ctx.mailAccountsPath, next);
  });
}

interface RawIcsLocationMeta {
  hasLocation: boolean;
  unreadable: boolean;
}

const RAW_ICS_LOCATION_META = Symbol("veloom.rawIcsLocationMeta");

function attachRawIcsLocationMeta(feed: CalendarFeedConfig, meta: RawIcsLocationMeta): CalendarFeedConfig {
  Object.defineProperty(feed, RAW_ICS_LOCATION_META, {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return feed;
}

export function maskCalendarFeedForIpc(feed: CalendarFeedConfig): CalendarFeedConfig {
  if (feed.sourceKind !== "ics_url") return feed;
  const meta = (feed as { [RAW_ICS_LOCATION_META]?: RawIcsLocationMeta })[RAW_ICS_LOCATION_META];
  const hasLocation = meta ? meta.hasLocation : Boolean(feed.location);
  const unreadable = Boolean(meta?.unreadable);
  return {
    ...feed,
    location: hasLocation ? MASKED_SECRET : "",
    ...(unreadable ? { credentialsUnavailable: true } : {}),
  };
}

export async function listCalendarFeedsOp(
  ctx: StoreConnectorsContext,
  includeSecrets = true
): Promise<CalendarFeedConfig[]> {
  const raw = await readJsonOrQuarantine<CalendarFeedConfig[]>(ctx.calendarFeedsPath, {
    label: "日历订阅配置",
  });
  if (!Array.isArray(raw)) return [];
  let hasPlaintextIcsUrl = false;
  const decoded = raw.map((item): CalendarFeedConfig => {
    const domainScope: "work" | "personal" = item.domainScope === "personal" ? "personal" : "work";
    if (item.sourceKind !== "ics_url") {
      return { ...item, domainScope };
    }
    const rawLoc = typeof item.location === "string" ? item.location.trim() : "";
    if (rawLoc && !rawLoc.startsWith(ENCRYPTED_PREFIX)) {
      hasPlaintextIcsUrl = true;
    }
    const unreadable = isSecretUnreadable(ctx.secretCodec, rawLoc);
    const location = includeSecrets ? (rawLoc ? decryptSecret(ctx.secretCodec, rawLoc) : "") : "";
    const entry: CalendarFeedConfig = {
      ...item,
      location,
      domainScope,
      ...(unreadable ? { lastError: item.lastError || "私有日历订阅地址凭据不可用，请重新填写" } : {}),
    };
    return attachRawIcsLocationMeta(entry, {
      hasLocation: Boolean(rawLoc),
      unreadable,
    });
  });
  if (hasPlaintextIcsUrl && ctx.secretCodec?.isAvailable()) {
    const migrated = raw.map((item) => {
      if (item.sourceKind !== "ics_url") return item;
      const rawLoc = typeof item.location === "string" ? item.location.trim() : "";
      return rawLoc && !rawLoc.startsWith(ENCRYPTED_PREFIX)
        ? { ...item, location: encryptSecret(ctx.secretCodec, rawLoc) }
        : item;
    });
    await writeStateJson(ctx.calendarFeedsPath, migrated).catch(() => {});
  }
  return includeSecrets ? decoded : decoded.map(maskCalendarFeedForIpc);
}

export async function upsertCalendarFeedOp(
  ctx: StoreConnectorsContext,
  input: CalendarFeedUpsertInput
): Promise<CalendarFeedConfig> {
  return ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<CalendarFeedConfig[]>(ctx.calendarFeedsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "日历订阅配置",
    });
    const safeList = Array.isArray(list) ? list : [];
    const existingIdx = input.id ? safeList.findIndex((x) => x.id === input.id) : -1;
    const prev = existingIdx >= 0 ? safeList[existingIdx] : null;
    const prevDecryptedLoc =
      prev && prev.sourceKind === "ics_url"
        ? decryptSecret(ctx.secretCodec, prev.location)
        : (prev?.location ?? "");
    const rawInputLoc = input.location.trim();
    let storedLocation = rawInputLoc;
    let publicDecodedLocation = rawInputLoc;
    if (input.sourceKind === "ics_url") {
      if (rawInputLoc === MASKED_SECRET) {
        if (!prev || prev.sourceKind !== "ics_url" || !prev.location) {
          throw new Error("请填写有效的日历订阅地址");
        }
        storedLocation = prev.location;
        publicDecodedLocation = prevDecryptedLoc;
      } else if (rawInputLoc) {
        storedLocation = encryptSecret(ctx.secretCodec, rawInputLoc);
        publicDecodedLocation = rawInputLoc;
      }
    }
    const sameKindAndLocation =
      prev && prev.sourceKind === input.sourceKind && prevDecryptedLoc === publicDecodedLocation;
    const calendarIdentifier =
      input.calendarIdentifier !== undefined
        ? input.calendarIdentifier.trim() || undefined
        : sameKindAndLocation
          ? prev.calendarIdentifier
          : undefined;
    const sourceTitle =
      input.sourceTitle !== undefined
        ? input.sourceTitle.trim() || undefined
        : sameKindAndLocation
          ? prev.sourceTitle
          : undefined;
    const sourceIdentifier =
      input.sourceIdentifier !== undefined
        ? input.sourceIdentifier.trim() || undefined
        : sameKindAndLocation
          ? prev.sourceIdentifier
          : undefined;
    const allowsWrite =
      input.allowsWrite !== undefined
        ? Boolean(input.allowsWrite)
        : sameKindAndLocation
          ? prev.allowsWrite
          : undefined;
    const record: CalendarFeedConfig = {
      id: prev?.id ?? input.id ?? `cal-${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || "工作日程",
      sourceKind: input.sourceKind,
      location: storedLocation,
      ...(calendarIdentifier ? { calendarIdentifier } : {}),
      ...(sourceTitle ? { sourceTitle } : {}),
      ...(sourceIdentifier ? { sourceIdentifier } : {}),
      ...(allowsWrite !== undefined ? { allowsWrite } : {}),
      enabled: Boolean(input.enabled),
      domainScope:
        input.domainScope === "personal"
          ? "personal"
          : prev?.domainScope === "personal" && input.domainScope === undefined
            ? "personal"
            : "work",
      lastSyncAt: prev?.lastSyncAt ?? null,
      lastError: null,
    };
    if (existingIdx >= 0) safeList[existingIdx] = record;
    else safeList.push(record);
    await writeStateJson(ctx.calendarFeedsPath, safeList);
    const returned: CalendarFeedConfig = { ...record, location: publicDecodedLocation };
    if (record.sourceKind === "ics_url") {
      return attachRawIcsLocationMeta(returned, {
        hasLocation: Boolean(storedLocation),
        unreadable: isSecretUnreadable(ctx.secretCodec, storedLocation),
      });
    }
    return returned;
  });
}

export async function updateCalendarFeedStatusOp(
  ctx: StoreConnectorsContext,
  id: string,
  patch: {
    lastSyncAt?: string | null;
    lastError?: string | null;
    calendarIdentifier?: string;
    sourceTitle?: string;
    sourceIdentifier?: string;
    allowsWrite?: boolean;
  }
): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<CalendarFeedConfig[]>(ctx.calendarFeedsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "日历订阅配置",
    });
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return;
    list[idx] = {
      ...list[idx],
      ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.calendarIdentifier !== undefined ? { calendarIdentifier: patch.calendarIdentifier } : {}),
      ...(patch.sourceTitle !== undefined ? { sourceTitle: patch.sourceTitle } : {}),
      ...(patch.sourceIdentifier !== undefined ? { sourceIdentifier: patch.sourceIdentifier } : {}),
      ...(patch.allowsWrite !== undefined ? { allowsWrite: patch.allowsWrite } : {}),
    };
    await writeStateJson(ctx.calendarFeedsPath, list);
  });
}

export async function deleteCalendarFeedOp(ctx: StoreConnectorsContext, id: string): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJsonOrQuarantine<CalendarFeedConfig[]>(ctx.calendarFeedsPath, {
      quarantine: true,
      throwOnCorrupt: true,
      label: "日历订阅配置",
    });
    const next = (Array.isArray(list) ? list : []).filter((x) => x.id !== id);
    await writeStateJson(ctx.calendarFeedsPath, next);
  });
}
