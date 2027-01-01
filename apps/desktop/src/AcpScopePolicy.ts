/**
 * Symlink-aware workspace boundary and tool-call path policy for Veloom.
 *
 * Adapted in part from T3 Code's ACP client policy (`pingdotgg/t3code`, MIT License)
 * to serve as Veloom's shared boundary evaluation layer across Direct API and ACP
 * without replacing Veloom's TaskAccess (`ask` / `assist` / `full`) or native CLI modes.
 */
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { isContainedPath } from "@veloom/shared/SensitivePathRules.js";

/**
 * Every path touched by a tool call, or `"unknown"` when any part cannot be
 * reliably extracted or exceeds `MAX_SCOPE_CHANGED_PATHS`. Unknown paths are
 * fail-closed and never auto-approved by workspace containment checks.
 */
export type ScopeChangedPaths = ReadonlyArray<string> | "unknown";

export const MAX_SCOPE_CHANGED_PATHS = 256;

export const RAW_INPUT_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "file",
  "filename",
  "targetPath",
  "target_path",
  "target_file",
  "targetFile",
  "sourcePath",
  "source_path",
  "old_path",
  "new_path",
  "oldPath",
  "newPath",
  "from",
  "to",
  "destination",
  "dest",
  "directory",
  "dir",
  "cwd",
] as const;

const RAW_INPUT_NESTED_KEYS = ["arguments", "args", "params", "input"] as const;
const MAX_RAW_INPUT_DEPTH = 4;

export type EffectiveToolScope =
  | "in_workspace_read"
  | "in_workspace_write"
  | "trusted_external_read"
  | "outside_workspace"
  | "execute"
  | "unknown";

export interface ScopeClassificationInput {
  readonly kind: string | null | undefined;
  readonly changedPaths: ScopeChangedPaths;
  readonly projectRoot: string | null;
  readonly trustedExternalReadDirs?: ReadonlyArray<string>;
  readonly extraWriteRoots?: ReadonlyArray<string>;
}

