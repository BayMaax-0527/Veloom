import { readdir } from "node:fs/promises";
import { basename, extname, join, matchesGlob, relative, resolve, sep } from "node:path";
import type { ProjectContentSearchOptions } from "@veloom/shared/Types.js";
import { detectCloudPlaceholder, isCloudPlaceholderName } from "./CloudPlaceholderGuard.js";
import { loadGitignoreMatcher } from "./WorkspaceFileSearch.js";

export interface SearchFile {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
}

const SKIP_SEARCH_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "venv",
  "__pycache__",
  "coverage",
]);

const MAX_SEARCH_DEPTH = 16;
const MAX_SEARCH_FILES = 8_000;
const MAX_REGEX_LENGTH = 512;

export async function listSearchFiles(
  root: string,
  options?: {
    signal?: AbortSignal;
    accept?: (name: string, ext: string) => boolean;
    includePlaceholders?: boolean;
    readOnlyMountDirs?: readonly string[];
  }
): Promise<SearchFile[]> {
  const files: SearchFile[] = [];
  const includePlaceholders = options?.includePlaceholders === true;
  const walkRoot = async (scanRoot: string, relPrefix: string) => {
    const matcher = await loadGitignoreMatcher(scanRoot);
    const directories: Array<{ dir: string; depth: number }> = [{ dir: scanRoot, depth: 0 }];
    const batch: SearchFile[] = [];
    async function flush() {
      if (!batch.length || options?.signal?.aborted) return;
      const available = await Promise.all(
        batch.map(
          async (item) =>
            options?.includePlaceholders ||
            !(await detectCloudPlaceholder(item.path, item.name)).isPlaceholder
        )
      );
      files.push(...batch.filter((_, i) => available[i]).slice(0, MAX_SEARCH_FILES - files.length));
      batch.length = 0;
    }
    while (directories.length && files.length < MAX_SEARCH_FILES) {
      if (options?.signal?.aborted) return;
      const { dir, depth } = directories.pop()!;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (options?.signal?.aborted) return;
        if (files.length >= MAX_SEARCH_FILES) break;
        const isCloudStub = isCloudPlaceholderName(entry.name);
        if (entry.name.startsWith(".") && !(includePlaceholders && isCloudStub)) continue;
        if (SKIP_SEARCH_DIRS.has(entry.name)) continue;
        if (isCloudStub && !includePlaceholders) continue;
        const path = join(dir, entry.name);
        const rawRel = relative(scanRoot, path).split(sep).join("/");
        const relPosix = relPrefix ? `${relPrefix}/${rawRel}` : rawRel;
        if (!isCloudStub && matcher.isIgnored(rawRel, entry.isDirectory())) continue;
        if (entry.isDirectory()) {
          if (depth < MAX_SEARCH_DEPTH) directories.push({ dir: path, depth: depth + 1 });
        } else if (entry.isFile()) {
          if (options?.accept && !options.accept(entry.name, extname(entry.name).toLowerCase())) continue;
          batch.push({
            path,
            relativePath: relPosix,
            name: entry.name,
            ext: extname(entry.name).toLowerCase(),
          });
          if (batch.length >= 32) await flush();
        }
      }
    }
    await flush();
  };
  await walkRoot(root, "");
  if (options?.readOnlyMountDirs?.length) {
    const seenRoots = new Set<string>([resolve(root)]);
    for (const mountDir of options.readOnlyMountDirs.slice(0, 16)) {
      const resolvedMount = resolve(mountDir);
      if (seenRoots.has(resolvedMount)) continue;
      seenRoots.add(resolvedMount);
      const label = `@mount/${basename(resolvedMount) || "ext"}`;
      await walkRoot(resolvedMount, label);
    }
  }
  return files;
}

interface ParsedCharSet {
  ascii: Uint8Array;
  hasNonAscii: boolean;
  any: boolean;
}

