import { t as translate, type VeloomLocale } from "@veloom/shared/I18n.js";
import type { PermissionRequestPayload } from "@veloom/shared/Types";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./ComputerUseAuthCard.module.css";

export const PERMISSION_SWITCH_COOLDOWN_MS = 450;

const MAX_ELICITATION_PATTERN_LEN = 256;
const MAX_REGEX_GROUP_DEPTH = 16;
const MAX_REGEX_QUANTIFIER_BOUND = 100;
const MAX_REGEX_TOTAL_QUANTIFIERS = 16;

type CharSet = [number, number, number, number, boolean];

const csEmpty = (): CharSet => [0, 0, 0, 0, false];
const csAll = (): CharSet => [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff, true];

function csAddCode(cs: CharSet, code: number): void {
  if (code < 0 || code >= 128) {
    cs[4] = true;
    return;
  }
  const w = code >>> 5;
  cs[w] = ((cs[w] as number) | (1 << (code & 31))) >>> 0;
}

function csAddRange(cs: CharSet, a: number, b: number): void {
  const lo = Math.max(0, Math.min(a, b));
  const hi = Math.max(a, b);
  for (let c = lo; c <= Math.min(hi, 127); c += 1) csAddCode(cs, c);
  if (hi >= 128) cs[4] = true;
}

const csSingle = (code: number): CharSet => {
  const cs = csEmpty();
  csAddCode(cs, code);
  return cs;
};

const csUnion = (a: CharSet, b: CharSet): CharSet => [
  (a[0] | b[0]) >>> 0,
  (a[1] | b[1]) >>> 0,
  (a[2] | b[2]) >>> 0,
  (a[3] | b[3]) >>> 0,
  a[4] || b[4],
];

const csNegate = (cs: CharSet): CharSet => [~cs[0] >>> 0, ~cs[1] >>> 0, ~cs[2] >>> 0, ~cs[3] >>> 0, true];

const csIntersects = (a: CharSet, b: CharSet): boolean =>
  ((a[0] & b[0]) | (a[1] & b[1]) | (a[2] & b[2]) | (a[3] & b[3])) !== 0 || (a[4] && b[4]);

const CS_DIGIT: CharSet = (() => {
  const cs = csEmpty();
  csAddRange(cs, 48, 57);
  return cs;
})();
const CS_WORD: CharSet = (() => {
  const cs = csEmpty();
  csAddRange(cs, 48, 57);
  csAddRange(cs, 65, 90);
  csAddRange(cs, 97, 122);
  csAddCode(cs, 95);
  return cs;
})();
const CS_SPACE: CharSet = (() => {
  const cs = csEmpty();
  for (const c of [9, 10, 11, 12, 13, 32]) csAddCode(cs, c);
  cs[4] = true;
  return cs;
})();
const CS_DOT: CharSet = [
  (0xffffffff & ~((1 << 10) | (1 << 13))) >>> 0,
  0xffffffff,
  0xffffffff,
  0xffffffff,
  true,
];

interface RegexAstStats {
  nullable: boolean;
  isAnchor: boolean;
  hasRepeat: boolean;
  hasVariableRepeat: boolean;
  hasAmbiguousBranches: boolean;
  firstChars: CharSet;
  endVariableRepeat: boolean;
  endRepeatChars: CharSet;
}

const makeAtomStats = (
  firstChars: CharSet,
  opts?: { nullable?: boolean; isAnchor?: boolean }
): RegexAstStats => ({
  nullable: Boolean(opts?.nullable),
  isAnchor: Boolean(opts?.isAnchor),
  hasRepeat: false,
  hasVariableRepeat: false,
  hasAmbiguousBranches: false,
  firstChars,
  endVariableRepeat: false,
  endRepeatChars: csEmpty(),
});

/**
 * Recursive-descent AST static analyzer guarding against catastrophic ReDoS
 * in untrusted MCP JSON Schema `pattern` regexes.
 */
