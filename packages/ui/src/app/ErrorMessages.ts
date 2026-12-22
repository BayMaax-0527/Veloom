import { t } from "@veloom/shared/I18n.js";

/** Unwrap Electron IPC remote-method prefixes so user notices stay readable. */
export function formatIpcError(err: unknown, fallback?: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim();
  return cleaned || fallback || t("error.actionFailed");
}