interface BranchAtom {
  kind: "char" | "group" | "anchor" | "other";
  charSet?: ParsedCharSet;
  nullable?: boolean;
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasLargeQuantifier: boolean;
  hasAlternation: boolean;
  hasOverlappingAlt: boolean;
  unboundedInSeq: number;
  dotStarCount: number;
  branches: BranchAtom[][];
  currentBranch: BranchAtom[];
}

function makeCharSet(any = false): ParsedCharSet {
  return { ascii: new Uint8Array(128), hasNonAscii: any, any };
}

function addCharToSet(set: ParsedCharSet, code: number): void {
  if (code >= 0 && code < 128) set.ascii[code] = 1;
  else set.hasNonAscii = true;
}

function addRangeToSet(set: ParsedCharSet, start: number, end: number): void {
  if (end < start) return;
  if (start < 128) {
    const hi = Math.min(127, end);
    for (let c = Math.max(0, start); c <= hi; c += 1) set.ascii[c] = 1;
  }
  if (end >= 128) set.hasNonAscii = true;
}

function invertCharSet(set: ParsedCharSet): ParsedCharSet {
  if (set.any) return makeCharSet(false);
  const out = makeCharSet(false);
  for (let c = 0; c < 128; c += 1) out.ascii[c] = set.ascii[c] ? 0 : 1;
  out.hasNonAscii = true;
  return out;
}

function mergeCharSet(target: ParsedCharSet, src: ParsedCharSet): void {
  if (target.any) return;
  if (src.any) {
    target.any = true;
    target.hasNonAscii = true;
    target.ascii.fill(1);
    return;
  }
  for (let c = 0; c < 128; c += 1) if (src.ascii[c]) target.ascii[c] = 1;
  if (src.hasNonAscii) target.hasNonAscii = true;
}

function charSetsOverlap(a: ParsedCharSet, b: ParsedCharSet, caseSensitive = false): boolean {
  if (a.any || b.any) return true;
  if (a.hasNonAscii && b.hasNonAscii) return true;
  for (let c = 0; c < 128; c += 1) {
    if (!a.ascii[c]) continue;
    if (b.ascii[c]) return true;
    if (!caseSensitive) {
      if (c >= 65 && c <= 90 && b.ascii[c + 32]) return true;
      if (c >= 97 && c <= 122 && b.ascii[c - 32]) return true;
    }
  }
  return false;
}

function charSetForEscape(ch: string): ParsedCharSet {
  const s = makeCharSet(false);
  if (ch === "d") {
    addRangeToSet(s, 48, 57);
  } else if (ch === "D") {
    addRangeToSet(s, 48, 57);
    return invertCharSet(s);
  } else if (ch === "w") {
    addRangeToSet(s, 48, 57);
    addRangeToSet(s, 65, 90);
    addRangeToSet(s, 97, 122);
    addCharToSet(s, 95);
  } else if (ch === "W") {
    addRangeToSet(s, 48, 57);
    addRangeToSet(s, 65, 90);
    addRangeToSet(s, 97, 122);
    addCharToSet(s, 95);
    return invertCharSet(s);
  } else if (ch === "s") {
    for (const c of [9, 10, 11, 12, 13, 32]) addCharToSet(s, c);
    s.hasNonAscii = true;
  } else if (ch === "S") {
    for (const c of [9, 10, 11, 12, 13, 32]) addCharToSet(s, c);
    return invertCharSet(s);
  } else if (ch === "n") {
    addCharToSet(s, 10);
  } else if (ch === "r") {
    addCharToSet(s, 13);
  } else if (ch === "t") {
    addCharToSet(s, 9);
  } else {
    addCharToSet(s, ch.charCodeAt(0));
  }
  return s;
}

