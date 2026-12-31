import { z } from "zod";
import { nameSchema, stateValue, type SurfaceState } from "./SurfaceCatalog.js";

const id = z.string().min(1).max(512);
const owner = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("chat"), sessionId: id, messageId: id, blockId: id }),
  z.strictObject({ kind: z.literal("loomi"), turnId: id, domain: z.enum(["work", "personal"]) }),
]);
export type SurfaceOwner = z.infer<typeof owner>;
export const surfaceRequest = z.strictObject({
  owner,
  slot: z.number().int().min(0).max(1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  save: z
    .strictObject({
      revision: z.number().int().nonnegative(),
      changes: z
        .record(nameSchema, stateValue)
        .refine(
          (value) =>
            Object.keys(value).length <= 64 && new TextEncoder().encode(JSON.stringify(value)).length <= 32768
        ),
    })
    .optional(),
});
export const surfacePromotion = surfaceRequest.omit({ save: true }).extend({
  title: z.string().trim().min(1).max(500),
  domain: z.enum(["work", "personal"]),
});
const emailAddress = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Invalid email address");

export const surfaceSendMail = surfaceRequest.omit({ save: true }).extend({
  accountId: z.string().trim().max(256).optional(),
  to: emailAddress,
  cc: z.array(emailAddress).max(10).optional(),
  subject: z.string().trim().min(1).max(500),
  body: z.string().trim().min(1).max(32000),
  inReplyTo: z.string().trim().max(512).optional(),
});
export const surfaceCreateCalendarEvent = surfaceRequest
  .omit({ save: true })
  .extend({
    calendarId: z.string().trim().max(256).optional(),
    title: z.string().trim().min(1).max(500),
    startIso: z.string().trim().min(10).max(64),
    endIso: z.string().trim().min(10).max(64),
    location: z.string().trim().max(500).optional(),
    notes: z.string().trim().max(4000).optional(),
    allDay: z.boolean().optional(),
  })
  .refine(
    (v) => {
      const start = Date.parse(v.startIso);
      const end = Date.parse(v.endIso);
      return Number.isFinite(start) && Number.isFinite(end) && end > start;
    },
    { message: "endIso must be a valid ISO timestamp after startIso" }
  );
export type SurfacePromotion = z.infer<typeof surfacePromotion>;
export type SurfaceSendMail = z.infer<typeof surfaceSendMail>;
export type SurfaceCreateCalendarEvent = z.infer<typeof surfaceCreateCalendarEvent>;
export type SurfaceRequest = z.infer<typeof surfaceRequest>;
export interface SurfaceActionResult {
  ok: boolean;
  status?: "verified" | "accepted" | "rejected" | "unknown";
  detail?: string;
  conflictTitle?: string;
  error?: string;
}
export interface SurfaceRecord {
  revision: number;
  changes: SurfaceState;
  canShare: boolean;
}
