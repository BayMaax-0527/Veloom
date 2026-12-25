import { basename, extname, join } from "node:path";
import type { BrowserSnapshotElement } from "@veloom/shared/BrowserBridgeTypes.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";

export const ALLOWED_BROWSER_BRIDGE_PARTITION = "persist:veloom-browser";

export interface RawCdpAxProperty {
  name?: string;
  value?: { value?: unknown };
}

export interface RawCdpAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  backendDOMNodeId?: number;
  properties?: RawCdpAxProperty[];
}

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

/**
 * Strictly validates that a browser bridge navigation URL uses http: or https: only.
 * Rejects file:, chrome:, javascript:, data:, veloom-app:, veloom-media:, devtools:, and embedded credentials.
 */
export function assertSafeBrowserNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new Error("无效的网页地址。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无法解析网址：${trimmed.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`安全拦截：内置浏览器仅允许访问 http/https 协议，已拒绝 ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：禁止在网址中内嵌账号密码凭据。");
  }
  return parsed.href;
}

export type BrowserHighRiskCategory = "payment" | "delete" | "publish" | "credential" | "upload";

export interface BrowserRiskClassification {
  highRisk: boolean;
  category?: BrowserHighRiskCategory;
  reason?: string;
}

const CREDENTIAL_TERMS = [
  "password",
  "passwd",
  "passcode",
  "secret",
  "token",
  "2fa",
  "otp",
  "sign in",
  "log in",
  "login",
  "signin",
  "密码",
  "口令",
  "验证码",
  "登录",
  "登入",
  "授权登录",
];

const PAYMENT_TERMS = [
  "pay now",
  "checkout",
  "place order",
  "confirm payment",
  "purchase",
  "buy now",
  "transfer",
  "withdraw",
  "recharge",
  "支付",
  "立即付款",
  "确认付款",
  "下单",
  "结算",
  "确认购买",
  "转账",
  "充值",
  "打款",
];

const DELETE_TERMS = [
  "delete",
  "remove",
  "remove all",
  "clear all",
  "destroy",
  "purge",
  "deactivate",
  "close account",
  "revoke",
  "删除",
  "彻底删除",
  "清空",
  "注销",
  "销毁",
  "移除",
  "移除全部",
  "作废",
  "撤回",
  "撤销授权",
];

const PUBLISH_TERMS = [
  "publish",
  "broadcast",
  "send email",
  "send message",
  "submit order",
  "post reply",
  "confirm send",
  "发布",
  "群发",
  "外发",
  "发送邮件",
  "发送消息",
  "确认发送",
  "提交审批",
  "对外发布",
];

const PUBLISH_CLICK_WORDS = new Set([
  "send",
  "submit",
  "post",
  "reply",
  "发送",
  "提交",
  "回复",
  "发帖",
  "评论",
]);

const AUTH_URL_RE = /\/(?:login|signin|sign-in|log-in|auth|oauth|sso|passport|verify|2fa|otp)(?:[/?#]|$)/i;

const UPLOAD_TERMS = ["upload", "choose file", "select file", "attach file", "上传", "选择文件", "上传附件"];

function includesAnyTerm(haystack: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (haystack.includes(term)) return true;
  }
  return false;
}

function matchesStandaloneClickPublish(elementName: string, intent: string): boolean {
  const tokens = `${elementName} ${intent}`
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}<>"'/|、，。！？；：]+/)
    .filter(Boolean);
  return tokens.some((tok) => PUBLISH_CLICK_WORDS.has(tok));
}

/**
 * Deterministic high-risk classifier implementing Veloom's tiered browser approval boundary:
 * routine clicks/pagination/filtering/export run smoothly, while payment/delete/publish/credential/upload
 * ALWAYS force a native one-time approval confirmation card.
 */
