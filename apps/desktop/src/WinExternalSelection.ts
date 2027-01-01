import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ComputerUseAppRule } from "@veloom/shared/ComputerUseTypes.js";
import {
  EXTERNAL_SELECTION_MAX_CHARS,
  type ExternalSelectionSnapshot,
} from "@veloom/shared/ExternalSelectionTypes.js";
import { evaluateComputerUseTargetPolicy } from "./ComputerUseTargetPolicy.js";

const execFileAsync = promisify(execFile);

export const WIN_EXTERNAL_SELECTION_TIMEOUT_MS = 3000;

export interface WinExternalSelectionProbeResult {
  status: "ok" | "unknown_app" | "no_focus" | "secure_field" | "empty" | "error";
  appName?: string;
  processName?: string;
  pid?: number;
  controlType?: string;
  isPassword?: boolean;
  selectedText?: string;
  originalCharCount?: number;
  truncated?: boolean;
}

export type WinExternalSelectionRunner = (script: string, timeoutMs: number) => Promise<string>;

const PASSWORD_MANAGER_PROCESS_RE = /^(?:1password|bitwarden|keepass|keepassxc|enpass|dashlane)(?:\.exe)?$/i;

/**
 * Strictly read-only Windows UI Automation script.
 * - Never sends Ctrl+C or any synthetic key event
 * - Never reads or writes the Windows clipboard
 * - Refuses password fields (Current.IsPassword)
 */
export function buildWinUiaSelectedTextScript(maxChars = EXTERNAL_SELECTION_MAX_CHARS): string {
  const safeMax = Math.max(1, Math.min(EXTERNAL_SELECTION_MAX_CHARS, Math.floor(maxChars)));
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName UIAutomationClient | Out-Null",
    "try {",
    "  $el = [System.Windows.Automation.AutomationElement]::FocusedElement",
    "  if (-not $el) { @{ status = 'no_focus' } | ConvertTo-Json -Compress; exit 0 }",
    "  $cur = $el.Current",
    "  $pidVal = [int]$cur.ProcessId",
    "  $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue",
    "  $procName = if ($proc) { [string]$proc.ProcessName } else { '' }",
    "  $appName = $procName",
    "  if ($cur.IsPassword) { @{ status = 'secure_field'; appName = $appName; processName = $procName; pid = $pidVal; isPassword = $true } | ConvertTo-Json -Compress; exit 0 }",
    "  $pattern = $null",
    "  if (-not $el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {",
    "    @{ status = 'empty'; appName = $appName; processName = $procName; pid = $pidVal } | ConvertTo-Json -Compress; exit 0",
    "  }",
    "  $ranges = $pattern.GetSelection()",
    "  if (-not $ranges -or $ranges.Length -eq 0) { @{ status = 'empty'; appName = $appName; processName = $procName; pid = $pidVal } | ConvertTo-Json -Compress; exit 0 }",
    `  $raw = [string]$ranges[0].GetText(${safeMax + 1})`,
    "  if ([string]::IsNullOrWhiteSpace($raw)) { @{ status = 'empty'; appName = $appName; processName = $procName; pid = $pidVal } | ConvertTo-Json -Compress; exit 0 }",
    `  $origLen = $raw.Length`,
    `  $trunc = $origLen -gt ${safeMax}`,
    `  $clipped = if ($trunc) { $raw.Substring(0, ${safeMax}) } else { $raw }`,
    "  if ($clipped.Length -gt 0 -and [char]::IsHighSurrogate($clipped[$clipped.Length - 1])) { $clipped = $clipped.Substring(0, $clipped.Length - 1); $trunc = $true }",
    "  @{ status = 'ok'; appName = $appName; processName = $procName; pid = $pidVal; controlType = [string]$cur.ControlType.ProgrammaticName; isPassword = $false; selectedText = $clipped; originalCharCount = $origLen; truncated = $trunc } | ConvertTo-Json -Compress",
    "} catch {",
    "  @{ status = 'error' } | ConvertTo-Json -Compress",
    "}",
  ].join("\n");
}

function stripLoneSurrogates(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += text[i]!;
  }
  return out;
}