export function isSafeElicitationRegex(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_ELICITATION_PATTERN_LEN) return false;
  let pos = 0;
  let totalQuantifiers = 0;
  let unsafe = false;

  const fail = (): RegexAstStats => {
    unsafe = true;
    return {
      nullable: true,
      isAnchor: false,
      hasRepeat: true,
      hasVariableRepeat: true,
      hasAmbiguousBranches: true,
      firstChars: csAll(),
      endVariableRepeat: true,
      endRepeatChars: csAll(),
    };
  };

  function readEscape(): { charSet: CharSet; singleCode: number | null } | null {
    if (pos >= pattern.length) return null;
    const ch = pattern[pos++]!;
    if (ch === "d") return { charSet: CS_DIGIT, singleCode: null };
    if (ch === "D") return { charSet: csNegate(CS_DIGIT), singleCode: null };
    if (ch === "w") return { charSet: CS_WORD, singleCode: null };
    if (ch === "W") return { charSet: csNegate(CS_WORD), singleCode: null };
    if (ch === "s") return { charSet: CS_SPACE, singleCode: null };
    if (ch === "S") return { charSet: csNegate(CS_SPACE), singleCode: null };
    if (ch === "p" || ch === "P") {
      if (pattern[pos] !== "{") return null;
      const end = pattern.indexOf("}", pos + 1);
      if (end < 0) return null;
      pos = end + 1;
      return { charSet: csAll(), singleCode: null };
    }
    const ctrlMap: Record<string, number> = { n: 10, r: 13, t: 9, v: 11, f: 12, "0": 0 };
    if (ch in ctrlMap) return { charSet: csSingle(ctrlMap[ch]!), singleCode: ctrlMap[ch]! };
    if (ch === "x" || ch === "u") {
      if (ch === "u" && pattern[pos] === "{") {
        const end = pattern.indexOf("}", pos + 1);
        const hex = end > pos ? pattern.slice(pos + 1, end) : "";
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
        pos = end + 1;
        const code = Number.parseInt(hex, 16);
        return { charSet: csSingle(code), singleCode: code };
      }
      const len = ch === "x" ? 2 : 4;
      const hex = pattern.slice(pos, pos + len);
      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      pos += len;
      const code = Number.parseInt(hex, 16);
      return { charSet: csSingle(code), singleCode: code };
    }
    if (ch === "c") {
      if (pos >= pattern.length) return null;
      const code = pattern.charCodeAt(pos++) % 32;
      return { charSet: csSingle(code), singleCode: code };
    }
    const code = ch.charCodeAt(0);
    return { charSet: csSingle(code), singleCode: code };
  }

  function parseCharClass(): CharSet | null {
    pos += 1;
    const negated = pattern[pos] === "^";
    if (negated) pos += 1;
    let cs = csEmpty();
    let prevSingle: number | null = null;
    let sawItem = false;
    while (pos < pattern.length) {
      const ch = pattern[pos]!;
      if (ch === "]" && sawItem) {
        pos += 1;
        return negated ? csNegate(cs) : cs;
      }
      sawItem = true;
      if (ch === "-" && prevSingle !== null && pos + 1 < pattern.length && pattern[pos + 1] !== "]") {
        pos += 1;
        let endCode: number | null = null;
        if (pattern[pos] === "\\") {
          pos += 1;
          const esc = readEscape();
          if (!esc || esc.singleCode === null) return null;
          endCode = esc.singleCode;
        } else {
          endCode = pattern.charCodeAt(pos++);
        }
        if (endCode < prevSingle) return null;
        csAddRange(cs, prevSingle, endCode);
        prevSingle = null;
        continue;
      }
      if (ch === "\\") {
        pos += 1;
        const esc = readEscape();
        if (!esc) return null;
        cs = csUnion(cs, esc.charSet);
        prevSingle = esc.singleCode;
      } else {
        const code = pattern.charCodeAt(pos++);
        csAddCode(cs, code);
        prevSingle = code;
      }
    }
    return null;
  }

  function readQuantifier(): { min: number; max: number } | null {
    if (pos >= pattern.length) return null;
    const ch = pattern[pos]!;
    let min: number;
    let max: number;
    if (ch === "*") {
      pos += 1;
      min = 0;
      max = Number.POSITIVE_INFINITY;
    } else if (ch === "+") {
      pos += 1;
      min = 1;
      max = Number.POSITIVE_INFINITY;
    } else if (ch === "?") {
      pos += 1;
      min = 0;
      max = 1;
    } else if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
      if (!m) return null;
      pos += m[0].length;
      min = Number.parseInt(m[1]!, 10);
      max = m[2] === undefined ? min : m[2] === "" ? Number.POSITIVE_INFINITY : Number.parseInt(m[2], 10);
      if (
        min > MAX_REGEX_QUANTIFIER_BOUND ||
        (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND) ||
        max < min
      ) {
        unsafe = true;
        return null;
      }
    } else {
      return null;
    }
    if (pattern[pos] === "?") pos += 1;
    if (pattern[pos] === "*" || pattern[pos] === "+" || pattern[pos] === "?" || pattern[pos] === "{") {
      unsafe = true;
      return null;
    }
    return { min, max };
  }

  function parseAtom(depth: number): RegexAstStats {
    if (unsafe || pos >= pattern.length) return fail();
    const ch = pattern[pos]!;
    if (ch === "^" || ch === "$") {
      pos += 1;
      return makeAtomStats(csEmpty(), { nullable: true, isAnchor: true });
    }
    if (ch === ".") {
      pos += 1;
      return makeAtomStats(CS_DOT);
    }
    if (ch === "[") {
      const cs = parseCharClass();
      return cs ? makeAtomStats(cs) : fail();
    }
    if (ch === "(") {
      if (depth >= MAX_REGEX_GROUP_DEPTH) return fail();
      pos += 1;
      if (pattern[pos] === "?") {
        pos += 1;
        if (pattern[pos] === ":") {
          pos += 1;
        } else if (pattern[pos] === "<" && pattern[pos + 1] !== "=" && pattern[pos + 1] !== "!") {
          const closeAngle = pattern.indexOf(">", pos + 1);
          if (closeAngle < 0) return fail();
          pos = closeAngle + 1;
        } else {
          return fail();
        }
      }
      const inner = parseAlternation(depth + 1);
      if (unsafe || pattern[pos] !== ")") return fail();
      pos += 1;
      return inner;
    }
    if (ch === "\\") {
      pos += 1;
      if (pos >= pattern.length) return fail();
      const escCh = pattern[pos]!;
      if ((escCh >= "1" && escCh <= "9") || escCh === "k") return fail();
      if (escCh === "b" || escCh === "B") {
        pos += 1;
        return makeAtomStats(csEmpty(), { nullable: true, isAnchor: true });
      }
      const esc = readEscape();
      return esc ? makeAtomStats(esc.charSet) : fail();
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === ")") return fail();
    pos += 1;
    return makeAtomStats(csSingle(ch.charCodeAt(0)));
  }

  function parseTerm(depth: number): RegexAstStats {
    const atom = parseAtom(depth);
    if (unsafe) return atom;
    const q = readQuantifier();
    if (unsafe) return fail();
    if (!q) return atom;
    totalQuantifiers += 1;
    if (totalQuantifiers > MAX_REGEX_TOTAL_QUANTIFIERS || atom.isAnchor) return fail();
    const isRepeat = q.max > 1;
    const isVariable = q.min !== q.max;
    if (
      isRepeat &&
      (atom.hasRepeat || atom.hasVariableRepeat || atom.nullable || atom.hasAmbiguousBranches)
    ) {
      return fail();
    }
    return {
      nullable: q.min === 0 || atom.nullable,
      isAnchor: false,
      hasRepeat: atom.hasRepeat || isRepeat,
      hasVariableRepeat: atom.hasVariableRepeat || isVariable,
      hasAmbiguousBranches: atom.hasAmbiguousBranches,
      firstChars: atom.firstChars,
      endVariableRepeat: (isRepeat && isVariable) || (q.max === 1 && atom.endVariableRepeat),
      endRepeatChars: isRepeat && isVariable ? atom.firstChars : atom.endRepeatChars,
    };
  }

  function parseSequence(depth: number): RegexAstStats {
    let nullable = true;
    let hasRepeat = false;
    let hasVariableRepeat = false;
    let hasAmbiguousBranches = false;
    let firstChars = csEmpty();
    let trailingVar: CharSet | null = null;
    while (pos < pattern.length && pattern[pos] !== "|" && pattern[pos] !== ")") {
      const term = parseTerm(depth);
      if (unsafe) return term;
      if (
        trailingVar &&
        term.hasRepeat &&
        term.hasVariableRepeat &&
        csIntersects(trailingVar, term.firstChars)
      ) {
        return fail();
      }
      if (nullable) firstChars = csUnion(firstChars, term.firstChars);
      nullable = nullable && term.nullable;
      hasRepeat = hasRepeat || term.hasRepeat;
      hasVariableRepeat = hasVariableRepeat || term.hasVariableRepeat;
      hasAmbiguousBranches = hasAmbiguousBranches || term.hasAmbiguousBranches;
      if (term.endVariableRepeat) {
        trailingVar =
          term.nullable && trailingVar ? csUnion(trailingVar, term.endRepeatChars) : term.endRepeatChars;
      } else if (!term.nullable) {
        trailingVar = null;
      }
    }
    return {
      nullable,
      isAnchor: false,
      hasRepeat,
      hasVariableRepeat,
      hasAmbiguousBranches,
      firstChars,
      endVariableRepeat: trailingVar !== null,
      endRepeatChars: trailingVar ?? csEmpty(),
    };
  }

  function parseAlternation(depth: number): RegexAstStats {
    const branches: RegexAstStats[] = [parseSequence(depth)];
    while (!unsafe && pos < pattern.length && pattern[pos] === "|") {
      pos += 1;
      branches.push(parseSequence(depth));
    }
    if (unsafe) return fail();
    if (branches.length === 1) return branches[0]!;
    let nullable = false;
    let hasRepeat = false;
    let hasVariableRepeat = false;
    let hasAmbiguousBranches = false;
    let firstChars = csEmpty();
    let endVariableRepeat = false;
    let endRepeatChars = csEmpty();
    for (let i = 0; i < branches.length; i += 1) {
      const br = branches[i]!;
      if (br.nullable) {
        nullable = true;
        hasAmbiguousBranches = true;
      }
      hasRepeat = hasRepeat || br.hasRepeat;
      hasVariableRepeat = hasVariableRepeat || br.hasVariableRepeat;
      hasAmbiguousBranches = hasAmbiguousBranches || br.hasAmbiguousBranches;
      for (let j = 0; j < i; j += 1) {
        if (csIntersects(branches[j]!.firstChars, br.firstChars)) hasAmbiguousBranches = true;
      }
      firstChars = csUnion(firstChars, br.firstChars);
      if (br.endVariableRepeat) {
        endVariableRepeat = true;
        endRepeatChars = csUnion(endRepeatChars, br.endRepeatChars);
      }
    }
    return {
      nullable,
      isAnchor: false,
      hasRepeat,
      hasVariableRepeat,
      hasAmbiguousBranches,
      firstChars,
      endVariableRepeat,
      endRepeatChars,
    };
  }

  parseAlternation(0);
  if (unsafe || pos !== pattern.length) return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const UNSAFE_TRUST_SINGLELINE_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE_TRUST_MULTILINE_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface SanitizedTrustText {
  text: string;
  strippedCount: number;
}