function readEscape(
  pattern: string,
  pos: number
): { nextPos: number; charSet: ParsedCharSet; isBackref: boolean } {
  if (pos >= pattern.length) return { nextPos: pos, charSet: makeCharSet(true), isBackref: false };
  const ch = pattern[pos]!;
  if (ch >= "1" && ch <= "9") return { nextPos: pos + 1, charSet: makeCharSet(true), isBackref: true };
  if (ch === "x" && /^[0-9a-fA-F]{2}/.test(pattern.slice(pos + 1, pos + 3))) {
    const s = makeCharSet(false);
    addCharToSet(s, Number.parseInt(pattern.slice(pos + 1, pos + 3), 16));
    return { nextPos: pos + 3, charSet: s, isBackref: false };
  }
  if (ch === "u") {
    if (pattern[pos + 1] === "{") {
      const end = pattern.indexOf("}", pos + 2);
      if (end > pos + 2) {
        const s = makeCharSet(false);
        addCharToSet(s, Number.parseInt(pattern.slice(pos + 2, end), 16));
        return { nextPos: end + 1, charSet: s, isBackref: false };
      }
    } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(pos + 1, pos + 5))) {
      const s = makeCharSet(false);
      addCharToSet(s, Number.parseInt(pattern.slice(pos + 1, pos + 5), 16));
      return { nextPos: pos + 5, charSet: s, isBackref: false };
    }
  }
  return { nextPos: pos + 1, charSet: charSetForEscape(ch), isBackref: false };
}

function readCharClass(pattern: string, start: number): { nextPos: number; charSet: ParsedCharSet } {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === "^") {
    negated = true;
    i += 1;
  }
  const set = makeCharSet(false);
  let prevCode: number | null = null;
  let pendingRange = false;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "]" && i > start + (negated ? 2 : 1)) {
      if (pendingRange) addCharToSet(set, 45);
      return { nextPos: i + 1, charSet: negated ? invertCharSet(set) : set };
    }
    if (ch === "\\" && i + 1 < pattern.length) {
      const esc = readEscape(pattern, i + 1);
      mergeCharSet(set, esc.charSet);
      prevCode = null;
      pendingRange = false;
      i = esc.nextPos;
      continue;
    }
    if (ch === "-" && prevCode !== null && !pendingRange && pattern[i + 1] !== "]") {
      pendingRange = true;
      i += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (pendingRange && prevCode !== null) {
      addRangeToSet(set, prevCode, code);
      prevCode = null;
      pendingRange = false;
    } else {
      addCharToSet(set, code);
      prevCode = code;
    }
    i += 1;
  }
  return { nextPos: pattern.length, charSet: makeCharSet(true) };
}

function readQuantifier(
  pattern: string,
  pos: number
): { nextPos: number; repeating: boolean; unbounded: boolean; nullable: boolean; large: boolean } | null {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos]!;
  let nextPos = pos;
  let repeating = false;
  let unbounded = false;
  let nullable = false;
  let large = false;
  if (ch === "*") {
    nextPos = pos + 1;
    repeating = true;
    unbounded = true;
    nullable = true;
    large = true;
  } else if (ch === "+") {
    nextPos = pos + 1;
    repeating = true;
    unbounded = true;
    large = true;
  } else if (ch === "?") {
    nextPos = pos + 1;
    nullable = true;
  } else if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (!match) return null;
    nextPos = pos + match[0].length;
    const min = Number.parseInt(match[1]!, 10);
    const hasComma = match[0].includes(",");
    const maxStr = match[2];
    if (min === 0) nullable = true;
    if (hasComma && maxStr === "") {
      repeating = true;
      unbounded = true;
      large = true;
    } else if (hasComma && maxStr !== undefined) {
      const max = Number.parseInt(maxStr, 10);
      if (max > 1) repeating = true;
      if (max >= 10) large = true;
    } else if (min > 1) {
      repeating = true;
      if (min >= 10) large = true;
    }
  } else {
    return null;
  }
  if (pattern[nextPos] === "?" || pattern[nextPos] === "+") nextPos += 1;
  return { nextPos, repeating, unbounded, nullable, large };
}

