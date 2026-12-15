import { z } from "zod";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreDatabase } from "../../../packages/context-loom/src/core/Database.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = z.strictObject({
  id: digest,
  sha256: digest,
  origin: digest.optional(),
  verifiedAt: z.iso.datetime().optional(),
});
const failure = z.strictObject({
  id: digest,
  reason: z.enum(["source", "verification", "io"]),
  at: z.iso.datetime(),
});
export type PlanFailure = z.infer<typeof failure>;
const progress = z.strictObject({
  failures: z.array(failure).max(16),
  basis: digest,
  scope: z.number().int().positive(),
  sequence: z.number().int().positive(),
  approvedAt: z.iso.datetime(),
  acceptedAt: z.iso.datetime().optional(),
  files: z.array(receipt).max(10),
});
export type PlanReceipt = z.infer<typeof receipt>;
export type PlanProgress = z.infer<typeof progress>;
export type PlanJournal = { basis: string; update?: PlanProgress };
const prefix = "plan:local:v1:";

// Device-local, single-writer receipts. No file contents, absolute paths,
// personal text or executable approval survive outside the current session.
export function planJournal(db: CoreDatabase, command: PlanJournal): PlanProgress | undefined {
  const id = prefix + digest.parse(command.basis);
  const saved = db.get<unknown>("SELECT value data FROM meta WHERE id=?", id);
  const current = saved === undefined ? undefined : progress.parse(saved);
  if (current) check(current.basis === command.basis, "成果记录无法核对");
  if (!command.update) return current || undefined;
  const next = progress.parse(command.update);
  check(
    db.auth.revision === next.scope &&
      next.basis === command.basis &&
      next.sequence === (current ? current.sequence + 1 : 1) &&
      (!current ||
        (!current.acceptedAt &&
          current.approvedAt === next.approvedAt &&
          current.files.every((old) =>
            next.files.some(
              (f) =>
                f.id === old.id &&
                (!old.origin || (f.origin === old.origin && f.sha256 === old.sha256)) &&
                (!old.verifiedAt || old.verifiedAt === f.verifiedAt)
            )
          ))),
    "方案、授权或成果记录已更新，请重新核对"
  );
  return db.tx(() => {
    db.set(id, next);
    db.run(
      "DELETE FROM meta WHERE id IN (SELECT id FROM meta WHERE id GLOB ? ORDER BY rowid DESC LIMIT -1 OFFSET 256)",
      prefix + "*"
    );
    return next;
  });
}
