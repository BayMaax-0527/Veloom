import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve, win32 as win32Path } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  ProjectContentSearchFileGroup,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
} from "@veloom/shared/Types.js";
import { isContainedPathForPlatform, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import {
  createGlobFilter,
  createSearchPattern,
  listSearchFiles,
  matchExcerpt,
  type SearchFile,
} from "./DocumentSearch.js";
import {
  groupRichHitsForProjectSearch,
  isBinaryOfficeOrRichFile,
  searchWorkspaceRichDocs,
} from "./FullTextIndexer.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { findExecutable } from "./ProjectTerminalManager.js";
import { checkBlockedProjectTarget, isPrunedSensitiveDir } from "./WorkspaceToolsWriteOps.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".veloom",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

function normalizeRelPath(root: string, filePath: string): string {
  const rel = safeRelativeInsideRoot(root, filePath) ?? relative(root, filePath);
  return rel.replace(/\\/g, "/");
}

interface RipgrepJsonEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    line_number?: number;
    lines?: { text?: string };
    submatches?: Array<{ start: number; end: number }>;
  };
}

export interface ProjectScan {
  files: SearchFile[];
  signal: AbortSignal;
}

export function resolveRipgrepCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === "win32") {
    const profile = env.USERPROFILE?.trim() || homedir();
    const localAppData =
      env.LOCALAPPDATA?.trim() || (profile ? win32Path.join(profile, "AppData", "Local") : "");
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const choco = env.ChocolateyInstall?.trim() || "C:\\ProgramData\\chocolatey";
    return Array.from(
      new Set(
        [
          profile ? win32Path.join(profile, "scoop", "shims", "rg.exe") : "",
          profile ? win32Path.join(profile, ".cargo", "bin", "rg.exe") : "",
          localAppData ? win32Path.join(localAppData, "Microsoft", "WinGet", "Links", "rg.exe") : "",
          win32Path.join(choco, "bin", "rg.exe"),
          win32Path.join(programFiles, "ripgrep", "rg.exe"),
        ].filter(Boolean)
      )
    );
  }
  return ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg", join(homedir(), ".cargo", "bin", "rg")];
}

