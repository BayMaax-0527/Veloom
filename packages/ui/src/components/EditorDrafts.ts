import { t } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { isTextReviewableExt } from "../../../shared/src/AttachmentTypes.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

export function canReviewDraftFile(ext: string): boolean {
  return isTextReviewableExt(ext);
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

function localDraft(key: string): Draft | undefined {
  if (inFlight.has(key)) return inFlight.get(key);
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "null") as Draft | null;
    if (data && typeof data.content === "string") return data;
  } catch {
    /* Larger documents can live in IndexedDB. */
  }
}

/** Discard any cached local draft for a file (e.g. when the user explicitly chooses "加载磁盘最新"). */
export function clearEditorDraft(file: string | undefined, kind: "md" | "map"): void {
  if (!file) return;
  const key = `veloom:${kind}-draft:${file}`;
  inFlight.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  void trackWrite(
    openDrafts().then((db) => {
      const tx = db.transaction("drafts", "readwrite", { durability: "strict" });
      tx.objectStore("drafts").delete(key);
      return committed(tx);
    })
  ).catch(() => {});
}

// Record each edit at its point of origin, before a tab, page or window can close.
export function useEditorDraft(file: string | undefined, kind: "md" | "map", source: string) {
  const key = file ? `veloom:${kind}-draft:${file}` : "";
  const editedKey = useRef<string | null>(null);
  const [candidate, setCandidate] = useState<Draft | undefined>(() => (key ? localDraft(key) : undefined));
  const [error, setError] = useState(false);
  const [checking, setChecking] = useState(!!key && !candidate);

  useEffect(() => {
    if (!key) return;
    let active = true;
    void openDrafts()
      .then((db) => {
        if (!active) return;
        const request = db.transaction("drafts").objectStore("drafts").get(key);
        request.onsuccess = () => {
          if (!active) return;
          setChecking(false);
          if (editedKey.current === key) return;
          const large = request.result as Draft | undefined;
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
  }, [key]);

  const forget = useCallback(
    (expected: string) => {
      if (!key) return;
      const current = localDraft(key);
      if (current && current.content !== expected) return;
      editedKey.current = key;
      setChecking(false);
      setCandidate(undefined);
      inFlight.delete(key);
      try {
        localStorage.removeItem(key);
      } catch {
        /* Check the larger store below. */
      }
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
          tx.commit();
          await done;
          if (inFlight.get(key) !== draft) return;
          try {
            localStorage.removeItem(key);
          } catch {
            /* The database copy is committed. */
          }
          setError(false);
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
