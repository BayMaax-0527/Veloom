import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import {
  type DocumentScope,
  documentIdentity,
  resolveAuthorizedReadTarget,
} from "@veloom/shared/DocumentReader.js";
import { formatNumberedFileSlice } from "@veloom/shared/OutputWindowing.js";
import { readEditableText, resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import { checkBlockedProjectTarget, isPrunedSensitiveDir } from "./WorkspaceToolsWriteOps.js";

interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", ".turbo"]);

function globPatternToRegExp(pattern: string, anchored: boolean): RegExp {
  let expr = anchored ? "^" : "(?:^|/)";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          expr += "(?:.*/)?";
          i += 2;
        } else {
          expr += ".*";
          i += 1;
        }
      } else {
        expr += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      expr += "[^/]";
      continue;
    }
    if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      expr += `\\${ch}`;
      continue;
    }
    expr += ch;
  }
  expr += "(?:/.*)?$";
  return new RegExp(expr);
}

export function compileGitignoreRules(rawText: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1).trim();
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    } else if (line.includes("/")) {
      anchored = true;
    }
    if (!line) continue;
    rules.push({
      negated,
      dirOnly,
      anchored,
      regex: globPatternToRegExp(line, anchored),
    });
  }
  return rules;
}

export interface GitignoreMatcher {
  isIgnored: (relPathPosix: string, isDirectory: boolean) => boolean;
}

export async function loadGitignoreMatcher(projectRoot: string): Promise<GitignoreMatcher> {
  let rules: GitignoreRule[] = [];
  try {
    const raw = await readFile(join(projectRoot, ".gitignore"), "utf8");
    rules = compileGitignoreRules(raw);
  } catch {
    rules = [];
  }
  return {
    isIgnored(relPathPosix: string, isDirectory: boolean): boolean {
      if (!rules.length) return false;
      const clean = relPathPosix.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!clean) return false;
      let ignored = false;
      for (const rule of rules) {
        if (rule.dirOnly && !isDirectory) {
          // Still match files nested inside an ignored directory.
          const parts = clean.split("/");
          const parentDir = parts.slice(0, -1).join("/");
          if (!parentDir || !rule.regex.test(parentDir)) continue;
        } else if (!rule.regex.test(clean)) {
          continue;
        }
        ignored = !rule.negated;
      }
      return ignored;
    },
  };
}

function compileUserGlob(pattern: string): RegExp {
  const clean = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean === "*" || clean === "**" || clean === "**/*") return /.+/;
  const anchored = clean.includes("/");
  let expr = anchored ? "^" : "(?:^|/)";
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          expr += "(?:.*/)?";
          i += 2;
        } else {
          expr += ".*";
          i += 1;
        }
      } else {
        expr += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      expr += "[^/]";
      continue;
    }
    if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      expr += `\\${ch}`;
      continue;
    }
    expr += ch;
  }
  expr += "$";
  return new RegExp(expr, process.platform === "win32" ? "i" : "");
}

export interface GlobProjectFilesOptions {
  pattern: string;
  subdir?: string;
  maxResults?: number;
  includeHidden?: boolean;
  dataDir?: string | null;
  protectedFilePatterns?: string[];
  signal?: AbortSignal;
}

export interface GlobFileMatch {
  path: string;
  size: number;
  mtimeMs: number;
}

export async function globProjectFiles(
  projectRoot: string,
  options: GlobProjectFilesOptions
): Promise<{ files: GlobFileMatch[]; truncated: boolean; scanned: number }> {
  const maxResults = Math.max(1, Math.min(500, Math.floor(Number(options.maxResults) || 200)));
  const maxScan = 12_000;
  const baseDir = options.subdir?.trim()
    ? await resolveProjectPath(projectRoot, options.subdir.trim())
    : projectRoot;
  const matcher = await loadGitignoreMatcher(projectRoot);
  const regex = compileUserGlob(options.pattern);
  const matches: GlobFileMatch[] = [];
  let scanned = 0;
  let truncated = false;

  const walk = async (dir: string, depth: number): Promise<void> => {
    options.signal?.throwIfAborted();
    if (depth > 20 || scanned >= maxScan) {
      truncated = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= maxScan) {
        truncated = true;
        return;
      }
      if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
      if (!options.includeHidden && entry.name.startsWith(".")) continue;
      const fullPath = join(dir, entry.name);
      const relPosix = relative(projectRoot, fullPath).split(sep).join("/");
      if (matcher.isIgnored(relPosix, entry.isDirectory())) continue;
      if (entry.isDirectory()) {
        if (isPrunedSensitiveDir(fullPath, projectRoot, options.dataDir)) continue;
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        scanned += 1;
        if (!regex.test(relPosix)) continue;
        if (
          checkBlockedProjectTarget({
            targetPath: fullPath,
            projectRoot,
            dataDir: options.dataDir,
            protectedFilePatterns: options.protectedFilePatterns,
          }).blocked
        ) {
          continue;
        }
        try {
          const info = await stat(fullPath);
          matches.push({ path: relPosix, size: info.size, mtimeMs: Math.round(info.mtimeMs) });
        } catch {
          // ignore racing delete
        }
      }
    }
  };

  await walk(baseDir, 0);
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  if (matches.length > maxResults) {
    truncated = true;
    return { files: matches.slice(0, maxResults), truncated, scanned };
  }
  return { files: matches, truncated, scanned };
}

