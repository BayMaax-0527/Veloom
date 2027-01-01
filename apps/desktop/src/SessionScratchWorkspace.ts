import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { isContainedPathForPlatform, pathsEqual } from "@veloom/shared/WinFsHelpers.js";
import { hasNativeFileSandbox } from "./OsSandboxRunner.js";

const DAY = 24 * 60 * 60 * 1000;
const LEGACY_HEX_RE = /^(?:[0-9a-f]{2})+$/i;
const segment = (id: string) => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 16);

function flatCopyName(source: string): string {
  const shortHash = createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12);
  const rawName = basename(source);
  const safeName = rawName.length > 80 ? `${rawName.slice(0, 40)}${extname(rawName)}` : rawName;
  return `${shortHash}-${safeName}`;
}

/**
 * Recursively clears NTFS read-only attributes before retiring/trashing scratch directories
 * on Windows so `chmod(0o444)` copies never trigger `EPERM` or Recycle Bin error dialogs.
 */
export async function clearReadOnlyAttributes(targetPath: string): Promise<void> {
  if (process.platform !== "win32") return;
  const info = await lstat(targetPath).catch(() => null);
  if (!info) return;
  if (info.isDirectory()) {
    await chmod(targetPath, 0o700).catch(() => {});
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      await clearReadOnlyAttributes(join(targetPath, entry.name));
    }
    return;
  }
  await chmod(targetPath, 0o600).catch(() => {});
}

function ownerMetaPath(dir: string): string {
  return `${dir}.owner.json`;
}

async function readOwnerMeta(
  dir: string,
  fallbackSessionDir: string,
  fallbackRunDir: string
): Promise<{ sessionId: string; runId: string } | null> {
  const raw = await readFile(ownerMetaPath(dir), "utf8").catch(() => null);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { sessionId?: unknown; runId?: unknown };
      if (typeof parsed.sessionId === "string" && typeof parsed.runId === "string") {
        return { sessionId: parsed.sessionId, runId: parsed.runId };
      }
    } catch {
      // fall through to legacy hex decoding
    }
  }
  if (LEGACY_HEX_RE.test(fallbackSessionDir) && LEGACY_HEX_RE.test(fallbackRunDir)) {
    return {
      sessionId: Buffer.from(fallbackSessionDir, "hex").toString("utf8"),
      runId: Buffer.from(fallbackRunDir, "hex").toString("utf8"),
    };
  }
  return null;
}

export class SessionScratchWorkspace {
  private readonly root: string;
  private readonly busy = new Map<string, { count: number; retiring: boolean }>();
  private readonly copies = new Map<string, Map<string, { path: string; version: string }>>();

  constructor(
    dataDir: string,
    private readonly nativeFileSandbox = hasNativeFileSandbox
  ) {
    this.root = join(dataDir, "scratch-sessions");
  }

  path(sessionId: string, runId: string) {
    return join(this.root, segment(sessionId), segment(runId));
  }

