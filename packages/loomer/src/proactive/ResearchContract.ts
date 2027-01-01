import { z } from "zod";

const note = z.string().trim().min(1).max(320);
const evidenceScopeNote = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((s) => !/[\r\n]/.test(s), "scope must be single-line");
const instant = z.iso.datetime({ offset: true });

export const INTERNAL_SUBDOMAIN_PREFIXES: ReadonlySet<string> = new Set([
  "oa",
  "intra",
  "intranet",
  "internal",
  "corp",
  "vpn",
  "jira",
  "confluence",
  "gitlab",
  "erp",
  "hr",
]);

/**
 * Checks every non-TLD label of a hostname against internal-only subdomain prefixes.
 * Excludes the final TLD label (e.g. `.hr` ccTLD) so public domains like `example.hr` remain valid.
 */
export function hasInternalSubdomainLabel(hostname: string): boolean {
  const labels = hostname.trim().toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (INTERNAL_SUBDOMAIN_PREFIXES.has(labels[i]!)) return true;
  }
  return false;
}

export const publicHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(100)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.)+[a-z]{2,16}$/)
  .refine(
    (s) =>
      !/(?:^|\.)(?:local|localhost|internal|lan|corp|home|intranet|test|invalid|example)$/i.test(s) &&
      !/\d{5}|[a-z0-9]{25}/i.test(s)
  );

export const publicTerms = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[\p{Letter}0-9]+(?:(?: +|-)[\p{Letter}0-9]+)*$/u)
  .refine((s) => !/\d{5}/.test(s.replace(/[ -]/g, "")) && !/[a-z0-9]{21}/i.test(s));

/**
 * The entire outbound search payload. Neither URLs nor free-form trailing search operators are accepted.
 * Accepts legacy `{ host, terms }`, multi-domain `{ hosts?: string[], terms }` (up to 3 root domains),
 * or omitted hosts for public emergencies, holidays, or CVEs whose official publisher domain is unknown upfront.
 */
export const publicTarget = z
  .strictObject({
    host: publicHost.optional(),
    hosts: z.array(publicHost).max(3).optional(),
    terms: publicTerms,
  })
  .refine((t) => !(t.host && t.hosts?.length), {
    message: "Provide either host or hosts (up to 3 domains), not both",
  });

export function targetHosts(target: z.infer<typeof publicTarget>): string[] {
  if (target.host) return [target.host.toLowerCase()];
  if (!target.hosts?.length) return [];
  return [...new Set(target.hosts.map((h) => h.toLowerCase()))].slice(0, 3);
}

export function isAllowedPublicResearchHostname(hostname: string, hosts: readonly string[]): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!publicHost.safeParse(clean).success) return false;
  if (hasInternalSubdomainLabel(clean)) return false;
  if (hosts.length === 0) return true;
  return hosts.some((allowed) => clean === allowed || clean.endsWith(`.${allowed}`));
}

export const investigation = z.strictObject({
  originalId: z.string().regex(/^O[1-9]\d{0,2}$/),
  quote: z.string().trim().min(2).max(320),
  question: note,
  impact: note,
  stop: note,
  target: publicTarget,
  until: instant,
});

export const reviewResult = z.object({
  status: z.enum(["resolved", "unresolved", "ended"]),
  checkAt: instant.nullish(),
});

/** Malformed optional research plans never stall processing of their underlying event. */
export const researchFields = {
  research: investigation.nullish().catch(undefined),
  researchReview: reviewResult.nullish().catch(undefined),
};

const HAN_COUNT_RE = /\p{Script=Han}/gu;
const CONTROL_OR_XML_DELIM_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f<>]/g;

function sanitizeEvidenceQuote(raw: string): string {
  return raw.replace(CONTROL_OR_XML_DELIM_RE, "").trim();
}

const publicEvidenceQuote = z
  .string()
  .transform(sanitizeEvidenceQuote)
  .refine((s) => {
    if (s.length > 320) return false;
    const hanCount = (s.match(HAN_COUNT_RE) ?? []).length;
    return hanCount >= 4 || [...s].length >= 6;
  }, "publicEvidence.quote must be at least 6 chars (or 4 CJK chars) and at most 320 chars");

export const publicEvidence = z.object({
  url: z.url({ protocol: /^https$/ }).max(1024),
  readAt: instant,
  published: z.string().max(80).nullable(),
  quote: publicEvidenceQuote,
  scope: evidenceScopeNote,
  relation: z.enum(["supports", "contradicts", "context"]),
  question: note,
  eventQuote: note,
});

export type Evidence = z.infer<typeof publicEvidence>;
export type ResearchRequest = z.infer<typeof investigation>;
export type ResearchTarget = z.infer<typeof publicTarget>;

export function evidenceForModel(o: { metadata_json?: string }): Evidence[] | undefined {
  if (!o.metadata_json?.includes('"publicEvidence"')) return undefined;
  try {
    const parsed = z.array(publicEvidence).max(6).safeParse(JSON.parse(o.metadata_json).publicEvidence);
    return parsed.success && parsed.data.length ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Validate a relative path proposed for temporary single-use read access.
 */
export function safeTemporaryPath(target: string): boolean {
  return !/[\\:*?"<>|\x00-\x1f]/.test(target) && target.split("/").every((s) => s && !s.startsWith("."));
}

/**
 * Validate a fuzzy supplement lookup keyword so path traversal / control chars are rejected.
 */
export function safeSupplementKeyword(kw: string): boolean {
  const clean = kw.trim();
  return (
    clean.length >= 2 &&
    !/[/\\:*?"<>|\x00-\x1f]/.test(clean) &&
    !clean.startsWith(".") &&
    !clean.includes("..")
  );
}
