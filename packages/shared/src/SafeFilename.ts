/**
 * Pure cross-platform filename validation and sanitization helpers (zero Node runtime imports).
 * Shared by desktop main process, backend packages, and browser-only UI modules.
 */

export const WIN_RESERVED_DEVICE_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export const WIN_INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;

export function isWindowsReservedDeviceName(name: string): boolean {
  const trimmed = name.replace(/[. ]+$/, "");
  return WIN_RESERVED_DEVICE_NAME_RE.test(trimmed);
}

/**
 * Sanitizes a single filename/stem segment for cross-OS safety (Windows, macOS, Linux).
 * Replaces `< > : " / \ | ? *` and control chars `\x00-\x1f`, strips trailing dots/spaces,
 * and prefixes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`).
 */
export function sanitizeWindowsSafeFilename(
  raw: string,
  options?: { fallback?: string; replacement?: string; maxLength?: number }
): string {
  const replacement = options?.replacement ?? "-";
  const fallback = options?.fallback ?? "untitled";
  let cleaned = raw
    .replace(WIN_INVALID_FILENAME_CHARS_RE, replacement)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  if (isWindowsReservedDeviceName(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (options?.maxLength && options.maxLength > 0 && cleaned.length > options.maxLength) {
    cleaned = cleaned
      .slice(0, options.maxLength)
      .replace(/[. ]+$/, "")
      .trim();
    if (!cleaned || cleaned === "." || cleaned === "..") {
      return fallback;
    }
    if (isWindowsReservedDeviceName(cleaned)) {
      cleaned =
        `_${cleaned}`
          .slice(0, options.maxLength)
          .replace(/[. ]+$/, "")
          .trim() || fallback;
    }
  }
  return cleaned;
}

/**
 * Validates and returns a single user-supplied filename segment for create/rename operations.
 * Rejects empty names, `.`/`..`, path/control/invalid Windows chars, trailing dots/spaces,
 * and Windows reserved device names.
 */
export function assertValidFilenameSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error("名称不合法");
  }
  if (/[<>:"/\\|?*\x00-\x1f]/.test(trimmed)) {
    throw new Error('名称不能包含系统保留字符（< > : " / \\ | ? *）或控制字符');
  }
  if (/[. ]$/.test(trimmed)) {
    throw new Error("名称不能以空格或句点结尾");
  }
  if (isWindowsReservedDeviceName(trimmed)) {
    throw new Error(`名称不能使用 Windows 系统保留设备名：${trimmed}`);
  }
  return trimmed;
}
