import { readdir } from "node:fs/promises";
import { extname, join, matchesGlob, relative, sep } from "node:path";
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

export async function listSearchFiles(root: string): Promise<SearchFile[]> {
  const files: SearchFile[] = [];
  const matcher = await loadGitignoreMatcher(root);
  const directories: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (directories.length && files.length < MAX_SEARCH_FILES) {
    const { dir, depth } = directories.pop()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= MAX_SEARCH_FILES) break;
      if (entry.name.startsWith(".") || SKIP_SEARCH_DIRS.has(entry.name)) continue;
      if (isCloudPlaceholderName(entry.name)) continue;
      const path = join(dir, entry.name);
      const relPosix = relative(root, path).split(sep).join("/");
      if (matcher.isIgnored(relPosix, entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        if (depth < MAX_SEARCH_DEPTH) directories.push({ dir: path, depth: depth + 1 });
      } else if (entry.isFile()) {
        const placeholder = await detectCloudPlaceholder(path, entry.name);
        if (placeholder.isPlaceholder) continue;
        files.push({
          path,
          relativePath: relPosix,
          name: entry.name,
          ext: extname(entry.name).toLowerCase(),
        });
      }
    }
  }
  return files;
}

function assertSafeSearchRegex(pattern: string): void {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`正则表达式过长（超过 ${MAX_REGEX_LENGTH} 字符上限）`);
  }
  // Reject classic catastrophic backtracking constructs (nested quantifiers like `(a+)+`, `(a*)*`, `(a|aa)+`)
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) {
    throw new Error("正则表达式包含嵌套量词，存在性能风险，请简化搜索条件");
  }
}

export function createSearchPattern(query: string, options: ProjectContentSearchOptions): RegExp {
  if (options.regex) assertSafeSearchRegex(query);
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
