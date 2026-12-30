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

/** Retired v1 core snapshot fields still present in backup archives exported before 4b5c8c07. */
const RETIRED_SNAPSHOT_DATA_KEYS = new Set(["entries", "personal", "library", "archivedEntries", "withheld"]);

export interface CoreBackup {
  data: SnapshotBody;
  digest: string;
}

export interface SnapshotPort {
  snapshot(): Promise<CoreBackup>;
  restore(data: CoreBackup): Promise<string>;
}

export function parseSnapshot(raw: unknown): CoreBackup {
  const envelope = z.strictObject({ data: z.record(z.string(), z.unknown()), digest: z.string() }).parse(raw);
  check(envelope.digest === hash(envelope.data), "脉络快照校验失败");
  let strippedRetired = false;
  const activeData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(envelope.data)) {
    if (RETIRED_SNAPSHOT_DATA_KEYS.has(key)) {
      strippedRetired = true;
      continue;
    }
    activeData[key] = value;
  }
  const data = snapshotPayloadSchema.parse(activeData);
  return { data, digest: strippedRetired ? hash(data) : envelope.digest };
}
