import type { ComputerUseAppRule } from "@veloom/shared/ComputerUseTypes.js";
import { normalizeAppKey } from "./ComputerUseRuntime.js";

const SELF_PROTECTED_TOKENS = ["veloom", "com.veloom.desktop", "com.veloom.app", "veloom helper"];

const HARD_BLOCKED_SENSITIVE_APPS = [
  "1password",
  "com.1password",
  "bitwarden",
  "com.bitwarden",
  "keepassxc",
  "keepass",
  "keychain access",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "apple passwords",
  "lastpass",
  "dashlane",
  "enpass",
  "nordpass",
  "钥匙串访问",
  "钥匙串",
];

// Exact normalized app-name blocks that must not trigger on arbitrary Chinese/English prose substrings.
const HARD_BLOCKED_EXACT_APP_NAMES = new Set(["passwords", "passwords.app", "密码", "密码.app"]);

const HIGH_RISK_CONFIRM_ONCE_APPS = [
  "system settings",
  "system preferences",
  "com.apple.systempreferences",
  "privacy & security",
  "windows security",
  "apple pay",
  "paypal",
  "wallet",
  "alipay",
  "wechat pay",
  "系统设置",
  "系统偏好设置",
  "安全性与隐私",
  "隐私与安全性",
  "支付宝",
  "微信支付",
  "钱包",
  "网银",
];

export interface ParsedCuaElicitation {
  appName: string;
  actionSummary: string;
  isPointerConsent: boolean;
}

export function parseDshElicitationMessage(message: string): ParsedCuaElicitation {
  const clean = message.trim();
  const lower = clean.toLowerCase();
  // Always extract an explicit target application name first so apps whose name/description
  // mentions "Keyboard" or "Mouse" are never misclassified as generic pointer consent.
  const appMatch =
    /control\s+([^?\n]+?)\?/i.exec(clean) ?? /access\s+(?:to\s+)?["“]?([^?"”\n]+?)["”]?\?/i.exec(clean);
  if (appMatch?.[1]) {
    const extracted = appMatch[1].trim();
    const extractedLower = extracted.toLowerCase();
    const isSystemInputTarget =
      /^(?:of\s+)?(?:the\s+)?(?:system\s+(?:input|pointer|mouse(?:\s+pointer)?|keyboard)|physical\s+(?:mouse|keyboard)|mouse\s+(?:pointer|and\s+keyboard)|pointer(?:\s+and\s+keyboard)?)$/i.test(
        extractedLower
      );
    if (!isSystemInputTarget) {
      return {
        appName: extracted,
        actionSummary: clean.split("\n")[0] || clean,
        isPointerConsent: false,
      };
    }
  }
  if (
    lower.includes("system input") ||
    lower.includes("pointer") ||
    lower.includes("mouse") ||
    lower.includes("keyboard")
  ) {
    return {
      appName: "系统物理键鼠输入",
      actionSummary: clean.split("\n")[0] || clean,
      isPointerConsent: true,
    };
  }
  return {
    appName: "桌面应用",
    actionSummary: clean.split("\n")[0] || "请求访问桌面应用",
    isPointerConsent: false,
  };
}

export type CuaPolicyVerdict =
  | { decision: "hard_block"; reason: string }
  | { decision: "deny"; reason: string }
  | { decision: "allow_session"; reason: string }
  | { decision: "prompt"; highRiskOnceOnly: boolean; appName: string; appKey: string };

export function evaluateComputerUseTargetPolicy(params: {
  appName: string;
  rawMessage?: string;
  selfPid?: number;
  selfBundleId?: string;
  appRules: readonly ComputerUseAppRule[];
}): CuaPolicyVerdict {
  const appName = params.appName.trim() || "桌面应用";
  const appKey = normalizeAppKey(appName);
  const hay = `${appName} ${params.rawMessage ?? ""}`.toLowerCase();

  // 1. Hard self-approval immunity: NEVER allow controlling Veloom itself (unoverridable).
  const selfPidMatched =
    typeof params.selfPid === "number" &&
    params.selfPid > 0 &&
    new RegExp(`(?:^|[^\\d])pid:${params.selfPid}(?:$|[^\\d])`).test(hay);
  if (
    SELF_PROTECTED_TOKENS.some((tok) => hay.includes(tok)) ||
    (params.selfBundleId && hay.includes(params.selfBundleId.toLowerCase())) ||
    selfPidMatched
  ) {
    return {
      decision: "hard_block",
      reason: "安全护栏：禁止操控 Veloom 自身窗口，防止自我审批或篡改安全设置。",
    };
  }

  // 2. Password managers & OS keychains (including Apple Passwords): hard-blocked by default.
  if (
    HARD_BLOCKED_EXACT_APP_NAMES.has(appKey) ||
    HARD_BLOCKED_SENSITIVE_APPS.some((tok) => hay.includes(tok))
  ) {
    return {
      decision: "hard_block",
      reason: `安全护栏：已默认拦截对高敏凭据应用「${appName}」的自动操控。`,
    };
  }

  // 3. Explicit user denylist always takes precedence (including over high-risk prompt rules).
  const saved = params.appRules.find((r) => r.appKey === appKey);
  if (saved?.decision === "always_deny") {
    return { decision: "deny", reason: `你已在权限设置中禁止操控「${appName}」。` };
  }

  // 4. System security settings & payment/banking apps: NEVER auto-allow; force once-only high-risk confirmation.
  const highRisk = HIGH_RISK_CONFIRM_ONCE_APPS.some((tok) => hay.includes(tok));
  if (highRisk) {
    return { decision: "prompt", highRiskOnceOnly: true, appName, appKey };
  }

  // 5. User persistent per-app allowlist stored in Veloom (revocable in Settings -> 权限与安全).
  if (saved?.decision === "always_allow") {
    return { decision: "allow_session", reason: `命中已保存的应用白名单「${appName}」` };
  }

  return { decision: "prompt", highRiskOnceOnly: false, appName, appKey };
}
