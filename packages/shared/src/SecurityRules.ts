import { basename, isAbsolute } from "node:path";
import { getBlockedClaudePolicyReason, isBlockedCliCommand } from "./BlockedProviders.js";
import type { BudgetStatusSnapshot } from "./Types.js";

export {
  isBlockedSensitiveHostPath,
  isContainedPath,
  isPathInsideTrustedExternalDirs,
  isProtectedSensitiveFile,
  matchGlobPattern,
  resolveTrustedExternalPath,
} from "./SensitivePathRules.js";
export {
  evaluateShellCommandPolicy,
  isShellSegmentSafeForAutoAllow,
  type ShellCommandDecision,
  type ShellPolicyEvalContext,
} from "./ShellPolicyRules.js";

const BLOCKED_RUNTIME_ENV_PREFIXES = ["LD_", "DYLD_", "ELECTRON_", "CHROME_"] as const;

const BLOCKED_VELOOM_CONTROL_PREFIXES = (
  "VELOOM_CUA_ VELOOM_SMOKE_ VELOOM_SELF_ VELOOM_OFFICE_ VELOOM_AUTHORIZED_ " +
  "VELOOM_TRUSTED_ VELOOM_PROTECTED_ VELOOM_MCP_ VELOOM_LOOM_ VELOOM_CANVAS_ " +
  "VELOOM_GMAIL_ VELOOM_MICROSOFT_"
).split(" ");

const BLOCKED_RUNTIME_ENV_EXACT = new Set(
  (
    "NODE_OPTIONS NODE_EXTRA_CA_CERTS NODE_PATH NODE_REDIRECT_WARNINGS " +
    "PYTHONSTARTUP PYTHONPATH PYTHONHOME PYTHONINSPECT PYTHONUSERBASE " +
    "BASH_ENV ENV ZDOTDIR IFS SHELLOPTS PS4 PROMPT_COMMAND " +
    "GIT_SSH_COMMAND GIT_SSH GIT_EXEC_PATH GIT_EXTERNAL_DIFF GIT_PAGER " +
    "GIT_EDITOR GIT_TEMPLATE_DIR GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT " +
    "PERL5OPT PERL5LIB RUBYOPT RUBYLIB JAVA_TOOL_OPTIONS _JAVA_OPTIONS " +
    "GCONV_PATH HOSTALIASES LOCALDOMAIN MALLOC_CONF COMSPEC PATHEXT HOME USERPROFILE " +
    "TMPDIR TEMP TMP " +
    "VELOOM_DEV_URL VELOOM_INTERACTIVE_SMOKE VELOOM_HEADLESS VELOOM_TRASH_DIR " +
    "VELOOM_TRASH_TARGET VELOOM_LOCK_DIR VELOOM_DATA_DIR VELOOM_DRAFTS_DIR " +
    "VELOOM_WORKSPACE_NAME VELOOM_PROJECT_ROOT"
  ).split(" ")
);

export function isBlockedRuntimeEnvVarName(
  name: string,
  options?: { blockPath?: boolean; allowNonControlVeloom?: boolean; allowHome?: boolean }
): boolean {
  const upper = name.trim().toUpperCase();
  if (!upper) return true;
  if (options?.blockPath && upper === "PATH") return true;
  if (options?.allowHome && (upper === "HOME" || upper === "USERPROFILE")) return false;
  if (BLOCKED_RUNTIME_ENV_EXACT.has(upper)) return true;
  if (BLOCKED_RUNTIME_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (!options?.allowNonControlVeloom && upper.startsWith("VELOOM_")) return true;
  return BLOCKED_VELOOM_CONTROL_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function sanitizeRuntimeEnvVars(
  vars: Record<string, string | undefined> | null | undefined,
  options?: { blockPath?: boolean; allowNonControlVeloom?: boolean; maxValueLen?: number }
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!vars || typeof vars !== "object") return out;
  const maxLen = options?.maxValueLen ?? 2000;
  for (const [rawKey, rawVal] of Object.entries(vars)) {
    const cleanKey = rawKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
    if (
      isBlockedRuntimeEnvVarName(cleanKey, {
        blockPath: options?.blockPath,
        allowNonControlVeloom: options?.allowNonControlVeloom,
      })
    ) {
      continue;
    }
    if (typeof rawVal === "string") {
      out[cleanKey] = rawVal.slice(0, maxLen);
    }
  }
  return out;
}

export function isBackgroundPausedByBudget(snapshot: BudgetStatusSnapshot): boolean {
  if (!snapshot.pauseBackgroundOnLimit) return false;
  if (snapshot.dailyExceeded || snapshot.monthlyExceeded) return true;
  if (!snapshot.allowUnpricedBackground) {
    if ((snapshot.dailyLimitUsd ?? 0) > 0 && (snapshot.todayUnverified ?? 0) > 0) return true;
    if ((snapshot.monthlyLimitUsd ?? 0) > 0 && (snapshot.monthUnverified ?? 0) > 0) return true;
  }
  return false;
}

const BLOCKED_PROBE_BINARIES = new Set(
  (
    "sh bash zsh fish csh tcsh ksh dash cmd cmd.exe powershell powershell.exe pwsh pwsh.exe " +
    "osascript open xdg-open sudo su doas env xargs curl wget rm dd chmod chown kill pkill eval"
  ).split(" ")
);

const SAFE_PROBE_ARG_RE = /^(--?(?:version|v|V|help|h)|-version|version|help|info|status)$/;
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._@+-]+$/;

