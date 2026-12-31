const SINGLE_EMAIL_RE = /^[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i;

export function normalizeEntityKey(raw: string | undefined | null): string {
  return (raw ?? "").trim().toLowerCase();
}

export function isValidSingleEmail(raw: string | undefined | null): boolean {
  const clean = normalizeEntityKey(raw);
  return clean.length >= 5 && clean.length <= 254 && SINGLE_EMAIL_RE.test(clean);
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at + 1).toLowerCase() : "";
}

export function splitRecipients(scopeText: string | undefined | null): string[] {
  if (!scopeText) return [];
  const out: string[] = [];
  for (const part of scopeText.split(/[,;]/)) {
    const clean = normalizeEntityKey(part);
    if (clean) out.push(clean);
  }
  return out;
}

export class DisjointSet {
  private readonly parent = new Map<string, string>();

  ensure(x: string): string {
    let node = x;
    let cur = this.parent.get(node);
    if (cur === undefined) {
      this.parent.set(node, node);
      return node;
    }
    while (true) {
      const next = this.parent.get(cur);
      if (next === undefined || next === cur) break;
      this.parent.set(node, next);
      node = cur;
      cur = next;
    }
    return cur;
  }

  union(a: string, b: string): void {
    if (!a || !b || a === b) {
      if (a) this.ensure(a);
      return;
    }
    const ra = this.ensure(a);
    const rb = this.ensure(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }

  groups(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const k of this.parent.keys()) {
      const root = this.ensure(k);
      let bucket = out.get(root);
      if (!bucket) {
        bucket = new Set();
        out.set(root, bucket);
      }
      bucket.add(k);
    }
    return out;
  }
}

function isAsciiWordOrIdChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || ch === "_" || ch === "-" || ch === "@";
}

function hasAsciiIdChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) return true;
  }
  return false;
}

export function findUncoveredEntitySpan(
  haystackLower: string,
  needleLower: string,
  coveredSpans: ReadonlyArray<readonly [number, number]>
): [number, number] | null {
  if (needleLower.length < 2) return null;
  const needsAsciiBoundary = hasAsciiIdChars(needleLower);
  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx < 0) return null;
    const end = idx + needleLower.length;
    const overlapsCovered = coveredSpans.some(([s, e]) => idx < e && end > s);
    if (!overlapsCovered) {
      if (!needsAsciiBoundary) return [idx, end];
      const before = idx > 0 ? haystackLower[idx - 1] : undefined;
      const after = end < haystackLower.length ? haystackLower[end] : undefined;
      const beforeIsDotInId = before === "." && idx >= 2 && isAsciiWordOrIdChar(haystackLower[idx - 2]);
      const afterIsDotInId =
        after === "." && end + 1 < haystackLower.length && isAsciiWordOrIdChar(haystackLower[end + 1]);
      if (
        !isAsciiWordOrIdChar(before) &&
        !beforeIsDotInId &&
        !isAsciiWordOrIdChar(after) &&
        !afterIsDotInId
      ) {
        return [idx, end];
      }
    }
    pos = idx + 1;
  }
  return null;
}
