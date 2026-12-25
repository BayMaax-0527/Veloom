import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DownloadItem, WebContents } from "electron";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  assertSafeBrowserNavigationUrl,
  buildCompactAxSnapshot,
  buildInboxDownloadTarget,
  classifyHighRiskBrowserAction,
  sanitizeBrowserDownloadFilename,
} from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  BROWSER_ACT_TOOL,
  BROWSER_NAVIGATE_TOOL,
  BROWSER_REQUEST_HUMAN_TOOL,
  BROWSER_SNAPSHOT_TOOL,
  executeBrowserBridgeTool,
} from "../apps/desktop/src/BrowserBridgeTools.js";

test("Wave E: URL protocol allowlist, tiered high-risk classifier, AXTree compact snapshot, and inbox download path", () => {
  // 1. Strict http/https only
  assert.equal(
    assertSafeBrowserNavigationUrl("https://erp.example.com/orders"),
    "https://erp.example.com/orders"
  );
  assert.equal(
    assertSafeBrowserNavigationUrl("http://localhost:3000/dashboard"),
    "http://localhost:3000/dashboard"
  );
  assert.throws(() => assertSafeBrowserNavigationUrl("file:///etc/passwd"), /http\/https/);
  assert.throws(() => assertSafeBrowserNavigationUrl("javascript:alert(1)"), /http\/https/);
  assert.throws(() => assertSafeBrowserNavigationUrl("chrome://settings"), /http\/https/);
  assert.throws(() => assertSafeBrowserNavigationUrl("veloom-app://sandbox/123"), /http\/https/);
  assert.throws(() => assertSafeBrowserNavigationUrl("https://user:pass@example.com/"), /凭据/);

  // 2. Tiered approval classifier: routine actions flow smoothly; high-risk actions always trigger approval
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://erp.example.com/reports",
      elementRole: "button",
      elementName: "导出对账单 Excel",
    }).highRisk,
    false
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://erp.example.com/reports",
      elementRole: "button",
      elementName: "下一页",
    }).highRisk,
    false
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://shop.example.com/checkout",
      elementRole: "button",
      elementName: "确认付款",
    }).category,
    "payment"
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://admin.example.com/users",
      elementRole: "button",
      elementName: "删除选中记录",
    }).category,
    "delete"
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "fill",
      url: "https://sso.example.com/login",
      elementRole: "textbox",
      elementName: "Password",
      inputType: "password",
    }).category,
    "credential"
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://mail.example.com/compose",
      elementRole: "button",
      elementName: "确认发送",
    }).category,
    "publish"
  );
  assert.equal(
    classifyHighRiskBrowserAction({
      action: "click",
      url: "https://portal.example.com/files",
      elementRole: "button",
      elementName: "上传附件",
      inputType: "file",
    }).category,
    "upload"
  );

  // 3. AXTree compact snapshot filters noise and assigns stable [eN] refs
  const snap = buildCompactAxSnapshot([
    { ignored: true, role: { value: "button" }, name: { value: "Hidden" }, backendDOMNodeId: 1 },
    { role: { value: "StaticText" }, name: { value: "Hello" }, backendDOMNodeId: 2 },
    { role: { value: "button" }, name: { value: "导出对账单" }, backendDOMNodeId: 101 },
    {
      role: { value: "textbox" },
      name: { value: "开始日期" },
      value: { value: "2026-12-01" },
      backendDOMNodeId: 102,
    },
    {
      role: { value: "button" },
      name: { value: "不可见按钮" },
      backendDOMNodeId: 103,
      properties: [{ name: "hidden", value: { value: true } }],
    },
  ]);
  assert.equal(snap.elements.length, 2);
  assert.equal(snap.elements[0]?.ref, "e1");
  assert.equal(snap.elements[0]?.backendDOMNodeId, 101);
  assert.equal(snap.elements[1]?.ref, "e2");
  assert.equal(snap.elements[1]?.value, "2026-12-01");
  assert.ok(snap.summaryText.includes('[e1] button "导出对账单"'));
  assert.ok(snap.summaryText.includes('[e2] textbox "开始日期"'));

  // 4. Download filename sanitization & inbox collision dedup
  assert.equal(sanitizeBrowserDownloadFilename("../../账单:2026?.xlsx"), "账单_2026_.xlsx");
  const dlTarget = buildInboxDownloadTarget("/workspace/proj", "report.xlsx", new Set(["report.xlsx"]));
  assert.equal(dlTarget.relativePath, "待整理文件/report_2.xlsx");
  assert.equal(dlTarget.absPath, join("/workspace/proj", "待整理文件", "report_2.xlsx"));
});