export async function searchProjectContent(
  safeRoot: string,
  rawQuery: string,
  opts: ProjectContentSearchOptions = {},
  scan?: ProjectScan,
  security?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<ProjectContentSearchResult> {
  const query = rawQuery.trim();
  if (!query) {
    return { query: "", files: [], totalMatches: 0, truncated: false, engine: "node" };
  }

  const searchRoot = opts.subdir?.trim() ? resolve(safeRoot, opts.subdir.trim()) : safeRoot;
  const effectiveRoot =
    isContainedPathForPlatform(searchRoot, safeRoot, process.platform) && existsSync(searchRoot)
      ? searchRoot
      : safeRoot;
  const maxMatches = Math.max(1, Math.min(500, Math.floor(opts.maxMatches ?? 250)));
  const rgBin = findExecutable("rg", [
    ...resolveRipgrepCandidates(),
    ...getLoginShellPathDirs().map((d) => join(d, process.platform === "win32" ? "rg.exe" : "rg")),
  ]);
  scan?.signal.throwIfAborted();
  let baseResult: ProjectContentSearchResult;
  if (rgBin) {
    try {
      baseResult = await searchWithRipgrep(
        rgBin,
        safeRoot,
        query,
        opts,
        maxMatches,
        effectiveRoot,
        scan?.signal,
        security
      );
    } catch (err) {
      if (scan?.signal.aborted) throw err;
      baseResult = await searchWithNodeFallback(
        safeRoot,
        query,
        opts,
        maxMatches,
        effectiveRoot,
        scan,
        security
      );
    }
  } else {
    baseResult = await searchWithNodeFallback(
      safeRoot,
      query,
      opts,
      maxMatches,
      effectiveRoot,
      scan,
      security
    );
  }
  if (opts.filesOnly) {
    for (const group of baseResult.files) {
      group.matches = group.matches.slice(0, 1);
    }
  }

  if (!baseResult.truncated && !scan?.signal.aborted) {
    const remaining = maxMatches - baseResult.totalMatches;
    try {
      const scopedFiles =
        effectiveRoot !== safeRoot
          ? (scan?.files ?? (await listSearchFiles(safeRoot, { accept: isBinaryOfficeOrRichFile }))).filter(
              (f) => isContainedPathForPlatform(f.path, effectiveRoot, process.platform)
            )
          : scan?.files;
      const richHits = await searchWorkspaceRichDocs(safeRoot, query, {
        ...opts,
        onlyBinaryOffice: true,
        signal: scan?.signal,
        maxHits: remaining + 1,
        ...(opts.filesOnly ? { maxHitsPerFile: 1 } : {}),
        ...(scopedFiles ? { files: scopedFiles } : {}),
      });
      const visible = richHits
        .filter(
          (h) =>
            !checkBlockedProjectTarget({
              targetPath: h.filePath,
              projectRoot: safeRoot,
              dataDir: security?.dataDir,
              protectedFilePatterns: security?.protectedFilePatterns,
            }).blocked
        )
        .slice(0, remaining);
      baseResult.files.push(...groupRichHitsForProjectSearch(visible));
      baseResult.files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      baseResult.totalMatches += visible.length;
      baseResult.truncated = richHits.length > remaining;
    } catch (err) {
      // Preserve valid ripgrep matches when a Rust-only regex syntax (e.g. inline `(?i)`) is unsupported by JS RegExp.
      if (!(baseResult.engine === "rg" && opts.regex && err instanceof SyntaxError)) throw err;
    }
  }

  return baseResult;
}

function searchWithRipgrep(
  rgBin: string,
  safeRoot: string,
  query: string,
  opts: ProjectContentSearchOptions,
  maxMatches: number,
  searchTarget = safeRoot,
  signal?: AbortSignal,
  security?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<ProjectContentSearchResult> {
  return new Promise((resolveResult, rejectResult) => {
    const args: string[] = [
      "--json",
      "--line-number",
      "--column",
      "--max-filesize",
      "2M",
      "--glob",
      "!.git",
      "--glob",
      "!node_modules",
      "--glob",
      "!dist",
      "--glob",
      "!.ssh/**",
      "--glob",
      "!.aws/**",
      "--glob",
      "!.gnupg/**",
      "--glob",
      "!.kube/**",
      "--glob",
      "!.config/gh/**",
      "--glob",
      "!Library/Keychains/**",
    ];
    if (security?.dataDir) {
      const relData = safeRelativeInsideRoot(safeRoot, security.dataDir);
      if (relData && relData !== "." && !relData.startsWith("..")) {
        args.push("--glob", `!${relData.replace(/\\/g, "/")}/**`);
      }
    }
    if (!opts.caseSensitive) args.push("--ignore-case");
    if (!opts.regex) args.push("--fixed-strings");
    const ctxLines =
      typeof opts.contextLines === "number" && Number.isFinite(opts.contextLines)
        ? Math.max(0, Math.min(5, Math.floor(opts.contextLines)))
        : 0;
    if (opts.filesOnly) args.push("-m", "1");
    if (ctxLines > 0 && !opts.filesOnly) args.push("-C", String(ctxLines));
    if (opts.glob?.trim()) {
      for (const part of opts.glob
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        args.push("--glob", part);
      }
    }
    args.push("--", query, searchTarget);

    const child = spawn(rgBin, args, {
      cwd: safeRoot,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const byFile = new Map<string, ProjectContentSearchFileGroup>();
    let totalMatches = 0;
    let truncated = false;
    let buffer = "";
    let stderr = "";
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (err) {
        rejectResult(err);
        return;
      }
      const files = Array.from(byFile.values()).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      resolveResult({ query, files, totalMatches, truncated, engine: "rg" });
    };

    const terminateChild = () => {
      killProcessTree(child, 500);
    };

    const timer = setTimeout(() => {
      truncated = true;
      terminateChild();
      finish();
    }, 8000);

    const abort = () => {
      terminateChild();
      finish(signal?.reason instanceof Error ? signal.reason : new Error("搜索已取消"));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    const processLine = (line: string) => {
      if (settled) return;
      if (!line.trim()) return;
      let parsed: RipgrepJsonEvent;
      try {
        parsed = JSON.parse(line) as RipgrepJsonEvent;
      } catch {
        return;
      }
      if (parsed.type !== "match" && !(ctxLines > 0 && !opts.filesOnly && parsed.type === "context")) return;
      const data = parsed.data;
      const filePath = data?.path?.text;
      const lineNum = data?.line_number;
      const lineTextRaw = data?.lines?.text ?? "";
      if (!filePath || !lineNum) return;

      const lineText = lineTextRaw.replace(/\r?\n$/, "");
      if (truncated || isBinaryOfficeOrRichFile(basename(filePath), extname(filePath))) return;
      if (
        checkBlockedProjectTarget({
          targetPath: filePath,
          projectRoot: safeRoot,
          dataDir: security?.dataDir,
          protectedFilePatterns: security?.protectedFilePatterns,
        }).blocked
      ) {
        return;
      }
      if (parsed.type === "context") {
        let group = byFile.get(filePath);
        if (!group) {
          group = { filePath, relativePath: normalizeRelPath(safeRoot, filePath), matches: [] };
          byFile.set(filePath, group);
        }
        group.matches.push({
          line: lineNum,
          column: 1,
          text: lineText.slice(0, 240),
          matchStart: 0,
          matchEnd: 0,
          isContext: true,
          location: { kind: "line", line: lineNum, column: 1, length: 0 },
        });
        return;
      }
      const bytes = Buffer.from(lineText);
      let previousByte = 0;
      let previousIndex = 0;
      for (const match of data?.submatches ?? []) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          terminateChild();
          return;
        }
        const start = previousIndex + bytes.toString("utf8", previousByte, match.start).length;
        const end = start + bytes.toString("utf8", match.start, match.end).length;
        previousByte = match.end;
        previousIndex = end;
        let group = byFile.get(filePath);
        if (!group) {
          group = { filePath, relativePath: normalizeRelPath(safeRoot, filePath), matches: [] };
          byFile.set(filePath, group);
        }
        group.matches.push({
          line: lineNum,
          column: start + 1,
          ...matchExcerpt(lineText, start, end),
          location: { kind: "line", line: lineNum, column: start + 1, length: end - start },
        });
        totalMatches++;
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1 && !truncated) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      // rg exit code 0 = matches found, 1 = no matches, 2 = error (e.g., invalid regex)
      if (code === 2 && !truncated && totalMatches === 0) {
        finish(new Error(stderr.trim() || "搜索表达式无效"));
      } else {
        finish();
      }
    });
  });
}

async function searchWithNodeFallback(
  safeRoot: string,
  query: string,
  opts: ProjectContentSearchOptions,
  maxMatches: number,
  effectiveRoot = safeRoot,
  scan?: ProjectScan,
  security?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<ProjectContentSearchResult> {
  const files: ProjectContentSearchFileGroup[] = [];
  let totalMatches = 0;
  let truncated = false;
  const matcher = createSearchPattern(query, opts);
  const include = createGlobFilter(opts.glob);
  const ctxLines =
    typeof opts.contextLines === "number" && Number.isFinite(opts.contextLines)
      ? Math.max(0, Math.min(5, Math.floor(opts.contextLines)))
      : 0;
  scan?.signal.throwIfAborted();
  for (const file of scan?.files ?? (await listSearchFiles(safeRoot))) {
    scan?.signal.throwIfAborted();
    if (effectiveRoot !== safeRoot && !isContainedPathForPlatform(file.path, effectiveRoot, process.platform))
      continue;
    if (!include(file) || isBinaryOfficeOrRichFile(file.name, file.ext)) continue;
    if (
      file.relativePath
        .split("/")
        .slice(0, -1)
        .some((part) => SKIP_DIRS.has(part))
    )
      continue;
    if (isPrunedSensitiveDir(file.path, safeRoot, security?.dataDir)) continue;
    if (
      checkBlockedProjectTarget({
        targetPath: file.path,
        projectRoot: safeRoot,
        dataDir: security?.dataDir,
        protectedFilePatterns: security?.protectedFilePatterns,
      }).blocked
    ) {
      continue;
    }
    const info = await stat(file.path).catch(() => null);
    if (!info || info.size > 2 * 1024 * 1024) continue;
    const placeholder = await detectCloudPlaceholder(file.path, file.name).catch(() => ({
      isPlaceholder: false,
    }));
    if (placeholder.isPlaceholder) continue;
    scan?.signal.throwIfAborted();
    const bytes = await readFile(file.path, { signal: scan?.signal }).catch(() => null);
    if (!bytes || bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const matches: ProjectContentSearchFileGroup["matches"] = [];
    const emittedContextLines = new Set<number>();
    let matchedFile = false;
    for (let i = 0; i < lines.length && !truncated; i++) {
      for (const match of lines[i].matchAll(matcher)) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          break;
        }
        if (ctxLines > 0 && !opts.filesOnly) {
          for (let c = Math.max(0, i - ctxLines); c < i; c += 1) {
            if (!emittedContextLines.has(c)) {
              emittedContextLines.add(c);
              matches.push({
                line: c + 1,
                column: 1,
                text: lines[c]!.slice(0, 240),
                matchStart: 0,
                matchEnd: 0,
                isContext: true,
                location: { kind: "line", line: c + 1, column: 1, length: 0 },
              });
            }
          }
        }
        emittedContextLines.add(i);
        matches.push({
          line: i + 1,
          column: match.index + 1,
          ...matchExcerpt(lines[i], match.index, match.index + match[0].length),
          location: { kind: "line", line: i + 1, column: match.index + 1, length: match[0].length },
        });
        totalMatches++;
        matchedFile = true;
        if (opts.filesOnly) break;
      }
      if (matchedFile && opts.filesOnly) break;
    }
    if (matches.length) files.push({ filePath: file.path, relativePath: file.relativePath, matches });
    if (truncated) break;
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { query, files, totalMatches, truncated, engine: "node" };
}

export async function executeSearchProjectFilesTool(
  projectRoot: string,
  args: Record<string, unknown>,
  security?: { dataDir?: string | null; protectedFilePatterns?: string[] }
): Promise<ApiToolExecResult> {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) return { outputText: "请提供搜索关键词 query", isError: true };
  const maxResults = Math.max(1, Math.min(100, Number(args.maxResults) || 40));
  const res = await searchProjectContent(
    projectRoot,
    query,
    {
      regex: Boolean(args.regex),
      caseSensitive: Boolean(args.caseSensitive),
      ...(typeof args.glob === "string" && args.glob.trim() ? { glob: args.glob.trim() } : {}),
      ...(typeof args.subdir === "string" && args.subdir.trim() ? { subdir: args.subdir.trim() } : {}),
      ...(typeof args.contextLines === "number" ? { contextLines: args.contextLines } : {}),
      ...(args.filesOnly === true ? { filesOnly: true } : {}),
      maxMatches: maxResults + 20,
    },
    undefined,
    security
  );
  const safeMatches: Array<{ path: string; line: number; preview: string; location?: unknown }> = [];
  for (const file of res.files) {
    if (
      checkBlockedProjectTarget({
        targetPath: file.filePath,
        projectRoot,
        dataDir: security?.dataDir,
        protectedFilePatterns: security?.protectedFilePatterns,
      }).blocked
    ) {
      continue;
    }
    for (const m of file.matches) {
      safeMatches.push({ path: file.relativePath, line: m.line, preview: m.text, location: m.location });
      if (safeMatches.length >= maxResults) break;
    }
    if (safeMatches.length >= maxResults) break;
  }
  return {
    outputText: JSON.stringify(
      {
        query,
        engine: res.engine,
        totalReturned: safeMatches.length,
        truncated: res.truncated || safeMatches.length >= maxResults,
        matches: safeMatches,
      },
      null,
      2
    ),
  };
}
