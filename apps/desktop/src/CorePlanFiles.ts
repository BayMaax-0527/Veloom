import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PlanReceipt } from "./CorePlanJournal.js";
import type { exportFolder } from "./CoreExportFiles.js";
import { exportOrigin } from "./CoreExportOrigins.js";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";

type Folder = Awaited<ReturnType<typeof exportFolder>>;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const checksum = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export async function available(folder: Folder, name: string) {
  if (!(await folder.current())) return false;
  try {
    await lstat(join(folder.folder, name));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function readResult(folder: Folder, name: string, receipt: PlanReceipt) {
  const path = join(folder.folder, name);
  if (!receipt.origin || !(await folder.current())) return;
  try {
    const file = await open(path, constants.O_RDONLY | noFollow);
    try {
      const before = await file.stat();
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        before.size > 4 * 1024 * 1024 ||
        exportOrigin(before) !== receipt.origin ||
        (await realpath(path)) !== path
      )
        return;
      const { bytesRead, buffer } = await file.read(Buffer.alloc(before.size + 1), 0, before.size + 1, 0);
      const bytes = buffer.subarray(0, bytesRead);
      const after = await lstat(path);
      if (
        !after.isFile() ||
        after.nlink !== 1 ||
        exportOrigin(after) !== receipt.origin ||
        after.ctimeMs !== before.ctimeMs ||
        bytesRead !== before.size ||
        !(await folder.current()) ||
        checksum(bytes) !== receipt.sha256
      )
        return;
      return bytes;
    } finally {
      await file.close();
    }
  } catch {
    return;
  }
}

// The caller first journals a content hash. The worker must bind our exclusive
// reservation before the first byte. Never follow or replace an existing path.
export async function writeResult(
  folder: Folder,
  name: string,
  bytes: Buffer,
  save: (origin: string) => Promise<void>,
  validate: () => Promise<boolean>
) {
  const path = join(folder.folder, name);
  check(await folder.current(), "成果位置已变化");
  const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow, 0o600);
  try {
    const born = await file.stat();
    const origin = exportOrigin(born);
    const reserved = async () => {
      const entry = await lstat(path);
      return (
        entry.isFile() &&
        entry.nlink === 1 &&
        entry.size === 0 &&
        entry.ctimeMs === born.ctimeMs &&
        exportOrigin(entry) === origin &&
        (await realpath(path)) === path &&
        (await folder.current())
      );
    };
    check(await reserved(), "无法核实新文件");
    await save(origin);
    check((await validate()) && (await reserved()), "来源或新文件已变化");
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}