export function validateCliProbeRequest(
  command: string,
  versionArgs?: string[]
): { ok: true; command: string; versionArgs: string[] } | { ok: false; error: string } {
  const clean = (command ?? "").trim();
  const abs = isAbsolute(clean);
  if (!clean || /[\r\n\0;&|`$<>()]/.test(clean) || (!abs && /\s/.test(clean))) {
    return { ok: false, error: "命令格式无效" };
  }
  if (!abs && (clean.includes("/") || clean.includes("\\") || !SAFE_BIN_NAME_RE.test(clean))) {
    return { ok: false, error: "探测命令仅允许可执行文件名或绝对路径" };
  }
  const base = basename(clean).toLowerCase();
  if (!SAFE_BIN_NAME_RE.test(base) || BLOCKED_PROBE_BINARIES.has(base)) {
    return { ok: false, error: `不允许探测系统脚本解释器或危险命令：${base}` };
  }
  const rawArgs = Array.isArray(versionArgs) && versionArgs.length > 0 ? versionArgs : ["--version"];
  if (rawArgs.length > 3) {
    return { ok: false, error: "版本探测参数数量过多" };
  }
  const safeArgs: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== "string") return { ok: false, error: "版本探测参数格式无效" };
    const trimmed = arg.trim();
    if (!SAFE_PROBE_ARG_RE.test(trimmed)) {
      return { ok: false, error: `不允许的版本探测参数：${trimmed}` };
    }
    safeArgs.push(trimmed);
  }
  if (isBlockedCliCommand(clean, safeArgs)) {
    return { ok: false, error: getBlockedClaudePolicyReason() };
  }
  return { ok: true, command: clean, versionArgs: safeArgs };
}

function isBlockedMetadataIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c, d] = parts;
  if (a === 0) return true; // unspecified 0.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / AWS, GCP, Azure metadata 169.254.0.0/16
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud metadata
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata.internal",
  "metadata.azure.com",
  "metadata.aws.internal",
]);

function expandIpv6Words(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const octets = addr
      .slice(lastColon + 1)
      .split(".")
      .map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    addr = `${addr.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) =>
    s ? s.split(":").map((t) => (/^[0-9a-f]{1,4}$/.test(t) ? Number.parseInt(t, 16) : -1)) : [];
  const left = parse(halves[0] ?? "");
  const right = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (left.some((n) => n < 0) || right.some((n) => n < 0)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  return missing >= 1 ? [...left, ...Array<number>(missing).fill(0), ...right] : null;
}

function ipv4FromWords(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Blocks cloud metadata, link-local, unspecified, and multicast hosts while still allowing
 * legitimate loopback (`127.0.0.1`, `::1`, `localhost`) and LAN hosts (Ollama, corp vLLM/IMAP).
 */
export function isBlockedCloudMetadataHost(rawHost: string): boolean {
  const clean = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .split("%")[0]
    .trim();
  if (!clean) return true;
  if (BLOCKED_METADATA_HOSTNAMES.has(clean) || clean.endsWith(".metadata.google.internal")) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) return isBlockedMetadataIpv4(clean);
  if (clean.includes(":")) {
    const g = expandIpv6Words(clean);
    if (!g) return true;
    const zero6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (zero6 && g[6] === 0 && g[7] === 0) return true; // ::
    if (zero6 && g[6] === 0 && g[7] === 1) return false; // ::1 loopback allowed
    if (zero6) return isBlockedMetadataIpv4(ipv4FromWords(g[6], g[7])); // IPv4-compatible
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isBlockedMetadataIpv4(ipv4FromWords(g[6], g[7])); // IPv4-mapped
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedMetadataIpv4(ipv4FromWords(g[6], g[7])); // NAT64
    }
    if (g[0] === 0x2002) return isBlockedMetadataIpv4(ipv4FromWords(g[1], g[2])); // 6to4
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true; // AWS IPv6 metadata fd00:ec2::254
    }
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true; // link-local / multicast
  }
  return false;
}

export function validateElectronFetchUrl(input: Parameters<typeof fetch>[0]): string {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : typeof input === "object" && input && "url" in input
          ? String(input.url)
          : "";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`无效的网络请求 URL：${raw.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`安全策略已阻止非 HTTP(S) 协议请求：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全策略已阻止包含内嵌凭据的 URL 请求");
  }
  if (isBlockedCloudMetadataHost(parsed.hostname)) {
    throw new Error("安全策略已阻止访问云元数据、链路本地或保留地址");
  }
  return parsed.toString();
}