function branchesHaveOverlap(branches: readonly (readonly BranchAtom[])[], caseSensitive = false): boolean {
  for (let i = 0; i < branches.length; i += 1) {
    for (let j = i + 1; j < branches.length; j += 1) {
      const a = branches[i]!;
      const b = branches[j]!;
      if (a.length === 0 || b.length === 0) return true;
      const minLen = Math.min(a.length, b.length);
      let diverged = false;
      for (let k = 0; k < minLen; k += 1) {
        const atomA = a[k]!;
        const atomB = b[k]!;
        if (atomA.kind !== "char" || atomB.kind !== "char" || !atomA.charSet || !atomB.charSet) {
          return true;
        }
        if (atomA.nullable || atomB.nullable) return true;
        if (!charSetsOverlap(atomA.charSet, atomB.charSet, caseSensitive)) {
          diverged = true;
          break;
        }
      }
      if (!diverged) return true;
    }
  }
  return false;
}

export function assertSafeSearchRegex(pattern: string, caseSensitive = false): void {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`正则表达式过长（超过 ${MAX_REGEX_LENGTH} 字符上限）`);
  }
  const createFrame = (): GroupFrame => ({
    hasQuantifier: false,
    hasLargeQuantifier: false,
    hasAlternation: false,
    hasOverlappingAlt: false,
    unboundedInSeq: 0,
    dotStarCount: 0,
    branches: [],
    currentBranch: [],
  });
  const stack: GroupFrame[] = [createFrame()];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    const frame = stack[stack.length - 1]!;
    let atom: BranchAtom | null = null;
    let isDot = false;
    let isConcreteLiteral = false;
    let isGroupClose = false;
    let closedFrame: GroupFrame | null = null;

    if (ch === "\\") {
      const esc = readEscape(pattern, i + 1);
      i = esc.nextPos;
      if (esc.isBackref) {
        frame.hasQuantifier = true;
        frame.hasLargeQuantifier = true;
        atom = { kind: "other" };
      } else {
        atom = { kind: "char", charSet: esc.charSet };
      }
    } else if (ch === "[") {
      const cls = readCharClass(pattern, i);
      i = cls.nextPos;
      atom = { kind: "char", charSet: cls.charSet };
    } else if (ch === ".") {
      i += 1;
      isDot = true;
      atom = { kind: "char", charSet: makeCharSet(true) };
    } else if (ch === "(") {
      i += 1;
      if (pattern[i] === "?") {
        if (pattern[i + 1] === ":" || pattern[i + 1] === "=" || pattern[i + 1] === "!") {
          i += 2;
        } else if (pattern[i + 1] === "<") {
          if (pattern[i + 2] === "=" || pattern[i + 2] === "!") {
            i += 3;
          } else {
            const closeAngle = pattern.indexOf(">", i + 2);
            i = closeAngle >= 0 ? closeAngle + 1 : i + 2;
          }
        }
      }
      stack.push(createFrame());
      continue;
    } else if (ch === ")") {
      i += 1;
      if (stack.length <= 1) continue;
      closedFrame = stack.pop()!;
      closedFrame.branches.push(closedFrame.currentBranch);
      isGroupClose = true;
      atom = { kind: "group" };
    } else if (ch === "|") {
      i += 1;
      frame.hasAlternation = true;
      frame.branches.push(frame.currentBranch);
      frame.currentBranch = [];
      frame.unboundedInSeq = 0;
      frame.dotStarCount = 0;
      continue;
    } else if (ch === "^" || ch === "$") {
      i += 1;
      frame.currentBranch.push({ kind: "anchor" });
      continue;
    } else {
      i += 1;
      isConcreteLiteral = true;
      const s = makeCharSet(false);
      addCharToSet(s, ch.charCodeAt(0));
      atom = { kind: "char", charSet: s };
    }

    const q = readQuantifier(pattern, i);
    const parentFrame = stack[stack.length - 1]!;
    if (q) {
      i = q.nextPos;
      if (q.repeating) parentFrame.hasQuantifier = true;
      if (q.large) parentFrame.hasLargeQuantifier = true;
      if (q.unbounded) {
        parentFrame.unboundedInSeq += 1;
        if (isDot) parentFrame.dotStarCount += 1;
        if (parentFrame.unboundedInSeq >= 5 || parentFrame.dotStarCount >= 4) {
          throw new Error("正则表达式包含过多连续无界量词，存在性能风险，请简化搜索条件");
        }
      }
      if (atom) atom.nullable = q.nullable;
    } else if (isConcreteLiteral) {
      parentFrame.unboundedInSeq = 0;
      parentFrame.dotStarCount = 0;
    }

    if (isGroupClose && closedFrame) {
      const groupHasOverlap =
        closedFrame.hasOverlappingAlt ||
        (closedFrame.hasAlternation && branchesHaveOverlap(closedFrame.branches, caseSensitive));
      if (q?.large && closedFrame.hasQuantifier) {
        throw new Error("正则表达式包含嵌套量词，存在性能风险，请简化搜索条件");
      }
      if (q?.repeating && closedFrame.hasLargeQuantifier) {
        throw new Error("正则表达式包含嵌套量词，存在性能风险，请简化搜索条件");
      }
      if ((q?.large || q?.unbounded) && groupHasOverlap) {
        throw new Error("正则表达式包含重复的重叠分支，存在性能风险，请简化搜索条件");
      }
      if (closedFrame.hasQuantifier) {
        parentFrame.hasQuantifier = true;
      }
      if (closedFrame.hasLargeQuantifier) {
        parentFrame.hasLargeQuantifier = true;
      }
      if (groupHasOverlap && (!q || (!q.repeating && q.nullable))) {
        parentFrame.hasOverlappingAlt = true;
      }
      if (q?.repeating) {
        parentFrame.hasQuantifier = true;
      }
      parentFrame.currentBranch.push(
        closedFrame.branches.length === 1 && !q?.repeating && closedFrame.branches[0]!.length === 1
          ? closedFrame.branches[0]![0]!
          : { kind: "group", nullable: q?.nullable }
      );
    } else if (atom) {
      parentFrame.currentBranch.push(atom);
    }
  }
}

