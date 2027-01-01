import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type Binding,
  check,
  date,
  hash,
  iso,
  key,
  type Original,
  type ReadIndex,
  type ReadPage,
} from "@veloom/context-loom/core/Contracts.js";
import { eventDigest } from "@veloom/context-loom/core/ReadPlan.js";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging.js";
import { isLoomExport } from "@veloom/shared/LoomExport.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath, isProtectedSensitiveFile } from "@veloom/shared/SensitivePathRules.js";
import { isDirectCanonicalMatchAsync } from "@veloom/shared/WinFsHelpers.js";
import { isExportedFile } from "./CoreExportOrigins.js";
import { maxOfficeBytes, officeStamp, officeTypes, officeWarning, readOfficeText } from "./CoreOffice.js";

export { captureBinding, readCaptures } from "./CoreCaptures.js";

const blocked =
  /^(?:\.|node_modules$|looms?$|loom2$|loom-core$|VeloomLoom$|veloom-data$|backups?$|auto-backups$|secrets?(?:\.|$)|credentials?(?:\.|$)|veloom-backup-|veloom-project-backup-|veloom-auto-|脉络备份)/i;
const supported = /\.(?:md|mdx|txt|csv|tsv|rst|json|vmap)$/i;
const unsupportedDocument = /\.(?:docx?|xlsx?|pptx?|pdf|eml)$/i;
const maxCandidates = 5000;
const maxFileBytes = 256000;
const normalize = (s: string) => s.normalize("NFKC");
const protectedName = (s: string) => blocked.test(normalize(s)) || isLoomExport(s);
const disallowed = (s: string) =>
  protectedName(s) || /^(?:dist|build|release|coverage|target|vendor)$/i.test(normalize(s));

// Build output is skipped while walking *inside* a selected project. An ordinary
// ancestor named e.g. Vendor does not make the project a protected location.
export function allowedProjectRoot(root: string) {
  const parts = resolve(root).split(sep);
  return !parts.some(
    (name, i) => protectedName(name) && !(name === "veloom-data" && parts[i + 1] === "personal-workspace")
  );
}
const legacyNames = new Set(["summary.md", "index.md", "loom.sqlite"]);
function oldFolder(names: string[]) {
  const lower = names.map((name) => normalize(name).toLowerCase());
  return (
    lower.some((n) => n === "loom.sqlite") ||
    (lower.includes("notes") && lower.some((n) => legacyNames.has(n)))
  );
}

