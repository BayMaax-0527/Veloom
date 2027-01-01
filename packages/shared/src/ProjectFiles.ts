import { createHash, randomUUID } from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

import { parseMindMapJson } from "./Mindmap.js";
import { moveToQuarantineTrashDirSync, moveToSystemTrash } from "./SafeTrash.js";
import { SPACE_INBOX_DIR_NAME } from "./SpaceInbox.js";
import {
  assertValidFilenameSegment,
  canonicalPathsEqualSync,
  isDirectCanonicalMatchAsync,
  renameSyncWithWinRetry,
  safeRelativeInsideRoot,
} from "./WinFsHelpers.js";

const MAX_EDITABLE_BYTES = 8 * 1024 * 1024;
const noFollow = constants.O_NOFOLLOW ?? 0;

export function sanitizeProjectDirName(projectId: string): string {
  const cleaned = projectId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) throw new Error("无效的 projectId，无法定位项目目录");
  return cleaned;
}

export function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function isExistingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "EEXIST";
}

export async function resolveProjectPath(
  rootPath: string,
  targetPath: string,
  allowMissing = false
): Promise<string> {
  const root = resolve(rootPath);
  let local: string | null = null;
  if (!isAbsolute(targetPath)) {
    const candidate = resolve(root, targetPath);
    local = safeRelativeInsideRoot(root, candidate);
    if (local === null) {
      throw new Error("访问路径超出当前项目目录授权范围");
    }
  }
  const realRoot = await realpath(root);
  if (!(await isDirectCanonicalMatchAsync(root, realRoot)) || !(await lstat(realRoot)).isDirectory()) {
    throw new Error("项目根目录已变更，请重新打开实际目录");
  }
  if (local === null) {
    const resolvedTarget = resolve(targetPath);
    local = safeRelativeInsideRoot(realRoot, resolvedTarget) ?? safeRelativeInsideRoot(root, resolvedTarget);
    if (
      local === null &&
      process.platform === "darwin" &&
      /^\/(?:tmp|var|etc)(?:\/|$)/i.test(resolvedTarget)
    ) {
      local = safeRelativeInsideRoot(realRoot, `/private${resolvedTarget}`);
    }
    if (local === null && process.platform === "win32" && resolvedTarget.includes("~")) {
      const rootParts = realRoot.split(sep).filter(Boolean);
      const targetParts = resolvedTarget.split(sep).filter(Boolean);
      if (targetParts.length >= rootParts.length) {
        const prefix = targetParts.slice(0, rootParts.length).join(sep);
        const prefixReal = await realpath(prefix).catch(() => null);
        if (
          prefixReal &&
          (await isDirectCanonicalMatchAsync(prefix, prefixReal)) &&
          canonicalPathsEqualSync(prefixReal, realRoot)
        ) {
          local = targetParts.slice(rootParts.length).join(sep);
        }
      }
    }
    if (local === null) {
      throw new Error("访问路径超出当前项目目录授权范围");
    }
  }
  let current = realRoot;
  for (const part of local ? local.split(sep) : []) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error("项目文件操作不支持符号链接，请打开实际文件或目录");
      }
    } catch (error) {
      if (allowMissing && isMissingFile(error)) break;
      throw error;
    }
  }
  return local ? join(root, local) : root;
}

export interface TextFileSnapshot {
  content: string;
  size: number;
  revision: string;
}

function textBuffer(content: string, maxBytes: number): Buffer {
  const buffer = Buffer.from(content, "utf8");
  if (buffer.length > maxBytes) throw new Error(`文本超过 ${maxBytes / (1024 * 1024)} MiB 编辑上限`);
  return buffer;
}

