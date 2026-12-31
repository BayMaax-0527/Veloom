import { t } from "@veloom/shared/I18n.js";
import { accessibleLibrary, accessibleMatters, safeCaption } from "@veloom/shared/LibraryAccess.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import type { ReplaySelection } from "@veloom/shared/Replication.js";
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

export const SESSION_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_SESSION_DRAFTS = 40;

export type ChatDraftText = { text: string; replay?: ReplaySelection };
type StoredSessionDraftMap = Record<string, ChatDraftText & { updatedAt: number; projectId?: string | null }>;

function pruneSessionDraftMap(
  raw: StoredSessionDraftMap | null,
  now = Date.now()
): { map: StoredSessionDraftMap; changed: boolean } {
  if (!raw || typeof raw !== "object") return { map: {}, changed: false };
  const next: StoredSessionDraftMap = {};
  let changed = false;
  for (const [k, entry] of Object.entries(raw)) {
    if (
      !entry ||
      typeof entry.text !== "string" ||
      !entry.text ||
      typeof entry.updatedAt !== "number" ||
      !Number.isFinite(entry.updatedAt) ||
      now - entry.updatedAt > SESSION_DRAFT_TTL_MS
    ) {
      changed = true;
      continue;
    }
    next[k] = entry;
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_SESSION_DRAFTS) {
    changed = true;
    for (const k of keys
      .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
      .slice(0, keys.length - MAX_SESSION_DRAFTS)) {
      delete next[k];
    }
  }
  return { map: next, changed };
}

export function makeSessionDraftKey(projectId: string | null, sessionId: string | null): string {
  if (sessionId) return `s:${sessionId}`;
  return `p:${projectId ?? "none"}`;
}

export function readSessionDraft(projectId: string | null, sessionId: string | null): ChatDraftText {
  const raw = readJson<StoredSessionDraftMap>(SESSION_DRAFTS_KEY);
  const { map, changed } = pruneSessionDraftMap(raw);
  if (changed) writeJson(SESSION_DRAFTS_KEY, map);
  const entry = map[makeSessionDraftKey(projectId, sessionId)];
  if (!entry || (entry.projectId !== undefined && entry.projectId !== projectId)) return { text: "" };
  return { text: entry.text, replay: entry.replay };
}

export function loadSessionDraft(projectId: string | null, sessionId: string | null): string {
  return readSessionDraft(projectId, sessionId).text;
}

export function saveSessionDraft(
  projectId: string | null,
  sessionId: string | null,
  text: string,
  replay?: ReplaySelection
): void {
  const now = Date.now();
  const raw = readJson<StoredSessionDraftMap>(SESSION_DRAFTS_KEY);
  const { map, changed } = pruneSessionDraftMap(raw, now);
  const key = makeSessionDraftKey(projectId, sessionId);
  if (!text) {
    if (key in map || changed) {
      delete map[key];
      writeJson(SESSION_DRAFTS_KEY, map);
    }
    return;
  }
  map[key] = { text: text.slice(0, 40_000), updatedAt: now, projectId, replay };
  const pruned = pruneSessionDraftMap(map, now);
  writeJson(SESSION_DRAFTS_KEY, pruned.map);
}

export function clearSessionDraft(projectId: string | null, sessionId: string | null): void {
  saveSessionDraft(projectId, sessionId, "");
}

