import { findGlobalPiiRedactions, type GlobalPiiKind, type GlobalPiiRuleset } from "@loomer/core/privacy";

const KIND_TOKEN_PREFIX: Partial<Record<GlobalPiiKind, string>> = {
  api_secret: "SECRET",
  email: "EMAIL",
  phone: "PHONE",
  landline: "TEL",
  national_id: "ID",
  ssn: "SSN",
  payment_card: "CARD",
  linked_pay: "PAY",
};

const SHIELD_RULESET: Partial<GlobalPiiRuleset> = {
  enableApiSecrets: true,
  enableEmails: true,
  enableInternationalPhones: true,
  enablePaymentCards: true,
  allowUnlabeledPaymentCards: false,
  enableIpv4: false,
  regionalPacks: ["en-US", "zh-CN"],
};

const MAX_PARTIAL_TAIL_CHARS = 40;

function generateShieldNonce(): string {
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ReversiblePiiShield {
  mask: (text: string) => { text: string; replacedCount: number };
  unmask: (text: string) => string;
  createStreamUnmasker: () => {
    push: (chunk: string) => string;
    flush: () => string;
  };
  getStats: () => { totalMasked: number; distinctValues: number };
}

/**
 * Optional reversible PII shield reusing `LoomRedaction.findRedactions`.
 * Replaces detected phone numbers, IDs, bank cards, emails, and linked salaries
 * with per-instance random-nonce placeholders (`[[VPII_<8hex>_PHONE_1]]`, etc.)
 * before egress and restores them seamlessly in replies (including split streaming chunks).
 */
export function createReversiblePiiShield(): ReversiblePiiShield {
  const nonce = generateShieldNonce();
  const tokenOpenPrefix = `[[VPII_${nonce}_`;
  const placeholderRe = new RegExp(
    `\\[\\[VPII_${nonce}_(?:SECRET|EMAIL|PHONE|TEL|ID|SSN|CARD|PAY|PII)_\\d+\\]\\]`,
    "g"
  );
  const valueToToken = new Map<string, string>();
  const tokenToValue = new Map<string, string>();
  const counters: Record<string, number> = {};
  let totalMasked = 0;

  const getOrCreateToken = (kind: GlobalPiiKind, rawValue: string, sourceText: string): string => {
    const key = `${kind}:${rawValue}`;
    const existing = valueToToken.get(key);
    if (existing) return existing;
    const prefix = KIND_TOKEN_PREFIX[kind] ?? "PII";
    let nextNum = (counters[prefix] ?? 0) + 1;
    let token = `${tokenOpenPrefix}${prefix}_${nextNum}]]`;
    while (tokenToValue.has(token) || sourceText.includes(token)) {
      nextNum += 1;
      token = `${tokenOpenPrefix}${prefix}_${nextNum}]]`;
    }
    counters[prefix] = nextNum;
    valueToToken.set(key, token);
    tokenToValue.set(token, rawValue);
    return token;
  };

  const mask = (text: string): { text: string; replacedCount: number } => {
    if (!text) return { text, replacedCount: 0 };
    const locations = findGlobalPiiRedactions(text, SHIELD_RULESET).filter(
      (loc) => KIND_TOKEN_PREFIX[loc.kind] !== undefined
    );
    if (locations.length === 0) return { text, replacedCount: 0 };
    const parts: string[] = [];
    let cursor = 0;
    for (const loc of locations) {
      const original = text.slice(loc.start, loc.end);
      const token = getOrCreateToken(loc.kind, original, text);
      parts.push(text.slice(cursor, loc.start), token);
      cursor = loc.end;
    }
    parts.push(text.slice(cursor));
    totalMasked += locations.length;
    return { text: parts.join(""), replacedCount: locations.length };
  };

  const unmask = (text: string): string => {
    if (!text || tokenToValue.size === 0 || !text.includes(tokenOpenPrefix)) return text;
    return text.replace(placeholderRe, (match) => tokenToValue.get(match) ?? match);
  };

  const createStreamUnmasker = () => {
    let pending = "";
    return {
      push(chunk: string): string {
        if (!chunk) return "";
        if (tokenToValue.size === 0) {
          const out = pending + chunk;
          pending = "";
          return out;
        }
        const combined = pending + chunk;
        const openIdx = combined.lastIndexOf("[[");
        const singleOpenIdx = combined.endsWith("[") && !combined.endsWith("[[") ? combined.length - 1 : -1;
        let holdFrom = -1;
        if (openIdx >= 0 && combined.length - openIdx <= MAX_PARTIAL_TAIL_CHARS) {
          const closeIdx = combined.indexOf("]]", openIdx + 2);
          if (closeIdx === -1) holdFrom = openIdx;
        }
        if (holdFrom < 0 && singleOpenIdx >= 0) {
          holdFrom = singleOpenIdx;
        }
        if (holdFrom >= 0) {
          pending = combined.slice(holdFrom);
          return unmask(combined.slice(0, holdFrom));
        }
        pending = "";
        return unmask(combined);
      },
      flush(): string {
        if (!pending) return "";
        const out = unmask(pending);
        pending = "";
        return out;
      },
    };
  };

  return {
    mask,
    unmask,
    createStreamUnmasker,
    getStats: () => ({ totalMasked, distinctValues: tokenToValue.size }),
  };
}
