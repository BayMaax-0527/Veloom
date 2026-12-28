import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RuntimeToolProbeItem } from "@veloom/shared/Types.js";
import { resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { platformAdapter } from "./PlatformAdapter.js";

const execFileAsync = promisify(execFile);

export const RUNTIME_PROBES: ReadonlyArray<{ id: string; label: string; command: string; args: string[] }> = [
  { id: "node", label: "Node.js", command: "node", args: ["--version"] },
  { id: "npm", label: "npm", command: "npm", args: ["--version"] },
  { id: "npx", label: "npx", command: "npx", args: ["--version"] },
  { id: "python3", label: "Python 3", command: "python3", args: ["--version"] },
  { id: "uvx", label: "uvx", command: "uvx", args: ["--version"] },
  { id: "git", label: "Git", command: "git", args: ["--version"] },
];

export async function dirSizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    if (!info.isDirectory()) return info.size;
    const entries = await readdir(targetPath, { withFileTypes: true });
    let sum = 0;
    for (const entry of entries) {
      const full = join(targetPath, entry.name);
      if (entry.isDirectory()) {
        sum += await dirSizeBytes(full);
      } else if (entry.isFile()) {
        const s = await stat(full).catch(() => null);
        if (s) sum += s.size;
      }
    }
    return sum;
  } catch {
    return 0;
  }
}

export async function fileSizeBytes(targetPath: string): Promise<number> {
  try {
    const info = await stat(targetPath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

export async function probeSingleTool(
  spec: { id: string; label: string; command: string; args: string[] },
  env: Record<string, string | undefined>
): Promise<RuntimeToolProbeItem> {
  try {
    const whichRes = await execFileAsync(platformAdapter.whichCommand, [spec.command], {
      timeout: 2500,
      env,
      windowsHide: true,
    }).catch(() => ({ stdout: "" }));
    const candidates = (whichRes.stdout || "")
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const resolvedPath =
      (process.platform === "win32" ? candidates.find((p) => /\.(?:exe|cmd|bat)$/i.test(p)) : null) ??
      candidates[0] ??
      null;
    const launch = resolveSafeSpawnCommand(resolvedPath ?? spec.command, spec.args, env);
    const verRes = await execFileAsync(launch.command, launch.args, {
      timeout: 3500,
      env,
      windowsHide: true,
    });
    const rawVer = (verRes.stdout || verRes.stderr || "").trim().split(/\r?\n/)[0] ?? "";
    const shortVer = rawVer
      .replace(/^(?:python3?|git\s+version|uvx|uv|node|npm|npx)\s+/i, "")
      .split(/\s+/)[0]
      ?.trim();
    return {
      id: spec.id,
      label: spec.label,
      command: spec.command,
      available: true,
      version: (shortVer || rawVer).slice(0, 32) || "已安装",
      path: resolvedPath,
    };
  } catch {
    return {
      id: spec.id,
      label: spec.label,
      command: spec.command,
      available: false,
      version: null,
      path: null,
    };
  }
}