/**
 * Strips Unicode Bidi override/isolate characters (Trojan Source) and C0/C1 control
 * characters from untrusted approval, elicitation, and action-card text.
 */
export function sanitizeTrustDisplayText(
  raw: string | null | undefined,
  options?: { multiline?: boolean }
): SanitizedTrustText {
  const multiline = Boolean(options?.multiline);
  const normalized = String(raw ?? "").replace(/\r\n?/g, multiline ? "\n" : " ");
  const pattern = multiline ? UNSAFE_TRUST_MULTILINE_RE : UNSAFE_TRUST_SINGLELINE_RE;
  let strippedCount = 0;
  const text = normalized.replace(pattern, () => {
    strippedCount += 1;
    return "";
  });
  return { text, strippedCount };
}

export interface ApprovalPayloadSummary {
  text: string;
  lineCount: number;
  charCount: number;
  strippedCount: number;
}

export function summarizeApprovalPayload(raw: string | null | undefined): ApprovalPayloadSummary {
  const sanitized = sanitizeTrustDisplayText(raw, { multiline: true });
  const lines = sanitized.text.split("\n");
  while (lines.length > 0 && !lines[lines.length - 1]?.trim()) {
    lines.pop();
  }
  const text = lines.join("\n");
  return {
    text,
    lineCount: text ? lines.length : 0,
    charCount: text.length,
    strippedCount: sanitized.strippedCount,
  };
}

