import {
  isDetachedWorkbenchWindowId,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  type WorkbenchBounds,
  type WorkbenchPersistedDetachedWindow,
  type WorkbenchPersistedWindowLayout,
  type WorkbenchSerializedTab,
} from "@veloom/shared/WorkbenchWindowTypes.js";

const RIGHT_PANE_SCOPES_STORAGE_KEY = "veloom.scene.rightPaneScopes.v1";
const SESSION_SCROLL_STORAGE_KEY = "veloom.scene.sessionScroll.v1";
const DETACHED_WORKBENCHES_STORAGE_KEY = "veloom.scene.detachedWorkbenches.v1";
const MAX_PERSISTED_ENTRIES = 50;

let scopeSaveTimer: ReturnType<typeof setTimeout> | null = null;
let scrollSaveTimer: ReturnType<typeof setTimeout> | null = null;
let detachedSaveTimer: ReturnType<typeof setTimeout> | null = null;

function safeGetStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function capRecordEntries<T>(
  record: Record<string, T>,
  maxEntries = MAX_PERSISTED_ENTRIES
): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  const trimmed: Record<string, T> = {};
  for (const key of keys.slice(keys.length - maxEntries)) {
    trimmed[key] = record[key]!;
  }
  return trimmed;
}

export function loadPersistedRightPaneScopes(): Record<string, boolean> {
  const storage = safeGetStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(RIGHT_PANE_SCOPES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true && (key === "loomi" || key.startsWith("chat:session:"))) {
        result[key] = true;
      }
    }
    return capRecordEntries(result);
  } catch {
    return {};
  }
}

export function savePersistedRightPaneScopes(scopes: Record<string, boolean>, debounceMs = 250): void {
  const storage = safeGetStorage();
  if (!storage) return;
  const filtered: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(scopes)) {
    if (value === true && (key === "loomi" || key.startsWith("chat:session:"))) {
      filtered[key] = true;
    }
  }
  const capped = capRecordEntries(filtered);
  const persist = () => {
    try {
      storage.setItem(RIGHT_PANE_SCOPES_STORAGE_KEY, JSON.stringify(capped));
    } catch {
      // ignore storage quota errors
    }
  };
  if (debounceMs <= 0) {
    persist();
    return;
  }
  if (scopeSaveTimer) clearTimeout(scopeSaveTimer);
  scopeSaveTimer = setTimeout(() => {
    scopeSaveTimer = null;
    persist();
  }, debounceMs);
}

function readScrollMap(): Record<string, number> {
  const storage = safeGetStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(SESSION_SCROLL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        out[key] = Math.round(val);
      }
    }
    return capRecordEntries(out);
  } catch {
    return {};
  }
}

export function loadSessionScrollOffset(sessionId: string): number {
  if (!sessionId) return 0;
  return readScrollMap()[sessionId] ?? 0;
}

export function saveSessionScrollOffset(sessionId: string, scrollTop: number, debounceMs = 250): void {
  if (!sessionId || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  const storage = safeGetStorage();
  if (!storage) return;
  const map = readScrollMap();
  delete map[sessionId];
  map[sessionId] = Math.round(scrollTop);
  const capped = capRecordEntries(map);
  const persist = () => {
    try {
      storage.setItem(SESSION_SCROLL_STORAGE_KEY, JSON.stringify(capped));
    } catch {
      // ignore storage quota errors
    }
  };
  if (debounceMs <= 0) {
    persist();
    return;
  }
  if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
  scrollSaveTimer = setTimeout(() => {
    scrollSaveTimer = null;
    persist();
  }, debounceMs);
}

function isValidBounds(raw: unknown): raw is WorkbenchBounds {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const b = raw as Record<string, unknown>;
  return (
    typeof b.x === "number" &&
    Number.isFinite(b.x) &&
    typeof b.y === "number" &&
    Number.isFinite(b.y) &&
    typeof b.width === "number" &&
    Number.isFinite(b.width) &&
    b.width >= 200 &&
    typeof b.height === "number" &&
    Number.isFinite(b.height) &&
    b.height >= 160
  );
}

function sanitizePersistedTab(raw: unknown): WorkbenchSerializedTab | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== "string" || !t.id || typeof t.kind !== "string" || typeof t.title !== "string") {
    return null;
  }
  switch (t.kind) {
    case "guide":
      return { id: t.id, kind: "guide", title: t.title };
    case "files":
      return { id: "files", kind: "files", title: t.title };
    case "changes":
      return {
        id: "changes",
        kind: "changes",
        title: t.title,
        ...(t.initialSubTab === "git" || t.initialSubTab === "drafts"
          ? { initialSubTab: t.initialSubTab }
          : {}),
      };
    case "terminal":
      // Omit ephemeral ptySessionId across cold app restarts so terminals spawn cleanly.
      return { id: t.id, kind: "terminal", title: t.title };
    case "browser":
      return typeof t.currentUrl === "string"
        ? {
            id: t.id,
            kind: "browser",
            title: t.title,
            initialUrl: t.currentUrl,
            currentUrl: t.currentUrl,
          }
        : null;
    case "preview":
      if (!t.entry || typeof t.entry !== "object" || Array.isArray(t.entry)) return null;
      return {
        ...(raw as Extract<WorkbenchSerializedTab, { kind: "preview" }>),
        dirty: false,
      };
    case "artifact":
    case "plan_preview":
    case "sidechat":
    case "subagent":
      return raw as WorkbenchSerializedTab;
    default:
      return null;
  }
}

