import { t } from "@veloom/shared/I18n.js";
import {
  basenameWorkspacePath,
  isPathWithinRoot,
  joinWorkspacePath,
  relativeWorkspacePath,
} from "@veloom/shared/WorkspacePath.js";
import type { SurfaceLocation } from "./surface/SurfaceSession.js";
import type {
  FileEntry,
  PlanReviewStatus,
  SearchLocation,
  SubagentSummary,
} from "../../../shared/src/Types.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";

export type ArtifactPreviewLang = "html" | "svg" | "veloom-chart" | "veloom-ui" | "veloom-app";
export type PreviewArtifact = (
  lang: ArtifactPreviewLang,
  code: string,
  title?: string,
  location?: SurfaceLocation
) => void;

export interface ArtifactPreviewRequest {
  lang: ArtifactPreviewLang;
  code: string;
  title?: string;
  seq: number;
  location?: SurfaceLocation;
}

export interface PlanPreviewRequest {
  reviewId: string;
  sessionId: string;
  title?: string;
  summary?: string;
  planMarkdown: string;
  status: PlanReviewStatus;
  seq: number;
}

export interface SidechatTabRequest {
  sidechatId: string;
  sessionId?: string;
  title?: string;
  replaceGuideId?: string;
  seq: number;
}

export interface SubagentTabRequest {
  subagentId: string;
  sessionId?: string;
  title?: string;
  seq: number;
}

export interface RightWorkbenchSubagentCollabProps {
  requestedSubagent?: SubagentTabRequest | null;
  onConsumeRequestedSubagent?: () => void;
  subagents?: SubagentSummary[];
  parentSessionTitle?: string;
  onInterruptSubagent?: (agentId: string) => Promise<{ ok: boolean; error?: string } | void>;
  onSendSubagentMessage?: (agentId: string, text: string) => Promise<{ ok: boolean; error?: string } | void>;
}

export type RightTabItem =
  | { id: string; kind: "guide"; title: string }
  | { id: "files"; kind: "files"; title: string }
  | { id: "changes"; kind: "changes"; title: string; initialSubTab?: "git" | "drafts"; subTabSeq?: number }
  | { id: string; kind: "terminal"; title: string; ptySessionId?: string }
  | { id: string; kind: "browser"; title: string; initialUrl: string; currentUrl: string }
  | {
      id: string;
      kind: "preview";
      title: string;
      entry: FileEntry;
      initialMode: MarkdownEditorMode;
      targetLine?: number;
      location?: SearchLocation;
      lineSeq?: number;
      dirty?: boolean;
    }
  | {
      id: string;
      kind: "artifact";
      location?: SurfaceLocation;
      lang: ArtifactPreviewLang;
      code: string;
      title: string;
    }
  | {
      id: string;
      kind: "plan_preview";
      reviewId: string;
      sessionId: string;
      title: string;
      summary?: string;
      planMarkdown: string;
      status: PlanReviewStatus;
    }
  | {
      id: string;
      kind: "sidechat";
      sidechatId: string;
      sessionId?: string;
      title: string;
    }
  | {
      id: string;
      kind: "subagent";
      subagentId: string;
      sessionId?: string;
      title: string;
    };

export interface WorkbenchTabs {
  tabs: RightTabItem[];
  activeTabId: string;
}

export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

