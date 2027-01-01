import type {
  CanvasDraftRecord,
  FileEntry,
  SearchLocation,
  SidechatThread,
  SubagentSummary,
} from "@veloom/shared";
import {
  isChartFileName,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "@veloom/shared/AttachmentTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import { isAudioMediaExt, isImageMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import { isPathEqualOrWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { movedPath, type ProjectPathChange } from "../app/ProjectPathChanges.js";
import { canReviewDraftFile } from "./EditorDrafts.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import {
  type ArtifactPreviewRequest,
  appendOrReplaceSoleGuideTab,
  buildFileEntryFromPath,
  createGuideTab,
  filterTabsForSession,
  type PlanPreviewRequest,
  type RightTabItem,
} from "./RightWorkbenchTypes.js";

export const ARTIFACT_TITLE_KEYS = {
  "veloom-ui": "dr.pane.artUi",
  "veloom-app": "dr.pane.artApp",
  "veloom-chart": "dr.pane.artChart",
  svg: "dr.pane.artSvg",
  html: "dr.pane.artHtml",
} as const;

export const MAX_RIGHT_BROWSER_TABS = 12;

export function getDetachableTabIds(tabs: readonly RightTabItem[]): string[] {
  return tabs.filter((tab) => tab.kind !== "guide").map((tab) => tab.id);
}

export function upsertBoundedBrowserTab(
  prev: RightTabItem[],
  tab: RightTabItem,
  currentActiveTabId: string,
  replaceGuideId?: string
): { tabs: RightTabItem[]; nextActiveId: string } {
  const targetUrl = tab.kind === "browser" ? tab.currentUrl.trim() : "";
  if (targetUrl) {
    const duplicate = prev.find((t) => t.kind === "browser" && t.currentUrl.trim() === targetUrl);
    if (duplicate) {
      return { tabs: prev, nextActiveId: duplicate.id };
    }
  }
  const browserTabs = prev.filter((t) => t.kind === "browser");
  if (browserTabs.length >= MAX_RIGHT_BROWSER_TABS) {
    const victim = browserTabs.find((t) => t.id !== currentActiveTabId) ?? browserTabs[0];
    if (victim) {
      const replaced = prev
        .filter((t) => !replaceGuideId || t.id !== replaceGuideId)
        .map((t) => (t.id === victim.id ? tab : t));
      return { tabs: replaced, nextActiveId: tab.id };
    }
  }
  if (replaceGuideId) {
    return {
      tabs: prev.map((t) => (t.id === replaceGuideId ? tab : t)),
      nextActiveId: tab.id,
    };
  }
  return { tabs: [...prev, tab], nextActiveId: tab.id };
}

export function resolveTabsAfterFileDeleted(
  snapshot: readonly RightTabItem[],
  activeTabId: string,
  activeSessionId: string | null | undefined,
  targetPath: string,
  isDirectory: boolean
): {
  changed: boolean;
  deletedPaths: string[];
  nextTabs: RightTabItem[];
  nextActiveId: string;
  createdGuide: Extract<RightTabItem, { kind: "guide" }> | null;
} {
  const matchesDeleted = (t: RightTabItem) =>
    t.kind === "preview" &&
    (isDirectory
      ? isPathEqualOrWithinRoot(t.entry.path, targetPath)
      : sameWorkspacePath(t.entry.path, targetPath));
  const deletedPaths: string[] = [];
  const remaining: RightTabItem[] = [];
  for (const tab of snapshot) {
    if (tab.kind === "preview" && matchesDeleted(tab)) deletedPaths.push(tab.entry.path);
    else remaining.push(tab);
  }
  if (deletedPaths.length === 0) {
    return {
      changed: false,
      deletedPaths,
      nextTabs: [...snapshot],
      nextActiveId: activeTabId,
      createdGuide: null,
    };
  }
  const visibleBefore = filterTabsForSession(snapshot, activeSessionId);
  const nextVisible = filterTabsForSession(remaining, activeSessionId);
  if (nextVisible.length === 0) {
    const guide = createGuideTab();
    return {
      changed: true,
      deletedPaths,
      nextTabs: [...remaining, guide],
      nextActiveId: guide.id,
      createdGuide: guide,
    };
  }
  if (nextVisible.some((t) => t.id === activeTabId)) {
    return {
      changed: true,
      deletedPaths,
      nextTabs: remaining,
      nextActiveId: activeTabId,
      createdGuide: null,
    };
  }
  const prevIdx = visibleBefore.findIndex((t) => t.id === activeTabId);
  const fallback =
    prevIdx >= 0
      ? (nextVisible[Math.max(0, Math.min(prevIdx - 1, nextVisible.length - 1))] ?? nextVisible[0]!)
      : nextVisible[0]!;
  return { changed: true, deletedPaths, nextTabs: remaining, nextActiveId: fallback.id, createdGuide: null };
}

