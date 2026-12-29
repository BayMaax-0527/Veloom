import { constants, existsSync, lstatSync } from "node:fs";
import { copyFile, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { toUnpackedAsarPath } from "@veloom/shared/AsarPath.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isInsideAppDataDir } from "./UserDataIsolation.js";

const SHOWCASE_DIR_ZH = "Veloom-示例空间";
const SHOWCASE_DIR_EN = "Veloom-Starter-Showcase";
const MAX_DIR_SUFFIX_ATTEMPTS = 99;

function showcaseMsg(locale: string | undefined, zh: string, en: string): string {
  return locale?.toLowerCase().startsWith("en") ? en : zh;
}

function pathEntryExists(candidate: string): boolean {
  try {
    lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

export function resolveBundledShowcaseSourceDir(appRoot: string): string {
  return toUnpackedAsarPath(join(resolve(appRoot), "examples", "showcase"));
}

export function allocateUniqueShowcaseDir(parentDir: string, locale?: string): string {
  const baseName = locale?.toLowerCase().startsWith("en") ? SHOWCASE_DIR_EN : SHOWCASE_DIR_ZH;
  const primary = join(parentDir, baseName);
  if (!pathEntryExists(primary)) return primary;
  for (let i = 2; i <= MAX_DIR_SUFFIX_ATTEMPTS; i += 1) {
    const candidate = join(parentDir, `${baseName} (${i})`);
    if (!pathEntryExists(candidate)) return candidate;
  }
  throw new Error(
    showcaseMsg(
      locale,
      "所选目录下已有过多示例空间副本，请换一个目录再试",
      "Too many starter showcase copies already exist in the selected folder. Please choose another folder."
    )
  );
}

async function reserveUniqueShowcaseDir(parentDir: string, locale?: string): Promise<string> {
  const baseName = locale?.toLowerCase().startsWith("en") ? SHOWCASE_DIR_EN : SHOWCASE_DIR_ZH;
  for (let i = 1; i <= MAX_DIR_SUFFIX_ATTEMPTS; i += 1) {
    const candidate = i === 1 ? join(parentDir, baseName) : join(parentDir, `${baseName} (${i})`);
    if (pathEntryExists(candidate)) continue;
    try {
      await mkdir(candidate);
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error(
    showcaseMsg(
      locale,
      "所选目录下已有过多示例空间副本，请换一个目录再试",
      "Too many starter showcase copies already exist in the selected folder. Please choose another folder."
    )
  );
}

export async function copyShowcaseFiles(
  sourceDir: string,
  destDir: string
): Promise<{ copiedFiles: number }> {
  let copiedFiles = 0;
  async function walk(src: string, dst: string): Promise<void> {
    await mkdir(dst, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const srcPath = join(src, entry.name);
      const dstPath = join(dst, entry.name);
      if (entry.isDirectory()) {
        await walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        await copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
        copiedFiles += 1;
      }
    }
  }
  await walk(sourceDir, destDir);
  return { copiedFiles };
}

export async function createShowcaseWorkspace(params: {
  appRoot: string;
  dataDir: string;
  parentDir: string;
  locale?: string;
}): Promise<{ targetDir: string; copiedFiles: number }> {
  const rawParent = params.parentDir.trim();
  if (!rawParent || !isAbsolute(rawParent)) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "目标目录路径无效，请选择一个本地文件夹",
        "Invalid destination path. Please choose a local folder."
      )
    );
  }
  const sourceDir = resolveBundledShowcaseSourceDir(params.appRoot);
  if (!existsSync(sourceDir)) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "当前安装包未包含示例空间模板，请检查安装完整性",
        "Starter showcase templates are missing from this installation. Please verify your app files."
      )
    );
  }
  const canonicalSource = await realpath(sourceDir);
  const canonicalParent = await realpath(rawParent);
  const parentStat = await stat(canonicalParent);
  if (!parentStat.isDirectory()) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "请选择文件夹而不是单个文件作为示例空间存放目录",
        "Please choose a folder rather than a single file for the starter showcase."
      )
    );
  }
  if (dirname(canonicalParent) === canonicalParent) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "不能直接在磁盘根目录创建示例空间，请选择用户文件夹（如「文稿」）",
        "Cannot create the starter showcase at the filesystem root. Please choose a user folder such as Documents."
      )
    );
  }
  const relFromSource = relative(canonicalSource, canonicalParent);
  if (
    relFromSource === "" ||
    (relFromSource !== ".." &&
      !relFromSource.startsWith(`..${sep}`) &&
      !relFromSource.startsWith("../") &&
      !relFromSource.startsWith("..\\") &&
      !isAbsolute(relFromSource))
  ) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "不能在示例空间模板目录内部创建副本，请选择其他本地文件夹",
        "Cannot create the starter showcase inside the template source directory. Please choose another folder."
      )
    );
  }
  if (isInsideAppDataDir(params.dataDir, canonicalParent)) {
    throw new Error(
      showcaseMsg(
        params.locale,
        "不能将示例空间创建在应用内部数据目录中（卸载或清理应用时会清空该目录），请选择独立的本地文件夹",
        "Cannot create the starter showcase inside Veloom's internal app data directory (it may be cleared on uninstall). Please choose an independent local folder."
      )
    );
  }

  const targetDir = await reserveUniqueShowcaseDir(canonicalParent, params.locale);
  try {
    const { copiedFiles } = await copyShowcaseFiles(canonicalSource, targetDir);
    if (copiedFiles === 0) {
      throw new Error(
        showcaseMsg(
          params.locale,
          "示例空间模板为空，未能生成示例文件",
          "Starter showcase template is empty; no sample files were copied."
        )
      );
    }
    return { targetDir, copiedFiles };
  } catch (err) {
    await moveToSystemTrash(targetDir).catch(() => {});
    throw err;
  }
}
