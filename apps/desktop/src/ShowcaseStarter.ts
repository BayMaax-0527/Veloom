import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isInsideAppDataDir } from "./UserDataIsolation.js";

const SHOWCASE_DIR_ZH = "Veloom-示例空间";
const SHOWCASE_DIR_EN = "Veloom-Starter-Showcase";
const MAX_DIR_SUFFIX_ATTEMPTS = 99;

export function resolveBundledShowcaseSourceDir(appRoot: string): string {
  return join(resolve(appRoot), "examples", "showcase");
}

export function allocateUniqueShowcaseDir(parentDir: string, locale?: string): string {
  const baseName = locale?.toLowerCase().startsWith("en") ? SHOWCASE_DIR_EN : SHOWCASE_DIR_ZH;
  const primary = join(parentDir, baseName);
  if (!existsSync(primary)) return primary;
  for (let i = 2; i <= MAX_DIR_SUFFIX_ATTEMPTS; i += 1) {
    const candidate = join(parentDir, `${baseName} (${i})`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error("所选目录下已有过多示例空间副本，请换一个目录再试");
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
        await copyFile(srcPath, dstPath);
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
    throw new Error("目标目录路径无效，请选择一个本地文件夹");
  }
  const sourceDir = resolveBundledShowcaseSourceDir(params.appRoot);
  if (!existsSync(sourceDir)) {
    throw new Error("当前安装包未包含示例空间模板，请检查安装完整性");
  }
  const canonicalParent = await realpath(rawParent);
  const parentStat = await stat(canonicalParent);
  if (!parentStat.isDirectory()) {
    throw new Error("请选择文件夹而不是单个文件作为示例空间存放目录");
  }
  if (isInsideAppDataDir(params.dataDir, canonicalParent)) {
    throw new Error(
      "不能将示例空间创建在应用内部数据目录中（卸载或清理应用时会清空该目录），请选择独立的本地文件夹"
    );
  }

  const targetDir = allocateUniqueShowcaseDir(canonicalParent, params.locale);
  const { copiedFiles } = await copyShowcaseFiles(sourceDir, targetDir);
  if (copiedFiles === 0) {
    throw new Error("示例空间模板为空，未能生成示例文件");
  }
  return { targetDir, copiedFiles };
}