function revisionOf(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function fileIdentity(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

// A draft follows the same filesystem object across renames and in-place edits. Only our
// own successful atomic saves transfer that identity to a different object.
const savedIdentities = new Map<string, string>();
function physicalIdentity(info: Stats) {
  return createHash("sha256").update([info.dev, info.ino, info.birthtimeMs].join(":")).digest("hex");
}

export function transferProjectFileIdentity(previousInfo: Stats, replacementInfo: Stats): string {
  const previous = physicalIdentity(previousInfo);
  const replacement = physicalIdentity(replacementInfo);
  const identity = savedIdentities.get(previous) ?? previous;
  savedIdentities.delete(previous);
  savedIdentities.set(replacement, identity);
  if (savedIdentities.size > 4096) {
    const oldest = savedIdentities.keys().next().value;
    if (oldest !== undefined) savedIdentities.delete(oldest);
  }
  return identity;
}

export async function projectFileIdentity(safePath: string) {
  const info = await lstat(safePath);
  if (!info.isFile() && !info.isDirectory()) throw new Error("请选择普通文件或目录");
  const identity = physicalIdentity(info);
  return savedIdentities.get(identity) ?? identity;
}

async function readSnapshot(filePath: string, maxBytes: number) {
  const file = await open(filePath, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("只能编辑普通文件");
    if (info.size > maxBytes)
      throw new Error(`文件超过 ${maxBytes / (1024 * 1024)} MiB 编辑上限，请使用外部编辑器`);
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size || fileIdentity(info) !== fileIdentity(await file.stat())) {
      throw new Error("磁盘文件正在变更，请重新读取");
    }
    const content = buffer.toString("utf8");
    if (!Buffer.from(content, "utf8").equals(buffer) || content.includes("\0")) {
      throw new Error("文件不是有效的 UTF-8 文本，请使用外部编辑器");
    }
    return { content, size: buffer.length, revision: revisionOf(buffer), info };
  } finally {
    await file.close();
  }
}

export async function readEditableText(
  filePath: string,
  maxBytes = MAX_EDITABLE_BYTES
): Promise<TextFileSnapshot> {
  const { content, size, revision } = await readSnapshot(filePath, maxBytes);
  return { content, size, revision };
}

export async function createTextFile(
  filePath: string,
  content: string,
  maxBytes = MAX_EDITABLE_BYTES
): Promise<string> {
  const data = textBuffer(content, maxBytes);
  await writeExclusive(filePath, data);
  return revisionOf(data);
}

async function writeExclusive(filePath: string, data: string | Uint8Array): Promise<void> {
  const handle = await open(filePath, "wx");
  try {
    await handle.writeFile(data);
  } catch (error) {
    const created = await handle.stat();
    const current = await lstat(filePath).catch(() => null);
    if (created.dev === current?.dev && created.ino === current.ino) await rm(filePath, { force: true }); // iron-rule-3-allow: atomic-temp
    throw error;
  } finally {
    await handle.close();
  }
}

export async function createUniqueProjectFile(
  root: string,
  requestedPath: string,
  data: string | Uint8Array
): Promise<string> {
  const target = await resolveProjectPath(root, requestedPath, true);
  await mkdir(dirname(target), { recursive: true });
  const ext = extname(target);
  const stem = basename(target, ext);
  for (let sequence = 1; ; sequence++) {
    const name = sequence === 1 ? basename(target) : `${stem}-${sequence}${ext}`;
    const candidate = await resolveProjectPath(root, join(dirname(target), name), true);
    try {
      await writeExclusive(candidate, data);
      return candidate;
    } catch (error) {
      if (!isExistingFile(error)) throw error;
    }
  }
}

export async function saveEditableText(
  rootPath: string,
  filePath: string,
  content: string,
  expectedRevision: string,
  maxBytes = MAX_EDITABLE_BYTES
): Promise<string> {
  if (!expectedRevision) throw new Error("缺少文件版本，请重新读取后保存");
  const target = await resolveProjectPath(rootPath, filePath);
  const current = await readSnapshot(target, maxBytes);
  const conflict = "磁盘文件已变更，请核对最新内容后再保存";
  if (current.revision !== expectedRevision) throw new Error(conflict);
  if (extname(target).toLowerCase() === ".vmap") {
    parseMindMapJson(current.content);
    parseMindMapJson(content);
  }
  const bytes = textBuffer(content, maxBytes);
  const revision = revisionOf(bytes);
  if (current.revision === revision) return revision;
  const temp = join(dirname(target), `.veloom-save-${randomUUID()}`);
  const handle = await open(temp, "wx", current.info.mode & 0o777);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(current.info.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const safeFile = await resolveProjectPath(rootPath, filePath);
    if (fileIdentity(lstatSync(safeFile)) !== fileIdentity(current.info)) throw new Error(conflict);
    const replacementInfo = lstatSync(temp);
    renameSyncWithWinRetry(temp, safeFile);
    transferProjectFileIdentity(current.info, replacementInfo);
    return revision;
  } finally {
    await rm(temp, { force: true }); // iron-rule-3-allow: atomic-temp
  }
}

export async function renameProjectItem(
  rootPath: string,
  sourcePath: string,
  newName: string
): Promise<string> {
  const source = await resolveProjectPath(rootPath, sourcePath);
  if (canonicalPathsEqualSync(source, resolve(rootPath))) throw new Error("不能重命名项目根目录");
  if (canonicalPathsEqualSync(source, join(resolve(rootPath), SPACE_INBOX_DIR_NAME))) {
    throw new Error(`不能重命名「${SPACE_INBOX_DIR_NAME}」根目录`);
  }
  const cleaned = assertValidFilenameSegment(newName);
  const parent = dirname(source);
  const destination = join(parent, cleaned);
  if (source === destination) return source;

  const newInfo = lstatSync(destination, { throwIfNoEntry: false });
  if (newInfo) {
    const oldInfo = lstatSync(source);
    const sameEntry = oldInfo.dev === newInfo.dev && oldInfo.ino === newInfo.ino;
    const oldName = basename(source).normalize("NFC");
    const newSpelling = cleaned.normalize("NFC");
    const actualNames = readdirSync(parent).map((name) => name.normalize("NFC"));
    const caseOnly =
      oldName.toLowerCase() === newSpelling.toLowerCase() && !actualNames.includes(newSpelling);
    if (!sameEntry || !caseOnly) throw new Error("目标名称已存在");
    renameSyncWithWinRetry(source, destination);
    return destination;
  }

  moveProjectEntryExclusive(source, destination);
  return destination;
}

function existingEntryError(): NodeJS.ErrnoException {
  const err = new Error("目标名称已存在") as NodeJS.ErrnoException;
  err.code = "EEXIST";
  return err;
}

// Callers validate both parents before entering this synchronous no-overwrite operation.
export function moveProjectEntryExclusive(source: string, destination: string): void {
  const oldInfo = lstatSync(source);
  if (oldInfo.isDirectory()) {
    // Reserve the destination exclusively before replacing our own empty directory.
    mkdirSync(destination);
    try {
      renameSyncWithWinRetry(source, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      try {
        rmdirSync(destination); // iron-rule-3-allow: atomic-temp
      } catch {
        /* preserve anything added to the reservation */
      }
      if (["EPERM", "EACCES", "EEXIST", "ENOTEMPTY"].includes(code)) {
        // Windows / some network filesystems reject rename onto an existing empty dir
        if (lstatSync(destination, { throwIfNoEntry: false })) {
          throw existingEntryError();
        }
        renameSyncWithWinRetry(source, destination);
        return;
      }
      if (code === "EXDEV") {
        try {
          cpSync(source, destination, { recursive: true, errorOnExist: true, force: false });
        } catch (cpErr) {
          if (lstatSync(destination, { throwIfNoEntry: false })) {
            void moveToSystemTrash(destination).catch(() => {});
          }
          throw cpErr;
        }
        const quarantined = moveToQuarantineTrashDirSync(source);
        void moveToSystemTrash(quarantined).catch(() => {});
        return;
      }
      throw error;
    }
  } else if (oldInfo.isFile()) {
    try {
      linkSync(source, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes(code)) throw error;
      if (lstatSync(destination, { throwIfNoEntry: false })) {
        throw existingEntryError();
      }
      if (code === "EXDEV") {
        copyFileSync(source, destination, constants.COPYFILE_EXCL);
        let fd: number | null = null;
        try {
          try {
            fd = openSync(destination, "r+");
          } catch (openErr) {
            const openCode = (openErr as NodeJS.ErrnoException)?.code ?? "";
            if (openCode === "EACCES" || openCode === "EPERM") {
              fd = openSync(destination, "r");
            } else {
              throw openErr;
            }
          }
          try {
            fsyncSync(fd);
          } catch (fsyncErr) {
            const fsyncCode = (fsyncErr as NodeJS.ErrnoException)?.code ?? "";
            if (fsyncCode !== "EINVAL" && fsyncCode !== "EBADF" && fsyncCode !== "EPERM") {
              throw fsyncErr;
            }
          }
        } catch (syncErr) {
          try {
            const quarantinedDest = moveToQuarantineTrashDirSync(destination);
            void moveToSystemTrash(quarantinedDest).catch(() => {});
          } catch {
            // ignore rollback error
          }
          throw syncErr;
        } finally {
          if (fd !== null) closeSync(fd);
        }
        try {
          const quarantined = moveToQuarantineTrashDirSync(source);
          void moveToSystemTrash(quarantined).catch(() => {});
        } catch (trashErr) {
          try {
            const quarantinedDest = moveToQuarantineTrashDirSync(destination);
            void moveToSystemTrash(quarantinedDest).catch(() => {});
          } catch {
            // ignore rollback error
          }
          throw trashErr;
        }
      } else {
        renameSyncWithWinRetry(source, destination);
      }
      return;
    }
    try {
      unlinkSync(source); // iron-rule-3-allow: hardlink-move
    } catch (error) {
      const linked = lstatSync(destination, { throwIfNoEntry: false });
      if (linked?.dev === oldInfo.dev && linked.ino === oldInfo.ino) unlinkSync(destination); // iron-rule-3-allow: hardlink-move
      throw error;
    }
  } else {
    throw new Error("仅支持移动或重命名普通文件和目录");
  }
}
