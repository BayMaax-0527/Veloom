/**
 * Shared text sanitization & ReDoS-safe regex validation helpers for untrusted
 * approval prompts, MCP arguments, elicitations, and action cards.
 */

// Strips Unicode bidirectional overrides/isolates/marks (Trojan Source / visual spoofing)
// and dangerous C0/C1/DEL control characters while preserving printable text, \n, and \t.
const UNSAFE_APPROVAL_DISPLAY_CHARS_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const MAX_REPETITION_BOUND = 100;

export function sanitizeApprovalText(raw: string): string {
  if (!raw) return "";
  return raw.replace(/\r\n?/g, "\n").replace(UNSAFE_APPROVAL_DISPLAY_CHARS_RE, "");
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > 20) return "[truncated]";
  if (typeof value === "string") return sanitizeApprovalText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[sanitizeApprovalText(k)] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function sanitizeJsonForApprovalDisplay(value: unknown): string {
  try {
    const sanitized = sanitizeJsonValue(value, 0);
    return sanitizeApprovalText(JSON.stringify(sanitized, null, 2) ?? "");
  } catch {
    return sanitizeApprovalText(String(value));
  }
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasUnboundedQuantifier: boolean;
}

function parseBracedQuantifier(
  pattern: string,
  startIdx: number
): { endIdx: number; min: number; max: number | null; isRepeating: boolean } | null {
  if (pattern[startIdx] !== "{") return null;
  let i = startIdx + 1;
  let minStr = "";
  while (i < pattern.length && pattern[i]! >= "0" && pattern[i]! <= "9") {
    minStr += pattern[i];
    i += 1;
  }
  if (!minStr) return null;
  if (pattern[i] === "}") {
    const min = Number.parseInt(minStr, 10);
    return { endIdx: i, min, max: min, isRepeating: min > 1 };
  }
  if (pattern[i] !== ",") return null;
  i += 1;
  let maxStr = "";
  while (i < pattern.length && pattern[i]! >= "0" && pattern[i]! <= "9") {
    maxStr += pattern[i];
    i += 1;
  }
  if (pattern[i] !== "}") return null;
  const min = Number.parseInt(minStr, 10);
  const max = maxStr ? Number.parseInt(maxStr, 10) : null;
  const isRepeating = max === null ? true : max > 1 || (min === 0 && max >= 1);
  return { endIdx: i, min, max, isRepeating };
}

/**
 * Structural O(N) safety validator for untrusted JSON Schema `pattern` regexes.
 * Rejects nested quantifiers at any group depth (`((a+))+$`, `(a{1,50})+$`),
 * quantified alternations (`(a|a)+$`), lookarounds, backreferences, excessive
 * repetition bounds, and consecutive unbounded wildcards/repetitions.
 */
export function isSafeLinearRegexPattern(pattern: string, maxLen = 256): boolean {
  if (!pattern || pattern.length > maxLen) return false;
  if (UNSAFE_APPROVAL_DISPLAY_CHARS_RE.test(pattern)) return false;

  const stack: GroupFrame[] = [
    { hasQuantifier: false, hasAlternation: false, hasUnboundedQuantifier: false },
  ];
  let inCharClass = false;
  let lastAtomWasGroup: GroupFrame | null = null;
  let prevAtomUnbounded = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) return false;
      // Reject numeric backreferences (\1..\9) and named backreferences (\k<...>) outside char classes
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        return false;
      }
      i += 1;
      lastAtomWasGroup = null;
      if (!inCharClass) prevAtomUnbounded = false;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastAtomWasGroup = null;
        prevAtomUnbounded = false;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastAtomWasGroup = null;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const marker = pattern[i + 2];
        // Reject lookaheads (?= / ?!) and lookbehinds (?<= / ?<!)
        if (marker === "=" || marker === "!") return false;
        if (marker === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) return false;
      }
      stack.push({ hasQuantifier: false, hasAlternation: false, hasUnboundedQuantifier: false });
      lastAtomWasGroup = null;
      prevAtomUnbounded = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return false;
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      if (closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true;
      lastAtomWasGroup = closed;
      prevAtomUnbounded = closed.hasUnboundedQuantifier;
      continue;
    }

    if (ch === "|") {
      stack[stack.length - 1]!.hasAlternation = true;
      lastAtomWasGroup = null;
      prevAtomUnbounded = false;
      continue;
    }

    const isSimpleQuant = ch === "+" || ch === "*" || ch === "?";
    const braced = ch === "{" ? parseBracedQuantifier(pattern, i) : null;
    if (isSimpleQuant || braced) {
      let isRepeating = ch === "+" || ch === "*";
      let isUnbounded = ch === "+" || ch === "*";
      if (braced) {
        if (braced.min > MAX_REPETITION_BOUND || (braced.max !== null && braced.max > MAX_REPETITION_BOUND)) {
          return false;
        }
        if (braced.max !== null && braced.max < braced.min) return false;
        isRepeating = braced.isRepeating;
        isUnbounded = braced.max === null || braced.max > 1;
        i = braced.endIdx;
      }
      // Consume optional lazy/possessive modifier
      if (pattern[i + 1] === "?") {
        i += 1;
      }

      if (lastAtomWasGroup) {
        // Reject nested quantifiers at ANY group depth or quantified alternations (e.g. ((a+))+ / (a{1,50})+ / (a|a)+)
        if (isRepeating && (lastAtomWasGroup.hasQuantifier || lastAtomWasGroup.hasAlternation)) {
          return false;
        }
        if (isUnbounded && lastAtomWasGroup.hasUnboundedQuantifier) {
          return false;
        }
      }

      // Reject consecutive unbounded quantifiers like `.*.*` or `\w+\w+`
      if (isUnbounded && prevAtomUnbounded) {
        return false;
      }

      const current = stack[stack.length - 1]!;
      if (isRepeating || ch === "?") current.hasQuantifier = true;
      if (isUnbounded) current.hasUnboundedQuantifier = true;
      prevAtomUnbounded = isUnbounded;
      lastAtomWasGroup = null;
      continue;
    }

    lastAtomWasGroup = null;
    if (ch !== "^" && ch !== "$") {
      // Plain literal/dot atom resets consecutive-unbounded only if it is not immediately followed by a quantifier
      const next = pattern[i + 1];
      const nextIsQuant = next === "+" || next === "*" || next === "{";
      if (!nextIsQuant) prevAtomUnbounded = false;
    }
  }

  if (inCharClass || stack.length !== 1) return false;

  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}
