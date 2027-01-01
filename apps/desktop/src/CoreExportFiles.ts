import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { trashBackupPath } from "./BackupTrash.js";
import { exportOrigin, type RecordExport } from "./CoreExportOrigins.js";
import { exportPrefix, type ExportIssue } from "@veloom/shared/LoomExport.js";
import { isWindowsReservedDeviceName } from "@veloom/shared/WinFsHelpers.js";

/** A label must never be interpreted as a path. Room for prefix, collision suffix and extension
 * is reserved in bytes, not JavaScript code units. */
export function sanitizeExportStem(title: string, includePrefix = true) {
  const clean = title
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  let name = "";
  for (const char of clean) {
    if (Buffer.byteLength(name + char) > 160) break;
    name += char;
  }
  const rawSafe = name.replace(/[. ]+$/, "").trim() || "未命名文档";
  const safe = !includePrefix && isWindowsReservedDeviceName(rawSafe) ? `_${rawSafe}` : rawSafe;
  return includePrefix ? exportPrefix + safe : safe;
}

type Target = { dev: bigint; ino: bigint };
const same = (a: Target, b: Target) => a.dev === b.dev && a.ino === b.ino;
const info = (path: string) => lstat(path, { bigint: true });

/** Only a path selected by the main process is accepted. Check both the chosen and canonical
 * locations so replacing the folder with a link during a prompt stops the rest of the batch. */
export async function exportFolder(value: string) {
  if (!isAbsolute(value) || !(await info(value)).isDirectory()) throw new Error("请选择本机可访问的文件夹");
  const selected = resolve(value);
  const folder = await realpath(selected);
  const initial = await info(folder);
  if (!initial.isDirectory() || !same(initial, await info(selected))) throw new Error("文件夹已变更");
  const next = new Map<string, number>();
  return {
    folder,
    async current() {
      try {
        const stat = await info(folder);
        return (
          stat.isDirectory() &&
          same(initial, stat) &&
          same(initial, await info(selected)) &&
          (await realpath(selected)) === folder &&
          (await realpath(folder)) === folder
        );
      } catch {
        return false;
      }
    },
    name(title: string, ext = ".md", includePrefix = true) {
      const normalizedExt = ext.startsWith(".") ? ext : "." + ext;
      const base = sanitizeExportStem(title, includePrefix);
      const key = `${base}${normalizedExt}`;
      const counter = next.get(key) ?? 1;
      next.set(key, counter + 1);
      return base + (counter > 1 ? "（" + counter + "）" : "") + normalizedExt;
    },
  };
}

export type ExportDirectory = Awaited<ReturnType<typeof exportFolder>>;
export type ExportWriteResult =
  | { status: "written"; file: string; sha256: string; bytes: number }
  | { status: "failed"; issue: ExportIssue; file?: string };

async function intact(dir: ExportDirectory, path: string, handle: FileHandle, born: Target, length: number) {
  const current = await handle.stat({ bigint: true });
  const entry = await info(path);
  return (
    current.isFile() &&
    current.nlink === 1n &&
    current.size === BigInt(length) &&
    same(born, current) &&
    entry.isFile() &&
    entry.nlink === 1n &&
    same(entry, current) &&
    entry.size === current.size &&
    entry.ctimeNs === current.ctimeNs &&
    (await realpath(path)) === path &&
    (await dir.current())
  );
}

