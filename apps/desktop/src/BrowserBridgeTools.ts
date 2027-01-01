import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { BrowserBridge } from "./BrowserBridge.js";
import { classifyHighRiskBrowserAction } from "./BrowserBridgePolicy.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";

export const BROWSER_NAVIGATE_TOOL = "veloom_browser_navigate";
export const BROWSER_SNAPSHOT_TOOL = "veloom_browser_snapshot";
export const BROWSER_ACT_TOOL = "veloom_browser_act";
const BROWSER_SCROLL_WAIT_TOOL = "veloom_browser_scroll_wait";
export const BROWSER_EXTRACT_TOOL = "veloom_browser_extract";
const BROWSER_SCREENSHOT_TOOL = "veloom_browser_screenshot";
export const BROWSER_REQUEST_HUMAN_TOOL = "veloom_browser_request_human";

const BROWSER_BRIDGE_TOOL_NAMES = new Set([
  BROWSER_NAVIGATE_TOOL,
  BROWSER_SNAPSHOT_TOOL,
  BROWSER_ACT_TOOL,
  BROWSER_SCROLL_WAIT_TOOL,
  BROWSER_EXTRACT_TOOL,
  BROWSER_SCREENSHOT_TOOL,
  BROWSER_REQUEST_HUMAN_TOOL,
]);

export const BROWSER_BRIDGE_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: BROWSER_NAVIGATE_TOOL,
    kind: "execute",
    concurrencySafe: false,
    timeoutMs: 30_000,
    description:
      "Open a URL in Veloom's built-in right-pane browser (reusing logged-in sessions; http/https only). Defaults to opening a new tab on first use so the user's current page is never overwritten. Downloads triggered on AI-managed tabs save automatically to project '待整理文件/'.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target http:// or https:// URL" },
        newTab: { type: "boolean", description: "Force opening a fresh browser tab in the right pane" },
      },
      required: ["url"],
    },
  },
  {
    name: BROWSER_SNAPSHOT_TOOL,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 20_000,
    description:
      "Capture a compact numbered interactive accessibility tree snapshot ([e1], [e2], ...) of the active right-pane browser tab along with URL, scroll bounds, and recently completed downloads.",
    inputSchema: {
      type: "object",
      properties: {
        maxElements: { type: "number", description: "Maximum interactive elements to return (default 120)" },
      },
    },
  },
  {
    name: BROWSER_ACT_TOOL,
    kind: "execute",
    concurrencySafe: false,
    timeoutMs: 30_000,
    description:
      "Perform a controlled DOM action ('click', 'fill', or 'select') on an element reference ([eN]) from the latest veloom_browser_snapshot. High-risk actions (payment, delete, publish, credentials, file upload) automatically trigger a native user confirmation card.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["click", "fill", "select"] },
        ref: { type: "string", description: "Element ref from snapshot, e.g. 'e12'" },
        value: {
          type: "string",
          description: "Text to type (for 'fill') or option value/label (for 'select')",
        },
        intent: { type: "string", description: "Short description of the intended action" },
      },
      required: ["action", "ref"],
    },
  },
  {
    name: BROWSER_SCROLL_WAIT_TOOL,
    kind: "execute",
    concurrencySafe: false,
    timeoutMs: 25_000,
    description: "Scroll the active right-pane browser tab up/down and/or wait for text or milliseconds.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["down", "up"] },
        amount: { type: "number", description: "Scroll distance in pixels (default 600)" },
        waitForText: { type: "string", description: "Wait until this text appears on the page" },
        waitMs: { type: "number", description: "Milliseconds to wait (max 10000)" },
      },
    },
  },
  {
    name: BROWSER_EXTRACT_TOOL,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 20_000,
    description:
      "Extract structured content from the active right-pane browser tab: readable 'text', HTML 'tables' (rows/columns), or captured 'console' errors and recent downloads.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["text", "tables", "console"] },
      },
      required: ["mode"],
    },
  },
  {
    name: BROWSER_SCREENSHOT_TOOL,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 15_000,
    description: "Capture a PNG screenshot of the visible viewport in the active right-pane browser tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: BROWSER_REQUEST_HUMAN_TOOL,
    kind: "execute",
    concurrencySafe: false,
    timeoutMs: 300_000,
    description:
      "Pause browser automation and invite the user to act directly in the right-pane browser (e.g., login, QR scan, 2FA, CAPTCHA, or payment confirmation). NEVER attempt to bypass CAPTCHAs; always call this tool and wait until the user clicks Continue.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Clear explanation of what the user needs to complete" },
      },
      required: ["reason"],
    },
  },
];

