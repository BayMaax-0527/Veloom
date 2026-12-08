import { randomUUID } from "node:crypto";
import type {
  CalendarFeedConfig,
  CalendarFeedUpsertInput,
  MailAccountConfig,
  MailAccountUpsertInput,
} from "../../shared/src/OfficeConnectorTypes.js";
import { writeStateJson } from "../../shared/src/StateFiles.js";
import { hasSameMailCredentialBinding, normalizeMailConnection } from "../../shared/src/OfficeConnectorTypes.js";
import {
  decryptSecret,
  encryptSecret,
  readJson,
  type SecretCodec,
} from "./StoreHelpers.js";

interface StoredMailAccount extends Omit<MailAccountConfig, "password" | "hasPassword"> {
  encryptedPassword?: string;
}

export interface StoreConnectorsContext {
  mailAccountsPath: string;
  calendarFeedsPath: string;
  secretCodec?: SecretCodec;
  serialize: <T>(op: () => Promise<T>) => Promise<T>;
}

function toPublicMailAccount(item: StoredMailAccount): MailAccountConfig {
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
    hasPassword: Boolean(item.encryptedPassword),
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
  const raw = await readJson<StoredMailAccount[]>(ctx.mailAccountsPath);
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const pub = toPublicMailAccount(item);
    if (!includeSecrets) return pub;
    return {
      ...pub,
      password: item.encryptedPassword ? decryptSecret(ctx.secretCodec, item.encryptedPassword) : "",
    };
  });
}

export async function upsertMailAccountOp(
  ctx: StoreConnectorsContext,
  input: MailAccountUpsertInput
): Promise<MailAccountConfig> {
  return ctx.serialize(async () => {
    const list = await readJson<StoredMailAccount[]>(ctx.mailAccountsPath);
    const safeList = Array.isArray(list) ? list : [];
    const existingIdx = input.id ? safeList.findIndex((x) => x.id === input.id) : -1;
    const prev = existingIdx >= 0 ? safeList[existingIdx] : null;
    const nextEncrypted =
      input.password && input.password.trim()
        ? encryptSecret(ctx.secretCodec, input.password.trim())
        : prev && hasSameMailCredentialBinding(prev, input) ? prev.encryptedPassword : undefined;

    const record: StoredMailAccount = {
      id: prev?.id ?? input.id ?? `mail-${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || input.email.trim(),
      preset: input.preset,
      ...normalizeMailConnection(input),
      encryptedPassword: nextEncrypted,
      enabled: Boolean(input.enabled),
      domainScope: input.domainScope === "personal" ? "personal" : prev?.domainScope === "personal" && input.domainScope === undefined ? "personal" : "work",
      lastSyncAt: prev?.lastSyncAt ?? null,
      lastError: null,
    };

    if (existingIdx >= 0) safeList[existingIdx] = record;
    else safeList.push(record);
    await writeStateJson(ctx.mailAccountsPath, safeList);
    return toPublicMailAccount(record);
  });
}

export async function updateMailAccountStatusOp(
  ctx: StoreConnectorsContext,
  id: string,
  patch: { lastSyncAt?: string | null; lastError?: string | null; enabled?: boolean }
): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJson<StoredMailAccount[]>(ctx.mailAccountsPath);
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return;
    list[idx] = {
      ...list[idx],
      ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    };
    await writeStateJson(ctx.mailAccountsPath, list);
  });
}

export async function deleteMailAccountOp(ctx: StoreConnectorsContext, id: string): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJson<StoredMailAccount[]>(ctx.mailAccountsPath);
    const next = (Array.isArray(list) ? list : []).filter((x) => x.id !== id);
    await writeStateJson(ctx.mailAccountsPath, next);
  });
}

export async function listCalendarFeedsOp(ctx: StoreConnectorsContext): Promise<CalendarFeedConfig[]> {
  const raw = await readJson<CalendarFeedConfig[]>(ctx.calendarFeedsPath);
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => ({
    ...item,
    domainScope: item.domainScope === "personal" ? "personal" : "work",
  }));
}

export async function upsertCalendarFeedOp(
  ctx: StoreConnectorsContext,
  input: CalendarFeedUpsertInput
): Promise<CalendarFeedConfig> {
  return ctx.serialize(async () => {
    const list = await readJson<CalendarFeedConfig[]>(ctx.calendarFeedsPath);
    const safeList = Array.isArray(list) ? list : [];
    const existingIdx = input.id ? safeList.findIndex((x) => x.id === input.id) : -1;
    const prev = existingIdx >= 0 ? safeList[existingIdx] : null;
    const record: CalendarFeedConfig = {
      id: prev?.id ?? input.id ?? `cal-${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || "工作日程",
      sourceKind: input.sourceKind,
      location: input.location.trim(),
      enabled: Boolean(input.enabled),
      domainScope: input.domainScope === "personal" ? "personal" : prev?.domainScope === "personal" && input.domainScope === undefined ? "personal" : "work",
      lastSyncAt: prev?.lastSyncAt ?? null,
      lastError: null,
    };
    if (existingIdx >= 0) safeList[existingIdx] = record;
    else safeList.push(record);
    await writeStateJson(ctx.calendarFeedsPath, safeList);
    return record;
  });
}

export async function updateCalendarFeedStatusOp(
  ctx: StoreConnectorsContext,
  id: string,
  patch: { lastSyncAt?: string | null; lastError?: string | null }
): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJson<CalendarFeedConfig[]>(ctx.calendarFeedsPath);
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return;
    list[idx] = {
      ...list[idx],
      ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    };
    await writeStateJson(ctx.calendarFeedsPath, list);
  });
}

export async function deleteCalendarFeedOp(ctx: StoreConnectorsContext, id: string): Promise<void> {
  await ctx.serialize(async () => {
    const list = await readJson<CalendarFeedConfig[]>(ctx.calendarFeedsPath);
    const next = (Array.isArray(list) ? list : []).filter((x) => x.id !== id);
    await writeStateJson(ctx.calendarFeedsPath, next);
  });
}