export interface RenamedPreviewTabsOutcome {
  changed: boolean;
  nextTabs: RightTabItem[];
  nextActiveId: string | null;
  draftMigrations: Array<{ oldPath: string; newPath: string }>;
  draftClears: string[];
  renamedTabIds: Array<{ oldId: string; newId: string }>;
}

export function renamePreviewTabsForPathChange(
  tabs: readonly RightTabItem[],
  currentActiveId: string,
  projectRoot: string,
  change: ProjectPathChange
): RenamedPreviewTabsOutcome {
  let changed = false;
  let nextActiveId: string | null = null;
  const draftMigrations: Array<{ oldPath: string; newPath: string }> = [];
  const draftClears: string[] = [];
  const renamedTabIds: Array<{ oldId: string; newId: string }> = [];

  const nextTabs = tabs.map((tab) => {
    if (tab.kind !== "preview") return tab;
    const updatedPath = movedPath(tab.entry.path, change);
    if (updatedPath === tab.entry.path) return tab;
    changed = true;
    const nextTabId = `preview:${updatedPath}`;
    if (tab.dirty) {
      draftMigrations.push({ oldPath: tab.entry.path, newPath: updatedPath });
    } else {
      draftClears.push(tab.entry.path);
    }
    renamedTabIds.push({ oldId: tab.id, newId: nextTabId });
    if (currentActiveId === tab.id) nextActiveId = nextTabId;
    const nextEntry = buildFileEntryFromPath(updatedPath, projectRoot);
    return {
      ...tab,
      id: nextTabId,
      title: nextEntry.name,
      entry: nextEntry,
      dirty: tab.dirty,
    };
  });

  return { changed, nextTabs, nextActiveId, draftMigrations, draftClears, renamedTabIds };
}

export function reorderWorkbenchTabs(
  tabs: readonly RightTabItem[],
  fromIndex: number,
  toIndex: number,
  activeSessionId?: string | null
): RightTabItem[] {
  const visible = filterTabsForSession(tabs, activeSessionId);
  if (
    fromIndex < 0 ||
    fromIndex >= visible.length ||
    toIndex < 0 ||
    toIndex >= visible.length ||
    fromIndex === toIndex
  ) {
    return [...tabs];
  }
  const reorderedVisible = [...visible];
  const [moved] = reorderedVisible.splice(fromIndex, 1);
  if (!moved) return [...tabs];
  reorderedVisible.splice(toIndex, 0, moved);

  if (reorderedVisible.length === tabs.length) {
    return reorderedVisible;
  }
  const visibleIds = new Set(visible.map((t) => t.id));
  let cursor = 0;
  return tabs.map((tab) => (visibleIds.has(tab.id) ? reorderedVisible[cursor++]! : tab));
}

