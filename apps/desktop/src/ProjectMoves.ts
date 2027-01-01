import { type Stats, constants, lstatSync } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import {
  isExistingFile,
  moveProjectEntryExclusive,
  resolveProjectPath,
} from "@veloom/shared/ProjectFiles.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";

interface MovedItem {
  from: string;
  to: string;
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
      for (let suffix = 0; ; suffix++) {
        const to = join(target, suffix ? `${stem}-${suffix}${ext}` : name);
        try {
          moveProjectEntryExclusive(source, to);
        } catch (error) {
          if (isExistingFile(error)) continue;
          throw error;
        }
        moved.push({ from: source, to });
        break;
      }
    } catch (error) {
      const message = `${basename(source)}：${error instanceof Error ? error.message : String(error)}`;
      if (!moved.length) throw new Error(message);
      return { moved, error: message };
    }
  }
  return { moved };
}
