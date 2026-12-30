import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { lstatSync } from "node:fs";
import { isSensitiveDraftPath } from "@veloom/shared/AttachmentTypes.js";
import { readOptional, resolveUnder, type FileChange } from "./BackupFiles.js";
import { redactSensitiveText } from "./BackupConfig.js";
import type { BackupSnapshot } from "./BackupProjectScope.js";
import { MAX_SINGLE_SNAPSHOT_BYTES, MAX_SNAPSHOT_STORE_BYTES } from "./FileSnapshotStore.js";

export const snapshotEntry = /^file-snapshots\/blobs\/([0-9a-f]{2})\/(\1[0-9a-f]{62})\.blob$/;
const digestOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function references(snapshot?: BackupSnapshot) {
  const refs = new Map<string, boolean>();
  for (const row of snapshot?.tables.turn_checkpoints ?? []) {
    const id = row.pre_blob_sha256;
    if (!row.existed_before || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) continue;
    const rel = "file-snapshots/blobs/" + id.slice(0, 2) + "/" + id + ".blob";
    refs.set(
      rel,
      Boolean(refs.get(rel)) || typeof row.file_path !== "string" || isSensitiveDraftPath(row.file_path)
    );
  }
  return refs;
}

function localBlob(root: string, rel: string) {
  const path = resolveUnder(root, rel);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SINGLE_SNAPSHOT_BYTES)
    throw Error("文件回退快照异常");
  return readOptional(path);
}

// The checkpoint must remain byte-identical for undo. Never substitute redacted bytes under the old digest.
export function collectSnapshots(root: string, snapshot: BackupSnapshot, encrypted: boolean) {
  const blobs = new Map<string, Uint8Array>();
  const omitted: string[] = [];
  let remaining = MAX_SNAPSHOT_STORE_BYTES;
  for (const [rel, sensitive] of references(snapshot)) {
    const bytes = localBlob(root, rel);
    if (!bytes || bytes.length > remaining || digestOf(bytes) !== snapshotEntry.exec(rel)?.[2]) {
      omitted.push(rel);
      continue;
    }
    if (!encrypted) {
      const text = !sensitive && !bytes.includes(0) && isUtf8(bytes) ? bytes.toString("utf8") : undefined;
      if (text === undefined || redactSensitiveText(text) !== text) {
        omitted.push(rel);
        continue;
      }
    }
    remaining -= bytes.length;
    blobs.set(rel, bytes);
  }
  return { blobs, omitted };
}

export function planSnapshots(
  root: string,
  snapshot: BackupSnapshot | undefined,
  archive: Map<string, Buffer>,
  changes: FileChange[]
) {
  const expected = references(snapshot);
  let missing = 0;
  for (const name of archive.keys()) {
    if (snapshotEntry.test(name) && !expected.has(name)) throw Error("备份含未关联的文件回退快照");
  }
  for (const name of expected.keys()) {
    const bytes = archive.get(name);
    const digest = snapshotEntry.exec(name)?.[2];
    if (bytes && (bytes.length > MAX_SINGLE_SNAPSHOT_BYTES || digestOf(bytes) !== digest))
      throw Error("备份中的文件回退快照校验失败");
    const local = localBlob(root, name);
    if (local && digestOf(local) === digest) continue;
    if (!bytes) {
      missing++;
      continue;
    }
    changes.push({ root, rel: name, contents: bytes, executable: false });
  }
  return missing;
}