export function loadPersistedDetachedWorkbenches(): WorkbenchPersistedWindowLayout | null {
  const storage = safeGetStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(DETACHED_WORKBENCHES_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || typeof rec.updatedAt !== "string" || !Array.isArray(rec.windows)) {
      return null;
    }
    const windows: WorkbenchPersistedDetachedWindow[] = [];
    const seenIds = new Set<string>();
    for (const item of rec.windows) {
      if (windows.length >= MAX_DETACHED_WORKBENCH_WINDOWS) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const win = item as Record<string, unknown>;
      if (typeof win.windowId !== "string" || !isDetachedWorkbenchWindowId(win.windowId)) continue;
      if (seenIds.has(win.windowId)) continue;
      if (!isValidBounds(win.bounds) || !Array.isArray(win.tabs)) continue;
      const tabs = win.tabs
        .map(sanitizePersistedTab)
        .filter((tab): tab is WorkbenchSerializedTab => tab !== null);
      if (tabs.length === 0) continue;
      seenIds.add(win.windowId);
      const activeTabId =
        typeof win.activeTabId === "string" && tabs.some((tab) => tab.id === win.activeTabId)
          ? win.activeTabId
          : tabs[0]!.id;
      windows.push({
        windowId: win.windowId,
        projectId: typeof win.projectId === "string" ? win.projectId : null,
        projectRoot: typeof win.projectRoot === "string" ? win.projectRoot : null,
        projectName: typeof win.projectName === "string" ? win.projectName : null,
        activeSessionId: typeof win.activeSessionId === "string" ? win.activeSessionId : null,
        ...(win.originKind === "space" || win.originKind === "chat" ? { originKind: win.originKind } : {}),
        ...(typeof win.originSessionId === "string"
          ? { originSessionId: win.originSessionId }
          : win.originSessionId === null
            ? { originSessionId: null }
            : {}),
        bounds: {
          x: Math.round(win.bounds.x),
          y: Math.round(win.bounds.y),
          width: Math.round(win.bounds.width),
          height: Math.round(win.bounds.height),
        },
        tabs,
        activeTabId,
      });
    }
    if (windows.length === 0) return null;
    return { version: 1, updatedAt: rec.updatedAt, windows };
  } catch {
    return null;
  }
}

export function savePersistedDetachedWorkbenches(
  layout: WorkbenchPersistedWindowLayout | null,
  debounceMs = 250
): void {
  const storage = safeGetStorage();
  if (!storage) return;
  const persist = () => {
    try {
      if (!layout || layout.windows.length === 0) {
        storage.removeItem(DETACHED_WORKBENCHES_STORAGE_KEY);
        return;
      }
      const sanitized: WorkbenchPersistedWindowLayout = {
        version: 1,
        updatedAt: layout.updatedAt || new Date().toISOString(),
        windows: layout.windows
          .slice(0, MAX_DETACHED_WORKBENCH_WINDOWS)
          .filter((win) => isDetachedWorkbenchWindowId(win.windowId) && isValidBounds(win.bounds))
          .map((win) => {
            const tabs = win.tabs
              .map(sanitizePersistedTab)
              .filter((tab): tab is WorkbenchSerializedTab => tab !== null);
            const activeTabId = tabs.some((t) => t.id === win.activeTabId)
              ? win.activeTabId
              : (tabs[0]?.id ?? "");
            return { ...win, tabs, activeTabId };
          })
          .filter((win) => win.tabs.length > 0),
      };
      if (sanitized.windows.length === 0) {
        storage.removeItem(DETACHED_WORKBENCHES_STORAGE_KEY);
        return;
      }
      storage.setItem(DETACHED_WORKBENCHES_STORAGE_KEY, JSON.stringify(sanitized));
    } catch {
      // ignore storage quota errors
    }
  };
  if (detachedSaveTimer) {
    clearTimeout(detachedSaveTimer);
    detachedSaveTimer = null;
  }
  if (debounceMs <= 0) {
    persist();
    return;
  }
  detachedSaveTimer = setTimeout(() => {
    detachedSaveTimer = null;
    persist();
  }, debounceMs);
}
