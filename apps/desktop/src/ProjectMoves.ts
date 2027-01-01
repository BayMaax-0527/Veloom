import { type Stats, constants, lstatSync } from "node:fs";
import { access, copyFile, lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { parseLinkedAudioPaths } from "@veloom/shared/DocDictationHelpers.js";
import {
  isExistingFile,
  moveProjectEntryExclusive,
  resolveProjectPath,
} from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";

interface MovedItem {
  from: string;
  to: string;
}

const MAX_MARKDOWN_SCAN_BYTES = 8 * 1024 * 1024;
const SIBLING_ASSET_REF_RE = /(?:\.\/)?(\.assets\/[^\s)"'>\r\n?#]+)/g;

function extractMarkdownSiblingAssets(markdown: string): string[] {
  const found = new Set<string>();
  const addRef = (raw: string) => {
    const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    if (!cleaned.startsWith(".assets/")) return;
    let decoded = cleaned;
    if (cleaned.includes("%")) {
      try {
        decoded = decodeURIComponent(cleaned);
      } catch {
        decoded = cleaned;
      }
    }
    const parts = decoded.split("/").filter(Boolean);
    if (parts.length < 2 || parts[0] !== ".assets" || parts.some((p) => p === "." || p === "..")) return;
    found.add(parts.join("/"));
  };
  for (const audioPath of parseLinkedAudioPaths(markdown)) {
    addRef(audioPath);
  }
  for (const match of markdown.matchAll(SIBLING_ASSET_REF_RE)) {
    if (match[1]) addRef(match[1]);
  }
  return [...found];
}

async function isAssetReferencedByRemainingMarkdown(sourceDir: string, relAsset: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(sourceDir);
  } catch {
    return false;
  }
  const assetTail = relAsset.slice(".assets/".length);
  const encodedTail = encodeURI(assetTail);
  for (const entry of entries) {
    if (!/\.(?:md|markdown)$/i.test(entry)) continue;
    const siblingMd = join(sourceDir, entry);
    try {
      const st = await lstat(siblingMd);
      if (!st.isFile() || st.size > MAX_MARKDOWN_SCAN_BYTES) continue;
      const text = await readFile(siblingMd, "utf8");
      if (text.includes(assetTail) || text.includes(encodedTail)) {
        const refs = extractMarkdownSiblingAssets(text);
        if (refs.includes(relAsset)) return true;
      }
    } catch {
      // ignore unreadable sibling markdown
    }
  }
  return false;
}

async function migrateMarkdownSiblingAssets(
  root: string,
  fromMdPath: string,
  toMdPath: string
): Promise<void> {
  const sourceDir = dirname(fromMdPath);
  const targetDir = dirname(toMdPath);
  if (canonicalPathsEqualSync(sourceDir, targetDir)) return;
  const mdStat = await lstat(toMdPath).catch(() => null);
  if (!mdStat?.isFile() || mdStat.size > MAX_MARKDOWN_SCAN_BYTES) return;
  let markdown = await readFile(toMdPath, "utf8");
  const refs = extractMarkdownSiblingAssets(markdown);
  if (refs.length === 0) return;

  let rewroteMarkdown = false;
  for (const relAsset of refs) {
    const srcAsset = join(sourceDir, ...relAsset.split("/"));
    try {
      await resolveProjectPath(root, srcAsset);
      const srcStat = await lstat(srcAsset);
      if (!srcStat.isFile()) continue;
    } catch {
      continue;
    }

    const sharedWithOtherMd = await isAssetReferencedByRemainingMarkdown(sourceDir, relAsset);
    const destSubParts = relAsset.split("/");
    const assetName = destSubParts[destSubParts.length - 1]!;
    const assetExt = extname(assetName);
    const assetStem = assetExt ? assetName.slice(0, -assetExt.length) : assetName;
    const destParentRel = destSubParts.slice(0, -1);
    const destParentDir = join(targetDir, ...destParentRel);
    await resolveProjectPath(root, destParentDir, true);
    await mkdir(destParentDir, { recursive: true });

    let finalRelAsset = relAsset;
    for (let suffix = 0; ; suffix += 1) {
      const candidateName = suffix === 0 ? assetName : `${assetStem}-${suffix}${assetExt}`;
      const candidateRel = [...destParentRel, candidateName].join("/");
      const destAsset = join(targetDir, ...destParentRel, candidateName);
      await resolveProjectPath(root, destAsset, true);
      const existingStat = await lstat(destAsset).catch(() => null);
      if (existingStat) {
        if (existingStat.isFile()) {
          const [a, b] = await Promise.all([
            readFile(srcAsset).catch(() => null),
            readFile(destAsset).catch(() => null),
          ]);
          if (a && b && Buffer.compare(a, b) === 0) {
            if (!sharedWithOtherMd) {
              await moveToSystemTrash(srcAsset).catch(() => {});
            }
            finalRelAsset = candidateRel;
            break;
          }
        }
        continue;
      }
      try {
        if (sharedWithOtherMd) {
          await copyFile(srcAsset, destAsset, constants.COPYFILE_EXCL);
        } else {
          moveProjectEntryExclusive(srcAsset, destAsset);
        }
        finalRelAsset = candidateRel;
        break;
      } catch (err) {
        if (isExistingFile(err)) continue;
        throw err;
      }
    }

    if (finalRelAsset !== relAsset) {
      const encodedOld = `.assets/${encodeURI(relAsset.slice(".assets/".length))}`;
      const encodedNew = `.assets/${encodeURI(finalRelAsset.slice(".assets/".length))}`;
      markdown = markdown.replaceAll(relAsset, finalRelAsset).replaceAll(encodedOld, encodedNew);
      rewroteMarkdown = true;
    }
  }

  if (rewroteMarkdown) {
    await writeFile(toMdPath, markdown, "utf8");
  }
}

export async function moveProjectItems(
  root: string,
  sourcePaths: string[],
  targetDir: string
): Promise<{
  moved: MovedItem[];
  error?: string;
}> {
  const target = await realpath(await resolveProjectPath(root, targetDir));
  const targetInfo = await lstat(target);
  if (!targetInfo.isDirectory()) throw new Error("目标位置不是文件夹");
  const sources = new Map<string, Stats>();
  for (const path of sourcePaths) {
    const source = await realpath(await resolveProjectPath(root, path));
    if (canonicalPathsEqualSync(source, root)) throw new Error("不能移动项目根目录");
    if (canonicalPathsEqualSync(source, join(root, SPACE_INBOX_DIR_NAME))) {
      throw new Error(`不能移动「${SPACE_INBOX_DIR_NAME}」根目录`);
    }
    if (sources.has(source)) continue;
    const info = await lstat(source);
    if (!info.isFile() && !info.isDirectory()) throw new Error("仅支持移动普通文件和目录");
    const rel = relative(source, target);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      throw new Error("不能将文件夹移动到其自身或子目录内");
    }
    if (dirname(source) !== target) {
      const parentInfo = await lstat(dirname(source));
      if (parentInfo.dev !== targetInfo.dev) throw new Error("不能在同一次移动中跨越文件系统");
      await access(dirname(source), constants.W_OK | constants.X_OK);
    }
    sources.set(source, info);
  }
  for (const source of sources.keys()) {
    for (
      let parent = dirname(source);
      parent !== root && parent !== dirname(parent);
      parent = dirname(parent)
    ) {
      if (sources.has(parent)) throw new Error("不能同时移动文件夹及其内部项目");
    }
  }

  if ([...sources.keys()].some((source) => dirname(source) !== target)) {
    await access(target, constants.W_OK | constants.X_OK);
  }
  const moved: MovedItem[] = [];
  for (const [source, info] of sources) {
    if (dirname(source) === target) continue;
    try {
      await resolveProjectPath(root, source);
      await resolveProjectPath(root, target);
      const current = lstatSync(source);
      const destination = lstatSync(target);
      if (
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        destination.dev !== targetInfo.dev ||
        destination.ino !== targetInfo.ino
      ) {
        throw new Error("文件或目标目录在移动过程中已变更");
      }
      const name = basename(source);
      const ext = info.isDirectory() ? "" : extname(name);
      const stem = ext ? name.slice(0, -ext.length) : name;
      let movedTo: string | null = null;
      for (let suffix = 0; ; suffix++) {
        const to = join(target, suffix ? `${stem}-${suffix}${ext}` : name);
        try {
          moveProjectEntryExclusive(source, to);
        } catch (error) {
          if (isExistingFile(error)) continue;
          throw error;
        }
        moved.push({ from: source, to });
        movedTo = to;
        break;
      }
      if (movedTo && info.isFile() && /\.(?:md|markdown)$/i.test(name)) {
        await migrateMarkdownSiblingAssets(root, source, movedTo).catch(() => {});
      }
    } catch (error) {
      const message = `${basename(source)}：${error instanceof Error ? error.message : String(error)}`;
      if (!moved.length) throw new Error(message);
      return { moved, error: message };
    }
  }
  return { moved };
}