function clipCodePoints(text: string, limit = EXTERNAL_SELECTION_MAX_CHARS) {
  const clean = stripLoneSurrogates(text);
  const cps = Array.from(clean);
  if (cps.length <= limit) {
    return { text: clean, originalCharCount: cps.length, truncated: clean.length !== text.length };
  }
  return { text: cps.slice(0, limit).join(""), originalCharCount: cps.length, truncated: true };
}

export function evaluateWinExternalSelectionProbe(
  raw: string | WinExternalSelectionProbeResult | null | undefined,
  options: {
    epoch: number;
    appRules?: readonly ComputerUseAppRule[];
    selfPid?: number;
    capturedAt?: string;
  }
): { snapshot: ExternalSelectionSnapshot | null; reason: string } {
  if (!raw) return { snapshot: null, reason: "empty_probe" };
  let parsed: WinExternalSelectionProbeResult;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw.trim()) as WinExternalSelectionProbeResult;
    } catch {
      return { snapshot: null, reason: "invalid_json" };
    }
  } else {
    parsed = raw;
  }
  if (!parsed || typeof parsed !== "object") return { snapshot: null, reason: "invalid_payload" };
  if (parsed.status !== "ok") return { snapshot: null, reason: parsed.status || "error" };
  if (parsed.isPassword === true) return { snapshot: null, reason: "secure_field" };
  if (options.selfPid && parsed.pid === options.selfPid) return { snapshot: null, reason: "self_app" };

  const procName = (parsed.processName ?? "").trim();
  const appName = (procName || parsed.appName || "").trim();
  if (!appName && !procName) return { snapshot: null, reason: "unknown_app" };
  if (PASSWORD_MANAGER_PROCESS_RE.test(procName)) {
    return { snapshot: null, reason: "password_manager" };
  }

  const rawIdentity = [procName, typeof parsed.pid === "number" && parsed.pid > 0 ? `pid:${parsed.pid}` : ""]
    .filter(Boolean)
    .join(" ");
  const verdict = evaluateComputerUseTargetPolicy({
    appName,
    rawMessage: rawIdentity,
    selfPid: options.selfPid,
    appRules: options.appRules ?? [],
  });
  if (
    verdict.decision === "hard_block" ||
    verdict.decision === "deny" ||
    (verdict.decision === "prompt" && verdict.highRiskOnceOnly)
  ) {
    return { snapshot: null, reason: "blocked_app" };
  }

  const selected = typeof parsed.selectedText === "string" ? parsed.selectedText.trim() : "";
  if (!selected) return { snapshot: null, reason: "empty" };
  const clipped = clipCodePoints(selected, EXTERNAL_SELECTION_MAX_CHARS);
  const originalCharCount =
    typeof parsed.originalCharCount === "number" && parsed.originalCharCount > clipped.originalCharCount
      ? parsed.originalCharCount
      : clipped.originalCharCount;
  const truncated = Boolean(parsed.truncated || clipped.truncated);

  return {
    snapshot: {
      epoch: options.epoch,
      text: clipped.text,
      charCount: Array.from(clipped.text).length,
      appName: appName || procName,
      bundleId: procName || appName,
      ...(truncated ? { originalCharCount } : {}),
      truncated,
    },
    reason: "ok",
  };
}

async function runDefaultWinPowerShell(script: string, timeoutMs: number): Promise<string> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
    {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    }
  );
  return stdout;
}

export async function readWinExternalSelection(options: {
  epoch: number;
  platform?: NodeJS.Platform;
  appRules?: readonly ComputerUseAppRule[];
  selfPid?: number;
  timeoutMs?: number;
  runner?: WinExternalSelectionRunner;
  capturedAt?: string;
}): Promise<{ snapshot: ExternalSelectionSnapshot | null; reason: string }> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { snapshot: null, reason: "unsupported_platform" };
  }
  const runner = options.runner ?? runDefaultWinPowerShell;
  const script = buildWinUiaSelectedTextScript(EXTERNAL_SELECTION_MAX_CHARS);
  try {
    const raw = await runner(script, options.timeoutMs ?? WIN_EXTERNAL_SELECTION_TIMEOUT_MS);
    return evaluateWinExternalSelectionProbe(raw, options);
  } catch {
    return { snapshot: null, reason: "error" };
  }
}