export function decorateVisibleWorkbenchTabs(
  tabs: readonly RightTabItem[],
  activeSessionId: string | null | undefined,
  opts: {
    activePlanReview?: PlanPreviewRequest | null;
    sidechats?: SidechatThread[];
    subagents?: SubagentSummary[];
  }
): RightTabItem[] {
  // Cached project tabs are navigation hints. Never re-expose an old title after a scope change.
  return filterTabsForSession(tabs, activeSessionId).map((tab) => {
    if (tab.kind === "files") return { ...tab, title: translate("dr.localFiles") };
    if (tab.kind === "changes") return { ...tab, title: translate("dr.pane.changesReview") };
    if (tab.kind === "plan_preview") {
      if (opts.activePlanReview && opts.activePlanReview.reviewId === tab.reviewId) {
        return {
          ...tab,
          planMarkdown: opts.activePlanReview.planMarkdown,
          summary: opts.activePlanReview.summary,
          status: opts.activePlanReview.status,
        };
      }
      return tab;
    }
    if (tab.kind === "sidechat") {
      const live = opts.sidechats?.find((s) => s.id === tab.sidechatId);
      return live ? { ...tab, title: live.title.slice(0, 36) } : tab;
    }
    if (tab.kind === "subagent") {
      const live = opts.subagents?.find((s) => s.id === tab.subagentId);
      return live ? { ...tab, title: live.name.slice(0, 36) } : tab;
    }
    return tab;
  });
}

export interface DraftStripState {
  activePreviewEntry: FileEntry | null;
  activePreviewPath: string | null;
  activePreviewSupportsDraftUi: boolean;
  activeTabHasOwnDrafts: boolean;
  externalDrafts: CanvasDraftRecord[];
}

export function computeDraftStripState(
  activeTab: RightTabItem | null,
  pendingDrafts: readonly CanvasDraftRecord[]
): DraftStripState {
  const activePreviewEntry = activeTab?.kind === "preview" ? activeTab.entry : null;
  const activePreviewPath = activePreviewEntry?.path ?? null;
  const extLower = activePreviewEntry?.ext.toLowerCase() ?? "";
  const isCsvOrTsv = extLower === ".csv" || extLower === ".tsv";
  const isOfficeOrSheet = Boolean(
    activePreviewEntry && (isOfficeDocExt(activePreviewEntry.ext) || isSpreadsheetExt(activePreviewEntry.ext))
  );
  const matchingDrafts = activePreviewPath
    ? pendingDrafts.filter((d) => sameWorkspacePath(d.filePath, activePreviewPath))
    : [];
  const activePreviewSupportsDraftUi = Boolean(
    activePreviewEntry &&
      (isMindMapFileName(activePreviewEntry.name) ||
        isCsvOrTsv ||
        (isOfficeOrSheet && matchingDrafts.some((d) => d.kind === "office")) ||
        (!isChartFileName(activePreviewEntry.name) &&
          !isOfficeDocExt(activePreviewEntry.ext) &&
          !isSpreadsheetExt(activePreviewEntry.ext) &&
          !isImageMediaExt(activePreviewEntry.ext) &&
          !isVideoMediaExt(activePreviewEntry.ext) &&
          !isAudioMediaExt(activePreviewEntry.ext) &&
          canReviewDraftFile(activePreviewEntry.ext)))
  );
  const activeTabHasOwnDrafts = Boolean(
    activePreviewPath &&
      activePreviewSupportsDraftUi &&
      (isOfficeOrSheet && !isCsvOrTsv
        ? matchingDrafts.some((d) => d.kind === "office")
        : matchingDrafts.length > 0)
  );
  const externalDrafts = pendingDrafts.filter(
    (d) => !activePreviewPath || !sameWorkspacePath(d.filePath, activePreviewPath)
  );
  return {
    activePreviewEntry,
    activePreviewPath,
    activePreviewSupportsDraftUi,
    activeTabHasOwnDrafts,
    externalDrafts,
  };
}

export function upsertFilesTab(prev: readonly RightTabItem[], replaceGuideId?: string): RightTabItem[] {
  if (prev.some((t) => t.kind === "files")) {
    return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : [...prev];
  }
  const filesTab: RightTabItem = { id: "files", kind: "files", title: translate("dr.localFiles") };
  return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? filesTab : t)) : [...prev, filesTab];
}

