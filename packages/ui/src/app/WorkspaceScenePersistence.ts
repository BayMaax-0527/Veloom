const RIGHT_PANE_SCOPES_STORAGE_KEY = "veloom.scene.rightPaneScopes.v1";
const SESSION_SCROLL_STORAGE_KEY = "veloom.scene.sessionScroll.v1";
const MAX_PERSISTED_ENTRIES = 50;

let scopeSaveTimer: ReturnType<typeof setTimeout> | null = null;
let scrollSaveTimer: ReturnType<typeof setTimeout> | null = null;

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
