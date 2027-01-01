import { sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useRef } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { subscribeFileChanged } from "./FileChangeBus.js";

export interface UseDocumentFreshnessSyncOptions {
  active: boolean;
  entryPath: string;
  projectRoot: string;
  isTextBased: boolean;
  isOffice: boolean;
  isSheet: boolean;
  isCsvOrTsv: boolean;
  csvSourceMode: boolean;
  dirtyRef: React.MutableRefObject<boolean>;
  revisionRef: React.MutableRefObject<string>;
  officeRevisionRef: React.MutableRefObject<string>;
  sheetRevisionRef: React.MutableRefObject<string>;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  loadContent: (discardLocalDraft?: boolean, silent?: boolean) => Promise<boolean>;
  setExternalConflict: (conflict: boolean) => void;
  onSyncedToast: () => void;
}

/**
 * Handles revision-based external change detection and re-activation freshness checks:
 * - Subscribes to the multi-file `FileChangeBus` (never drops simultaneous multi-file events).
 * - Replaces blind 1.6s wall-clock self-save suppression with disk revision comparison.
 * - Verifies disk freshness whenever a tab flips `active: false -> true`.
 */
export function useDocumentFreshnessSync({
  active,
  entryPath,
  projectRoot,
  isTextBased,
  isOffice,
  isSheet,
  isCsvOrTsv,
  csvSourceMode,
  dirtyRef,
  revisionRef,
  officeRevisionRef,
  sheetRevisionRef,
  fileChangedSignal,
  loadContent,
  setExternalConflict,
  onSyncedToast,
}: UseDocumentFreshnessSyncOptions): void {
  const wasActiveRef = useRef(active);
  const lastHandledSignalSeqRef = useRef(0);
  const inFlightCheckRef = useRef(false);

  const checkRevisionMatchesCurrent = useCallback(async (): Promise<"same" | "changed" | "unknown"> => {
    const files = getVeloomClient().files;
    try {
      if (isTextBased || (isCsvOrTsv && csvSourceMode)) {
        const expected = revisionRef.current;
        if (!expected) return "unknown";
        const snap = await files.readText(entryPath, projectRoot);
        return snap.revision === expected ? "same" : "changed";
      }
      if (isOffice) {
        const expected = officeRevisionRef.current;
        if (!expected) return "unknown";
        const snap = await files.readOfficePreview(entryPath, projectRoot);
        if (!snap.revision) return "unknown";
        return snap.revision === expected ? "same" : "changed";
      }
      if (isSheet) {
        const expected = sheetRevisionRef.current;
        if (!expected) return "unknown";
        const snap = await files.readSpreadsheet(entryPath, projectRoot);
        if (!snap.revision) return "unknown";
        return snap.revision === expected ? "same" : "changed";
      }
    } catch {
      return "unknown";
    }
    return "unknown";
  }, [
    entryPath,
    projectRoot,
    isTextBased,
    isOffice,
    isSheet,
    isCsvOrTsv,
    csvSourceMode,
    revisionRef,
    officeRevisionRef,
    sheetRevisionRef,
  ]);

  const handleExternalChange = useCallback(
    async (notifyOnSync: boolean) => {
      if (inFlightCheckRef.current) return;
      inFlightCheckRef.current = true;
      try {
        const status = await checkRevisionMatchesCurrent();
        if (status === "same") return;
        if (dirtyRef.current) {
          setExternalConflict(true);
          return;
        }
        const ok = await loadContent(false, isOffice || isSheet);
        if (ok && notifyOnSync) onSyncedToast();
      } finally {
        inFlightCheckRef.current = false;
      }
    },
    [
      checkRevisionMatchesCurrent,
      dirtyRef,
      isOffice,
      isSheet,
      loadContent,
      onSyncedToast,
      setExternalConflict,
    ]
  );

  // Subscribe to multi-file pub/sub bus so concurrent updates to other files never mask this one
  useEffect(() => {
    return subscribeFileChanged((changedPath) => {
      if (!sameWorkspacePath(changedPath, entryPath)) return;
      void handleExternalChange(true);
    });
  }, [entryPath, handleExternalChange]);

  // Keep backwards compatibility with direct `fileChangedSignal` prop (e.g. isolated tests)
  useEffect(() => {
    if (!fileChangedSignal || !sameWorkspacePath(fileChangedSignal.filePath, entryPath)) return;
    if (lastHandledSignalSeqRef.current === fileChangedSignal.seq) return;
    lastHandledSignalSeqRef.current = fileChangedSignal.seq;
    void handleExternalChange(true);
  }, [fileChangedSignal, entryPath, handleExternalChange]);

  // Re-check disk freshness whenever an inactive tab becomes active again
  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!becameActive) return;
    if (!isTextBased && !isOffice && !isSheet) return;
    void handleExternalChange(true);
  }, [active, isTextBased, isOffice, isSheet, handleExternalChange]);
}
