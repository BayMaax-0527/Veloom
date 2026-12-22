import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ComputerUseAppRule } from "@veloom/shared/ComputerUseTypes.js";
import {
  EXTERNAL_SELECTION_MAX_CHARS,
  type ExternalSelectionSnapshot,
} from "@veloom/shared/ExternalSelectionTypes.js";
import { evaluateComputerUseTargetPolicy } from "./ComputerUseTargetPolicy.js";

const execFileAsync = promisify(execFile);

export const EXTERNAL_SELECTION_TIMEOUT_MS = 1200;

export interface MacExternalSelectionProbeResult {
  status:
    | "ok"
    | "untrusted"
    | "secure_input"
    | "unknown_app"
    | "no_focus"
    | "unknown_role"
    | "secure_field"
    | "empty"
    | "error";
  appName?: string;
  bundleId?: string;
  pid?: number;
  role?: string;
  subrole?: string;
  secureInput?: boolean;
  selectedText?: string;
  originalCharCount?: number;
  truncated?: boolean;
}

export interface MacExternalSelectionRunner {
  (script: string, timeoutMs: number): Promise<string>;
}

const SECURE_ROLE_PATTERN = /(?:secure|password)/i;

/**
 * Pure JXA script that inspects ONLY macOS Accessibility (`kAXSelectedTextAttribute`)
 * of the currently focused control in the frontmost application BEFORE Veloom steals focus.
 *
 * Strictly forbidden:
 * - Never calls AXIsProcessTrustedWithOptions({ prompt: true }) (no background prompts)
 * - Never simulates Cmd+C or key events
 * - Never reads or writes NSPasteboard / clipboard
 * - Never requests Screen Recording permission
 */
export function buildMacAxSelectedTextJxa(maxChars = EXTERNAL_SELECTION_MAX_CHARS): string {
  const safeMaxChars = Math.max(1, Math.min(EXTERNAL_SELECTION_MAX_CHARS, Math.floor(maxChars)));
  return `
ObjC.import("Cocoa");
ObjC.import("ApplicationServices");
ObjC.import("Carbon");

function unwrapAxString(val) {
  if (!val) return "";
  try {
    var obj = val;
    try {
      obj = ObjC.castRefToObject(val);
    } catch (e) {}
    var unwrapped = ObjC.unwrap(obj);
    if (typeof unwrapped === "string") {
      return unwrapped === "[object Ref]" ? "" : unwrapped;
    }
    return "";
  } catch (e) {
    return "";
  }
}

function copyAxAttr(elem, attrName) {
  try {
    var outRef = Ref();
    var err = $.AXUIElementCopyAttributeValue(elem, $(attrName), outRef);
    if (err !== 0) return { ok: false, err: Number(err), value: null };
    return { ok: true, err: 0, value: outRef[0] };
  } catch (e) {
    return { ok: false, err: -1, value: null };
  }
}

function getAxElementPid(elem) {
  try {
    var pidRef = Ref("int");
    var err = $.AXUIElementGetPid(elem, pidRef);
    if (err !== 0) return 0;
    return Number(pidRef[0] || 0);
  } catch (e) {
    return 0;
  }
}

function clipCodePoints(str, limit) {
  var cps = Array.from(str);
  if (cps.length <= limit) {
    return { text: str, originalCharCount: cps.length, truncated: false };
  }
  return { text: cps.slice(0, limit).join(""), originalCharCount: cps.length, truncated: true };
}

(function () {
  try {
    if (!$.AXIsProcessTrusted()) {
      return JSON.stringify({ status: "untrusted" });
    }
    if (typeof $.IsSecureEventInputEnabled === "function" && $.IsSecureEventInputEnabled()) {
      return JSON.stringify({ status: "secure_input", secureInput: true });
    }
    var app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!app) {
      return JSON.stringify({ status: "unknown_app" });
    }
    var appName = unwrapAxString(app.localizedName);
    var bundleId = unwrapAxString(app.bundleIdentifier);
    var pid = Number(app.processIdentifier || 0);
    if (!appName || !pid) {
      return JSON.stringify({ status: "unknown_app", appName: appName, bundleId: bundleId, pid: pid });
    }
    var axApp = $.AXUIElementCreateApplication(pid);
    var focusRes = copyAxAttr(axApp, "AXFocusedUIElement");
    var usedSystemWide = false;
    if (!focusRes.ok || !focusRes.value) {
      var sysWide = $.AXUIElementCreateSystemWide();
      focusRes = copyAxAttr(sysWide, "AXFocusedUIElement");
      usedSystemWide = true;
    }
    if (!focusRes.ok || !focusRes.value) {
      return JSON.stringify({ status: "no_focus", appName: appName, bundleId: bundleId, pid: pid });
    }
    var focused = ObjC.castRefToObject(focusRes.value);
    if (usedSystemWide) {
      var focusedPid = getAxElementPid(focused);
      if (!focusedPid || focusedPid !== pid) {
        return JSON.stringify({ status: "unknown_app", appName: appName, bundleId: bundleId, pid: focusedPid || pid });
      }
    }
    var roleRes = copyAxAttr(focused, "AXRole");
    var subroleRes = copyAxAttr(focused, "AXSubrole");
    var role = roleRes.ok ? unwrapAxString(roleRes.value) : "";
    var subrole = subroleRes.ok ? unwrapAxString(subroleRes.value) : "";
    if (!role) {
      return JSON.stringify({
        status: "unknown_role",
        appName: appName,
        bundleId: bundleId,
        pid: pid,
        role: role,
        subrole: subrole,
      });
    }
    if (
      role === "AXSecureTextField" ||
      subrole === "AXSecureTextField" ||
      /secure|password/i.test(role) ||
      /secure|password/i.test(subrole)
    ) {
      return JSON.stringify({
        status: "secure_field",
        appName: appName,
        bundleId: bundleId,
        pid: pid,
        role: role,
        subrole: subrole,
      });
    }
    var textRes = copyAxAttr(focused, "AXSelectedText");
    var rawText = textRes.ok ? unwrapAxString(textRes.value) : "";
    if (!rawText || !rawText.trim()) {
      return JSON.stringify({
        status: "empty",
        appName: appName,
        bundleId: bundleId,
        pid: pid,
        role: role,
        subrole: subrole,
      });
    }
    var clipped = clipCodePoints(rawText.replace(/\\r\\n?/g, "\\n"), ${safeMaxChars});
    return JSON.stringify({
      status: "ok",
      appName: appName,
      bundleId: bundleId,
      pid: pid,
      role: role,
      subrole: subrole,
      secureInput: false,
      selectedText: clipped.text,
      originalCharCount: clipped.originalCharCount,
      truncated: clipped.truncated,
    });
  } catch (e) {
    return JSON.stringify({ status: "error" });
  }
})();
`.trim();
}