/**
 * CUA approval routing MUST rely exclusively on the host-authenticated `req.cua` marker,
 * never on untrusted title prefixes that an MCP or ACP tool can forge.
 */
export function isComputerUsePermissionRequest(req: PermissionRequestPayload): boolean {
  return Boolean(req.cua);
}

export function extractCuaTargetAppName(title: string, cua?: PermissionRequestPayload["cua"]): string | null {
  if (cua?.targetApp?.trim()) {
    const cleaned = sanitizeTrustDisplayText(cua.targetApp.trim()).text.trim();
    return cleaned || null;
  }
  const safeTitle = sanitizeTrustDisplayText(title).text;
  const cjk = /「([^」]+)」/.exec(safeTitle);
  if (cjk?.[1]?.trim()) return cjk[1].trim();
  const quoted = /"([^"]+)"/.exec(safeTitle);
  return quoted?.[1]?.trim() || null;
}

export function formatCuaPermissionOptionLabel(
  opt: PermissionRequestPayload["options"][number],
  locale?: VeloomLocale
): string {
  if (opt.kind === "allow_once") return translate("permission.allowOnce", undefined, locale);
  if (opt.kind === "allow_always") return translate("permission.allowAlways", undefined, locale);
  if (opt.kind === "reject_always") return translate("permission.rejectAlways", undefined, locale);
  if (opt.kind === "reject_once") return translate("permission.reject", undefined, locale);
  return sanitizeTrustDisplayText(opt.name?.trim()).text || translate("common.confirm", undefined, locale);
}

