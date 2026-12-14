import { readdir } from "node:fs/promises";
import { extname, join, matchesGlob, relative, sep } from "node:path";
import type { ProjectContentSearchOptions } from "../../../packages/shared/src/Types.js";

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

export async function listSearchFiles(root: string): Promise<SearchFile[]> {
  const files: SearchFile[] = [];
  const directories = [root];
  while (directories.length) {
    const dir = directories.pop()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP_SEARCH_DIRS.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) directories.push(path);
      else if (entry.isFile()) {
        files.push({
          path,
          relativePath: relative(root, path).split(sep).join("/"),
          name: entry.name,
          ext: extname(entry.name).toLowerCase(),
        });
      }
    }
  }
  return files;
}

export function createSearchPattern(query: string, options: ProjectContentSearchOptions): RegExp {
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
