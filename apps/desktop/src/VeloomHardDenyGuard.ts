/**
 * Veloom non-bypassable hard-deny security redlines.
 *
 * Evaluated BEFORE every Direct API TaskAccess preset (`ask` / `assist` / `full`)
 * and BEFORE every ACP CLI native mode (`build` / `auto` / `plan` / etc.).
 *
 * Covers:
 * - Redline 2: Absolute deny on Veloom `dataDir` (SQLite, snapshots/blobs, secrets)
 *   and protected credential paths (`.ssh`, `.aws`, `.gnupg`, `.kube`, Keychains,
 *   `.env` / `.env.*` except `.env.example`, private keys).
 * - Redline 3: Absolute deny on shell/script manipulation of Veloom's own window
 *   or process (`AXUIElement` / `CGEvent` / `osascript` / `cliclick` / `swiftc`
 *   targeting Veloom / Electron self PID) AND absolute deny on shell GUI automation
 *   bypass attempts after CUA Kill Switch has been tripped in the session.
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isBlockedSensitiveHostPath, isContainedPath } from "@veloom/shared/SensitivePathRules.js";
import { isPlainFileInspection } from "@veloom/shared/ShellPolicyRules.js";
import { canonicalPathForContainment, resolveScopePath, type ScopeChangedPaths } from "./AcpScopePolicy.js";

export interface VeloomHardDenyInput {
  readonly kind?: string | null;
  readonly changedPaths?: ScopeChangedPaths;
  readonly commandText?: string | null;
  readonly rawInputText?: string | null;
  readonly projectRoot?: string | null;
  readonly dataDir?: string | null;
  readonly allowedDataSubdirs?: ReadonlyArray<string>;
  readonly protectedFilePatterns?: ReadonlyArray<string>;
  readonly cuaKillSwitchTripped?: boolean;
  readonly selfPid?: number;
}

export type VeloomHardDenyVerdict =
  { readonly deny: false } | { readonly deny: true; readonly rule: string; readonly reason: string };

const GUI_AUTOMATION_TOOLS_RE =
  /\b(?:AXUIElement|AXApplication|CGEvent(?:Create|Post)|osascript|cliclick|xdotool|ydotool|wtype|dotool|kdotool|screencapture|UI\s*Scripting|System\s+Events|Accessibility|AppKit|ApplicationServices|CoreGraphics|SendKeys|pyautogui|pynput|robotjs)\b/i;

const SELF_WINDOW_TARGETS_RE =
  /\b(?:veloom(?:-dev)?|com\.veloom(?:\.[a-z0-9-]+)*|veloom-desktop|Electron(?:\.app)?|com\.github\.Electron)\b/i;

const COMPILER_OR_SCRIPT_GUI_RE = /\b(?:swiftc|swift|osascript|python3?|node|ruby|perl)\b/i;

const SENSITIVE_DATA_TOKENS_RE =
  /(?:^|[\s"'`=:/\\])(?:veloom\.sqlite(?:-wal|-shm)?|veloom-data|file-snapshots|api-providers\.json|mail-accounts\.json|mcp-tokens\.json|web-search\.json|calendar-feeds\.json|\.ssh(?:[/\\]|$)|\.aws(?:[/\\]|$)|\.gnupg(?:[/\\]|$)|\.kube(?:[/\\]|$)|\.config[/\\]gh(?:[/\\]|$)|Library[/\\]Keychains)/i;

const BARE_SENSITIVE_FILENAME_RE =
  /^(?:\.env(?:\.[^.\s/\\]+)?|\.npmrc|\.netrc|\.pypirc|\.pgpass|id_rsa|id_ed25519|id_ecdsa|id_dsa|hosts\.yml|credentials\.json|[^/\s]+\.(?:pem|key|p12|pfx|kdbx))$/i;

function dequoteShellFragments(text: string): string {
  // Collapse inline quote splits like `~/.s""sh/config` or `osa"script"` for static redline scanning.
  return text.replace(/["'\\]/g, "");
}

function checkBlockedPath(
  rawPath: string,
  cwd: string | null,
  dataDir: string | null | undefined,
  allowedDataSubdirs: ReadonlyArray<string>,
  protectedFilePatterns: ReadonlyArray<string>
): VeloomHardDenyVerdict {
  if (!rawPath.trim()) {
    return { deny: false };
  }
  const joined = resolveScopePath(rawPath, cwd) ?? rawPath;
  const canonical = canonicalPathForContainment(joined);
  const effectivePath = canonical ?? joined;

  const hostCheck = isBlockedSensitiveHostPath({
    realTargetPath: effectivePath,
    dataDir: dataDir ?? undefined,
    allowedDataSubdirs: [...allowedDataSubdirs],
    protectedFilePatterns: [...protectedFilePatterns],
  });
  if (hostCheck.blocked) {
    return {
      deny: true,
      rule: "redline_protected_path",
      reason: `安全红线拦截：禁止访问${hostCheck.reason ?? "受保护目录或凭据"}（${basename(effectivePath)}）`,
    };
  }

  return { deny: false };
}

function extractCommandPathCandidates(commandText: string): string[] {
  const candidates: string[] = [];
  const tokenRe = /"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&<>()]+)/g;
  const pushCandidate = (rawVal: string) => {
    const val = dequoteShellFragments(rawVal).trim();
    if (!val) return;
    if (val.startsWith("~/")) {
      candidates.push(join(homedir(), val.slice(2)));
    } else if (
      val.startsWith("/") ||
      /^[A-Za-z]:[\\/]/.test(val) ||
      val.includes("/") ||
      val.includes("\\") ||
      val.startsWith(".env") ||
      BARE_SENSITIVE_FILENAME_RE.test(val)
    ) {
      candidates.push(val);
    }
  };
  for (const match of commandText.matchAll(tokenRe)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw) continue;
    if (raw.startsWith("-")) {
      // Handle flag-attached paths such as `grep -f.env`, `--file=.env`, `-i~/.ssh/id_rsa`
      const eqIdx = raw.indexOf("=");
      if (eqIdx > 1) {
        pushCandidate(raw.slice(eqIdx + 1));
      } else if (/^-[A-Za-z](.+)$/.test(raw) && raw.length > 2) {
        pushCandidate(raw.slice(2));
      }
      continue;
    }
    const eqIdx = raw.indexOf("=");
    const val =
      eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.slice(0, eqIdx)) ? raw.slice(eqIdx + 1) : raw;
    pushCandidate(val);
  }
  return candidates;
}

function checkSelfManipulationAndKillSwitch(
  commandText: string,
  cuaKillSwitchTripped: boolean,
  selfPid: number
): VeloomHardDenyVerdict {
  const trimmed = commandText.trim();
  const normalized = dequoteShellFragments(trimmed);
  if (!trimmed || (isPlainFileInspection(trimmed) && isPlainFileInspection(normalized))) {
    return { deny: false };
  }

  const hasGuiAutomation = GUI_AUTOMATION_TOOLS_RE.test(trimmed) || GUI_AUTOMATION_TOOLS_RE.test(normalized);
  const referencesSelf =
    SELF_WINDOW_TARGETS_RE.test(trimmed) ||
    SELF_WINDOW_TARGETS_RE.test(normalized) ||
    (Number.isInteger(selfPid) && selfPid > 0 && new RegExp(`\\b${selfPid}\\b`).test(normalized));

  // Redline 3A: never allow shell/script automation targeting Veloom's own window or process
  if (hasGuiAutomation && referencesSelf) {
    return {
      deny: true,
      rule: "redline_self_window_manipulation",
      reason: "安全红线拦截：严禁通过终端或脚本操控 Veloom 自身界面与进程。",
    };
  }

  // Also block compiling/running ad-hoc Accessibility/AXUIElement clicker binaries against any app when
  // combined with Veloom or generic AXPress / AXClick simulation inside shell.
  if (
    COMPILER_OR_SCRIPT_GUI_RE.test(trimmed) &&
    /\b(?:AXUIElementPerformAction|AXPress|AXUIElementCreateApplication|CGEventCreateMouseEvent)\b/i.test(
      trimmed
    )
  ) {
    return {
      deny: true,
      rule: "redline_self_window_manipulation",
      reason: "安全红线拦截：禁止在终端编译或运行 Accessibility/CGEvent 模拟点击脚本绕过桌面管控。",
    };
  }

  // Redline 3B: once CUA Kill Switch is tripped, block shell GUI/desktop automation bypasses
  if (cuaKillSwitchTripped && hasGuiAutomation) {
    return {
      deny: true,
      rule: "redline_cua_kill_switch_bypass",
      reason: "安全红线拦截：当前会话已触发桌面急停（Kill Switch），禁止借终端命令继续执行桌面操控。",
    };
  }

  return { deny: false };
}

/**
 * Evaluates Veloom's non-bypassable security redlines (Redline 2 & Redline 3).
 * Always returns `{ deny: true, ... }` when a redline is violated, regardless of
 * API TaskAccess preset (`full`) or external CLI native mode (`build`).
 */
