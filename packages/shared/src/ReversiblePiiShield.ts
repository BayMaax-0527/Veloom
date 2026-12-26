import { findRedactions } from "./LoomRedaction.js";

const KIND_TOKEN_PREFIX: Record<ReturnType<typeof findRedactions>[number]["kind"], string> = {
  邮箱: "EMAIL",
  手机号: "PHONE",
  座机: "TEL",
  身份证: "ID",
  银行卡: "CARD",
  个人薪酬: "PAY",
};

const PLACEHOLDER_RE = /\{\{(?:EMAIL|PHONE|TEL|ID|CARD|PAY)_\d+\}\}/g;
const MAX_PARTIAL_TAIL_CHARS = 24;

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
 * with deterministic placeholders (`{{PHONE_1}}`, `{{ID_1}}`, etc.) before egress
 * and restores them seamlessly in replies (including split streaming chunks).
 */
export function createReversiblePiiShield(): ReversiblePiiShield {
  const valueToToken = new Map<string, string>();
  const tokenToValue = new Map<string, string>();
  const counters: Record<string, number> = {};
  let totalMasked = 0;

  const getOrCreateToken = (
    kind: ReturnType<typeof findRedactions>[number]["kind"],
    rawValue: string
  ): string => {
    const key = `${kind}:${rawValue}`;
    const existing = valueToToken.get(key);
    if (existing) return existing;
    const prefix = KIND_TOKEN_PREFIX[kind] ?? "PII";
    const nextNum = (counters[prefix] ?? 0) + 1;
    counters[prefix] = nextNum;
    const token = `{{${prefix}_${nextNum}}}`;
    valueToToken.set(key, token);
    tokenToValue.set(token, rawValue);
    return token;
  };

  const mask = (text: string): { text: string; replacedCount: number } => {
    if (!text) return { text, replacedCount: 0 };
    const locations = findRedactions(text);
    if (locations.length === 0) return { text, replacedCount: 0 };
    const parts: string[] = [];
    let cursor = 0;
    for (const loc of locations) {
      const original = text.slice(loc.start, loc.end);
      const token = getOrCreateToken(loc.kind, original);
      parts.push(text.slice(cursor, loc.start), token);
      cursor = loc.end;
    }
    parts.push(text.slice(cursor));
    totalMasked += locations.length;
    return { text: parts.join(""), replacedCount: locations.length };
  };

  const unmask = (text: string): string => {
    if (!text || tokenToValue.size === 0 || !text.includes("{{")) return text;
    return text.replace(PLACEHOLDER_RE, (match) => tokenToValue.get(match) ?? match);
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
        const openIdx = combined.lastIndexOf("{{");
        const singleOpenIdx = combined.endsWith("{") && !combined.endsWith("{{") ? combined.length - 1 : -1;
        let holdFrom = -1;
        if (openIdx >= 0 && combined.length - openIdx <= MAX_PARTIAL_TAIL_CHARS) {
          const closeIdx = combined.indexOf("}}", openIdx + 2);
          if (closeIdx === -1) holdFrom = openIdx;
        } else if (singleOpenIdx >= 0) {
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