export function usePermissionActionGuard(requestId: string, cooldownMs = 0) {
  const [submitting, setSubmitting] = useState(false);
  const [inCooldown, setInCooldown] = useState(cooldownMs > 0);
  const submittingIdRef = useRef<string | null>(null);
  const prevRequestIdRef = useRef<string>(requestId);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const switched = prevRequestIdRef.current !== requestId;
    prevRequestIdRef.current = requestId;
    if (switched) {
      submittingIdRef.current = null;
      setSubmitting(false);
    }
    const effectiveCooldown = cooldownMs > 0 ? cooldownMs : switched ? PERMISSION_SWITCH_COOLDOWN_MS : 0;
    if (effectiveCooldown <= 0) {
      setInCooldown(false);
      return;
    }
    setInCooldown(true);
    const timer = window.setTimeout(() => {
      if (mountedRef.current) setInCooldown(false);
    }, effectiveCooldown);
    return () => window.clearTimeout(timer);
  }, [requestId, cooldownMs]);

  const buttonsDisabled = submitting || inCooldown;

  async function runGuarded(action: () => Promise<void> | void) {
    if (buttonsDisabled || submittingIdRef.current === requestId) return;
    submittingIdRef.current = requestId;
    setSubmitting(true);
    try {
      await action();
    } finally {
      if (mountedRef.current && prevRequestIdRef.current === requestId) {
        submittingIdRef.current = null;
        setSubmitting(false);
      }
    }
  }

  return { submitting, inCooldown, buttonsDisabled, runGuarded };
}

export interface ComputerUseAuthCardProps {
  request: PermissionRequestPayload;
  queueCount?: number;
  cooldownMs?: number;
  onDecision: (optionId: string | null) => Promise<void> | void;
}

