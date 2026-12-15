import type { Stats } from "node:fs";
import { check, hash } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreDatabase } from "../../../packages/context-loom/src/core/Database.js";

// A local file identity survives renames and in-place edits. Birth time distinguishes
// reused inodes. No file names, text, content hashes or matter identifiers are stored.
export type RecordExport = (digest: string) => Promise<void>;
export const maxExportOrigins = 4096;
const prefix = "export:v1:";
const valid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function exportOrigin(s: Pick<Stats, "dev" | "ino" | "birthtimeMs">) {
  return hash(prefix, s.dev, s.ino, s.birthtimeMs);
}

export function isExportedFile(s: Stats, origins?: ReadonlySet<string>) {
  return !!origins?.size && origins.has(exportOrigin(s));
}

// Load once in insertion order. Retain the Set object while a queued read or approval
// holds a reference to it. Only a successful single-writer response can update it.
export function retainExportOrigin(index: Set<string>, digest: string) {
  index.add(digest);
  if (index.size > maxExportOrigins) index.delete(index.values().next().value!);
}

/** Worker-only, device-local metadata. Excluded from the portable snapshot and renderer. */
export function exportOrigins(db: CoreDatabase) {
  const rows = db.sql
    .prepare("SELECT id,value FROM meta WHERE id GLOB ? ORDER BY rowid DESC LIMIT ?")
    .all(prefix + "*", maxExportOrigins + 1);
  const values = rows.reverse().map((r) => String(r.id).slice(prefix.length));
  check(
    rows.length <= maxExportOrigins && rows.every((r) => r.value === "true") && values.every(valid),
    "导出文件标识无法核实"
  );
  return values;
}

export function recordExportOrigin(db: CoreDatabase, digest: string) {
  check(valid(digest), "导出文件标识无效");
  db.tx(() => {
    db.run("INSERT INTO meta(id,value) VALUES(?, 'true') ON CONFLICT(id) DO NOTHING", prefix + digest);
    db.run(
      "DELETE FROM meta WHERE id IN (SELECT id FROM meta WHERE id GLOB ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
      prefix + "*",
      maxExportOrigins
    );
  });
}
