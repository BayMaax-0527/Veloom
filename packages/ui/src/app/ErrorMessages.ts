/** Unwrap Electron IPC remote-method prefixes so user notices stay readable. */
export function formatIpcError(err: unknown, fallback = "操作失败，请重试"): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim();
  return cleaned || fallback;
}
