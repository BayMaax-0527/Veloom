import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import type { LoomSenseDeltaItem } from "../../../packages/shared/src/Types.js";
import { readDirectory, readOptional, resolveUnder, type FileChange } from "./BackupFiles.js";
import { inferImageMimeType, MAX_CHAT_IMAGE_BYTES } from "./ChatAttachments.js";
import {
  commitInboxFiles, dayEntries, inboxArchiveName, inboxAsset, inboxDate, managedAsset, mapDayAssets, parsePending,
  plannedFile, portableInboxPath, readPending, withInboxLock,
} from "./QuickInboxStorage.js";

type Archive = Map<string, Buffer>;
type Metadata = Record<string, unknown>;
const globalPrefix = `inbox/${GLOBAL_LOOM_ID}/`;
const migrationMarker = ".merged-to-global-v1";

function scopes(root: string) {
  return readDirectory(resolveUnder(root, "inbox", true)).filter((entry) =>
    entry.isDirectory() && inboxArchiveName(`inbox/${entry.name}/pending.json`));
}

// Old versions stored external images by path. Only local records with the original
// fingerprint may supply bytes. Restoring an archive never follows external paths.
function localLegacyImage(metadata: Metadata, excerpt: string, candidate: string): Buffer | undefined {
  if (!isAbsolute(candidate) || !inferImageMimeType(candidate) || !Array.isArray(metadata.externalFilePaths) ||
      !metadata.externalFilePaths.includes(candidate)) return;
  const expected = [...excerpt.matchAll(/· 路径：`([^`\n]+)` · sha256:`([a-f0-9]{16})`/g)].find((match) => match[1] === candidate)?.[2];
  if (!expected) return;
  let fd: number | undefined;
  try {
    fd = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || !info.size || info.size > MAX_CHAT_IMAGE_BYTES) return;
    const bytes = readFileSync(fd);
    if (bytes.length === info.size && createHash("sha256").update(bytes).digest("hex").startsWith(expected)) return bytes;
  } catch { /* Historical files may already have moved. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function portableInboxMetadata(
  meta: Metadata, scope: string, excerpt: string, localArchive?: Archive, remap?: Map<string, string>, omitted?: string[]
): Metadata {
  const result = { ...meta };
  const originalDay = portableInboxPath(meta.rawFilePath, scope);
  const date = typeof meta.date === "string" && inboxDate.test(meta.date) ? meta.date : originalDay?.split("/").pop()?.slice(0, 10);
  const sourceScope = originalDay?.split("/")[1] ?? scope;
  if (date) result.rawFilePath = (remap ? globalPrefix : `inbox/${sourceScope}/`) + date + ".md";
  else delete result.rawFilePath;
  if (!Array.isArray(meta.imagePaths)) return result;
  let missing = 0;
  result.imagePaths = meta.imagePaths.flatMap((candidate) => {
    let portable = portableInboxPath(candidate, sourceScope);
    if (portable && !inboxAsset(portable.split("/").slice(2).join("/"))) portable = undefined;
    if (!portable && localArchive && date && typeof candidate === "string") {
      const bytes = localLegacyImage(meta, excerpt, candidate);
      if (bytes) {
        portable = `inbox/${sourceScope}/${managedAsset(date, bytes, extname(candidate))}`;
        localArchive.set(portable, bytes);
      }
    }
    if (!portable) {
      if (meta.imageStorageVersion === 1 && !omitted) throw new Error("收集图片快照引用无效");
      if (omitted) omitted.push(String(candidate));
      missing++;
      return [];
    }
    return [remap?.get(portable) ?? portable];
  });
  if (missing) result.unavailableImageCount = (Number(meta.unavailableImageCount) || 0) + missing;
  return result;
}

export function sanitizeExportInboxImages(
  metadata: Metadata, scope: string, files: Archive, omitted: string[]
): Metadata {
  if (!Array.isArray(metadata.imagePaths)) return metadata;
  let missing = 0;
  const kept: unknown[] = [];
  for (const candidate of metadata.imagePaths) {
    const name = portableInboxPath(candidate, scope);
    if (!name || !files.has(name)) {
      omitted.push(name ?? String(candidate));
      missing++;
      continue;
    }
    kept.push(name);
  }
  if (!missing) return metadata;
  return {
    ...metadata,
    imagePaths: kept,
    unavailableImageCount: (Number(metadata.unavailableImageCount) || 0) + missing,
  };
}

export function requireSnapshotImages(metadata: Metadata, scope: string, files: Archive): void {
  if (metadata.imageStorageVersion !== 1 || !Array.isArray(metadata.imagePaths)) return;
  for (const candidate of metadata.imagePaths) {
    const name = portableInboxPath(candidate, scope);
    if (!name || !files.has(name)) throw new Error("收集记录所引用的图片快照未包含在备份中");
  }
}

function collectScope(root: string, scope: string, archive: Archive, includeRecords: boolean, omitted?: string[]): void {
  const prefix = `inbox/${scope}/`;
  const collectFile = (rel: string) => {
    const name = prefix + rel;
    const contents = readOptional(resolveUnder(root, name));
    if (!contents) {
      if (omitted) { omitted.push(name); return; }
      throw new Error(`收集记录已变更：${name}`);
    }
    if (rel === "pending.json") {
      const rows = parsePending(contents);
      for (const row of rows) row.metadata = portableInboxMetadata(row.metadata ?? {}, scope, row.excerpt, archive, undefined, omitted);
      archive.set(name, Buffer.from(JSON.stringify(rows)));
    } else {
      const digest = basename(rel, extname(rel));
      if (inboxAsset(rel) && /^[a-f0-9]{64}$/.test(digest) && createHash("sha256").update(contents).digest("hex") !== digest) {
        if (omitted) { omitted.push(name); return; }
        throw new Error(`收集图片内容与快照指纹不匹配：${name}`);
      }
      archive.set(name, contents);
    }
  };
  if (includeRecords) {
    for (const entry of readDirectory(resolveUnder(root, `inbox/${scope}`, true))) {
      if (entry.isFile() && inboxArchiveName(prefix + entry.name)) collectFile(entry.name);
    }
  }
  for (const day of readDirectory(resolveUnder(root, prefix + "assets", true))) {
    if (!day.isDirectory() || !inboxDate.test(day.name)) continue;
    for (const image of readDirectory(resolveUnder(root, prefix + "assets/" + day.name, true))) {
      const rel = `assets/${day.name}/${image.name}`;
      if (image.isFile() && inboxAsset(rel)) collectFile(rel);
    }
  }
}

export function collectInboxForBackup(root: string, archive: Archive, omitted: string[] = []): void {
  for (const { name } of scopes(root)) {
    const migrated = name !== GLOBAL_LOOM_ID && !!readOptional(resolveUnder(root, `inbox/${name}/${migrationMarker}`));
    collectScope(root, name, archive, !migrated, omitted);
  }
  for (const [name, contents] of [...archive]) {
    if (!inboxArchiveName(name) || !name.endsWith("/pending.json")) continue;
    const scope = name.split("/")[1];
    const rows = parsePending(contents);
    let changed = false;
    for (const row of rows) {
      const next = sanitizeExportInboxImages(row.metadata ?? {}, scope, archive, omitted);
      if (next !== row.metadata) {
        row.metadata = next;
        changed = true;
      }
    }
    if (changed) archive.set(name, Buffer.from(JSON.stringify(rows)));
  }
}

export function readInboxArchive(archive: Archive) {
  const assetMap = new Map<string, string>();
  const incoming: LoomSenseDeltaItem[] = [];
  let hasQueue = false;
  for (const [name, bytes] of archive) {
    if (!inboxArchiveName(name)) continue;
    const rel = name.split("/").slice(2).join("/");
    if (!inboxAsset(rel)) continue;
    const target = globalPrefix + managedAsset(rel.split("/")[1], bytes, extname(rel));
    const stem = basename(rel, extname(rel));
    if (/^[a-f0-9]{64}$/.test(stem) && basename(target, extname(target)) !== stem) throw new Error(`收集箱图片校验失败：${name}`);
    assetMap.set(name, target);
  }
  for (const [name, contents] of archive) {
    if (!inboxArchiveName(name) || !name.endsWith("/pending.json")) continue;
    const scope = name.split("/")[1];
    hasQueue = true;
    for (const row of parsePending(contents)) {
      requireSnapshotImages(row.metadata ?? {}, scope, archive);
      incoming.push({ ...row, metadata: portableInboxMetadata(row.metadata ?? {}, scope, row.excerpt, undefined, assetMap) });
    }
  }
  return { assetMap, incoming, hasQueue };
}

export function planInboxMerge(root: string, archive: Archive, prepared = readInboxArchive(archive)) {
  const { assetMap, incoming, hasQueue } = prepared;
  const changes = new Map<string, FileChange>();
  const previousIds = new Set<string>();
  for (const [name, target] of assetMap) changes.set(target, plannedFile(root, target, archive.get(name)!));
  for (const [name, contents] of archive) {
    if (!inboxArchiveName(name) || !name.endsWith(".md")) continue;
    const [, scope, leaf] = name.split("/");
    const date = leaf.slice(0, 10);
    const dest = globalPrefix + leaf;
    const local = readOptional(resolveUnder(root, dest))?.toString("utf8") ?? "";
    for (const { id } of dayEntries(local)) previousIds.add(`quick_inbox:${date}:${id}`);
    const current = changes.get(dest)?.contents.toString("utf8") ?? local;
    const imported = mapDayAssets(contents.toString("utf8"), date, (rel) => {
      const mapped = assetMap.get(`inbox/${scope}/${rel}`);
      return mapped ? mapped.slice(globalPrefix.length) : rel;
    });
    if (!current) changes.set(dest, plannedFile(root, dest, imported));
    else {
      const known = new Set(dayEntries(current).map((entry) => entry.id));
      const additions = dayEntries(imported).filter(({ id }) => !known.has(id));
      if (additions.length) changes.set(dest, plannedFile(root, dest, [current, ...additions.map(({ body }) => body)].join("\n")));
    }
  }
  if (hasQueue) {
    const pending = readPending(root, GLOBAL_LOOM_ID);
    const ids = new Set(pending.map((row) => row.sourceKey));
    for (const row of incoming) {
      if (ids.has(row.sourceKey) || previousIds.has(row.sourceKey)) continue;
      pending.push(row);
      ids.add(row.sourceKey);
    }
    changes.set(globalPrefix + "pending.json", plannedFile(root, globalPrefix + "pending.json", JSON.stringify(pending)));
  }
  return { changes: [...changes.values()], assetMap };
}

export function migrateQuickInbox(dataDir: string): Promise<void> {
  const root = resolve(dataDir);
  return withInboxLock(root, async () => {
    const archive: Archive = new Map();
    const markers: FileChange[] = [];
    for (const { name } of scopes(root)) {
      if (name === GLOBAL_LOOM_ID) continue;
      const marker = `inbox/${name}/${migrationMarker}`;
      if (readOptional(resolveUnder(root, marker))) continue;
      collectScope(root, name, archive, true);
      markers.push(plannedFile(root, marker, "1\n"));
    }
    // Upgrade the existing global pending queue in place, retaining every source key.
    const pending = readPending(root, GLOBAL_LOOM_ID);
    const global = new Map<string, Buffer>();
    let upgraded = false;
    for (const row of pending) {
      const old = row.metadata ?? {};
      const normalized = portableInboxMetadata(old, GLOBAL_LOOM_ID, row.excerpt, global);
      if (JSON.stringify(old) !== JSON.stringify(normalized)) {
        row.metadata = normalized;
        upgraded = true;
      }
    }
    if (upgraded) {
      global.set(globalPrefix + "pending.json", Buffer.from(JSON.stringify(pending)));
      const changes = [...global].map(([name, bytes]) => plannedFile(root, name, bytes));
      await commitInboxFiles(changes);
    }
    if (markers.length) await commitInboxFiles([...planInboxMerge(root, archive).changes, ...markers]);
  });
}
