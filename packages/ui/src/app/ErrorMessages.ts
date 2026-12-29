import { type I18nKey, t } from "@veloom/shared/I18n.js";

const SPAWN_ENOENT_RE = /\bspawn\s+([^\s]+)\s+ENOENT\b/i;

const RAW_ERROR_RULES: ReadonlyArray<{ pattern: RegExp; key: I18nKey }> = [
  {
    pattern:
      /\b(?:EACCES|EPERM)\b|operation not permitted|permission denied,\s*(?:open|stat|lstat|mkdir|unlink|scandir|read|write|access|copyfile|rename)/i,
    key: "error.permissionDenied",
  },
  { pattern: /\bENOENT\b|no such file or directory/i, key: "error.notFound" },
  { pattern: /\bENOSPC\b|no space left on device/i, key: "error.diskFull" },
  { pattern: /\b(?:EBUSY|EMFILE|ENFILE|ETXTBSY)\b|resource busy or locked/i, key: "error.fileBusy" },
  { pattern: /\bSQLITE_BUSY\b|database is locked/i, key: "error.dbBusy" },
  { pattern: /\bSQLITE_CORRUPT\b|database disk image is malformed/i, key: "error.dbCorrupt" },
  {
    pattern: /\bTimeoutError\b|the operation was aborted due to timeout|\brequest\s+timed\s*out\b/i,
    key: "error.timeout",
  },
  {
    pattern:
      /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|ERR_INTERNET_DISCONNECTED|UND_ERR_CONNECT_TIMEOUT)\b|fetch failed|network\s+error|socket hang up/i,
    key: "error.networkUnreachable",
  },
  {
    pattern:
      /(?:HTTP(?:\/[\d.]+)?\s+|status(?:\s*code)?[\s:=]*|\bcode[\s:=]*)401\b|\b401\s+Unauthorized\b|\b(?:invalid_api_key|authentication_error)\b|incorrect api key|invalid api key/i,
    key: "error.authUnauthorized",
  },
  {
    pattern: /(?:HTTP(?:\/[\d.]+)?\s+|status(?:\s*code)?[\s:=]*|\bcode[\s:=]*)403\b|\b403\b.*\bforbidden\b/i,
    key: "error.authForbidden",
  },
  {
    pattern:
      /(?:HTTP(?:\/[\d.]+)?\s+|status(?:\s*code)?[\s:=]*|\bcode[\s:=]*)429\b|\b429\b.*(?:too many requests|rate[_\s-]?limit)|too many requests|insufficient_quota|\brate_limit_exceeded\b/i,
    key: "error.rateLimited",
  },
  {
    pattern:
      /(?:HTTP(?:\/[\d.]+)?\s+|status(?:\s*code)?[\s:=]*|\bcode[\s:=]*)(?:502|503|504)\b|\b503\s+service unavailable\b|bad gateway|gateway timeout|overloaded_error/i,
    key: "error.upstreamUnavailable",
  },
  { pattern: /\bAbortError\b|the operation was aborted(?!\s+due to timeout)/i, key: "error.aborted" },
];

const CJK_CHAR_RE = /[\u3400-\u9fff]/;

/**
 * Unwrap Electron IPC remote-method prefixes and translate raw low-level OS,
 * SQLite, network, or HTTP error strings into human-readable localized copy.
 * Existing localized domain messages pass through intact.
 */
export function formatIpcError(err: unknown, fallback?: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^(?:TypeError|RangeError|TimeoutError|Error):\s*/i, "")
    .trim();
  if (!cleaned) return fallback || t("error.actionFailed");
  // Preserve explicit domain-localized messages (e.g. Chinese guidance from IPC handlers)
  if (!CJK_CHAR_RE.test(cleaned)) {
    const spawnMatch = SPAWN_ENOENT_RE.exec(cleaned);
    if (spawnMatch?.[1]) {
      return t("error.commandNotFound", { cmd: spawnMatch[1] });
    }
    for (const rule of RAW_ERROR_RULES) {
      if (rule.pattern.test(cleaned)) {
        return t(rule.key);
      }
    }
  }
  return cleaned;
}