const exclusive =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_RDWR |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Creates or opens a verified non-symlink subdirectory inside an exportFolder for sibling Markdown assets. */
export async function exportSubdir(
  parent: ExportDirectory,
  folderName: string
): Promise<{
  dir: ExportDirectory;
  subdirName: string;
}> {
  if (!(await parent.current())) throw new Error("导出文件夹已变更");
  const base = sanitizeExportStem(folderName, false);
  for (let i = 1; i <= 256; i++) {
    const candidateName = i === 1 ? base : `${base}_${i}`;
    const candidatePath = join(parent.folder, candidateName);
    try {
      await mkdir(candidatePath, { mode: 0o700 });
      const dir = await exportFolder(candidatePath);
      if (dir.folder !== resolve(parent.folder, candidateName)) {
        throw new Error("资源目录路径异常");
      }
      return { dir, subdirName: candidateName };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("无法创建随文资源目录");
}

/** Never truncate, rename over, follow or remove a pre-existing object. After an I/O fault
 * we cannot assume a pathname still belongs to us, so report the unverified copy explicitly. */
export async function writeExportBinary(
  dir: ExportDirectory,
  opts: {
    title: string;
    ext: string;
    bytes: Buffer;
    includePrefix?: boolean;
  },
  allowed: () => boolean,
  record: RecordExport
): Promise<ExportWriteResult> {
  const { title, ext, bytes, includePrefix = true } = opts;
  const failed = { status: "failed" as const, issue: "destination" as const };
  for (let i = 0; i < 1024; i++) {
    if (!(await dir.current())) return failed;
    if (!allowed()) return { status: "failed", issue: "changed" };
    const file = dir.name(title, ext, includePrefix);
    const path = join(dir.folder, file);
    let handle: FileHandle;
    try {
      handle = await open(path, exclusive, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      return failed;
    }

    const uncertain = { status: "failed" as const, issue: "unverified" as const, file };
    let closed = false;
    try {
      const born = await handle.stat({ bigint: true });
      if (!(await intact(dir, path, handle, born, 0))) return uncertain;
      // Reserve the origin before publishing the first byte. Revalidate both the file
      // and the grant after the worker round trip, even when the writer is busy.
      let issue: ExportIssue | undefined;
      if (!allowed()) issue = "changed";
      else {
        try {
          await record(exportOrigin(await handle.stat()));
        } catch {
          issue = "unavailable";
        }
        if (
          !(await intact(dir, path, handle, born, 0)) ||
          (await handle.stat({ bigint: true })).ctimeNs !== born.ctimeNs
        )
          return uncertain;
        if (!allowed()) issue = "changed";
      }
      if (issue) {
        // Only recycle this exact empty reservation. Never touch a replacement, a link or
        // another writer's contents even if it appeared under the same filename.
        closed = true;
        await handle.close();
        if (!(await dir.current())) return uncertain;
        const current = await info(path);
        if (
          !same(born, current) ||
          current.ctimeNs !== born.ctimeNs ||
          current.nlink !== 1n ||
          current.size !== 0n ||
          !current.isFile()
        )
          return uncertain;
        await trashBackupPath(path);
        return { status: "failed", issue };
      }
      await handle.writeFile(bytes);
      await handle.sync();
      if (!(await intact(dir, path, handle, born, bytes.length))) return uncertain;
      const verified = Buffer.alloc(bytes.length + 1);
      const before = await handle.stat({ bigint: true });
      const { bytesRead } = await handle.read(verified, 0, verified.length, 0);
      if (
        bytesRead !== bytes.length ||
        !verified.subarray(0, bytesRead).equals(bytes) ||
        !(await intact(dir, path, handle, born, bytes.length)) ||
        before.ctimeNs !== (await handle.stat({ bigint: true })).ctimeNs
      )
        return uncertain;
    } catch {
      return uncertain;
    } finally {
      if (!closed) {
        closed = true;
        await handle.close().catch(() => {});
      }
    }
    return {
      status: "written",
      file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    };
  }
  return failed;
}

export async function writeMarkdown(
  dir: ExportDirectory,
  title: string,
  markdown: string,
  allowed: () => boolean,
  record: RecordExport
): Promise<ExportWriteResult> {
  return writeExportBinary(
    dir,
    { title, ext: ".md", bytes: Buffer.from(markdown, "utf8"), includePrefix: true },
    allowed,
    record
  );
}
