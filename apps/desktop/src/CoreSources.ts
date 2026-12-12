import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Binding, check, date, hash, iso, key, type Original, type ReadIndex, type ReadPage } from "../../../packages/context-loom/src/core/Contracts.js";
import { windowStart } from "../../../packages/context-loom/src/core/Journal.js";
import { homedir } from "node:os";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
export { captureBinding, readCaptures } from "./CoreCaptures.js";

const blocked = /^(?:\.|node_modules$|looms?$|loom2$|loom-core$|VeloomLoom$|veloom-data$|backups?$|auto-backups$|dist$|build$|release$|coverage$|target$|vendor$|secrets?(?:\.|$)|credentials?(?:\.|$)|veloom-backup-|脉络备份)/i;
const supported = /\.(?:md|mdx|txt|csv|tsv|rst)$/i;
const unsupportedDocument = /\.(?:docx?|xlsx?|pptx?|pdf|vmap|eml)$/i;
const maxCandidates = 5000;
const maxFileBytes = 256000;
const normalize = (s: string) => s.normalize("NFKC");
const disallowed = (s: string) => blocked.test(normalize(s));
const legacyNames = new Set(["summary.md", "index.md", "loom.sqlite"]);
function oldFolder(names: string[]) {
  const lower = names.map(name => normalize(name).toLowerCase());
  return lower.some(n => n === "loom.sqlite") ||
    (lower.includes("notes") && lower.some(n => legacyNames.has(n)));
}

/** Reject just the known legacy root (and descendants), never the ordinary project that contains it. */
export function excludedLocation(path: string, configured = "") {
  if (!configured) return false;
  const location = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  if (!isAbsolute(location)) return false;
  const canonical = (s: string) => {
    const normal = normalize(resolve(s));
    return ["darwin","win32"].includes(process.platform) ? normal.toLowerCase() : normal;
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
      try { await lstat(join(root, marker)); return true; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
  }
  return false;
}

export async function projectBinding(project: { id: string; path: string; name: string }, domain: Binding["domain"] = "work", excludedRoot = ""): Promise<Binding> {
  const root = await resolveProjectPath(project.path, project.path);
  check(!excludedLocation(root, excludedRoot) && !await legacyChild(root), "不能把旧版脉络专用目录作为来源");
  const stat = await lstat(root);
  const parts = root.split(sep);
  check(!parts.some((name, i) => disallowed(name) &&
    !(name === "veloom-data" && parts[i + 1] === "personal-workspace")),
    "不能把脉络数据或备份作为来源");
  const nestedExclusion = excludedRoot && excludedLocation(excludedRoot.startsWith("~/") ?
    join(homedir(), excludedRoot.slice(2)) : excludedRoot, root);
  const fingerprint = hash(project.id, root, stat.dev, stat.ino, domain, nestedExclusion ? excludedRoot : "");
  return { source: "workspace:" + key(fingerprint), category: "workspace", label: project.name,
    account: project.id, domain, fingerprint };
}
function fileStamp(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return hash(stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs);
}

async function fileContent(root: string, path: string) {
  check(!path.split(/[\\/]/).some(disallowed) && supported.test(path), "文件不在允许读取的范围");
  const abs = await resolveProjectPath(root, path);
  const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    check(info.isFile() && info.nlink === 1 && info.size <= maxFileBytes, "文件过大、类型不受支持或含硬链接");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(info.size + 1), 0, info.size + 1, 0);
    const final = await handle.stat();
    const current = await lstat(abs);
    check(bytesRead === info.size && current.ino === info.ino && current.dev === info.dev &&
      final.mtimeMs === info.mtimeMs && final.size === info.size && await realpath(abs) === abs, "文件在读取中已改变");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    check(!text.includes("\0"), "二进制内容");
    check(fileStamp(final) === fileStamp(info) && fileStamp(current) === fileStamp(info), "读取时文件版本改变");
    return { text, when: iso(info.mtimeMs), version: hash(text, fileStamp(info)), stamp: fileStamp(info),
      origin: key("file", info.dev, info.ino) };
  } finally { await handle.close(); }
}

export async function verifyWorkspaceVersion(project: { id: string; name: string; path: string }, source: string,
  path: string, version: string, domain: Binding["domain"] = "work", excludedRoot = "") {
  try {
    const binding = await projectBinding(project, domain, excludedRoot);
    if (!supported.test(path) || path.split(/[\\/]/).some(disallowed)) return false;
    const target = await resolveProjectPath(project.path, path);
    if (target === resolve(project.path)) return false;
    if (excludedLocation(target, excludedRoot) || await legacyChild(target)) return false;
    const root = await resolveProjectPath(project.path, project.path);
    for (let dir = dirname(target); ; dir = dirname(dir)) {
      if (oldFolder(await readdir(dir))) return false;
      if (dir === root) break;
      if (dir === dirname(dir)) return false;
    }
    return binding.source === source && (await fileContent(project.path, path)).version === version;
  } catch { return false; }
}