  // The process owns its lease through exit, including after a background handoff.
  async acquire(sessionId: string, runId: string) {
    if (!sessionId || !runId) throw new Error("Missing scratch owner");
    const dir = this.path(sessionId, runId);
    const lease = this.busy.get(dir) ?? { count: 0, retiring: false };
    lease.count++;
    this.busy.set(dir, lease);
    const release = () => {
      if (--lease.count) return;
      this.busy.delete(dir);
      if (lease.retiring) void this.retire(dir).catch(() => {});
    };
    try {
      for (const folder of [this.root, join(this.root, segment(sessionId)), dir]) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        if (!(await lstat(folder)).isDirectory()) throw new Error("Invalid Python scratch directory");
      }
      await writeFile(ownerMetaPath(dir), JSON.stringify({ sessionId, runId }), { mode: 0o600 }).catch(
        () => {}
      );
      return { dir: await realpath(dir), release };
    } catch (err) {
      release();
      throw err;
    }
  }

  private async retire(dir: string) {
    const lease = this.busy.get(dir);
    if (lease) lease.retiring = true;
    else {
      this.copies.delete(dir);
      await clearReadOnlyAttributes(dir);
      await moveToSystemTrash(dir);
      await moveToSystemTrash(ownerMetaPath(dir)).catch(() => {});
    }
  }

  // A Windows Job Object manages processes only. In the absence of a
  // filesystem sandbox, give the model a separate input tree it can use
  // without writing through to the originals. No copies on Seatbelt/bwrap.
  async prepareInputCopies(
    sessionId: string,
    runId: string,
    selected: ReadonlySet<string>,
    signal: AbortSignal
  ) {
    const result: { source: string; path: string }[] = [];
    if (!selected.size || this.nativeFileSandbox()) return result;
    const lease = await this.acquire(sessionId, runId);
    try {
      const key = this.path(sessionId, runId);
      const files = this.copies.get(key) ?? new Map<string, { path: string; version: string }>();
      this.copies.set(key, files);
      let batch: string | undefined;
      for (const source of selected) {
        signal.throwIfAborted();
        const info = await lstat(source);
        if (!info.isFile() || !pathsEqual(source, await realpath(source)))
          throw new Error("材料已变更，请重新选择。");
        const version = [info.dev, info.ino, info.size, info.mtimeMs].join(":");
        let copy = files.get(source);
        if (copy?.version !== version || !(await lstat(copy.path).catch(() => null))?.isFile()) {
          batch ??= await mkdtemp(join(lease.dir, "inputs-"));
          const path = join(batch, flatCopyName(source));
          await copyFile(source, path);
          await chmod(path, 0o444);
          copy = { path, version };
          files.set(source, copy);
        }
        result.push({ source, path: copy.path });
      }
      return result;
    } finally {
      lease.release();
    }
  }

  inputArguments(sessionId: string, runId: string, args: string[]) {
    const copies = this.copies.get(this.path(sessionId, runId));
    return copies ? args.map((arg) => copies.get(arg)?.path ?? arg) : args;
  }

  async existingFiles(sessionId: string, runId: string) {
    const dir = this.path(sessionId, runId);
    if (!(await lstat(dir).catch(() => null))?.isDirectory()) return [];
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries.flatMap((entry) => {
      if (entry.isFile()) return [entry.name];
      return entry.isDirectory() && entry.name.startsWith("rehearsal-") ? [entry.name + "/"] : [];
    });
  }

  async finish(sessionId: string, runId: string) {
    if (sessionId && runId) await this.retire(this.path(sessionId, runId));
  }

  async clearSession(sessionId: string) {
    if (!sessionId) return;
    const parent = join(this.root, segment(sessionId));
    for (const child of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
      if (child.isDirectory()) await this.retire(join(parent, child.name));
    }
  }

  async collectExpired(keep: (sessionId: string, runId: string) => boolean) {
    const cutoff = Date.now() - DAY;
    for (const session of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!session.isDirectory()) continue;
      const parent = join(this.root, session.name);
      for (const child of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
        if (!child.isDirectory()) continue;
        const dir = join(parent, child.name);
        const info = await lstat(dir).catch(() => null);
        if (!info?.isDirectory() || info.mtimeMs >= cutoff || this.busy.has(dir)) continue;
        const owner = await readOwnerMeta(dir, session.name, child.name);
        if (!owner || !keep(owner.sessionId, owner.runId)) await this.retire(dir);
      }
    }
  }
}

// Pass exact, canonical files to the sandbox; selecting one file never mounts its parent.
export async function pythonReadOnlyInputs(
  paths: ReadonlySet<string> | undefined,
  projectRoot: string,
  dataDir: string,
  protectedFilePatterns?: string[],
  includeWorkspace = false
) {
  const files = new Set<string>();
  if (!paths?.size) return [];
  const root = await realpath(projectRoot);
  for (const path of paths) {
    if (!isAbsolute(path)) continue;
    const target = await realpath(path).catch(() => null);
    if (
      !target ||
      !pathsEqual(path, target) ||
      (!includeWorkspace && isContainedPathForPlatform(target, root))
    )
      continue;
    if (
      isBlockedSensitiveHostPath({
        realTargetPath: target,
        dataDir,
        allowedDataSubdirs:
          includeWorkspace && isContainedPathForPlatform(root, dataDir) && !pathsEqual(root, dataDir)
            ? [root]
            : undefined,
        protectedFilePatterns,
      }).blocked
    )
      continue;
    if ((await stat(target).catch(() => null))?.isFile()) files.add(target);
  }
  return [...files];
}