/** Reject just the known legacy root (and descendants), never the ordinary project that contains it. */
export function excludedLocation(path: string, configured = "") {
  if (!configured) return false;
  const location = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  if (!isAbsolute(location)) return false;
  const canonical = (s: string) => {
    const normal = normalize(resolve(s));
    return ["darwin", "win32"].includes(process.platform) ? normal.toLowerCase() : normal;
  };
  const rel = relative(canonical(location), canonical(path));
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function legacyChild(path: string) {
  // A project can start *inside* a former custom notes/ or docs/ tree. Check only marker metadata
  // at that boundary. Do not enumerate the parent, read a note or open an old SQLite file.
  for (let child = path; child !== dirname(child); child = dirname(child)) {
    const name = normalize(basename(child)).toLowerCase();
    if (name !== "notes" && name !== "docs") continue;
    const root = dirname(child);
    const markers = name === "notes" ? [...legacyNames, "SUMMARY.md", "INDEX.md"] : ["loom.sqlite"];
    for (const marker of markers) {
      try {
        await lstat(join(root, marker));
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  }
  return false;
}

export async function projectBinding(
  project: { id: string; path: string; name: string },
  domain: Binding["domain"] = "work",
  excludedRoot = "",
  includeOffice = false
): Promise<Binding> {
  const root = await resolveProjectPath(project.path, project.path);
  check(
    !excludedLocation(root, excludedRoot) && !(await legacyChild(root)),
    "不能把旧版脉络专用目录作为来源"
  );
  const stat = await lstat(root);
  check(allowedProjectRoot(root), "不能把脉络数据或备份作为来源");
  const nestedExclusion =
    excludedRoot &&
    excludedLocation(
      excludedRoot.startsWith("~/") ? join(homedir(), excludedRoot.slice(2)) : excludedRoot,
      root
    );
  const base = hash(project.id, root, stat.dev, stat.ino, domain, nestedExclusion ? excludedRoot : "");
  // Existing selections keep their text-only fingerprint. Expanded access always needs an explicit new grant.
  const fingerprint = includeOffice ? hash(base, "read-office") : base;
  return {
    source: "workspace:" + key(fingerprint),
    category: "workspace",
    label: project.name,
    account: project.id,
    domain,
    fingerprint,
    clearScope: key(root, stat.dev, stat.ino),
  };
}
export function workspaceFileStamp(stat: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}) {
  return hash(stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs);
}

export interface TemporaryFilePolicy {
  protectedFilePatterns?: readonly string[];
  dataDir?: string | null;
}

function assertTemporaryFilePolicy(
  abs: string,
  relPath: string,
  resolvedRoot: string,
  policy?: TemporaryFilePolicy
) {
  const relPosix = relPath.replaceAll("\\", "/");
  const patterns = policy?.protectedFilePatterns ? [...policy.protectedFilePatterns] : undefined;
  check(
    !isProtectedSensitiveFile(relPosix, patterns).protected &&
      !isProtectedSensitiveFile(abs, patterns).protected,
    "文件命中敏感路径保护规则，不允许读取"
  );
  check(
    !isBlockedSensitiveHostPath({
      realTargetPath: abs,
      dataDir: policy?.dataDir,
      allowedDataSubdirs: [resolvedRoot],
      protectedFilePatterns: patterns,
    }).blocked,
    "文件属于受限敏感路径，不允许读取"
  );
}

async function fileContent(
  root: string,
  path: string,
  officeSignal?: AbortSignal,
  exportOrigins?: ReadonlySet<string>,
  guard?: { live: () => void; identity: string; policy?: TemporaryFilePolicy }
) {
  const office = !!officeSignal && officeTypes.test(path);
  check(!path.split(/[\\/]/).some(disallowed) && (supported.test(path) || office), "文件不在允许读取的范围");
  const resolvedRoot = await resolveProjectPath(root, root);
  const abs = await resolveProjectPath(root, path);
  if (guard) {
    guard.live();
    assertTemporaryFilePolicy(abs, path, resolvedRoot, guard.policy);
  }
  const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    check(!isExportedFile(info, exportOrigins), "不能把脉络导出副本作为来源");
    check(
      info.isFile() && info.nlink === 1 && info.size <= (office ? maxOfficeBytes : maxFileBytes),
      "文件过大、类型不受支持或含硬链接"
    );
    if (guard) {
      check(guard.identity === fileIdentity(info), "临时关注的文件已被替换");
      guard.live();
    }
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(info.size + 1), 0, info.size + 1, 0);
    guard?.live();
    const final = await handle.stat();
    const current = await lstat(abs);
    check(
      bytesRead === info.size &&
        current.ino === info.ino &&
        current.dev === info.dev &&
        final.mtimeMs === info.mtimeMs &&
        final.size === info.size &&
        (await isDirectCanonicalMatchAsync(abs, await realpath(abs))),
      "文件在读取中已改变"
    );
    const raw = buffer.subarray(0, bytesRead);
    check(
      workspaceFileStamp(final) === workspaceFileStamp(info) &&
        workspaceFileStamp(current) === workspaceFileStamp(info),
      "读取时文件版本改变"
    );
    guard?.live();
    if (office) {
      const { text, partial } = await readOfficeText(path, raw, officeSignal);
      guard?.live();
      const stamp = officeStamp + workspaceFileStamp(info) + (partial ? ":partial" : "");
      const version = hash(stamp, createHash("sha256").update(raw).digest("hex"), text);
      check(
        workspaceFileStamp(await lstat(await resolveProjectPath(root, path))) === workspaceFileStamp(info),
        "解码期间文件已改变"
      );
      return { text, when: iso(info.mtimeMs), version, stamp, origin: key("file", info.dev, info.ino) };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch (err) {
      if (!/\.(?:csv|tsv)$/i.test(path)) throw err;
      text = new TextDecoder("gb18030", { fatal: true }).decode(raw);
    }
    check(!text.includes("\0"), "二进制内容");
    return {
      text,
      when: iso(info.mtimeMs),
      version: hash(text, workspaceFileStamp(info)),
      stamp: workspaceFileStamp(info),
      origin: key("file", info.dev, info.ino),
    };
  } finally {
    await handle.close();
  }
}

const fileIdentity = (s: { dev: number; ino: number; birthtimeMs: number }) =>
  key(s.dev, s.ino, s.birthtimeMs);

// The same exclusion checks as a normal workspace read without listing any directory.
// Probe only legacy safety markers and metadata on the explicitly authorized path.
export async function temporaryFile(
  project: Project,
  path: string,
  excludedRoot: string,
  exportOrigins: ReadonlySet<string> | undefined,
  live: () => void,
  policy?: TemporaryFilePolicy
) {
  live();
  check(
    !isAbsolute(path) &&
      !path.split(/[\\/]/).some((p) => !p || disallowed(p) || p.startsWith("~$")) &&
      (supported.test(path) || officeTypes.test(path)),
    "文件不在允许读取的范围"
  );
  const resolvedRoot = await resolveProjectPath(project.path, project.path);
  const abs = await resolveProjectPath(project.path, path);
  live();
  check(!excludedLocation(abs, excludedRoot) && !(await legacyChild(abs)), "来源属于排除目录");
  assertTemporaryFilePolicy(abs, path, resolvedRoot, policy);
  const exists = async (dir: string, name: string) => {
    live();
    try {
      await lstat(join(dir, name));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return false;
    }
  };
  for (let dir = dirname(abs); ; dir = dirname(dir)) {
    check(
      !(await exists(dir, "loom.sqlite")) &&
        !(
          (await exists(dir, "notes")) &&
          ((await exists(dir, "summary.md")) ||
            (await exists(dir, "index.md")) ||
            (await exists(dir, "SUMMARY.md")) ||
            (await exists(dir, "INDEX.md")))
        ),
      "不能读取旧脉络目录"
    );
    if (dir === resolvedRoot || dir === resolve(project.path)) break;
    check(dir !== dirname(dir), "项目路径变更");
  }
  live();
  const info = await lstat(abs);
  check(
    info.isFile() &&
      info.nlink === 1 &&
      !isExportedFile(info, exportOrigins) &&
      info.size <= (officeTypes.test(path) ? maxOfficeBytes : maxFileBytes),
    "文件范围不可用"
  );
  const identity = fileIdentity(info);
  const statFingerprint = `${info.ino}:${info.mtimeMs}:${info.size}`;
  return {
    identity,
    fileIdentity: statFingerprint,
    stamp: workspaceFileStamp(info),
    modified: info.mtimeMs,
    read: (signal: AbortSignal) =>
      fileContent(project.path, path, signal, exportOrigins, { live, identity, policy }),
  };
}

export async function verifyWorkspaceVersion(
  project: { id: string; name: string; path: string },
  source: string,
  path: string,
  version: string,
  domain: Binding["domain"] = "work",
  excludedRoot = "",
  includeOffice = false,
  exportOrigins?: ReadonlySet<string>
) {
  return !!(await verifiedWorkspaceFile(
    project,
    source,
    path,
    version,
    domain,
    excludedRoot,
    includeOffice,
    exportOrigins
  ));
}

export async function verifiedWorkspaceFile(
  project: { id: string; name: string; path: string },
  source: string,
  path: string,
  version: string,
  domain: Binding["domain"] = "work",
  excludedRoot = "",
  includeOffice = false,
  exportOrigins?: ReadonlySet<string>
) {
  return checkWorkspaceFile(
    project,
    source,
    path,
    version,
    domain,
    excludedRoot,
    includeOffice,
    exportOrigins,
    false
  );
}

// Office decoding is only for validating a citation. It never widens the set
// of files that can be returned as patch targets.
export async function verifyWorkspaceExcerpt(
  project: Project,
  source: string,
  path: string,
  version: string,
  domain: Binding["domain"],
  excludedRoot: string,
  includeOffice: boolean,
  exportOrigins?: ReadonlySet<string>
) {
  const file = await checkWorkspaceFile(
    project,
    source,
    path,
    version,
    domain,
    excludedRoot,
    includeOffice,
    exportOrigins,
    true
  );
  return file?.text;
}

async function checkWorkspaceFile(
  project: Project,
  source: string,
  path: string,
  version: string,
  domain: Binding["domain"],
  excludedRoot: string,
  includeOffice: boolean,
  exportOrigins: ReadonlySet<string> | undefined,
  readOffice: boolean
) {
  try {
    const binding = await projectBinding(project, domain, excludedRoot, includeOffice);
    // Only the original text formats can be patch targets, even in an Office-enabled workspace.
    const office = readOffice && includeOffice && officeTypes.test(path);
    if ((!office && !supported.test(path)) || path.split(/[\\/]/).some(disallowed)) return;
    const target = await resolveProjectPath(project.path, path);
    if (target === resolve(project.path)) return;
    if (excludedLocation(target, excludedRoot) || (await legacyChild(target))) return;
    const root = await resolveProjectPath(project.path, project.path);
    for (let dir = dirname(target); ; dir = dirname(dir)) {
      if (oldFolder(await readdir(dir))) return;
      if (dir === root) break;
      if (dir === dirname(dir)) return;
    }
    if (binding.source !== source || isAbsolute(path) || path.split(/[\\/]/).includes("..")) return;
    const original = await fileContent(
      project.path,
      path,
      office ? AbortSignal.timeout(12000) : undefined,
      exportOrigins
    );
    if (original.version === version) return original;
  } catch {
    return;
  }
}

type Project = { id: string; name: string; path: string };
async function scanProject(
  binding: Binding,
  project: Project,
  until: string,
  signal: AbortSignal,
  excludedRoot: string,
  includeOffice: boolean,
  metadata: boolean,
  exportOrigins?: ReadonlySet<string>
) {
  signal.throwIfAborted();
  const currentBinding = await projectBinding(project, binding.domain, excludedRoot, includeOffice);
  check(
    currentBinding.source === binding.source &&
      currentBinding.account === binding.account &&
      currentBinding.category === binding.category &&
      currentBinding.fingerprint === binding.fingerprint,
    "项目根目录、授权范围或账户已改变"
  );
  const from = metadata ? iso(date(until) - 7 * dayMs) : windowStart(until);
  const files: { path: string; time: number; stamp: string }[] = [];
  let scanned = 0,
    skippedCount = 0;
  const gaps: string[] = [];
  // Skipped links and unsupported documents cost no metadata lookups. Bound their diagnostic text too.
  const skipped = (gap: string) => {
    if (++skippedCount <= 20) gaps.push(gap);
  };
  const walk = async (dir: string, depth: number) => {
    signal.throwIfAborted();
    if (depth > 10) {
      gaps.push("目录层级超过本轮限制");
      return;
    }
    const current = await resolveProjectPath(project.path, dir);
    const entries = await readdir(current, { withFileTypes: true });
    if (oldFolder(entries.map((e) => e.name))) {
      const folder = depth === 0 ? "所选目录" : relative(project.path, dir);
      skipped(folder + " · 疑似旧版脉络目录，未读取");
      return;
    }
    const relevant = entries.filter(
      (e) =>
        e.isDirectory() ||
        e.isSymbolicLink() ||
        (e.isFile() && (supported.test(e.name) || unsupportedDocument.test(e.name)))
    );
    for (const e of relevant.sort((a, b) => a.name.localeCompare(b.name))) {
      signal.throwIfAborted();
      if (disallowed(e.name) || e.name.startsWith("~$")) continue;
      const path = join(dir, e.name);
      if (excludedLocation(path, excludedRoot)) continue;
      const rel = relative(project.path, path);
      if (e.isSymbolicLink()) {
        if (!metadata) skipped(rel + " · 不跟随链接");
        continue;
      }
      if (e.isFile() && !supported.test(e.name) && !(includeOffice && officeTypes.test(e.name))) {
        if (!metadata) {
          skipped(
            !includeOffice && officeTypes.test(e.name)
              ? rel + " · 默认未读 Office/PDF（可在 Loomi 视野中授权读取）"
              : rel + " · 此格式暂未读取"
          );
        }
        continue;
      }
      if (++scanned > maxCandidates) {
        gaps.unshift("本轮目录遍历已达上限（" + maxCandidates + " 个目录与文本候选项），余下内容未读取");
        return;
      }
      if (e.isDirectory()) {
        try {
          await walk(path, depth + 1);
        } catch {
          signal.throwIfAborted();
          gaps.push(rel + " · 子目录未能读取");
        }
        if (scanned > maxCandidates) return;
      } else {
        try {
          const stat = await lstat(await resolveProjectPath(project.path, rel));
          if (stat.mtimeMs >= date(from) && stat.mtimeMs <= date(until)) {
            if (isExportedFile(stat, exportOrigins)) continue;
            if (
              !stat.isFile() ||
              stat.nlink !== 1 ||
              stat.size > (officeTypes.test(rel) ? maxOfficeBytes : maxFileBytes)
            ) {
              skipped(rel + " · 文件过大、链接或非常规文件");
              continue;
            }
            files.push({ path: rel, time: stat.mtimeMs, stamp: workspaceFileStamp(stat) });
          }
        } catch {
          gaps.push(rel + " · 目录项已变化");
        }
      }
    }
  };
  await walk(project.path, 0);
  files.sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
  signal.throwIfAborted();
  return { files, gaps, skippedCount, from };
}

/** Trigger hints are opaque metadata, never content or proof of a completed read. */
export async function projectSignals(
  binding: Binding,
  project: Project,
  until: string,
  signal: AbortSignal,
  excludedRoot = "",
  includeOffice = false,
  exportOrigins?: ReadonlySet<string>
) {
  const { files, gaps } = await scanProject(
    binding,
    project,
    until,
    signal,
    excludedRoot,
    includeOffice,
    true,
    exportOrigins
  );
  const changes = files.map((f) => ({
    object: key(binding.source, f.path),
    version: key(binding.source, f.stamp),
    when: iso(f.time),
  }));
  return gaps.length
    ? { changes, status: "limited" as const, reason: "部分目录或文件的变化未核实" }
    : { changes, status: "complete" as const };
}

export async function* readProject(
  binding: Binding,
  project: Project,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = [],
  excludedRoot = "",
  includeOffice = false,
  exportOrigins?: ReadonlySet<string>,
  priority?: string[]
): AsyncGenerator<ReadPage> {
  const { files, gaps, skippedCount, from } = await scanProject(
    binding,
    project,
    until,
    signal,
    excludedRoot,
    includeOffice,
    false,
    exportOrigins
  );
  const reuse = new Map(known.map((entry) => [entry.object, entry]));
  const matches = new Set<string>();
  if (priority?.length) {
    const hints = new Set(priority);
    for (const file of files) {
      if (
        file.time > date(until) - 7 * dayMs &&
        hints.has(
          eventDigest(binding.source, key(binding.source, file.path), key(binding.source, file.stamp))
        )
      )
        matches.add(file.path);
    }
    files.sort((a, b) => Number(matches.has(b.path)) - Number(matches.has(a.path)));
  }
  let cursor = "";
  for (let offset = 0; offset < Math.max(1, files.length); offset += 16) {
    const items: Original[] = [];
    const unchanged: string[] = [];
    const matched: string[] = [];
    for (const { path, stamp } of files.slice(offset, offset + 16)) {
      signal.throwIfAborted();
      try {
        const stat = await lstat(await resolveProjectPath(project.path, path));
        // A candidate visible at enumeration cannot silently disappear from a later page.
        if (workspaceFileStamp(stat) !== stamp || isExportedFile(stat, exportOrigins)) {
          gaps.push(path + " · 文件在分页读取期间已变化");
          continue;
        }
        const previous = reuse.get(path);
        const office = includeOffice && officeTypes.test(path);
        const expected = office ? officeStamp + stamp : stamp;
        if (
          stat.nlink === 1 &&
          stat.isFile() &&
          previous &&
          (previous.stamp === expected || (office && previous.stamp === expected + ":partial"))
        ) {
          if (previous.stamp !== expected) gaps.push(officeWarning(path));
          unchanged.push(previous.id);
          if (matches.has(path)) matched.push(previous.id);
          continue;
        }
        const o = await fileContent(project.path, path, office ? signal : undefined, exportOrigins);
        check(
          o.stamp === expected || (office && o.stamp === expected + ":partial"),
          "文件在分页读取期间已变化"
        );
        if (o.stamp !== expected) gaps.push(officeWarning(path));
        if (!o.text.trim()) continue;
        items.push({ ...o, object: path, title: basename(path), actor: "", locator: path });
        if (matches.has(path)) matched.push(key(binding.source, binding.fingerprint, path, o.version));
      } catch {
        signal.throwIfAborted();
        gaps.push(path + " · 文件未完整读取");
      }
    }
    signal.throwIfAborted();
    const next = offset + 16 < files.length ? "file:" + (offset + 16) : "";
    yield {
      source: binding.source,
      fingerprint: binding.fingerprint,
      from,
      until,
      cursor,
      next,
      items,
      unchanged,
      ...(matched.length ? { priority: matched } : {}),
      gaps: uniqueGaps(gaps, Math.max(0, skippedCount - 20)),
      complete: !next && !gaps.length,
    };
    cursor = next;
  }
}

function uniqueGaps(gaps: string[], omitted = 0) {
  const all = [...new Set(gaps)];
  const total = all.length + omitted;
  return total <= 20 ? all : [...all.slice(0, 19), "另有 " + (total - 19) + " 处未读"];
}
