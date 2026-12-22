/**
 * Ephemeral macOS Accessibility external-selection snapshot brought into the Loomi popup
 * strictly on hidden -> visible hotkey transition (B3-01).
 *
 * Security invariants:
 * - Held only in memory inside the active Loomi popup instance; never persisted to drafts,
 *   SQLite, QuickInbox, backup archives, or log files.
 * - Cleared immediately on popup hide, blur-hide, Escape, explicit removal, project switch,
 *   feature toggle-off, or after explicit user submission.
 */
export const EXTERNAL_SELECTION_MAX_CHARS = 8000;

export interface ExternalSelectionSnapshot {
  appName: string;
  bundleId?: string;
  text: string;
  /** Number of characters included in `text` (<= EXTERNAL_SELECTION_MAX_CHARS). */
  charCount: number;
  /** Original character count before truncation when `truncated` is true. */
  originalCharCount?: number;
  truncated: boolean;
  /** Monotonic popup-show epoch used to discard late or stale AX probe results. */
  epoch: number;
}

export interface ExternalSelectionEvent {
  epoch: number;
  snapshot: ExternalSelectionSnapshot | null;
}