export function createSearchPattern(query: string, options: ProjectContentSearchOptions): RegExp {
  if (options.regex) assertSafeSearchRegex(query, Boolean(options.caseSensitive));
  const pattern = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const baseFlags = options.caseSensitive ? "gm" : "gim";
  try {
    return new RegExp(pattern, `${baseFlags}u`);
  } catch (err) {
    if (!options.regex || !(err instanceof SyntaxError)) throw err;
    // Allow common non-Unicode identity escapes (e.g. `\-` / `\_`) accepted by ripgrep.
    return new RegExp(pattern, baseFlags);
  }
}

export function createGlobFilter(input?: string): (file: SearchFile) => boolean {
  const patterns = (input ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  const defaultMatch = patterns.every((g) => g.startsWith("!"));
  return (file) => {
    let included = defaultMatch;
    for (const raw of patterns) {
      const exclude = raw.startsWith("!");
      const glob = exclude ? raw.slice(1) : raw;
      const value = glob.includes("/") ? file.relativePath : file.name;
      if (matchesGlob(value, glob.replace(/^\//, ""))) included = !exclude;
    }
    return included;
  };
}

export function matchExcerpt(line: string, start: number, end: number) {
  let from = Math.max(0, start - 80);
  if (from > 0 && /[\uDC00-\uDFFF]/.test(line[from])) from--;
  let to = Math.min(line.length, from + 320);
  if (to < line.length && /[\uDC00-\uDFFF]/.test(line[to])) to++;
  const prefix = from ? "…" : "";
  return {
    text: prefix + line.slice(from, to) + (to < line.length ? "…" : ""),
    matchStart: prefix.length + start - from,
    matchEnd: prefix.length + Math.min(end, to) - from,
  };
}
