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
export type SurfacePromotion = z.infer<typeof surfacePromotion>;
export type SurfaceRequest = z.infer<typeof surfaceRequest>;
export interface SurfaceRecord {
  revision: number;
  changes: SurfaceState;
  canShare: boolean;
}
