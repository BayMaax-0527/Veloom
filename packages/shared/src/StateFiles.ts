import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { renameWithWinRetry } from "./WinFsHelpers.js";

export async function writeFileAtomically(path: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { flag: "wx", mode });
    await renameWithWinRetry(temp, path);
  } finally {
    await rm(temp, { force: true }); // iron-rule-3-allow: atomic-temp
  }
}

export function writeStateJson(path: string, value: unknown): Promise<void> {
  return writeFileAtomically(path, JSON.stringify(value, null, 2));
}
