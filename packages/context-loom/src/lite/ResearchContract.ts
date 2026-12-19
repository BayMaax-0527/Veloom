import { z } from "zod";

const note = z.string().trim().min(1).max(320);
const instant = z.iso.datetime({ offset: true });

// This is the *entire* outbound payload. Neither URLs nor free-form trailing search operators are accepted.
export const publicTarget = z.strictObject({
  host: z
    .string()
    .max(100)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.)+[a-z]{2,16}$/)
    .refine(
      (s) => !/(?:^|\.)(?:local|localhost|internal|lan|corp|home|test|invalid)$|\d{5}|[a-z0-9]{25}/i.test(s)
    ),
  terms: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[\p{Letter}0-9 ]+$/u)
    .refine((s) => !/\d{5}/.test(s.replaceAll(" ", "")) && !/[a-z0-9]{21}/i.test(s)),
});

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

// Malformed optional plans never stall processing of their underlying event.
export const researchFields = {
  research: investigation.nullish().catch(undefined),
  researchReview: reviewResult.nullish().catch(undefined),
};

export const publicEvidence = z.object({
  url: z.url({ protocol: /^https$/ }).max(1024),
  readAt: instant,
  published: z.string().max(80).nullable(),
  quote: note,
  scope: note,
  relation: z.enum(["supports", "contradicts", "context"]),
  question: note,
  eventQuote: note,
});
export type Evidence = z.infer<typeof publicEvidence>;
export type ResearchRequest = z.infer<typeof investigation>;
export type ResearchTarget = z.infer<typeof publicTarget>;

export function evidenceForModel(o: { metadata_json?: string }) {
  if (!o.metadata_json?.includes('"publicEvidence"')) return;
  const parsed = z.array(publicEvidence).max(6).safeParse(JSON.parse(o.metadata_json).publicEvidence);
  return parsed.success && parsed.data.length ? parsed.data : undefined;
}
