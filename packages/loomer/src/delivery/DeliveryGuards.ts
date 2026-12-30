import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash } from "../ldce/Primitives.js";
import type { Namespace, Principal } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { mailAddress } from "./ActionAddress.js";
import {
  type DeliveryMaterial,
  type DeliverySqliteInput,
  ensureDeliverySqliteDriver,
} from "./DeliveryPrimitives.js";

const GUARD_PREFIX = "deliveryGuard:v1:";
const DIGEST_RE = /^[0-9a-f]{64}$/;

export type DeliveryGuardAction = Pick<DeliveryMaterial, "action" | "output" | "destination">;

export type DeliveryGuardStore = DeliverySqliteInput | { sql: DeliverySqliteInput };

export interface RecipientBoundaryPolicy {
  namespace?: Namespace;
  principal?: Principal;
  allowedDomains?: readonly string[];
  deniedDomains?: readonly string[];
  allowedRecipients?: readonly string[];
  deniedRecipients?: readonly string[];
  /** When true, rejects recipients outside `allowedDomains`/`allowedRecipients`. */
  strictAllowlist?: boolean;
  locale?: LocaleCode;
}

const GUARD_ERRORS: Record<
  LocaleCode,
  {
    invalidKeys: string;
    invalidGuardId: string;
    invalidGuardData: string;
    recipientDenied: string;
    recipientOutsideAllowlist: string;
  }
> = {
  en: {
    invalidKeys: "Execution record lacks valid idempotency keys",
    invalidGuardId: "Invalid delivery replay guard digest",
    invalidGuardData: "Invalid delivery replay guard payload or missing transaction",
    recipientDenied: "Recipient is denied by scope boundary policy",
    recipientOutsideAllowlist: "Recipient is outside the authorized scope allowlist",
  },
  "zh-CN": {
    invalidKeys: "执行记录缺少有效的防重依据",
    invalidGuardId: "执行防重标识无效",
    invalidGuardData: "执行防重数据无效",
    recipientDenied: "收件对象位于禁止外发边界内",
    recipientOutsideAllowlist: "收件对象超出允许的外发范围边界",
  },
};

function resolveGuardDriver(store: DeliveryGuardStore): SyncSqliteDriver {
  if ("sql" in store && store.sql) {
    return ensureDeliverySqliteDriver(store.sql);
  }
  return ensureDeliverySqliteDriver(store as DeliverySqliteInput);
}

/**
 * Domain-separated idempotency / replay-denial keys.
 * Retains both predicates: a revised body for the same action, or the same result
 * at the same destination under a newly identified request.
 */
export function deliveryKeys(
  action: string,
  copy: string,
  locale: LocaleCode = DEFAULT_LOCALE
): [string, string] {
  check(DIGEST_RE.test(action) && DIGEST_RE.test(copy), GUARD_ERRORS[locale].invalidKeys);
  return [hash("delivery-action-v1", action), hash("delivery-copy-v1", copy)];
}

export function guardedDelivery(
  store: DeliveryGuardStore,
  m: DeliveryGuardAction,
  locale: LocaleCode = DEFAULT_LOCALE
): boolean {
  const driver = resolveGuardDriver(store);
  const [action, copy] = deliveryKeys(m.action, hash(m.output, m.destination), locale);
  return !!driver
    .prepare("SELECT 1 FROM meta WHERE id IN (?,?) LIMIT 1")
    .get(GUARD_PREFIX + action, GUARD_PREFIX + copy);
}

/** Snapshot carries denial keys only. No receipt, authorization, or source data. */
export function deliveryGuards(store: DeliveryGuardStore, locale: LocaleCode = DEFAULT_LOCALE): string[] {
  const driver = resolveGuardDriver(store);
  const guards = new Set<string>();
  for (const row of driver
    .prepare("SELECT id FROM meta WHERE id GLOB 'deliveryGuard:v1:*'")
    .iterate<{ id: unknown }>()) {
    const key = String(row.id).slice(GUARD_PREFIX.length);
    check(DIGEST_RE.test(key), GUARD_ERRORS[locale].invalidGuardId);
    guards.add(key);
  }
  return [...guards].sort();
}

export function restoreDeliveryGuards(
  store: DeliveryGuardStore,
  guards: readonly string[],
  locale: LocaleCode = DEFAULT_LOCALE
): void {
  const driver = resolveGuardDriver(store);
  check(
    driver.isTransaction && guards.every((k) => typeof k === "string" && DIGEST_RE.test(k)),
    GUARD_ERRORS[locale].invalidGuardData
  );
  if (!guards.length) return;
  const insert = driver.prepare("INSERT OR IGNORE INTO meta VALUES(?,'1')");
  for (const k of guards) insert.run(GUARD_PREFIX + k);
}

function extractRecipientDomain(recipient: string): string {
  const trimmed = recipient.trim();
  const at = trimmed.lastIndexOf("@");
  if (at >= 0) return trimmed.slice(at + 1).toLowerCase();
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function domainMatches(candidateDomain: string, ruleDomain: string): boolean {
  const cleanRule = ruleDomain
    .trim()
    .toLowerCase()
    .replace(/^\*?[@.]/, "");
  if (!cleanRule || !candidateDomain) return false;
  return candidateDomain === cleanRule || candidateDomain.endsWith("." + cleanRule);
}

/**
 * Enforce recipient and domain scope boundaries before authorizing or executing an outbound action.
 */
export function assertRecipientWithinBoundary(recipient: string, policy: RecipientBoundaryPolicy): void {
  const msgs = GUARD_ERRORS[policy.locale ?? DEFAULT_LOCALE];
  const canonical = mailAddress(recipient.trim());
  const lower = canonical.toLowerCase();
  const domain = extractRecipientDomain(canonical);

  if (policy.deniedRecipients?.some((r) => mailAddress(r.trim()).toLowerCase() === lower)) {
    throw new Error(msgs.recipientDenied);
  }
  if (policy.deniedDomains?.some((d) => domainMatches(domain, d))) {
    throw new Error(msgs.recipientDenied);
  }

  const hasAllowlist = Boolean(policy.allowedRecipients?.length) || Boolean(policy.allowedDomains?.length);
  if (policy.strictAllowlist || hasAllowlist) {
    const allowedByExact = Boolean(
      policy.allowedRecipients?.some((r) => mailAddress(r.trim()).toLowerCase() === lower)
    );
    const allowedByDomain = Boolean(policy.allowedDomains?.some((d) => domainMatches(domain, d)));
    check(allowedByExact || allowedByDomain, msgs.recipientOutsideAllowlist);
  }
}