export async function* readProject(binding: Binding, project: { id: string; name: string; path: string }, until: string,
  signal: AbortSignal, known: ReadIndex = [], excludedRoot = ""): AsyncGenerator<ReadPage> {
  check((await projectBinding(project, binding.domain, excludedRoot)).source === binding.source, "项目根目录或账户已改变");
  const from = windowStart(until);
  const reuse = new Map(known.map(entry => [entry.object, entry]));
  const files: { path: string; time: number; stamp: string }[] = [];
  let scanned = 0, skippedCount = 0;
  const gaps: string[] = [];
  // Skipped links and unsupported documents cost no metadata lookups. Bound their diagnostic text too.
  const skipped = (gap: string) => {
    if (++skippedCount <= 20) gaps.push(gap);
  };
  const walk = async (dir: string, depth: number) => {
    signal.throwIfAborted();
    if (depth > 10) { gaps.push("目录层级超过本轮限制"); return; }
    const current = await resolveProjectPath(project.path, dir);
    const entries = await readdir(current, { withFileTypes: true });
    if (oldFolder(entries.map(e => e.name))) {
      const folder = depth === 0 ? "所选目录" : relative(project.path, dir);
      skipped(folder + " · 疑似旧版脉络目录，未读取");
      return;
    }
    const relevant = entries.filter(e => e.isDirectory() || e.isSymbolicLink() ||
      (e.isFile() && (supported.test(e.name) || unsupportedDocument.test(e.name))));
    for (const e of relevant.sort((a, b) => a.name.localeCompare(b.name))) {
      signal.throwIfAborted();
      if (disallowed(e.name)) continue;
      const path = join(dir, e.name);
      if (excludedLocation(path, excludedRoot)) continue;
      const rel = relative(project.path, path);
      if (e.isSymbolicLink()) { skipped(rel + " · 不跟随链接"); continue; }
      if (e.isFile() && !supported.test(e.name)) { skipped(rel + " · 此格式暂未读取"); continue; }
      if (++scanned > maxCandidates) {
        gaps.unshift("本轮目录遍历已达上限（" + maxCandidates + " 个目录与文本候选项），余下内容未读取");
        return;
      }
      if (e.isDirectory()) {
        try { await walk(path, depth + 1); }
        catch { signal.throwIfAborted(); gaps.push(rel + " · 子目录未能读取"); }
        if (scanned > maxCandidates) return;
      } else {
        try {
          const stat = await lstat(await resolveProjectPath(project.path, rel));
          if (stat.mtimeMs >= date(from) && stat.mtimeMs <= date(until)) {
            files.push({ path: rel, time: stat.mtimeMs, stamp: fileStamp(stat) });
          }
        } catch { gaps.push(rel + " · 目录项已变化"); }
      }
    }
  };
  await walk(project.path, 0);
  files.sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
  let cursor = "";
  for (let offset = 0; offset < Math.max(1, files.length); offset += 16) {
    const items: Original[] = [];
    const unchanged: string[] = [];
    for (const { path, stamp } of files.slice(offset, offset + 16)) {
      signal.throwIfAborted();
      try {
        const stat = await lstat(await resolveProjectPath(project.path, path));
        // A candidate visible at enumeration cannot silently disappear from a later page.
        if (fileStamp(stat) !== stamp) { gaps.push(path + " · 文件在分页读取期间已变化"); continue; }
        const previous = reuse.get(path);
        if (stat.nlink === 1 && stat.isFile() && previous?.stamp === stamp) {
          unchanged.push(previous.id);
          continue;
        }
        const o = await fileContent(project.path, path);
        check(o.stamp === stamp, "文件在分页读取期间已变化");
        if (!o.text.trim()) continue;
        items.push({ ...o, object: path, title: basename(path), actor: "", locator: path });
      } catch { gaps.push(path + " · 文件未完整读取"); }
    }
    const next = offset + 16 < files.length ? "file:" + (offset + 16) : "";
    yield { source: binding.source, fingerprint: binding.fingerprint, from, until, cursor, next,
      items, unchanged, gaps: uniqueGaps(gaps, Math.max(0, skippedCount - 20)), complete: !next && !gaps.length };
    cursor = next;
  }
}

function uniqueGaps(gaps: string[], omitted = 0) {
  const all = [...new Set(gaps)];
  const total = all.length + omitted;
  return total <= 20 ? all : [...all.slice(0, 19), "另有 " + (total - 19) + " 处未读"];
}
