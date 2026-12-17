import type { CoreDocument } from "@veloom/shared/LoomCoreTypes.js";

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

export function extractSafeGlossaryTerms(
  documents: readonly CoreDocument[],
  library: readonly {
    domain: string;
    status?: string;
    localReadingOnly?: boolean;
    group?: string;
    title?: string;
    risk?: string;
  }[] = [],
  limit = 36
): string[] {
  const terms = new Set<string>();
  const tryAdd = (candidate: string | undefined) => {
    if (terms.size >= limit) return;
    const ok = isSafeProperNounTerm(candidate);
    if (ok) terms.add(ok);
  };
  for (const doc of documents) {
    if (doc.status !== "current" || doc.risk || doc.domain !== "work") continue;
    tryAdd(doc.group);
    tryAdd(doc.topic);
  }
  for (const lib of library) {
    if (
      lib.risk ||
      lib.domain !== "work" ||
      lib.localReadingOnly ||
      (lib.status !== undefined && lib.status !== "current")
    ) {
      continue;
    }
    tryAdd(lib.group);
    tryAdd(lib.title);
  }
  return [...terms];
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