export const GLOB_PROJECT_FILES_TOOL = {
  name: "glob_project_files",
  kind: "search",
  concurrencySafe: true,
  description:
    "Find files inside the project matching a glob pattern (e.g. '**/*.ts', 'src/**/*.tsx', '*.xlsx'). Respects .gitignore, skips node_modules/.git, excludes protected secret files, and sorts matches by most recently modified first.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern relative to project root (e.g. '**/*.md')" },
      subdir: { type: "string", description: "Optional subdirectory to scope the search" },
      maxResults: {
        type: "number",
        description: "Maximum files to return (default 200, max 500)",
      },
      includeHidden: {
        type: "boolean",
        description: "Include dotfiles/directories (default false)",
      },
    },
    required: ["pattern"],
  },
} as const;

export async function executeReadProjectFileTool(
  args: Record<string, unknown>,
  ctx: {
    projectRoot: string;
    authorizedLocalPaths?: ReadonlySet<string>;
    trustedExternalReadDirs?: string[];
    readOnlyMountDirs?: readonly string[];
    protectedFilePatterns?: string[];
    dataDir?: string | null;
    documentScopes?: ReadonlyMap<string, DocumentScope>;
    signal?: AbortSignal;
  }
): Promise<ApiToolExecResult> {
  let targetPath: string;
  const mergedExternalDirs = [...(ctx.trustedExternalReadDirs ?? []), ...(ctx.readOnlyMountDirs ?? [])];
  try {
    targetPath = await resolveAuthorizedReadTarget({
      rawPath: String(args.path ?? ""),
      projectRoot: ctx.projectRoot,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      trustedExternalReadDirs: mergedExternalDirs.length > 0 ? mergedExternalDirs : undefined,
      protectedFilePatterns: ctx.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
  } catch (err) {
    return {
      outputText: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
  const placeholder = await detectCloudPlaceholder(targetPath);
  if (placeholder.isPlaceholder) {
    return {
      outputText:
        "目标文件为云盘未下载占位文件（iCloud/OneDrive），请先在系统访达/资源管理器中下载到本地后再读取。",
      isError: true,
    };
  }
  const bound = ctx.documentScopes?.get(targetPath);
  if (bound?.allowedNodeIds) {
    return { outputText: "仅授权所选导图分支，请使用 veloom_read_document", isError: true };
  }
  const editable = await readEditableText(targetPath);
  const rawContent = editable.content;
  if (bound) {
    const current = await documentIdentity(targetPath, ctx.signal);
    if ((bound.sourceId && current.sourceId !== bound.sourceId) || current.revision !== bound.revision) {
      return { outputText: "附件已变化，请重新选择", isError: true };
    }
  }
  const parseOptionalNum = (val: unknown): number | undefined => {
    if (val === undefined || val === null) return undefined;
    if (typeof val === "string" && val.trim() === "") return undefined;
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
  };
  const sliced = formatNumberedFileSlice(rawContent, {
    startLine: parseOptionalNum(args.startLine),
    endLine: parseOptionalNum(args.endLine),
    lineNumbers: args.lineNumbers === true,
    offset: parseOptionalNum(args.offset),
    maxChars: parseOptionalNum(args.maxChars),
  });
  const suffix =
    args.lineNumbers === true || args.includeRevision === true ? `\n[revision: ${editable.revision}]` : "";
  return {
    outputText: `${sliced.text}${suffix}`,
    revision: editable.revision,
    locations: [{ path: targetPath }],
  };
}

export async function executeGlobProjectFilesTool(
  projectRoot: string,
  args: Record<string, unknown>,
  options?: { dataDir?: string | null; protectedFilePatterns?: string[]; signal?: AbortSignal }
): Promise<ApiToolExecResult> {
  const res = await globProjectFiles(projectRoot, {
    pattern: String(args.pattern ?? "*"),
    subdir: typeof args.subdir === "string" ? args.subdir : undefined,
    maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined,
    includeHidden: Boolean(args.includeHidden),
    dataDir: options?.dataDir,
    protectedFilePatterns: options?.protectedFilePatterns,
    signal: options?.signal,
  });
  return { outputText: JSON.stringify(res) };
}
