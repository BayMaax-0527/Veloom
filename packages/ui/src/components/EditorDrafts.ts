import { t } from "@veloom/shared/I18n.js";
import { isPathEqualOrWithinRoot } from "@veloom/shared/WorkspacePath.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { isSensitiveDraftPath, isTextReviewableExt } from "@veloom/shared/AttachmentTypes.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

export const EDITOR_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_EDITOR_DRAFTS = 40;
const PRUNE_COOLDOWN_MS = 60_000;
const DRAFT_KEY_PREFIX_RE = /^veloom:(md|map)-draft:([\s\S]+)$/;
let lastPrunedAt = 0;

export function canReviewDraftFile(ext: string): boolean {
  return isTextReviewableExt(ext);
}

export function isDraftEligibleFile(file: string | undefined): boolean {
  return Boolean(file && !isSensitiveDraftPath(file));
}

export type DraftEditMode = "rich" | "edit" | "split";
interface Draft {
  content: string;
  savedAt: number;
  mode?: DraftEditMode;
}
const inFlight = new Map<string, Draft>();
let database: Promise<IDBDatabase> | undefined;
const pendingWrites = new Set<Promise<void>>();

function isDraftExpired(draft: Draft | undefined, now = Date.now()): boolean {
  if (!draft || typeof draft.content !== "string" || typeof draft.savedAt !== "number") return true;
  if (!Number.isFinite(draft.savedAt)) return true;
  return now - draft.savedAt > EDITOR_DRAFT_TTL_MS;
}

function parseDraftKey(key: string): { kind: "md" | "map"; file: string } | null {
  const m = DRAFT_KEY_PREFIX_RE.exec(key);
  if (!m) return null;
  return { kind: m[1] as "md" | "map", file: m[2]! };
}

function trackWrite(operation: Promise<void>) {
  pendingWrites.add(operation);
  const settled = () => pendingWrites.delete(operation);
  void operation.then(settled, settled);
  return operation;
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error(t("cm.drafts.writeFailed")));
  });
}

declare global {
  interface Window {
    veloomFlushEditorDrafts?: () => Promise<boolean>;
  }
}

// Electron waits for active auto-saves and draft writes before destroying its renderer.
if (typeof window !== "undefined") {
  window.veloomFlushEditorDrafts = async () => {
    const saved = await flushAllAutoSaves();
    let failure: PromiseRejectedResult | undefined;
    while (pendingWrites.size) {
      const results = await Promise.allSettled([...pendingWrites]);
      failure ??= results.find((result) => result.status === "rejected");
    }
    if (failure) throw failure.reason;
    if (!saved) pushFloatingToast(t("cm.drafts.unsavedCancelQuit"), { tone: "error" });
    return saved;
  };
}

function openDrafts() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("veloom-editor-drafts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
  });
  return database;
}

function removeLocalStorageKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function deleteIndexedDbKeys(keys: readonly string[]): void {
  if (keys.length === 0) return;
  void trackWrite(
    openDrafts().then((db) => {
      const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
      const store = tx.objectStore("drafts");
      for (const k of keys) store.delete(k);
      return committed(tx);
    })
  ).catch(() => {});
}

