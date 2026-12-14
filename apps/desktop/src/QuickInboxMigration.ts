import { extname, resolve } from "node:path";
import { GLOBAL_LOOM_ID } from "../../../packages/shared/src/LoomTypes.js";
import { readDirectory, readOptional, resolveUnder, type FileChange } from "./BackupFiles.js";
import {
  commitInboxFiles,
  dayEntries,
  inboxArchiveName,
  inboxAsset,
  inboxAssetDigest,
  inboxDate,
  managedAsset,
  mapDayAssets,
  matchesInboxAsset,
  plannedFile,
  validInboxScope,
  withInboxLock,
} from "./QuickInboxStorage.js";

type Archive = Map<string, Buffer>;
const globalPrefix = `inbox/${GLOBAL_LOOM_ID}/`;
const migrationMarker = ".merged-to-global-v1";

function scopes(root: string) {
  return readDirectory(resolveUnder(root, "inbox", true)).filter(
    (entry) => entry.isDirectory() && validInboxScope(entry.name)
  );
}

function collectScope(
  root: string,
  scope: string,
  archive: Archive,
  includeRecords: boolean,
  omitted?: string[]
): void {
  const prefix = `inbox/${scope}/`;
  const collectFile = (rel: string) => {
    const name = prefix + rel;
    const contents = readOptional(resolveUnder(root, name));
    if (!contents) {
      if (omitted) {
        omitted.push(name);
        return;
      }
      throw new Error(`收集记录已变更：${name}`);
    }
    if (inboxAsset(rel) && !matchesInboxAsset(rel, contents)) {
      if (omitted) {
        omitted.push(name);
        return;
      }
      throw new Error(`收集图片内容与快照指纹不匹配：${name}`);
    }
    archive.set(name, contents);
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

// Only check scope markers and day filenames, never recover a queue or read a second
// copy of a merged body. A failed startup merge may leave the global inbox empty.
export function pendingInboxDays(root: string, inWindow: (filename: string) => boolean): boolean {
  try {
    return scopes(root).some(({ name }) => {
      if (name === GLOBAL_LOOM_ID) return false;
      const path = resolveUnder(root, "inbox/" + name, true);
      if (readOptional(resolveUnder(path, migrationMarker))?.toString("utf8") === "1\n") return false;
      return readDirectory(path).some((entry) => inWindow(entry.name));
    });
  } catch {
    return true;
  }
}

export function collectInboxForBackup(root: string, archive: Archive, omitted: string[] = []): void {
  for (const { name } of scopes(root)) {
    const migrated =
      name !== GLOBAL_LOOM_ID && !!readOptional(resolveUnder(root, `inbox/${name}/${migrationMarker}`));
    collectScope(root, name, archive, !migrated, omitted);
  }
  // Keep content-addressed links, so another export stays partial until a full restore repairs
  // the image. Never reuse an absent legacy name that might identify different bytes on another host.
  const missing = new Set(omitted);
  for (const [name, contents] of archive) {
    if (!inboxArchiveName(name) || !name.endsWith(".md")) continue;
    const [, scope, leaf] = name.split("/");
    const text = contents.toString("utf8");
    const cleaned = mapDayAssets(text, leaf.slice(0, 10), (rel) => {
      const path = "inbox/" + scope + "/" + rel;
      if (archive.has(path)) return rel;
      if (!missing.has(path)) {
        missing.add(path);
        omitted.push(path);
      }
      return inboxAssetDigest(rel) ? rel : "图片未包含在备份中";
    });
    if (cleaned !== text) archive.set(name, Buffer.from(cleaned));
  }
}

export function readInboxArchive(archive: Archive, omitted: ReadonlySet<string> = new Set()) {
  const assetMap = new Map<string, string>();
  for (const [name, bytes] of archive) {
    if (!inboxArchiveName(name)) continue;
    const rel = name.split("/").slice(2).join("/");
    if (!inboxAsset(rel)) continue;
    const target = globalPrefix + managedAsset(rel.split("/")[1], bytes, extname(rel));
    const digest = inboxAssetDigest(rel);
    if (digest && inboxAssetDigest(target) !== digest) throw new Error(`收集箱图片校验失败：${name}`);
    assetMap.set(name, target);
  }
  for (const [name, contents] of archive) {
    if (!inboxArchiveName(name) || !name.endsWith(".md")) continue;
    const [, scope, leaf] = name.split("/");
    mapDayAssets(contents.toString("utf8"), leaf.slice(0, 10), (rel) => {
      const path = "inbox/" + scope + "/" + rel;
      if (!assetMap.has(path) && !(inboxAssetDigest(rel) && omitted.has(path))) {
        throw new Error("收集记录所引用的图片未包含在备份中");
      }
      return rel;
    });
  }
  return { assetMap };
}

export function planInboxMerge(root: string, archive: Archive, prepared = readInboxArchive(archive)) {
  const { assetMap } = prepared;
  const changes = new Map<string, FileChange>();
  for (const [name, target] of assetMap) changes.set(target, plannedFile(root, target, archive.get(name)!));
  for (const [name, contents] of archive) {
    if (!inboxArchiveName(name) || !name.endsWith(".md")) continue;
    const [, scope, leaf] = name.split("/");
    const date = leaf.slice(0, 10);
    const dest = globalPrefix + leaf;
    const local = readOptional(resolveUnder(root, dest))?.toString("utf8") ?? "";
    const current = changes.get(dest)?.contents.toString("utf8") ?? local;
    const imported = mapDayAssets(contents.toString("utf8"), date, (rel) => {
      const mapped = assetMap.get(`inbox/${scope}/${rel}`);
      return mapped ? mapped.slice(globalPrefix.length) : rel;
    });
    const entries = dayEntries(imported, true);
    if (!current) changes.set(dest, plannedFile(root, dest, imported));
    else {
      const known = new Set(dayEntries(current, true).map((entry) => entry.id));
      const additions = entries.filter(({ id }) => !known.has(id));
      if (additions.length)
        changes.set(
          dest,
          plannedFile(root, dest, [current, ...additions.map(({ body }) => body)].join("\n"))
        );
    }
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
    if (markers.length) await commitInboxFiles([...planInboxMerge(root, archive).changes, ...markers]);
  });
}
