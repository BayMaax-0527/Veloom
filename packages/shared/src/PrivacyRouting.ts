import { findGlobalPiiRedactions, type GlobalPiiKind, type GlobalPiiRuleset } from "@loomer/core/privacy";
import type { AppPreferences, ProviderId } from "./CoreTypes.js";

/**
 * High-confidence PII kinds that trigger privacy routing and protection automatically.
 * Intentionally excludes routine `email` and `ipv4` to avoid false-positive model switches
 * during ordinary engineering or office chats; once shielded, `ReversiblePiiShield` still
 * masks emails on egress.
 */
export const STRONG_PRIVACY_PII_KINDS: ReadonlySet<GlobalPiiKind> = new Set<GlobalPiiKind>([
  "national_id",
  "payment_card",
  "ssn",
  "phone",
  "api_secret",
  "linked_pay",
]);

const PRIVACY_DETECTION_RULESET: Partial<GlobalPiiRuleset> = {
  enableApiSecrets: true,
  enableEmails: false,
  enableInternationalPhones: true,
  enablePaymentCards: true,
  allowUnlabeledPaymentCards: false,
  enableIpv4: false,
  regionalPacks: ["en-US", "zh-CN"],
};

export type PrivacyTriggerReason =
  "local_only_source" | "protected_path" | "strong_pii" | "explicit_marked" | "prior_privacy_turn";

export interface PrivacySignalInput {
  texts?: readonly string[];
  hasLocalOnlyMaterial?: boolean;
  matchedProtectedPaths?: readonly string[];
  explicitMarked?: boolean;
  priorTurnPrivacyMarked?: boolean;
}

export interface PrivacyEvaluation {
  isPrivate: boolean;
  reasons: PrivacyTriggerReason[];
  strongPiiKinds: GlobalPiiKind[];
  matchedProtectedPaths: string[];
}

export interface EffectivePrivacyModel {
  privacyModeEnabled: boolean;
  providerId: ProviderId | null;
  modelId: string | null;
  thoughtLevel: string | null;
  inherited: boolean;
}

export type PrivacyModelPreferences = Pick<
  AppPreferences,
  | "privacyModeEnabled"
  | "privacyProviderId"
  | "privacyModelId"
  | "privacyThoughtLevel"
  | "loomPrivacyProviderId"
  | "loomPrivacyModelId"
  | "loomPrivacyThoughtLevel"
  | "egressPiiShield"
>;

/**
 * Single source of truth for local-loopback model endpoint detection.
 * Loopback / `.local` endpoints stay on the local machine and bypass cloud PII masking.
 */
export function isLocalOnlyModelEndpoint(baseUrl?: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || host === "[::1]") {
      return true;
    }
    return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      host
    );
  } catch {
    return false;
  }
}

/**
 * Privacy mode defaults to ON to protect users who rely on cloud models.
 * Users running fully on local or enterprise-private controlled models can switch it OFF
 * to route all turns through their regular model without masking or local_only blocks.
 */
export function isPrivacyModeEnabled(
  prefs?: Pick<AppPreferences, "privacyModeEnabled" | "egressPiiShield"> | null
): boolean {
  if (typeof prefs?.privacyModeEnabled === "boolean") return prefs.privacyModeEnabled;
  return true;
}

/**
 * Resolves the effective privacy model for either regular chat ("chat") or Loomi ("loomi").
 * When privacy mode is OFF, returns null route so all traffic uses regular models.
 */
export function resolveEffectivePrivacyModel(
  prefs: PrivacyModelPreferences | null | undefined,
  scope: "chat" | "loomi"
): EffectivePrivacyModel {
  const privacyModeEnabled = isPrivacyModeEnabled(prefs);
  if (!privacyModeEnabled) {
    return {
      privacyModeEnabled: false,
      providerId: null,
      modelId: null,
      thoughtLevel: null,
      inherited: false,
    };
  }
  const globalProvider = prefs?.privacyProviderId ?? null;
  const globalModel = prefs?.privacyModelId ?? null;
  const globalThought = prefs?.privacyThoughtLevel ?? null;
  if (scope === "chat") {
    return {
      privacyModeEnabled: true,
      providerId: globalProvider,
      modelId: globalProvider ? globalModel : null,
      thoughtLevel: globalProvider ? globalThought : null,
      inherited: false,
    };
  }
  const loomProvider = prefs?.loomPrivacyProviderId ?? null;
  if (loomProvider) {
    return {
      privacyModeEnabled: true,
      providerId: loomProvider,
      modelId: prefs?.loomPrivacyModelId ?? null,
      thoughtLevel: prefs?.loomPrivacyThoughtLevel ?? null,
      inherited: false,
    };
  }
  return {
    privacyModeEnabled: true,
    providerId: globalProvider,
    modelId: globalProvider ? globalModel : null,
    thoughtLevel: globalProvider ? globalThought : null,
    inherited: true,
  };
}

/**
 * Deterministic, local-only 3-layer privacy signal classifier (0 network calls, 0 CJK regexes):
 *   Layer 1: Explicit source labels (`local_only` sources/quotes, protected file path rules)
 *   Layer 2: High-confidence structured PII / secrets via `@loomer/core/privacy`
 *   Layer 3: User explicit turn/session privacy toggle (and session stickiness)
 */
export function evaluatePrivacySignals(input: PrivacySignalInput): PrivacyEvaluation {
  const reasons: PrivacyTriggerReason[] = [];
  const piiKinds = new Set<GlobalPiiKind>();
  const matchedProtectedPaths = [
    ...new Set((input.matchedProtectedPaths ?? []).map((p) => p.trim()).filter(Boolean)),
  ];

  if (input.hasLocalOnlyMaterial) {
    reasons.push("local_only_source");
  }
  if (matchedProtectedPaths.length > 0) {
    reasons.push("protected_path");
  }

  for (const raw of input.texts ?? []) {
    if (!raw || raw.length < 4) continue;
    const locations = findGlobalPiiRedactions(raw, PRIVACY_DETECTION_RULESET);
    for (const loc of locations) {
      if (STRONG_PRIVACY_PII_KINDS.has(loc.kind)) {
        piiKinds.add(loc.kind);
      }
    }
  }
  if (piiKinds.size > 0) {
    reasons.push("strong_pii");
  }

  if (input.explicitMarked) {
    reasons.push("explicit_marked");
  }
  if (input.priorTurnPrivacyMarked) {
    reasons.push("prior_privacy_turn");
  }

  return {
    isPrivate: reasons.length > 0,
    reasons,
    strongPiiKinds: [...piiKinds],
    matchedProtectedPaths,
  };
}
