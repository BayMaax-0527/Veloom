import { z } from "zod";
import { check, FORMAT, hash, selectionSchema } from "./Contracts.js";

export const snapshotPayloadSchema = z.strictObject({
  lite: z.record(z.string(), z.unknown()).optional(),
  takenAt: z.iso.datetime().optional(),
  deliveryGuards: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  format: z.literal(FORMAT),
  profile: selectionSchema.pick({ name: true, role: true, rules: true }),
});
export type SnapshotBody = z.infer<typeof snapshotPayloadSchema>;

export interface CoreBackup {
  data: SnapshotBody;
  digest: string;
}

export interface SnapshotPort {
  snapshot(): Promise<CoreBackup>;
  restore(data: CoreBackup): Promise<string>;
}

export function parseSnapshot(raw: unknown): CoreBackup {
  const value = z.strictObject({ data: snapshotPayloadSchema, digest: z.string() }).parse(raw);
  check(value.digest === hash(value.data), "脉络快照校验失败");
  return value;
}
