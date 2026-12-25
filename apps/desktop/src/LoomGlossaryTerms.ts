const FORBIDDEN_TERM_CHARS = "@/\\:.,;!?\"'`<>[]{}()|+#$%^&*=";

function isSafeProperNounTerm(raw: string | undefined): string | null {
  const t = (raw ?? "").trim();
  if (t.length < 2 || t.length > 16) return null;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i] ?? "";
    const code = t.charCodeAt(i);
    if ((ch >= "0" && ch <= "9") || code <= 32 || FORBIDDEN_TERM_CHARS.includes(ch)) {
      return null;
    }
  }
  return t;
}

export function extractLiteGlossaryTerms(candidates: readonly (string | undefined)[], limit = 36): string[] {
  const terms = new Set<string>();
  for (const raw of candidates) {
    if (terms.size >= limit) break;
    const ok = isSafeProperNounTerm(raw);
    if (ok) terms.add(ok);
  }
  return [...terms];
}
