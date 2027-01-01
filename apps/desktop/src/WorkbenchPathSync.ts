import { basename } from "node:path";
import { canonicalPathsEqualSync, toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import type { WorkbenchGroupSnapshot, WorkbenchSerializedTab } from "@veloom/shared/WorkbenchWindowTypes.js";
import { pickNextActiveTabId } from "./WorkbenchWindowFactory.js";

export interface WorkbenchPathChange {
  from: string;
  to: string;
}

function isSameOrInsidePath(candidatePath: string, prefixPath: string): boolean {
  if (canonicalPathsEqualSync(candidatePath, prefixPath)) return true;
  return toProjectRelativePosixPath(prefixPath, candidatePath) !== null;
}

function remapPathPrefix(candidatePath: string, fromPath: string, toPath: string): string | null {
  if (canonicalPathsEqualSync(candidatePath, fromPath)) return toPath;
  const rel = toProjectRelativePosixPath(fromPath, candidatePath);
  if (!rel) return null;
  const sep = toPath.includes("\\") && !toPath.includes("/") ? "\\" : "/";
  const trimmedTo = toPath.replace(/[\\/]+$/, "");
  const joinedRel = sep === "\\" ? rel.replaceAll("/", "\\") : rel;
  return `${trimmedTo}${sep}${joinedRel}`;
}

export function reconcileWorkbenchGroupPaths(
  group: WorkbenchGroupSnapshot,
  projectRoot: string,
  changes: readonly WorkbenchPathChange[],
  bumpRevision: () => number
): boolean {
  if (changes.length === 0) return false;
  if (!group.projectRoot || !canonicalPathsEqualSync(group.projectRoot, projectRoot)) return false;

  let changed = false;
  const nextTabs: WorkbenchSerializedTab[] = group.tabs.map((tab) => {
    if (tab.kind !== "preview") return tab;
    for (const change of changes) {
      const nextPath = remapPathPrefix(tab.entry.path, change.from, change.to);
      if (!nextPath || canonicalPathsEqualSync(nextPath, tab.entry.path)) continue;
      const oldTabId = tab.id;
      const nextTabId = `preview:${nextPath}`;
      const nextRel =
        toProjectRelativePosixPath(projectRoot, nextPath) ?? tab.entry.relativePath.replaceAll("\\", "/");
      const nextName = basename(nextPath) || tab.entry.name;
      if (group.activeTabId === oldTabId) {
        group.activeTabId = nextTabId;
      }
      changed = true;
      return {
        ...tab,
        id: nextTabId,
        title: nextName,
        entry: {
          ...tab.entry,
          name: nextName,
          path: nextPath,
          relativePath: nextRel,
        },
      };
    }
    return tab;
  });

  if (changed) {
    group.tabs = nextTabs;
    group.revision = bumpRevision();
  }
  return changed;
}

export function removeDeletedPathFromWorkbenchGroup(
  group: WorkbenchGroupSnapshot,
  projectRoot: string,
  deletedPath: string,
  bumpRevision: () => number
): boolean {
  if (!group.projectRoot || !canonicalPathsEqualSync(group.projectRoot, projectRoot)) return false;

  let firstRemovedIdx = -1;
  const remaining: WorkbenchSerializedTab[] = [];
  for (let i = 0; i < group.tabs.length; i += 1) {
    const tab = group.tabs[i]!;
    if (tab.kind === "preview" && isSameOrInsidePath(tab.entry.path, deletedPath)) {
      if (firstRemovedIdx === -1) firstRemovedIdx = i;
      continue;
    }
    remaining.push(tab);
  }
  if (firstRemovedIdx === -1) return false;
  group.tabs = remaining;
  group.activeTabId = pickNextActiveTabId(remaining, group.activeTabId, firstRemovedIdx);
  group.revision = bumpRevision();
  return true;
}

export function reconcileHubGroupsPathChanges(
  mainGroup: WorkbenchGroupSnapshot,
  detached: Iterable<{ group: WorkbenchGroupSnapshot }>,
  projectRoot: string,
  changes: readonly WorkbenchPathChange[],
  bumpRevision: () => number
): boolean {
  let any = reconcileWorkbenchGroupPaths(mainGroup, projectRoot, changes, bumpRevision);
  for (const record of detached) {
    if (reconcileWorkbenchGroupPaths(record.group, projectRoot, changes, bumpRevision)) any = true;
  }
  return any;
}

export function removeDeletedPathFromHubGroups(
  mainGroup: WorkbenchGroupSnapshot,
  detached: Iterable<{ group: WorkbenchGroupSnapshot }>,
  projectRoot: string,
  deletedPath: string,
  bumpRevision: () => number
): boolean {
  let any = removeDeletedPathFromWorkbenchGroup(mainGroup, projectRoot, deletedPath, bumpRevision);
  for (const record of detached) {
    if (removeDeletedPathFromWorkbenchGroup(record.group, projectRoot, deletedPath, bumpRevision)) any = true;
  }
  return any;
}