export function ComputerUseAuthCard({
  request,
  queueCount = 1,
  cooldownMs = 0,
  onDecision,
}: ComputerUseAuthCardProps) {
  const { locale, t } = useT();
  const { inCooldown, buttonsDisabled, runGuarded } = usePermissionActionGuard(request.requestId, cooldownMs);

  const isHighRisk = Boolean(request.cua?.highRisk);
  const safeTitle = sanitizeTrustDisplayText(request.title);
  const targetApp = extractCuaTargetAppName(safeTitle.text, request.cua);
  const summaryInfo = summarizeApprovalPayload(request.summary);
  const totalStripped = safeTitle.strippedCount + summaryInfo.strippedCount;
  const bodySummary = summaryInfo.text || t("permission.cuaDefaultSummary");
  const subMeta = isHighRisk
    ? t("permission.cuaHighRiskSub", { app: targetApp || t("permission.desktopSensitive") })
    : t("permission.cuaSub", { app: targetApp || t("permission.desktopApp") });
  const footerHint = inCooldown
    ? t("permission.cooldownHint")
    : isHighRisk
      ? t("permission.cuaHighRiskFoot")
      : t("permission.cuaFoot");

  return (
    <section
      className={`${styles.card} ${isHighRisk ? styles.cardHighRisk : ""}`}
      data-cua-auth-card="chat"
      data-permission-request-id={request.requestId}
      data-permission-cooldown={inCooldown ? "true" : undefined}
      aria-label={safeTitle.text}
    >
      <div className={styles.head}>
        <span className={`${styles.badge} ${isHighRisk ? styles.badgeHighRisk : ""}`}>
          {isHighRisk ? <ShieldAlert size={16} /> : <ShieldCheck size={16} />}
        </span>
        <div className={styles.headMain}>
          <div className={styles.titleRow}>
            <span>{safeTitle.text}</span>
            <span className={`${styles.pillTag} ${isHighRisk ? styles.pillTagWarn : ""}`}>
              {isHighRisk ? t("permission.cuaHighRiskPill") : t("permission.cuaPill")}
            </span>
            {queueCount > 1 && (
              <span className={styles.pillTag}>{t("permission.queueTag", { count: queueCount })}</span>
            )}
            {totalStripped > 0 && (
              <span className={`${styles.pillTag} ${styles.pillTagWarn}`} data-bidi-sanitized="true">
                {t("permission.bidiSanitizedNotice", { count: totalStripped })}
              </span>
            )}
          </div>
          <div className={styles.subMeta}>{subMeta}</div>
        </div>
      </div>
      <div className={styles.summary} style={{ maxHeight: 240, overflowY: "auto", overflowWrap: "anywhere" }}>
        {(summaryInfo.lineCount > 1 || summaryInfo.charCount > 120) && (
          <div
            className={styles.hint}
            style={{ marginBottom: "var(--vl-space-1)", fontFamily: "var(--mono)" }}
          >
            {t("permission.payloadMeta", {
              lines: summaryInfo.lineCount,
              chars: summaryInfo.charCount,
            })}
          </div>
        )}
        <div>{bodySummary}</div>
      </div>
      <div className={styles.foot}>
        <span className={styles.hint}>{footerHint}</span>
        <div className={styles.actions}>
          {request.options.map((opt) => {
            const isReject = opt.kind === "reject_once" || opt.kind === "reject_always";
            const cls =
              opt.kind === "allow_once"
                ? styles.btnPrimary
                : opt.kind === "allow_always"
                  ? styles.btnSoft
                  : styles.btnDanger;
            return (
              <button
                key={opt.optionId}
                type="button"
                className={cls}
                disabled={buttonsDisabled}
                onClick={() => void runGuarded(() => onDecision(isReject ? null : opt.optionId))}
              >
                {formatCuaPermissionOptionLabel(opt, locale)}
              </button>
            );
          })}
          {!request.options.some((o) => o.kind === "reject_once" || o.kind === "reject_always") && (
            <button
              type="button"
              className={styles.btnDanger}
              disabled={buttonsDisabled}
              onClick={() => void runGuarded(() => onDecision(null))}
            >
              {t("permission.reject")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export interface ChatPermissionCardProps {
  request: PermissionRequestPayload;
  queueCount?: number;
  cooldownMs?: number;
  onDecision: (optionId: string | null) => Promise<void> | void;
}

export function ChatPermissionCard({
  request,
  queueCount = 1,
  cooldownMs = 0,
  onDecision,
}: ChatPermissionCardProps) {
  const { t } = useT();
  const { inCooldown, buttonsDisabled, runGuarded } = usePermissionActionGuard(request.requestId, cooldownMs);
  const safeTitle = sanitizeTrustDisplayText(request.title);
  const summaryInfo = summarizeApprovalPayload(request.summary);
  let totalStripped = safeTitle.strippedCount + summaryInfo.strippedCount;
  const sanitizedOptions = request.options.map((opt) => {
    const cleanName = sanitizeTrustDisplayText(opt.name);
    totalStripped += cleanName.strippedCount;
    return { ...opt, name: cleanName.text };
  });

  const rejectOpts = sanitizedOptions.filter((o) => o.kind.startsWith("reject"));
  const hasRejectOnce = rejectOpts.some((o) => o.kind === "reject_once");
  const allowOpts = sanitizedOptions.filter((o) => !o.kind.startsWith("reject"));
  const primaryAllow = allowOpts.find((o) => o.kind === "allow_once") ?? allowOpts[0] ?? null;
  const secondaryAllows = allowOpts.filter((o) => o !== primaryAllow);

  return (
    <div
      className="perm-card"
      data-chat-permission-card="true"
      data-permission-request-id={request.requestId}
      data-permission-cooldown={inCooldown ? "true" : undefined}
    >
      <div className="perm-title">
        <ShieldAlert size={15} />
        <span>{t("permission.chatTitle", { title: safeTitle.text })}</span>
        {queueCount > 1 && (
          <span className="elicit-queue-badge">{t("permission.queueTag", { count: queueCount })}</span>
        )}
        {totalStripped > 0 && (
          <span className={`${styles.pillTag} ${styles.pillTagWarn}`} data-bidi-sanitized="true">
            {t("permission.bidiSanitizedNotice", { count: totalStripped })}
          </span>
        )}
      </div>
      {summaryInfo.text && (
        <div className="perm-summary">
          {(summaryInfo.lineCount > 1 || summaryInfo.charCount > 120) && (
            <div
              className={styles.hint}
              style={{ marginBottom: "var(--vl-space-1)", fontFamily: "var(--mono)" }}
            >
              {t("permission.payloadMeta", {
                lines: summaryInfo.lineCount,
                chars: summaryInfo.charCount,
              })}
            </div>
          )}
          <pre
            className="perm-summary-detail"
            style={{
              margin: 0,
              fontFamily: "var(--mono)",
              fontSize: "var(--vl-text-xs)",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: 240,
              overflowY: "auto",
            }}
          >
            {summaryInfo.text}
          </pre>
        </div>
      )}
      {inCooldown && <div className={styles.hint}>{t("permission.cooldownHint")}</div>}
      <div className="perm-actions">
        {rejectOpts.map((opt) => (
          <button
            type="button"
            key={opt.optionId}
            disabled={buttonsDisabled}
            className="vl-modal-text-btn is-danger"
            onClick={() => void runGuarded(() => onDecision(opt.optionId))}
          >
            {opt.name}
          </button>
        ))}
        {!hasRejectOnce && (
          <button
            type="button"
            disabled={buttonsDisabled}
            className="vl-modal-text-btn is-danger"
            onClick={() => void runGuarded(() => onDecision(null))}
          >
            {t("permission.cancelThis")}
          </button>
        )}
        {secondaryAllows.map((opt) => (
          <button
            type="button"
            key={opt.optionId}
            disabled={buttonsDisabled}
            className="vl-modal-pill-btn"
            onClick={() => void runGuarded(() => onDecision(opt.optionId))}
          >
            {opt.name}
          </button>
        ))}
        {primaryAllow && (
          <button
            type="button"
            key={primaryAllow.optionId}
            disabled={buttonsDisabled}
            className="vl-modal-pill-btn is-primary"
            onClick={() => void runGuarded(() => onDecision(primaryAllow.optionId))}
          >
            {primaryAllow.name}
          </button>
        )}
      </div>
    </div>
  );
}