export function pruneEditorDrafts(now = Date.now()): void {
  lastPrunedAt = now;
  for (const [key, draft] of [...inFlight.entries()]) {
    const parsed = parseDraftKey(key);
    if (!parsed || !isDraftEligibleFile(parsed.file) || isDraftExpired(draft, now)) {
      inFlight.delete(key);
    }
  }
  try {
    const kept: Array<{ key: string; savedAt: number }> = [];
    const staleKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const parsed = parseDraftKey(key);
      if (!parsed) continue;
      if (!isDraftEligibleFile(parsed.file)) {
        staleKeys.push(key);
        continue;
      }
      try {
        const data = JSON.parse(localStorage.getItem(key) ?? "null") as Draft | null;
        if (!data || isDraftExpired(data, now)) {
          staleKeys.push(key);
        } else {
          kept.push({ key, savedAt: data.savedAt });
        }
      } catch {
        staleKeys.push(key);
      }
    }
    if (kept.length > MAX_EDITOR_DRAFTS) {
      kept
        .sort((a, b) => a.savedAt - b.savedAt)
        .slice(0, kept.length - MAX_EDITOR_DRAFTS)
        .forEach((item) => {
          staleKeys.push(item.key);
        });
    }
    for (const k of staleKeys) {
      inFlight.delete(k);
      removeLocalStorageKey(k);
    }
  } catch {
    /* ignore storage enumeration failures */
  }

  void trackWrite(
    openDrafts().then(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
          const store = tx.objectStore("drafts");
          const kept: Array<{ key: string; savedAt: number }> = [];
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              if (kept.length > MAX_EDITOR_DRAFTS) {
                kept
                  .sort((a, b) => a.savedAt - b.savedAt)
                  .slice(0, kept.length - MAX_EDITOR_DRAFTS)
                  .forEach((item) => {
                    store.delete(item.key);
                  });
              }
              return;
            }
            const key = String(cursor.key);
            const parsed = parseDraftKey(key);
            const val = cursor.value as Draft | undefined;
            if (!parsed || !isDraftEligibleFile(parsed.file) || isDraftExpired(val, now)) {
              cursor.delete();
            } else {
              kept.push({ key, savedAt: val!.savedAt });
            }
            cursor.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error ?? new Error(t("cm.drafts.writeFailed")));
        })
    )
  ).catch(() => {});
}

function maybePruneEditorDrafts(now: number): void {
  if (now - lastPrunedAt < PRUNE_COOLDOWN_MS) return;
  pruneEditorDrafts(now);
}

function localDraft(key: string): Draft | undefined {
  const parsed = parseDraftKey(key);
  if (!parsed || !isDraftEligibleFile(parsed.file)) return undefined;
  const now = Date.now();
  if (inFlight.has(key)) {
    const cached = inFlight.get(key);
    if (!isDraftExpired(cached, now)) return cached;
    inFlight.delete(key);
    removeLocalStorageKey(key);
    deleteIndexedDbKeys([key]);
    return undefined;
  }
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null") as Draft | null;
    if (data && typeof data.content === "string") {
      if (isDraftExpired(data, now)) {
        removeLocalStorageKey(key);
        deleteIndexedDbKeys([key]);
        return undefined;
      }
      return data;
    }
  } catch {
    /* Larger documents can live in IndexedDB. */
  }
}

/** Discard any cached local draft for a file (e.g. when the user explicitly chooses "加载磁盘最新"). */
export function clearEditorDraft(file: string | undefined, kind: "md" | "map"): void {
  if (!file) return;
  const key = `veloom:${kind}-draft:${file}`;
  inFlight.delete(key);
  removeLocalStorageKey(key);
  deleteIndexedDbKeys([key]);
}

/** Preserve an uncommitted recovery draft when a file or parent directory is renamed. */
export function migrateEditorDraft(
  oldFile: string | undefined,
  newFile: string | undefined,
  kind: "md" | "map"
): void {
  if (!oldFile || !newFile || oldFile === newFile) return;
  if (!isDraftEligibleFile(newFile)) {
    clearEditorDraft(oldFile, kind);
    return;
  }
  const oldKey = `veloom:${kind}-draft:${oldFile}`;
  const newKey = `veloom:${kind}-draft:${newFile}`;
  const existingLocal = localDraft(oldKey);
  inFlight.delete(oldKey);
  removeLocalStorageKey(oldKey);
  if (existingLocal) {
    try {
      localStorage.setItem(newKey, JSON.stringify(existingLocal));
    } catch {
      inFlight.set(newKey, existingLocal);
    }
  }
  void trackWrite(
    openDrafts().then((db) => {
      const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
      const store = tx.objectStore("drafts");
      const read = store.get(oldKey);
      read.onsuccess = () => {
        const stored = read.result as Draft | undefined;
        store.delete(oldKey);
        if (stored && !isDraftExpired(stored)) {
          store.put(stored, newKey);
        }
      };
      return committed(tx);
    })
  ).catch(() => {});
}