export function createGuideTab(): Extract<RightTabItem, { kind: "guide" }> {
  return {
    id: `guide:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    kind: "guide",
    title: t("dr.newTab"),
  };
}

export function createBrowserTabItem(url = ""): Extract<RightTabItem, { kind: "browser" }> {
  const id = `browser:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const fallbackTitle = t("dr.builtinBrowser");
  let title = fallbackTitle;
  if (url) {
    try {
      title = new URL(url).hostname || fallbackTitle;
    } catch {
      title = fallbackTitle;
    }
  }
  return { id, kind: "browser", title, initialUrl: url, currentUrl: url };
}

export function isSessionScopedTab(
  tab: RightTabItem
): tab is Extract<RightTabItem, { kind: "plan_preview" | "sidechat" | "subagent" }> {
  return tab.kind === "plan_preview" || tab.kind === "sidechat" || tab.kind === "subagent";
}

export function filterTabsForSession(
  tabs: readonly RightTabItem[],
  activeSessionId: string | null | undefined
): RightTabItem[] {
  if (activeSessionId === undefined) return [...tabs];
  return tabs.filter((tab) => {
    if (!isSessionScopedTab(tab)) return true;
    return Boolean(activeSessionId) && tab.sessionId === activeSessionId;
  });
}

export function findSoleVisibleGuideTabId(
  tabs: readonly RightTabItem[],
  activeSessionId: string | null | undefined
): string | null {
  const visible = filterTabsForSession(tabs, activeSessionId);
  return visible.length === 1 && visible[0]?.kind === "guide" ? visible[0].id : null;
}

export function appendOrReplaceSoleGuideTab(
  prev: readonly RightTabItem[],
  nextTab: RightTabItem,
  activeSessionId: string | null | undefined
): RightTabItem[] {
  const soleGuideId = findSoleVisibleGuideTabId(prev, activeSessionId);
  if (soleGuideId) {
    return prev.map((tab) => (tab.id === soleGuideId ? nextTab : tab));
  }
  return [...prev, nextTab];
}

export function resolveActiveTabForSession(
  tabs: readonly RightTabItem[],
  activeSessionId: string | null | undefined,
  currentActiveId: string,
  rememberedBySession: Map<string, string>,
  sessionChanged = false
): { nextActiveId: string | null; needsGuide: boolean } {
  const scoped = filterTabsForSession(tabs, activeSessionId);
  if (sessionChanged) {
    const remembered = activeSessionId ? rememberedBySession.get(activeSessionId) : undefined;
    if (remembered && scoped.some((tab) => tab.id === remembered)) {
      return { nextActiveId: remembered, needsGuide: false };
    }
  }
  if (scoped.some((tab) => tab.id === currentActiveId)) {
    if (activeSessionId) rememberedBySession.set(activeSessionId, currentActiveId);
    return { nextActiveId: currentActiveId, needsGuide: false };
  }
  const remembered = activeSessionId ? rememberedBySession.get(activeSessionId) : undefined;
  if (remembered && scoped.some((tab) => tab.id === remembered)) {
    return { nextActiveId: remembered, needsGuide: false };
  }
  if (scoped.length > 0) {
    const preferred = scoped.find((tab) => !isSessionScopedTab(tab)) ?? scoped[0]!;
    if (activeSessionId) rememberedBySession.set(activeSessionId, preferred.id);
    return { nextActiveId: preferred.id, needsGuide: false };
  }
  return { nextActiveId: null, needsGuide: true };
}

export function upsertPlanPreviewTab(
  prev: RightTabItem[],
  req: PlanPreviewRequest
): { tabs: RightTabItem[]; activeTabId: string } {
  const tabId = `plan_preview:${req.reviewId}`;
  const headingMatch = /^#\s+(.+)$/m.exec(req.planMarkdown);
  const title = (req.title || headingMatch?.[1]?.trim() || t("aw.plan.tabTitle")).slice(0, 36);
  const nextTab: RightTabItem = {
    id: tabId,
    kind: "plan_preview",
    reviewId: req.reviewId,
    sessionId: req.sessionId,
    title,
    summary: req.summary,
    planMarkdown: req.planMarkdown,
    status: req.status,
  };
  if (prev.some((tab) => tab.id === tabId)) {
    return { tabs: prev.map((tab) => (tab.id === tabId ? nextTab : tab)), activeTabId: tabId };
  }
  return { tabs: appendOrReplaceSoleGuideTab(prev, nextTab, req.sessionId), activeTabId: tabId };
}

export function upsertSidechatTab(
  prev: RightTabItem[],
  req: SidechatTabRequest,
  fallbackSessionId?: string | null
): { tabs: RightTabItem[]; activeTabId: string } {
  const tabId = `sidechat:${req.sidechatId}`;
  const title = (req.title?.trim() || t("apt.sidechat.tabTitle")).slice(0, 36);
  const scopeSessionId = req.sessionId ?? fallbackSessionId ?? undefined;
  const nextTab: RightTabItem = {
    id: tabId,
    kind: "sidechat",
    sidechatId: req.sidechatId,
    sessionId: scopeSessionId,
    title,
  };
  if (prev.some((tab) => tab.id === tabId)) {
    const updated = prev.map((tab) => (tab.id === tabId ? nextTab : tab));
    return {
      tabs: req.replaceGuideId ? updated.filter((tab) => tab.id !== req.replaceGuideId) : updated,
      activeTabId: tabId,
    };
  }
  if (req.replaceGuideId && prev.some((tab) => tab.id === req.replaceGuideId)) {
    return {
      tabs: prev.map((tab) => (tab.id === req.replaceGuideId ? nextTab : tab)),
      activeTabId: tabId,
    };
  }
  return { tabs: appendOrReplaceSoleGuideTab(prev, nextTab, scopeSessionId), activeTabId: tabId };
}

export function upsertSubagentTab(
  prev: RightTabItem[],
  req: SubagentTabRequest,
  fallbackSessionId?: string | null
): { tabs: RightTabItem[]; activeTabId: string } {
  const tabId = `subagent:${req.subagentId}`;
  const title = (req.title?.trim() || t("ac.subagentTab.tabTitle")).slice(0, 36);
  const scopeSessionId = req.sessionId ?? fallbackSessionId ?? undefined;
  const nextTab: RightTabItem = {
    id: tabId,
    kind: "subagent",
    subagentId: req.subagentId,
    sessionId: scopeSessionId,
    title,
  };
  if (prev.some((tab) => tab.id === tabId)) {
    return { tabs: prev.map((tab) => (tab.id === tabId ? nextTab : tab)), activeTabId: tabId };
  }
  return { tabs: appendOrReplaceSoleGuideTab(prev, nextTab, scopeSessionId), activeTabId: tabId };
}

export function buildFileEntryFromPath(filePath: string, projectRoot: string): FileEntry {
  const rel = relativeWorkspacePath(filePath, projectRoot) ?? basenameWorkspacePath(filePath);
  const canonicalPath = isPathWithinRoot(filePath, projectRoot)
    ? joinWorkspacePath(projectRoot, rel)
    : filePath;
  const name = basenameWorkspacePath(canonicalPath) || rel;
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
  return {
    name,
    path: canonicalPath,
    relativePath: rel,
    isDirectory: false,
    size: 0,
    ext,
  };
}