export interface BrowserBridgeToolContext {
  sessionId: string;
  projectRoot: string;
  bridge: BrowserBridge;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
}

export function isBrowserBridgeTool(name: string): boolean {
  return BROWSER_BRIDGE_TOOL_NAMES.has(name);
}

export async function executeBrowserBridgeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: BrowserBridgeToolContext
): Promise<ApiToolExecResult> {
  // Tier 1: One-time session grant to control the right-pane browser (smooth flow afterwards)
  const sessionGranted = await ctx.permit({
    title: "授权 AI 协同操作右栏内置浏览器",
    kind: "execute",
    summary:
      "常规浏览、提取与导出流畅运行（右栏随时可点「暂停 / 我来接管」）；支付、删除、外发、凭据与上传等高危操作仍会逐次弹窗确认。",
    permKey: `browser:session:${ctx.sessionId}`,
    allowSessionRemember: true,
  });
  if (!sessionGranted) return ctx.denied();

  if (name === BROWSER_NAVIGATE_TOOL) {
    const rawUrl = typeof args.url === "string" ? args.url : "";
    let target: Awaited<ReturnType<BrowserBridge["inspectNavigationTarget"]>>;
    try {
      target = await ctx.bridge.inspectNavigationTarget(rawUrl);
    } catch (err) {
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    }
    if (
      (target.scope === "loopback" || target.scope === "private_network") &&
      !ctx.bridge.isPrivateHostApproved(ctx.sessionId, target.host)
    ) {
      const approvedPrivate = await ctx.permit({
        title: `允许 AI 浏览器访问本机/内网地址（${target.host}）`,
        kind: "execute",
        summary: [
          `目标地址：${target.safeUrl}`,
          `网络类型：${target.scope === "loopback" ? "本机回环地址" : "局域网/内网私有地址"}${target.resolvedIp ? `（解析 IP：${target.resolvedIp}）` : ""}`,
          "为防止 SSRF 越权访问本机或内网服务，访问非公网地址需要按主机显式确认。",
        ].join("\n"),
        permKey: `browser:private-host:${ctx.sessionId}:${target.host}`,
        onceOnly: true,
        requireLiveConfirm: true,
      });
      if (!approvedPrivate) return ctx.denied();
      ctx.bridge.approvePrivateHost(ctx.sessionId, target.host);
    }
    const res = await ctx.bridge.navigate(ctx.sessionId, ctx.projectRoot, target.safeUrl, {
      newTab: Boolean(args.newTab),
      signal: ctx.signal,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === BROWSER_SNAPSHOT_TOOL) {
    const res = await ctx.bridge.snapshot(ctx.sessionId, ctx.projectRoot, {
      maxElements: typeof args.maxElements === "number" ? args.maxElements : undefined,
      signal: ctx.signal,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === BROWSER_ACT_TOOL) {
    const action = args.action === "fill" || args.action === "select" ? args.action : "click";
    const ref = typeof args.ref === "string" ? args.ref.trim() : "";
    const value = typeof args.value === "string" ? args.value : undefined;
    const intent = typeof args.intent === "string" ? args.intent.trim() : undefined;
    if (!ref) return { isError: true, outputText: "veloom_browser_act requires 'ref'." };

    // Tier 2: Re-inspect the live DOM node right before acting (prevents SPA mutation TOCTOU)
    // and force mandatory one-time live approval even in elevated presets.
    const inspected = await ctx.bridge.inspectElementForAct(ctx.sessionId, ref);
    if (!inspected) {
      return {
        isError: true,
        outputText: `未找到元素引用 ${ref}，请先调用 veloom_browser_snapshot 刷新页面编号。`,
      };
    }
    if (inspected.staleReason) {
      return { isError: true, outputText: inspected.staleReason };
    }
    const expectedLiveName = inspected.liveName ?? inspected.element.name ?? "";
    const expectedLiveInputType = inspected.liveInputType ?? inspected.element.inputType ?? "";
    const risk = classifyHighRiskBrowserAction({
      action,
      url: inspected.url,
      elementRole: inspected.element.role,
      elementName: expectedLiveName,
      elementNameCandidates: inspected.liveNameCandidates,
      inputType: expectedLiveInputType,
      intent,
    });
    let highRiskApproved = false;
    if (risk.highRisk) {
      let host = inspected.url;
      try {
        host = new URL(inspected.url).hostname || inspected.url;
      } catch {
        // keep raw
      }
      const safeValuePreview =
        risk.category === "credential" ? "••••••••（已脱敏）" : value ? value.slice(0, 80) : "";
      const approved = await ctx.permit({
        title: `高危网页操作确认（${host}）`,
        kind: "execute",
        summary: [
          `风险分类：${risk.reason}`,
          `目标元素：[${ref}] ${inspected.element.role} "${expectedLiveName}"`,
          `执行动作：${action}${safeValuePreview ? ` · 内容：${safeValuePreview}` : ""}`,
          ...(intent ? [`操作意图：${intent}`] : []),
        ].join("\n"),
        permKey: `browser:highrisk:${Date.now()}:${ref}`,
        onceOnly: true,
        requireLiveConfirm: true,
      });
      if (!approved) return ctx.denied();
      highRiskApproved = true;
    }

    const res = await ctx.bridge.act(ctx.sessionId, ctx.projectRoot, {
      action,
      ref,
      value,
      signal: ctx.signal,
      verification: {
        expectedUrl: inspected.url,
        expectedLiveName,
        expectedLiveInputType,
        highRiskApproved,
        intent,
      },
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === BROWSER_SCROLL_WAIT_TOOL) {
    const res = await ctx.bridge.scrollOrWait(ctx.sessionId, ctx.projectRoot, {
      direction: args.direction === "up" || args.direction === "down" ? args.direction : undefined,
      amount: typeof args.amount === "number" ? args.amount : undefined,
      waitForText: typeof args.waitForText === "string" ? args.waitForText : undefined,
      waitMs: typeof args.waitMs === "number" ? args.waitMs : undefined,
      signal: ctx.signal,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === BROWSER_EXTRACT_TOOL) {
    const mode = args.mode === "tables" || args.mode === "console" ? args.mode : "text";
    const res = await ctx.bridge.extract(ctx.sessionId, mode, ctx.signal);
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === BROWSER_SCREENSHOT_TOOL) {
    const res = await ctx.bridge.screenshot(ctx.sessionId, ctx.signal);
    if (!res.ok || !res.dataBase64) {
      return { isError: true, outputText: res.error || "Screenshot failed." };
    }
    return {
      outputText: JSON.stringify({ ok: true, url: res.url, title: res.title }),
      images: [{ mimeType: "image/png", dataBase64: res.dataBase64 }],
    };
  }

  if (name === BROWSER_REQUEST_HUMAN_TOOL) {
    const reason =
      typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : "请在右栏浏览器完成登录或人机校验后点击继续";
    const res = await ctx.bridge.requestHuman(ctx.sessionId, reason, ctx.signal);
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  return { isError: true, outputText: `Unknown browser bridge tool: ${name}` };
}
