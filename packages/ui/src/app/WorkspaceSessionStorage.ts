import type { AppNavTab } from "./AppTypes.js";

const LAYOUT_KEY = "veloom:ui:layout:v1";
const WORKSPACE_KEY = "veloom:ui:workspace:v1";
const SESSION_DRAFTS_KEY = "veloom:ui:sessionDrafts:v1";
const RECENT_ITEMS_KEY = "veloom:ui:recentPalette:v1";

const VALID_TABS = new Set<AppNavTab>(["chat", "todo", "space", "loom", "schedules", "plugins"]);

export interface PersistedLayoutState {
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  rightPreference: number | null;
}

export interface PersistedWorkspaceState {
  navTab?: AppNavTab;
  lastProjectId?: string | null;
  lastSessionByProject?: Record<string, string>;
}

export interface RecentPaletteRecord {
  id: string;
  kind: "session" | "file" | "todo" | "loom" | "schedule";
  title: string;
  subtitle?: string;
  projectId?: string | null;
  targetId: string;
  visitedAt: number;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

export function loadPersistedLayout(): PersistedLayoutState {
  const data = readJson<Partial<PersistedLayoutState>>(LAYOUT_KEY);
  const sidebarWidth =
    typeof data?.sidebarWidth === "number" && Number.isFinite(data.sidebarWidth)
      ? Math.max(240, Math.min(480, Math.round(data.sidebarWidth)))
      : 240;
  const rightPreference =
    typeof data?.rightPreference === "number" && Number.isFinite(data.rightPreference)
      ? Math.max(240, Math.min(960, Math.round(data.rightPreference)))
      : null;
  return {
    sidebarCollapsed: data?.sidebarCollapsed === true,
    sidebarWidth,
    rightPreference,
  };
}

export function savePersistedLayout(state: PersistedLayoutState): void {
  writeJson(LAYOUT_KEY, state);
}

export function loadPersistedWorkspace(): PersistedWorkspaceState {
  const data = readJson<PersistedWorkspaceState>(WORKSPACE_KEY);
  if (!data || typeof data !== "object") return {};
  const navTab = data.navTab && VALID_TABS.has(data.navTab) ? data.navTab : undefined;
  const lastProjectId = typeof data.lastProjectId === "string" ? data.lastProjectId : null;
  const lastSessionByProject: Record<string, string> = {};
  if (data.lastSessionByProject && typeof data.lastSessionByProject === "object") {
    for (const [pid, sid] of Object.entries(data.lastSessionByProject)) {
      if (typeof pid === "string" && typeof sid === "string" && sid) {
        lastSessionByProject[pid] = sid;
      }
    }
  }
  return { navTab, lastProjectId, lastSessionByProject };
}

export function patchPersistedWorkspace(patch: {
  navTab?: AppNavTab;
  lastProjectId?: string | null;
  projectSession?: { projectId: string; sessionId: string | null };
}): void {
  const cur = loadPersistedWorkspace();
  const next: PersistedWorkspaceState = {
    ...cur,
    lastSessionByProject: { ...(cur.lastSessionByProject ?? {}) },
  };
  if (patch.navTab && VALID_TABS.has(patch.navTab)) next.navTab = patch.navTab;
  if (patch.lastProjectId !== undefined) next.lastProjectId = patch.lastProjectId;
  if (patch.projectSession) {
    const { projectId, sessionId } = patch.projectSession;
    if (sessionId) next.lastSessionByProject![projectId] = sessionId;
    else delete next.lastSessionByProject![projectId];
  }
  writeJson(WORKSPACE_KEY, next);
}

export function makeSessionDraftKey(projectId: string | null, sessionId: string | null): string {
  if (sessionId) return `s:${sessionId}`;
  return `p:${projectId ?? "none"}`;
}

export function loadSessionDraft(projectId: string | null, sessionId: string | null): string {
  const map = readJson<Record<string, { text: string; updatedAt: number }>>(SESSION_DRAFTS_KEY);
  if (!map || typeof map !== "object") return "";
  const entry = map[makeSessionDraftKey(projectId, sessionId)];
  return typeof entry?.text === "string" ? entry.text : "";
}

export function saveSessionDraft(projectId: string | null, sessionId: string | null, text: string): void {
  const map = readJson<Record<string, { text: string; updatedAt: number }>>(SESSION_DRAFTS_KEY) ?? {};
  const key = makeSessionDraftKey(projectId, sessionId);
  if (!text) {
    if (key in map) {
      delete map[key];
      writeJson(SESSION_DRAFTS_KEY, map);
    }
    return;
  }
  map[key] = { text: text.slice(0, 40_000), updatedAt: Date.now() };
  // Keep at most 40 most recent drafts
  const keys = Object.keys(map);
  if (keys.length > 40) {
    keys
      .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
      .slice(0, keys.length - 40)
      .forEach((k) => delete map[k]);
  }
  writeJson(SESSION_DRAFTS_KEY, map);
}

export function loadRecentPaletteItems(): RecentPaletteRecord[] {
  const list = readJson<RecentPaletteRecord[]>(RECENT_ITEMS_KEY);
  if (!Array.isArray(list)) return [];
  return list.filter((x) => x && typeof x.id === "string" && typeof x.title === "string").slice(0, 12);
}

export function recordRecentPaletteItem(item: Omit<RecentPaletteRecord, "visitedAt">): void {
  const cur = loadRecentPaletteItems().filter((x) => x.id !== item.id);
  const next: RecentPaletteRecord[] = [{ ...item, visitedAt: Date.now() }, ...cur].slice(0, 12);
  writeJson(RECENT_ITEMS_KEY, next);
}