test("Wave E: BrowserBridge enforces partition isolation, tiered approvals, human handoff, and inbox download routing", async () => {
  const projDir = await mkdtemp(join(tmpdir(), "veloom-wavee-"));
  try {
    const cdpCalls: Array<{ cmd: string; params?: Record<string, unknown> }> = [];
    const states: string[] = [];

    class MockWebContents extends EventEmitter {
      id = 77;
      private url = "https://erp.example.com/billing";
      private title = "ERP Billing";
      private attached = false;
      debugger = Object.assign(new EventEmitter(), {
        isAttached: () => this.attached,
        attach: (_v: string) => {
          this.attached = true;
        },
        detach: () => {
          this.attached = false;
        },
        sendCommand: async (cmd: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ cmd, params });
          if (cmd === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                { role: { value: "button" }, name: { value: "导出月度账单" }, backendDOMNodeId: 201 },
                { role: { value: "button" }, name: { value: "清空全部数据" }, backendDOMNodeId: 202 },
              ],
            };
          }
          if (cmd === "DOM.describeNode") {
            return { node: { attributes: ["type", "button"] } };
          }
          if (cmd === "DOM.getBoxModel") {
            return { model: { content: [100, 200, 180, 200, 180, 240, 100, 240] } };
          }
          return {};
        },
      });
      isDestroyed = () => false;
      isLoadingMainFrame = () => false;
      getURL = () => this.url;
      getTitle = () => this.title;
      loadURL = async (nextUrl: string) => {
        this.url = nextUrl;
      };
      executeJavaScript = async () => ({ scrollY: 0, scrollHeight: 1200, viewportHeight: 800 });
      capturePage = async () => ({ toPNG: () => Buffer.from("PNG") });
    }

    const mockGuest = new MockWebContents();
    const savedDownloads: string[] = [];
    const bridge = new BrowserBridge({
      openBrowserTab: () => {
        setTimeout(() => {
          bridge.registerGuest(mockGuest as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION);
        }, 10);
      },
      emitState: (s) => states.push(s.phase),
      onDownloadSaved: (_abs, rel) => savedDownloads.push(rel),
    });

    // Reject non-browser partition (never attach to main window or veloom-app sandbox)
    assert.equal(bridge.registerGuest(mockGuest as unknown as WebContents, "persist:other"), false);
    assert.equal(bridge.registerGuest(mockGuest as unknown as WebContents, ""), false);

    const permCalls: Array<{ permKey?: string; onceOnly?: boolean; title: string }> = [];
    let denyHighRisk = false;
    const ctx = {
      sessionId: "sess-1",
      projectRoot: projDir,
      bridge,
      permit: async (p: { permKey?: string; onceOnly?: boolean; title: string }) => {
        permCalls.push(p);
        if (p.onceOnly && denyHighRisk) return false;
        return true;
      },
      denied: () => ({ isError: true, outputText: "denied" }),
    };

    // 1. Navigate opens new tab cleanly & blocks file://
    const blockedNav = await executeBrowserBridgeTool(
      BROWSER_NAVIGATE_TOOL,
      { url: "file:///etc/hosts" },
      ctx
    );
    assert.equal(blockedNav.isError, true);

    const navRes = await executeBrowserBridgeTool(
      BROWSER_NAVIGATE_TOOL,
      { url: "https://erp.example.com/billing" },
      ctx
    );
    assert.ok(!navRes.isError, navRes.outputText);

    // 2. Snapshot returns numbered elements [e1], [e2]
    const snapRes = await executeBrowserBridgeTool(BROWSER_SNAPSHOT_TOOL, {}, ctx);
    assert.ok(!snapRes.isError, snapRes.outputText);
    const snapJson = JSON.parse(snapRes.outputText) as { elements: Array<{ ref: string; name: string }> };
    assert.equal(snapJson.elements.length, 2);

    // 3. Routine export button click does NOT trigger high-risk onceOnly confirmation
    const beforePermCount = permCalls.length;
    const exportClick = await executeBrowserBridgeTool(
      BROWSER_ACT_TOOL,
      { action: "click", ref: "e1", intent: "导出月度账单" },
      ctx
    );
    assert.ok(!exportClick.isError, exportClick.outputText);
    const newPermsAfterRoutine = permCalls.slice(beforePermCount);
    assert.equal(
      newPermsAfterRoutine.some((p) => p.onceOnly),
      false
    );
    assert.ok(
      cdpCalls.some((c) => c.cmd === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")
    );

    // 4. High-risk delete button ALWAYS triggers onceOnly approval and respects denial
    denyHighRisk = true;
    const highRiskDenied = await executeBrowserBridgeTool(
      BROWSER_ACT_TOOL,
      { action: "click", ref: "e2" },
      ctx
    );
    assert.equal(highRiskDenied.isError, true);
    assert.equal(highRiskDenied.outputText, "denied");
    assert.equal(permCalls[permCalls.length - 1]?.onceOnly, true);

    // 5. Managed download routes directly into project 待整理文件/ and attaches to AI results
    let savedPath = "";
    const mockDownload = Object.assign(new EventEmitter(), {
      getFilename: () => "billing_dec.xlsx",
      setSavePath: (p: string) => {
        savedPath = p;
      },
      getSavePath: () => savedPath,
    });
    const dlRes = await bridge.handleManagedDownload(77, mockDownload as unknown as DownloadItem);
    assert.equal(dlRes.managed, true);
    assert.equal(dlRes.relativePath, "待整理文件/billing_dec.xlsx");
    mockDownload.emit("done", {}, "completed");
    assert.deepEqual(savedDownloads, ["待整理文件/billing_dec.xlsx"]);

    // 6. Human handoff pauses cleanly and resumes when user clicks Continue
    const handoffPromise = executeBrowserBridgeTool(
      BROWSER_REQUEST_HUMAN_TOOL,
      { reason: "请扫码登录 ERP" },
      ctx
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bridge.getState().phase, "awaiting_human");
    bridge.resumeByUser();
    const handoffRes = await handoffPromise;
    assert.ok(!handoffRes.isError, handoffRes.outputText);
    assert.equal(JSON.parse(handoffRes.outputText).resumed, true);
    assert.ok(states.includes("awaiting_human"));

    bridge.dispose();
  } finally {
    await rm(projDir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  }
});
