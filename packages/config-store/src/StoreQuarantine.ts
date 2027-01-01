import { readFile } from "node:fs/promises";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";

function isEnoentError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
}

export async function quarantineCorruptJsonFileOp(
  filePath: string
): Promise<{ quarantined: boolean; backupPath: string | null }> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) return { quarantined: false, backupPath: null };
    throw error;
  }
  try {
    JSON.parse(raw);
    return { quarantined: false, backupPath: null };
  } catch {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${filePath}.corrupt-${stamp}`;
    await renameWithWinRetry(filePath, backupPath);
    return { quarantined: true, backupPath };
  }
}

export async function readJsonOrQuarantine<T>(
  filePath: string,
  options?: { quarantine?: boolean; throwOnCorrupt?: boolean; label?: string }
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) return null;
    throw error;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    let backupPath: string | null = null;
    if (options?.quarantine) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = `${filePath}.corrupt-${stamp}`;
      try {
        await renameWithWinRetry(filePath, backupPath);
      } catch {
        backupPath = null;
      }
    }
    if (options?.throwOnCorrupt) {
      const name = options.label ?? "配置文件";
      const detail = error instanceof Error ? error.message : String(error);
      const hint = backupPath ? `（损坏文件已隔离备份至 ${backupPath}）` : "";
      throw new Error(`读取${name}失败，为避免覆盖现有配置已取消保存：${detail}${hint}`);
    }
    return null;
  }
}