export interface EvaluateExternalSelectionOptions {
  epoch: number;
  appRules?: readonly ComputerUseAppRule[];
  selfPid?: number;
  selfBundleId?: string;
}

export interface EvaluatedExternalSelection {
  snapshot: ExternalSelectionSnapshot | null;
  skipReason?:
    | "invalid_payload"
    | "untrusted"
    | "secure_input"
    | "unknown_app"
    | "no_focus"
    | "unknown_role"
    | "secure_field"
    | "blocked_app"
    | "empty"
    | "error";
}

function truncateCodePoints(
  text: string,
  maxChars: number
): { text: string; charCount: number; originalCharCount: number; truncated: boolean } {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) {
    return {
      text,
      charCount: codePoints.length,
      originalCharCount: codePoints.length,
      truncated: false,
    };
  }
  return {
    text: codePoints.slice(0, maxChars).join(""),
    charCount: maxChars,
    originalCharCount: codePoints.length,
    truncated: true,
  };
}

export function evaluateMacExternalSelectionProbe(
  raw: string | MacExternalSelectionProbeResult | null | undefined,
  options: EvaluateExternalSelectionOptions
): EvaluatedExternalSelection {
  if (!raw) return { snapshot: null, skipReason: "invalid_payload" };
  let parsed: MacExternalSelectionProbeResult;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw.trim()) as MacExternalSelectionProbeResult;
    } catch {
      return { snapshot: null, skipReason: "invalid_payload" };
    }
  } else {
    parsed = raw;
  }
  if (!parsed || typeof parsed !== "object") {
    return { snapshot: null, skipReason: "invalid_payload" };
  }
  if (parsed.secureInput === true || parsed.status === "secure_input") {
    return { snapshot: null, skipReason: "secure_input" };
  }
  if (parsed.status !== "ok") {
    const reason =
      parsed.status === "untrusted" ||
      parsed.status === "unknown_app" ||
      parsed.status === "no_focus" ||
      parsed.status === "unknown_role" ||
      parsed.status === "secure_field" ||
      parsed.status === "empty"
        ? parsed.status
        : "error";
    return { snapshot: null, skipReason: reason };
  }

  const appName = typeof parsed.appName === "string" ? parsed.appName.trim() : "";
  const bundleId = typeof parsed.bundleId === "string" ? parsed.bundleId.trim() : "";
  const role = typeof parsed.role === "string" ? parsed.role.trim() : "";
  const subrole = typeof parsed.subrole === "string" ? parsed.subrole.trim() : "";

  if (!appName) return { snapshot: null, skipReason: "unknown_app" };
  // Fail closed: skip any control whose accessibility role cannot be reliably inspected.
  if (!role || role === "[object Ref]" || subrole === "[object Ref]") {
    return { snapshot: null, skipReason: "unknown_role" };
  }
  if (SECURE_ROLE_PATTERN.test(role) || (subrole && SECURE_ROLE_PATTERN.test(subrole))) {
    return { snapshot: null, skipReason: "secure_field" };
  }

  // Reuse Computer Use sensitive-app protection: skip Veloom itself, password managers,
  // keychains, user-denied apps, system settings, and payment/banking apps.
  const rawIdentity = [bundleId, typeof parsed.pid === "number" && parsed.pid > 0 ? `pid:${parsed.pid}` : ""]
    .filter(Boolean)
    .join(" ");
  const verdict = evaluateComputerUseTargetPolicy({
    appName,
    rawMessage: rawIdentity,
    selfPid: options.selfPid,
    selfBundleId: options.selfBundleId,
    appRules: options.appRules ?? [],
  });
  if (
    verdict.decision === "hard_block" ||
    verdict.decision === "deny" ||
    (verdict.decision === "prompt" && verdict.highRiskOnceOnly)
  ) {
    return { snapshot: null, skipReason: "blocked_app" };
  }

  const rawText = typeof parsed.selectedText === "string" ? parsed.selectedText.replace(/\r\n?/g, "\n") : "";
  if (!rawText.trim() || rawText.trim() === "[object Ref]") {
    return { snapshot: null, skipReason: "empty" };
  }
  const clipped = truncateCodePoints(rawText, EXTERNAL_SELECTION_MAX_CHARS);
  const preTruncated =
    parsed.truncated === true &&
    typeof parsed.originalCharCount === "number" &&
    parsed.originalCharCount > clipped.charCount;
  const truncated = clipped.truncated || preTruncated;
  const originalCharCount = preTruncated
    ? Math.max(clipped.originalCharCount, Math.floor(parsed.originalCharCount!))
    : clipped.originalCharCount;
  return {
    snapshot: {
      appName,
      ...(bundleId ? { bundleId } : {}),
      text: clipped.text,
      charCount: clipped.charCount,
      ...(truncated ? { originalCharCount } : {}),
      truncated,
      epoch: options.epoch,
    },
  };
}