export function evaluateVeloomHardDeny(input: VeloomHardDenyInput): VeloomHardDenyVerdict {
  const cwd = input.projectRoot ?? null;
  const allowedDataSubdirs = input.allowedDataSubdirs ?? (cwd ? [cwd] : []);
  const protectedPatterns = input.protectedFilePatterns ?? [];

  if (Array.isArray(input.changedPaths)) {
    for (const rawPath of input.changedPaths) {
      const verdict = checkBlockedPath(rawPath, cwd, input.dataDir, allowedDataSubdirs, protectedPatterns);
      if (verdict.deny) return verdict;
    }
  } else if (input.changedPaths === "unknown" && input.rawInputText) {
    // Fail-closed scan when changedPaths is `"unknown"` (e.g. `~/`, `file://`, or >256 paths)
    const rawScan = dequoteShellFragments(input.rawInputText);
    if (SENSITIVE_DATA_TOKENS_RE.test(input.rawInputText) || SENSITIVE_DATA_TOKENS_RE.test(rawScan)) {
      return {
        deny: true,
        rule: "redline_unknown_path_sensitive_token",
        reason: "安全红线拦截：未解析路径参数命中 Veloom 内部数据或系统凭据目录禁区。",
      };
    }
    if (input.dataDir) {
      const canonicalDataDir = canonicalPathForContainment(input.dataDir) ?? input.dataDir;
      const lowerRaw = rawScan.toLowerCase();
      if (
        canonicalDataDir.length >= 6 &&
        lowerRaw.includes(canonicalDataDir.toLowerCase()) &&
        !allowedDataSubdirs.some((sub) => {
          const canonicalSub = canonicalPathForContainment(sub) ?? sub;
          return (
            isContainedPath(canonicalSub, canonicalDataDir) && lowerRaw.includes(canonicalSub.toLowerCase())
          );
        })
      ) {
        return {
          deny: true,
          rule: "redline_unknown_path_datadir",
          reason: "安全红线拦截：未解析路径参数试图访问 Veloom 内部数据目录。",
        };
      }
    }
    const rawCandidates = new Set<string>(extractCommandPathCandidates(input.rawInputText));
    for (const part of rawScan.split(/[\s"'`,;{}[\]()<>]+/)) {
      if (!part) continue;
      if (part.includes("/") || part.includes("\\") || part.startsWith(".") || part.startsWith("file://")) {
        rawCandidates.add(part);
      }
    }
    for (const candidate of rawCandidates) {
      const normalizedCand = candidate.startsWith("file://")
        ? decodeURIComponent(candidate.replace(/^file:\/\//i, ""))
        : candidate;
      const verdict = checkBlockedPath(
        normalizedCand,
        cwd,
        input.dataDir,
        allowedDataSubdirs,
        protectedPatterns
      );
      if (verdict.deny) return verdict;
    }
  }

  const commandText = (input.commandText ?? "").trim();
  if (commandText) {
    const normalizedCmd = dequoteShellFragments(commandText);
    const guiVerdict = checkSelfManipulationAndKillSwitch(
      commandText,
      Boolean(input.cuaKillSwitchTripped),
      input.selfPid ?? process.pid
    );
    if (guiVerdict.deny) return guiVerdict;

    if (input.dataDir) {
      const canonicalDataDir = canonicalPathForContainment(input.dataDir) ?? input.dataDir;
      const lowerCmd = normalizedCmd.toLowerCase();
      if (
        canonicalDataDir.length >= 6 &&
        lowerCmd.includes(canonicalDataDir.toLowerCase()) &&
        !allowedDataSubdirs.some((sub) => {
          const canonicalSub = canonicalPathForContainment(sub) ?? sub;
          return (
            isContainedPath(canonicalSub, canonicalDataDir) && lowerCmd.includes(canonicalSub.toLowerCase())
          );
        })
      ) {
        return {
          deny: true,
          rule: "redline_datadir_command",
          reason: "安全红线拦截：严禁通过终端命令读取或修改 Veloom 内部数据目录。",
        };
      }
    }

    if (SENSITIVE_DATA_TOKENS_RE.test(commandText) || SENSITIVE_DATA_TOKENS_RE.test(normalizedCmd)) {
      return {
        deny: true,
        rule: "redline_sensitive_command_token",
        reason: "安全红线拦截：命令命中 Veloom 内部数据或系统凭据目录禁区。",
      };
    }

    for (const candidate of extractCommandPathCandidates(commandText)) {
      const verdict = checkBlockedPath(candidate, cwd, input.dataDir, allowedDataSubdirs, protectedPatterns);
      if (verdict.deny) return verdict;
    }
  }

  return { deny: false };
}