export function clearProjectSessionDrafts(projectId: string | null, sessionIds?: readonly string[]): void {
  const raw = readJson<StoredSessionDraftMap>(SESSION_DRAFTS_KEY);
  if (raw && typeof raw === "object") {
    const next: StoredSessionDraftMap = { ...raw };
    const draftKey = makeSessionDraftKey(projectId, null);
    let mutated = false;
    if (draftKey in next) {
      delete next[draftKey];
      mutated = true;
    }
    const sidSet = new Set(sessionIds ?? []);
    for (const [k, entry] of Object.entries(next)) {
      if (
        (projectId !== null && entry?.projectId === projectId) ||
        (k.startsWith("s:") && sidSet.has(k.slice(2)))
      ) {
        delete next[k];
        mutated = true;
      }
    }
    if (mutated) writeJson(SESSION_DRAFTS_KEY, next);
  }
  if (projectId) {
    const cur = loadPersistedWorkspace();
    if (cur.lastSessionByProject && projectId in cur.lastSessionByProject) {
      patchPersistedWorkspace({ projectSession: { projectId, sessionId: null } });
    }
    const recent = readJson<RecentPaletteRecord[]>(RECENT_ITEMS_KEY);
    if (Array.isArray(recent)) {
      const filtered = recent.filter((item) => item?.projectId !== projectId);
      if (filtered.length !== recent.length) {
        writeJson(RECENT_ITEMS_KEY, filtered);
      }
    }
  }
}

// A palette visit is a navigation hint. Labels from Loom must follow the live authorization.
function paletteHint(item: RecentPaletteRecord): RecentPaletteRecord {
  if (item.kind !== "loom" && item.kind !== "todo") return item;
  return { id: item.id, kind: item.kind, targetId: item.targetId, title: "", visitedAt: item.visitedAt };
}

function paletteHints() {
  const list = readJson<RecentPaletteRecord[]>(RECENT_ITEMS_KEY);
  if (!Array.isArray(list)) return [];
  const safe = list
    .filter(
      (x) => x && typeof x.id === "string" && typeof x.title === "string" && typeof x.targetId === "string"
    )
    .slice(0, 12)
    .map(paletteHint);
  if (
    list.some((item) => (item?.kind === "loom" || item?.kind === "todo") && (item.title || item.subtitle))
  ) {
    writeJson(RECENT_ITEMS_KEY, safe);
  }
  return safe;
}

type PaletteState = Pick<CoreState, "documents" | "actions"> & Partial<CoreState>;

export function loadRecentPaletteItems(state?: PaletteState | null): RecentPaletteRecord[] {
  const full =
    state?.options && state.coverage ? { ...state, options: state.options, coverage: state.coverage } : null;
  const library = full ? accessibleLibrary(full, "search") : [];
  const matters = full ? accessibleMatters(full, library) : [];
  return paletteHints().flatMap((item) => {
    if (item.kind === "loom") {
      if (state?.options?.enabled === false) return [];
      if (item.targetId?.startsWith("doc:") || item.targetId?.startsWith("track:")) {
        const isDoc = item.targetId.startsWith("doc:");
        const found = (isDoc ? library : matters).find((d) => d.id === item.targetId);
        return found
          ? [
              {
                ...item,
                title: safeCaption(
                  found.title,
                  isDoc ? t("sf.session.sensitiveDoc") : t("sf.session.sensitiveMatter")
                ),
                subtitle: isDoc ? t("sf.session.loomDoc") : t("sf.session.loomMatter"),
              },
            ]
          : [];
      }
      const doc = state?.documents.find((d) => d.id === item.targetId && d.status === "current");
      return doc
        ? [
            {
              ...item,
              title: safeCaption(doc.title, t("sf.session.viewJudgment")),
              subtitle: t("sf.session.loomMatterSubtitle"),
            },
          ]
        : [];
    }
    if (item.kind === "todo") {
      const task = state?.actions.find(
        (a) =>
          a.actionId === item.targetId &&
          a.status !== "deleted" &&
          (state.options?.enabled !== false || a.origin === "user")
      );
      return task
        ? [
            {
              ...item,
              title: safeCaption(task.title, t("sf.session.sensitiveTodo")),
              subtitle: task.origin === "user" ? t("sf.session.userTodo") : t("sf.session.todoSubtitle"),
            },
          ]
        : [];
    }
    return [item];
  });
}

export function recordRecentPaletteItem(item: Omit<RecentPaletteRecord, "visitedAt">): void {
  const cur = paletteHints().filter((x) => x.id !== item.id);
  const next: RecentPaletteRecord[] = [paletteHint({ ...item, visitedAt: Date.now() }), ...cur].slice(0, 12);
  writeJson(RECENT_ITEMS_KEY, next);
}