async function defaultMacJxaRunner(script: string, timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], {
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
  });
  return stdout;
}

export async function readMacExternalSelection(
  options: EvaluateExternalSelectionOptions & {
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    runner?: MacExternalSelectionRunner;
  }
): Promise<EvaluatedExternalSelection> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { snapshot: null, skipReason: "untrusted" };
  }
  const runner = options.runner ?? defaultMacJxaRunner;
  const timeoutMs = Math.max(150, Math.min(3000, options.timeoutMs ?? EXTERNAL_SELECTION_TIMEOUT_MS));
  try {
    const raw = await runner(buildMacAxSelectedTextJxa(), timeoutMs);
    return evaluateMacExternalSelectionProbe(raw, options);
  } catch {
    // Timeouts, missing permissions, or unsupported apps fail silently and open an empty popup.
    return { snapshot: null, skipReason: "error" };
  }
}

/**
 * Pure monotonic epoch gate guaranteeing late AX probe results are discarded
 * if the popup was hidden, re-toggled, project-switched, or feature-disabled.
 */
export class ExternalSelectionEpochGate {
  private currentEpoch = 0;
  private active = false;

  get epoch(): number {
    return this.currentEpoch;
  }

  beginShow(): number {
    this.currentEpoch += 1;
    this.active = true;
    return this.currentEpoch;
  }

  invalidate(): number {
    this.currentEpoch += 1;
    this.active = false;
    return this.currentEpoch;
  }

  canDeliver(epoch: number): boolean {
    return this.active && epoch === this.currentEpoch;
  }
}