export function upsertChangesTab(
  prev: readonly RightTabItem[],
  subTab?: "git" | "drafts",
  replaceGuideId?: string
): RightTabItem[] {
  if (prev.some((t) => t.kind === "changes")) {
    const updated = subTab
      ? prev.map((t) =>
          t.kind === "changes" ? { ...t, initialSubTab: subTab, subTabSeq: (t.subTabSeq ?? 0) + 1 } : t
        )
      : [...prev];
    return replaceGuideId ? updated.filter((t) => t.id !== replaceGuideId) : updated;
  }
  const changesTab: RightTabItem = {
    id: "changes",
    kind: "changes",
    title: translate("dr.pane.changesReview"),
    ...(subTab ? { initialSubTab: subTab, subTabSeq: 1 } : {}),
  };
  return replaceGuideId ? prev.map((t) => (t.id === replaceGuideId ? changesTab : t)) : [...prev, changesTab];
}

export function upsertPreviewFileTab(
  prev: readonly RightTabItem[],
  entry: FileEntry,
  mode: MarkdownEditorMode,
  replaceActiveGuide: boolean,
  activeSessionId: string | null | undefined,
  targetLine?: number,
  location?: SearchLocation
): { tabs: RightTabItem[]; activeTabId: string } {
  const tabId = `preview:${entry.path}`;
  const existing = prev.find((t) => t.id === tabId);
  const lineSeq =
    targetLine || location ? (existing?.kind === "preview" ? (existing.lineSeq ?? 0) + 1 : 1) : undefined;
  if (existing) {
    if ((targetLine || location) && existing.kind === "preview") {
      return {
        tabs: prev.map((t) =>
          t.id === tabId && t.kind === "preview"
            ? { ...t, targetLine, lineSeq, location: location && { ...location } }
            : t
        ),
        activeTabId: tabId,
      };
    }
    return { tabs: [...prev], activeTabId: tabId };
  }
  const nextTab: RightTabItem = {
    id: tabId,
    kind: "preview",
    title: entry.name,
    entry,
    initialMode: mode,
    targetLine,
    location,
    lineSeq,
    dirty: false,
  };
  return {
    tabs: replaceActiveGuide
      ? appendOrReplaceSoleGuideTab(prev, nextTab, activeSessionId)
      : [...prev, nextTab],
    activeTabId: tabId,
  };
}

export function upsertArtifactTab(
  prev: readonly RightTabItem[],
  req: ArtifactPreviewRequest,
  activeSessionId: string | null | undefined
): { tabs: RightTabItem[]; activeTabId: string } {
  const isSurfaceArtifact = req.lang === "veloom-ui" || req.lang === "veloom-app";
  const normalizedLocation = req.location
    ? { owner: req.location.owner, slot: req.location.slot }
    : undefined;
  const id =
    isSurfaceArtifact && normalizedLocation
      ? `artifact:${req.lang}:${JSON.stringify([normalizedLocation.owner, normalizedLocation.slot])}`
      : `artifact:${req.seq}`;
  const title = req.title || translate(ARTIFACT_TITLE_KEYS[req.lang]);
  const nextTab: RightTabItem = {
    id,
    kind: "artifact",
    lang: req.lang,
    code: req.code,
    location: normalizedLocation,
    title,
  };
  const tabs = prev.some((t) => t.id === id)
    ? prev.map((t) => (t.id === id ? nextTab : t))
    : appendOrReplaceSoleGuideTab(prev, nextTab, activeSessionId);
  return { tabs, activeTabId: id };
}

export function resolveTabCloseOutcome(
  snapshot: readonly RightTabItem[],
  currentActiveId: string,
  activeSessionId: string | null | undefined,
  tabId: string
): { nextActiveId: string | null; shouldCollapse: boolean } {
  const visibleBefore = filterTabsForSession(snapshot, activeSessionId);
  const visibleIdx = visibleBefore.findIndex((t) => t.id === tabId);
  if (visibleIdx < 0) return { nextActiveId: null, shouldCollapse: false };
  const nextVisible = filterTabsForSession(
    snapshot.filter((t) => t.id !== tabId),
    activeSessionId
  );
  if (nextVisible.length === 0) return { nextActiveId: "", shouldCollapse: true };
  if (currentActiveId === tabId) {
    return {
      nextActiveId: (nextVisible[Math.max(0, visibleIdx - 1)] ?? nextVisible[0]!).id,
      shouldCollapse: false,
    };
  }
  return { nextActiveId: null, shouldCollapse: false };
}