export function classifyHighRiskBrowserAction(input: {
  action: "click" | "fill" | "select";
  url: string;
  elementRole?: string;
  elementName?: string;
  inputType?: string;
  intent?: string;
}): BrowserRiskClassification {
  const inputType = (input.inputType ?? "").toLowerCase().trim();
  const combined = [input.elementName ?? "", input.intent ?? "", input.elementRole ?? ""]
    .join(" ")
    .toLowerCase();
  const urlLower = (input.url ?? "").toLowerCase();

  if (
    inputType === "password" ||
    includesAnyTerm(combined, CREDENTIAL_TERMS) ||
    (AUTH_URL_RE.test(urlLower) && (input.action === "fill" || input.action === "click"))
  ) {
    return {
      highRisk: true,
      category: "credential",
      reason: "涉及登录或凭据输入（建议使用人工接管在右栏亲手完成）",
    };
  }
  if (inputType === "file" || includesAnyTerm(combined, UPLOAD_TERMS)) {
    return {
      highRisk: true,
      category: "upload",
      reason: "涉及本地文件上传",
    };
  }
  if (
    includesAnyTerm(combined, PAYMENT_TERMS) ||
    (input.action === "click" &&
      (urlLower.includes("checkout") || urlLower.includes("payment") || urlLower.includes("cashier")) &&
      (combined.includes("confirm") ||
        combined.includes("submit") ||
        combined.includes("确认") ||
        combined.includes("提交")))
  ) {
    return {
      highRisk: true,
      category: "payment",
      reason: "涉及支付、下单或资金流转",
    };
  }
  if (includesAnyTerm(combined, DELETE_TERMS)) {
    return {
      highRisk: true,
      category: "delete",
      reason: "涉及删除、清空或注销等不可逆操作",
    };
  }
  if (
    includesAnyTerm(combined, PUBLISH_TERMS) ||
    (input.action === "click" && matchesStandaloneClickPublish(input.elementName ?? "", input.intent ?? ""))
  ) {
    return {
      highRisk: true,
      category: "publish",
      reason: "涉及对外发送、发布或正式提交",
    };
  }
  return { highRisk: false };
}

/**
 * Filters a CDP Accessibility.getFullAXTree response into a compact numbered list
 * of visible interactive elements (`e1`..`eN`) for low-token reliable agent control.
 */
export function buildCompactAxSnapshot(
  nodes: readonly RawCdpAxNode[],
  maxElements = 120
): { elements: BrowserSnapshotElement[]; summaryText: string } {
  const limit = Math.max(10, Math.min(250, Math.floor(maxElements)));
  const elements: BrowserSnapshotElement[] = [];
  const seenDomIds = new Set<number>();

  for (const node of nodes) {
    if (elements.length >= limit) break;
    if (!node || node.ignored) continue;
    const role = typeof node.role?.value === "string" ? node.role.value.toLowerCase() : "";
    if (!INTERACTIVE_AX_ROLES.has(role)) continue;
    const domId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : 0;
    if (domId <= 0 || seenDomIds.has(domId)) continue;

    const propMap = new Map<string, unknown>();
    for (const p of node.properties ?? []) {
      if (p?.name) propMap.set(p.name, p.value?.value);
    }
    if (propMap.get("hidden") === true) continue;

    const rawName = typeof node.name?.value === "string" ? node.name.value.replace(/\s+/g, " ").trim() : "";
    const rawValue =
      typeof node.value?.value === "string" ? node.value.value.replace(/\s+/g, " ").trim() : "";
    const isInputRole =
      role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton";
    if (!rawName && !rawValue && !isInputRole) continue;

    seenDomIds.add(domId);
    const ref = `e${elements.length + 1}`;
    const el: BrowserSnapshotElement = {
      ref,
      role,
      name: rawName.slice(0, 120),
      backendDOMNodeId: domId,
      ...(rawValue ? { value: rawValue.slice(0, 120) } : {}),
      ...(propMap.get("focused") === true ? { focused: true } : {}),
      ...(propMap.get("disabled") === true ? { disabled: true } : {}),
      ...(propMap.get("checked") === true || propMap.get("checked") === "true" ? { checked: true } : {}),
    };
    elements.push(el);
  }

  const lines = elements.map((el) => {
    const flags: string[] = [];
    if (el.focused) flags.push("focused");
    if (el.disabled) flags.push("disabled");
    if (el.checked) flags.push("checked");
    if (el.value) flags.push(`value=${JSON.stringify(el.value)}`);
    const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
    return `[${el.ref}] ${el.role} ${JSON.stringify(el.name || "")}${suffix}`;
  });

  return {
    elements,
    summaryText: lines.join("\n"),
  };
}

export function sanitizeBrowserDownloadFilename(rawFileName: string): string {
  const cleaned = basename(rawFileName || "download")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.slice(0, 120) || "download";
}

export function buildInboxDownloadTarget(
  projectRoot: string,
  rawFileName: string,
  existingNames: ReadonlySet<string> = new Set()
): { absPath: string; relativePath: string; fileName: string } {
  const safe = sanitizeBrowserDownloadFilename(rawFileName);
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = safe;
  let seq = 2;
  while (existingNames.has(candidate.toLowerCase())) {
    candidate = `${stem}_${seq}${ext}`;
    seq += 1;
  }
  const relativePath = `${SPACE_INBOX_DIR_NAME}/${candidate}`;
  return {
    absPath: join(projectRoot, SPACE_INBOX_DIR_NAME, candidate),
    relativePath,
    fileName: candidate,
  };
}