/** Cascade-remove all persisted editor drafts belonging to a removed project directory. */
export function clearProjectEditorDrafts(projectRoot: string | null | undefined): void {
  if (!projectRoot) return;
  for (const key of [...inFlight.keys()]) {
    const parsed = parseDraftKey(key);
    if (parsed && isPathEqualOrWithinRoot(parsed.file, projectRoot)) {
      inFlight.delete(key);
    }
  }
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const parsed = parseDraftKey(key);
      if (parsed && isPathEqualOrWithinRoot(parsed.file, projectRoot)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) removeLocalStorageKey(key);
  } catch {
    /* ignore */
  }
  void trackWrite(
    openDrafts().then(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
          const store = tx.objectStore("drafts");
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const parsed = parseDraftKey(String(cursor.key));
            if (parsed && isPathEqualOrWithinRoot(parsed.file, projectRoot)) {
              cursor.delete();
            }
            cursor.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error ?? new Error(t("cm.drafts.writeFailed")));
        })
    )
  ).catch(() => {});
}

// Record each edit at its point of origin, before a tab, page or window can close.
export function useEditorDraft(file: string | undefined, kind: "md" | "map", source: string) {
  const eligible = isDraftEligibleFile(file);
  const key = eligible && file ? `veloom:${kind}-draft:${file}` : "";
  const editedKey = useRef<string | null>(null);
  const [candidate, setCandidate] = useState<Draft | undefined>(() => (key ? localDraft(key) : undefined));
  const [error, setError] = useState(false);
  const [checking, setChecking] = useState(!!key && !candidate);

  useEffect(() => {
    if (file && !eligible) {
      clearEditorDraft(file, kind);
      setCandidate(undefined);
      setChecking(false);
      return;
    }
    if (!key) {
      setCandidate(undefined);
      setChecking(false);
      return;
    }
    let active = true;
    void openDrafts()
      .then((db) => {
        if (!active) return;
        const request = db.transaction("drafts").objectStore("drafts").get(key);
        request.onsuccess = () => {
          if (!active) return;
          setChecking(false);
          if (editedKey.current === key) return;
          const rawLarge = request.result as Draft | undefined;
          const large = rawLarge && !isDraftExpired(rawLarge) ? rawLarge : undefined;
          if (rawLarge && !large) deleteIndexedDbKeys([key]);
          const local = localDraft(key);
          const latest = large && (!local || large.savedAt > local.savedAt) ? large : local;
          if (latest && latest === large) inFlight.set(key, latest);
          setCandidate(latest);
        };
        request.onerror = () => {
          if (active) setChecking(false);
        };
      })
      .catch(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [eligible, file, key, kind]);

  const forget = useCallback(
    (expected: string) => {
      if (!key) return;
      const current = localDraft(key);
      if (current && current.content !== expected) return;
      editedKey.current = key;
      setChecking(false);
      setCandidate(undefined);
      inFlight.delete(key);
      removeLocalStorageKey(key);
      void trackWrite(
        openDrafts().then((db) => {
          const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
          const store = tx.objectStore("drafts");
          const read = store.get(key);
          read.onsuccess = () => {
            const large = read.result as Draft | undefined;
            if (large && (large.content === expected || (current && large.savedAt <= current.savedAt)))
              store.delete(key);
          };
          return committed(tx);
        })
      ).catch(() => setError(true));
    },
    [key]
  );

  const record = useCallback(
    (content: string, mode?: DraftEditMode) => {
      if (!key) return;
      editedKey.current = key;
      setChecking(false);
      setCandidate(undefined);
      const draft = { content, savedAt: Date.now(), mode };
      try {
        localStorage.setItem(key, JSON.stringify(draft));
        inFlight.delete(key);
        setError(false);
        maybePruneEditorDrafts(draft.savedAt);
        return;
      } catch {
        /* A document with embedded images can exceed the localStorage quota. */
      }
      inFlight.set(key, draft);
      void trackWrite(
        openDrafts().then(async (db) => {
          if (inFlight.get(key) !== draft) return;
          const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
          tx.objectStore("drafts").put(draft, key);
          const done = committed(tx);
          tx.commit?.();
          await done;
          if (inFlight.get(key) !== draft) return;
          removeLocalStorageKey(key);
          setError(false);
          maybePruneEditorDrafts(draft.savedAt);
        })
      ).catch(() => setError(true));
    },
    [key]
  );

  return {
    candidate: candidate?.content !== source ? candidate : undefined,
    checking,
    record,
    forget,
    error,
  };
}