export interface ScopeClassificationResult {
  readonly scope: EffectiveToolScope;
  readonly resolvedPaths: ReadonlyArray<string>;
  readonly outsidePaths: ReadonlyArray<string>;
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Joins a relative path onto `cwd` verbatim without pre-collapsing `..` segments
 * so symlink resolution runs before lexical normalization.
 */
export function resolveScopePath(rawPath: string, cwd: string | null): string | undefined {
  if (rawPath.trim().length === 0) return undefined;
  if (isAbsolute(rawPath)) return rawPath;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(sep) ? "" : sep}${rawPath}`;
}

/**
 * Canonicalizes existing ancestors via `realpathSync.native` so symlink traversals
 * are resolved before containment checks; fails closed (`undefined`) on non-ENOENT
 * filesystem errors or dangling symlink targets.
 */
export function canonicalPathForContainment(rawPath: string): string | undefined {
  let candidate = rawPath;
  const missingSuffix: string[] = [];

  for (;;) {
    try {
      return resolve(realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    try {
      lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    const parent = dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(basename(candidate));
    candidate = parent;
  }
}

function isCheckablePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    return undefined;
  }
  if (isAbsolute(value)) return value;
  if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
  if (sep === "/" && value.includes("\\")) return undefined;
  return value;
}

export function mergeChangedPaths(
  left: ScopeChangedPaths | undefined,
  right: ScopeChangedPaths | undefined
): ScopeChangedPaths {
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === undefined || left.length === 0) return right ?? [];
  if (right === undefined || right.length === 0) return left;
  const merged = [...new Set([...left, ...right])];
  return merged.length > MAX_SCOPE_CHANGED_PATHS ? "unknown" : merged;
}

/**
 * Extracts every file path referenced by a tool call across `locations`,
 * `content` diffs (`move` / `add` / `delete` / `modify` / `copy`), and `rawInput`.
 * Any unreadable entry or unknown diff operation marks the whole result `"unknown"`.
 */
export function extractChangedPathsOfToolCall(toolCall: {
  readonly locations?: unknown;
  readonly content?: unknown;
  readonly rawInput?: unknown;
}): ScopeChangedPaths {
  const paths = new Set<string>();
  let complete = true;
  const requirePath = (value: unknown) => {
    const clean = isCheckablePath(value);
    if (clean === undefined) complete = false;
    else paths.add(clean);
  };

  const { locations, content, rawInput } = toolCall;
  if (Array.isArray(locations)) {
    for (const loc of locations) requirePath(unknownRecord(loc)?.path);
  } else if (locations !== undefined && locations !== null) {
    complete = false;
  }

  if (Array.isArray(content)) {
    for (const item of content) {
      const entry = unknownRecord(item);
      if (entry?.type === "content" || entry?.type === "terminal") continue;
      if (entry?.type !== "diff") {
        complete = false;
        continue;
      }
      if (entry.changes === undefined || entry.changes === null) {
        requirePath(entry.path);
        continue;
      }
      if (!Array.isArray(entry.changes)) {
        complete = false;
        continue;
      }
      if (entry.path !== undefined && entry.path !== null) requirePath(entry.path);
      for (const rawChange of entry.changes) {
        const change = unknownRecord(rawChange);
        switch (change?.operation) {
          case "move":
            requirePath(change.oldPath);
            requirePath(change.path);
            break;
          case "add":
          case "delete":
          case "modify":
          case "copy":
            requirePath(change.path);
            break;
          default:
            complete = false;
        }
      }
    }
  } else if (content !== undefined && content !== null) {
    complete = false;
  }

  const collectFromRawInput = (raw: unknown, depth: number) => {
    if (depth > MAX_RAW_INPUT_DEPTH) {
      complete = false;
      return;
    }
    const input = unknownRecord(raw);
    if (input === undefined) return;
    for (const key of RAW_INPUT_PATH_KEYS) {
      const val = input[key];
      if (val !== undefined && val !== null) requirePath(val);
    }
    if (Array.isArray(input.paths)) {
      for (const p of input.paths) requirePath(p);
    }
    if (Array.isArray(input.files)) {
      for (const f of input.files) {
        if (typeof f === "string") requirePath(f);
        else if (unknownRecord(f)) collectFromRawInput(f, depth + 1);
        else if (f !== undefined && f !== null) complete = false;
      }
    }
    for (const nestedKey of RAW_INPUT_NESTED_KEYS) {
      const nested = input[nestedKey];
      if (nested === undefined || nested === null) continue;
      if (unknownRecord(nested)) {
        collectFromRawInput(nested, depth + 1);
      } else if (typeof nested === "string" && nested.trim().startsWith("{")) {
        try {
          collectFromRawInput(JSON.parse(nested) as unknown, depth + 1);
        } catch {
          complete = false;
        }
      }
    }
  };
  collectFromRawInput(rawInput, 0);

  return complete && paths.size <= MAX_SCOPE_CHANGED_PATHS ? [...paths] : "unknown";
}

export function isReadOnlyToolKind(kind: string | null | undefined): boolean {
  return kind === "read" || kind === "search" || kind === "think";
}

export function isWriteToolKind(kind: string | null | undefined): boolean {
  return kind === "edit" || kind === "delete" || kind === "move";
}

function canonicalizeRoots(roots: ReadonlyArray<string>, cwd: string | null): string[] {
  const out: string[] = [];
  for (const raw of roots) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = resolveScopePath(raw.trim(), cwd);
    if (!resolved) continue;
    const canonical = canonicalPathForContainment(resolved);
    if (canonical) out.push(canonical);
  }
  return out;
}

function isWithinAnyRoot(targetPath: string, roots: ReadonlyArray<string>): boolean {
  return roots.some((root) => {
    if (isContainedPath(targetPath, root)) return true;
    const rel = relative(root, targetPath);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
  });
}

/**
 * Classifies a tool call's effective workspace scope.
 * Patches T3 Code's read gap (Veloom Redline 1): reads outside `projectRoot` and
 * `trustedExternalReadDirs` are classified as `"outside_workspace"` rather than auto-allowed.
 */
export function classifyToolScope(input: ScopeClassificationInput): ScopeClassificationResult {
  const kind = input.kind ?? "other";
  if (kind === "execute") {
    return { scope: "execute", resolvedPaths: [], outsidePaths: [] };
  }
  if (input.changedPaths === "unknown" || input.changedPaths.length === 0) {
    return { scope: "unknown", resolvedPaths: [], outsidePaths: [] };
  }

  const normalizedCwd =
    typeof input.projectRoot === "string" && input.projectRoot.trim().length > 0
      ? (resolveScopePath(input.projectRoot.trim(), process.cwd()) ?? null)
      : null;

  const projectRoots = canonicalizeRoots(
    [...(normalizedCwd ? [normalizedCwd] : []), ...(input.extraWriteRoots ?? [])],
    normalizedCwd
  );
  if (projectRoots.length === 0) {
    return { scope: "unknown", resolvedPaths: [], outsidePaths: [] };
  }

  const trustedReadRoots = canonicalizeRoots(input.trustedExternalReadDirs ?? [], normalizedCwd);

  const resolvedPaths: string[] = [];
  const outsidePaths: string[] = [];
  let usedTrustedExternalRead = false;

  for (const rawPath of input.changedPaths) {
    const joined = resolveScopePath(rawPath, normalizedCwd);
    const canonical = joined ? canonicalPathForContainment(joined) : undefined;
    if (!canonical) {
      return { scope: "unknown", resolvedPaths, outsidePaths: [...outsidePaths, rawPath] };
    }
    resolvedPaths.push(canonical);
    if (isWithinAnyRoot(canonical, projectRoots)) continue;
    if (isReadOnlyToolKind(kind) && isWithinAnyRoot(canonical, trustedReadRoots)) {
      usedTrustedExternalRead = true;
      continue;
    }
    outsidePaths.push(canonical);
  }

  if (outsidePaths.length > 0) {
    return { scope: "outside_workspace", resolvedPaths, outsidePaths };
  }
  if (isReadOnlyToolKind(kind)) {
    return {
      scope: usedTrustedExternalRead ? "trusted_external_read" : "in_workspace_read",
      resolvedPaths,
      outsidePaths: [],
    };
  }
  if (isWriteToolKind(kind)) {
    return { scope: "in_workspace_write", resolvedPaths, outsidePaths: [] };
  }
  return { scope: "unknown", resolvedPaths, outsidePaths: [] };
}

/**
 * Approving non-execute tool calls never expands shell execution privileges.
 */
export function makeNonExecuteGrants(kind: string | null | undefined): {
  grantsExecute: boolean;
} {
  return { grantsExecute: kind === "execute" };
}

/**
 * Veloom Redline 4: host auto-approval may ONLY select `allow_once` and must never
 * write persistent allowlists (`allow_always`) or trigger `plan_bypass` privilege escalation.
 */
export function selectSafeAutoAllowOption(
  options: ReadonlyArray<acp.PermissionOption>
): acp.PermissionOption | undefined {
  return options.find(
    (opt) =>
      opt.kind === "allow_once" &&
      !/plan[_-]?bypass|bypass[_-]?permissions|full[_-]?access|yolo/i.test(opt.optionId) &&
      !/always/i.test(opt.optionId)
  );
}

/**
 * Filters permission options presented to the user, removing silent elevation
 * options (`plan_bypass`, `bypass_permissions`, `full_access`, `yolo`) and suppressing
 * `allow_always` whenever remembering is disallowed.
 */
export function filterSafeUserPermissionOptions(
  options: ReadonlyArray<acp.PermissionOption>,
  allowAlways: boolean
): acp.PermissionOption[] {
  return options.filter((opt) => {
    if (/plan[_-]?bypass|bypass[_-]?permissions|full[_-]?access|yolo/i.test(opt.optionId)) return false;
    if (!allowAlways && opt.kind === "allow_always") return false;
    return (
      opt.kind === "allow_once" ||
      opt.kind === "allow_always" ||
      opt.kind === "reject_once" ||
      opt.kind === "reject_always"
    );
  });
}
