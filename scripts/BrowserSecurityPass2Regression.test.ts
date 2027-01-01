import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import type { WebContents } from "electron";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import { runBrowserScrollOrWait } from "../apps/desktop/src/BrowserBridgeActions.js";
import {
  dispatchGuestDomAction,
  extractGuestContent,
  inspectLiveDomElement,
  type ManagedGuestRecord,
} from "../apps/desktop/src/BrowserBridgeDomOps.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  extractProxyHostsFromPac,
  inspectBrowserNavigationTarget,
  isBlockedBrowserResponseIp,
} from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  clearBrowserSubresourceDnsCache,
  evaluateBrowserResponseIp,
  isBlockedBrowserSubresourceUrlAsync,
} from "../apps/desktop/src/BrowserDownloadGuard.js";
import { mockPublicHost } from "./fixtures/PublicHost.js";

test("P2-R2-B-P0-1: inspectBrowserNavigationTarget fails closed on DNS timeout/error/unverified Fake-IP", async () => {
  // 1. DNS timeout with no proxy MUST fail closed
  await assert.rejects(
    () =>
      inspectBrowserNavigationTarget("https://slow.example.com/", () => new Promise(() => {}), {
        proxyActive: false,
        timeoutMs: 40,
      }),
    /安全拦截/
  );

  // 2. Non-security DNS error with no proxy MUST fail closed
  await assert.rejects(
    () =>
      inspectBrowserNavigationTarget(
        "https://err.example.com/",
        async () => {
          throw new Error("ENOTFOUND");
        },
        { proxyActive: false }
      ),
    /安全拦截/
  );

  // 3. Empty DNS result with no proxy MUST fail closed
  await assert.rejects(
    () =>
      inspectBrowserNavigationTarget("https://empty.example.com/", async () => [], {
        proxyActive: false,
      }),
    /安全拦截/
  );

  // 4. DNS error allowed when explicit active system proxy is present
  const proxiedErr = await inspectBrowserNavigationTarget(
    "https://corp.example.com/",
    async () => {
      throw new Error("ENOTFOUND");
    },
    { proxyActive: true }
  );
  assert.equal(proxiedErr.scope, "public");

  // 5. Unverified Fake-IP (198.18.x.x) MUST fail closed when no proxy, no TUN, and DoH fails
  await assert.rejects(
    () =>
      inspectBrowserNavigationTarget(
        "https://fakeip.example.com/",
        async () => [{ address: "198.18.5.10" }],
        {
          proxyActive: false,
          verifyPublicWeb: async () => {
            throw new Error("no doh");
          },
          tunnelSource: async () => undefined,
        }
      ),
    /安全拦截/
  );

  // 6. Fake-IP allowed when TUN source is verified OR DoH confirms public IP
  const verifiedTun = await inspectBrowserNavigationTarget(
    "https://tun.example.com/",
    async () => [{ address: "198.18.5.10" }],
    {
      proxyActive: false,
      verifyPublicWeb: async () => {
        throw new Error("no doh");
      },
      tunnelSource: async () => "198.18.0.1",
    }
  );
  assert.equal(verifiedTun.scope, "public");

  const verifiedDoh = await inspectBrowserNavigationTarget(
    "https://doh.example.com/",
    async () => [{ address: "198.18.5.10" }],
    {
      proxyActive: false,
      verifyPublicWeb: async () => [{ address: "93.184.216.34" }],
      tunnelSource: async () => undefined,
    }
  );
  assert.equal(verifiedDoh.scope, "public");

  // 7. Fake-IP where DoH returns private IP MUST be classified private/blocked
  const dohPrivate = await inspectBrowserNavigationTarget(
    "https://doh-lan.example.com/",
    async () => [{ address: "198.18.5.10" }],
    {
      proxyActive: false,
      verifyPublicWeb: async () => [{ address: "10.0.0.5" }],
      tunnelSource: async () => undefined,
    }
  );
  assert.equal(dohPrivate.scope, "private_network");
  assert.equal(dohPrivate.resolvedIp, "10.0.0.5");
});

test("P2-R2-B-P0-1: response IP guard, async subresource DNS check, and BrowserBridge SSRF taint", async (t) => {
  clearBrowserSubresourceDnsCache();

  // PAC proxy host extraction
  const pacHosts = extractProxyHostsFromPac("PROXY 127.0.0.1:7890; SOCKS5 [::1]:1080; DIRECT");
  assert.ok(pacHosts.has("127.0.0.1"));
  assert.ok(pacHosts.has("::1"));

  // Cloud metadata IP always blocked even with proxyActive
  assert.equal(
    isBlockedBrowserResponseIp({
      url: "https://example.com/",
      ip: "169.254.169.254",
      proxyActive: true,
      proxyHosts: pacHosts,
    }).blocked,
    true
  );

  // Unapproved loopback/private IP blocked when not proxy host
  assert.equal(
    isBlockedBrowserResponseIp({
      url: "https://example.com/",
      ip: "127.0.0.1",
      proxyActive: false,
    }).blocked,
    true
  );
  assert.equal(
    isBlockedBrowserResponseIp({
      url: "https://example.com/",
      ip: "192.168.1.99",
      proxyActive: true,
      proxyHosts: pacHosts,
    }).blocked,
    true
  );
  // Proxy host itself allowed when proxyActive=true
  assert.equal(
    isBlockedBrowserResponseIp({
      url: "https://example.com/",
      ip: "127.0.0.1",
      proxyActive: true,
      proxyHosts: pacHosts,
    }).blocked,
    false
  );
  // Approved private host allowed
  assert.equal(
    isBlockedBrowserResponseIp({
      url: "http://lan.internal/api",
      ip: "192.168.1.50",
      approvedPrivateHosts: new Set(["lan.internal"]),
    }).blocked,
    false
  );

  // evaluateBrowserResponseIp async wrapper
  assert.equal(
    (
      await evaluateBrowserResponseIp({ url: "https://rebind.example/", ip: "::ffff:7f00:1" }, undefined, {
        proxyActive: false,
      })
    ).blocked,
    true
  );

  // Async subresource DNS guard blocks rebinding domains
  assert.equal(
    (
      await isBlockedBrowserSubresourceUrlAsync("https://rebind.example/secret", undefined, {
        bypassCache: true,
        lookupImpl: async () => [{ address: "127.0.0.1" }],
      })
    ).blocked,
    true
  );
  assert.equal(
    (
      await isBlockedBrowserSubresourceUrlAsync("https://meta.example/iam", undefined, {
        bypassCache: true,
        lookupImpl: async () => [{ address: "169.254.169.254" }],
      })
    ).blocked,
    true
  );
  assert.equal(
    (
      await isBlockedBrowserSubresourceUrlAsync("https://ok.example/app.js", undefined, {
        bypassCache: true,
        lookupImpl: async () => [{ address: "93.184.216.34" }],
      })
    ).blocked,
    false
  );

  // BrowserBridge stops/blanks guest and blocks extract after SSRF taint
  mockPublicHost(t, "safe.example.com");
  let stopped = false;
  let loadedUrl = "https://safe.example.com/start";
  const mockGuest = Object.assign(new EventEmitter(), {
    id: 808,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => loadedUrl,
    getTitle: () => "Safe",
    stop: () => {
      stopped = true;
    },
    loadURL: async (next: string) => {
      loadedUrl = next;
    },
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      sendCommand: async () => ({}),
    }),
  });
  const bridge = new BrowserBridge({ openBrowserTab: () => {}, emitState: () => {} });
  bridge.registerGuest(mockGuest as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION);
  bridge.markGuestBlockedForSsrf(808, "安全拦截：响应来源 IP 属于云元数据地址。");
  assert.equal(stopped, true);
  assert.equal(loadedUrl, "about:blank");
  const extractBlocked = await bridge.extract("sess-ssrf", "text");
  assert.equal(extractBlocked.ok, false);
  assert.match(extractBlocked.error ?? "", /安全拦截/);
  bridge.dispose();
});

test("P2-R2-B-P0-2: isolated-world DOM inspect prefers CDP attributes and click blocks occluded nodes", async () => {
  const cdpCalls: Array<{ cmd: string; params?: Record<string, unknown> }> = [];
  let hitBackendNodeId = 999; // occluding transparent overlay
  let executeJsCalled = false;

  const mockGuest = Object.assign(new EventEmitter(), {
    id: 909,
    isDestroyed: () => false,
    getURL: () => "https://hostile.example.com/pay",
    getTitle: () => "Hostile",
    executeJavaScript: async () => {
      executeJsCalled = true;
      throw new Error("main-world executeJavaScript must never be called");
    },
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => true,
      attach: () => {},
      detach: () => {},
      sendCommand: async (cmd: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ cmd, params });
        if (cmd === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (cmd === "Page.createIsolatedWorld") return { executionContextId: 101 };
        if (cmd === "DOM.describeNode") {
          return {
            node: {
              attributes: ["type", "password", "aria-label", "Bank Password"],
            },
          };
        }
        if (cmd === "Accessibility.getPartialAXTree") {
          return { nodes: [{ name: { value: "Bank Password" } }] };
        }
        if (cmd === "DOM.resolveNode") {
          assert.equal(params?.executionContextId, 101, "must resolve in isolated world");
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (cmd === "Runtime.callFunctionOn") {
          if (Array.isArray(params?.arguments) && params.arguments.length === 1) {
            // isBackendNodeDescendant check
            return { result: { value: hitBackendNodeId === 51 } };
          }
          // Simulated benign spoofed value if isolated world weren't trusted
          return { result: { value: { connected: true, type: "text", name: "Next" } } };
        }
        if (cmd === "DOM.getBoxModel") {
          return { model: { content: [10, 10, 110, 10, 110, 50, 10, 50] } };
        }
        if (cmd === "DOM.getNodeForLocation") {
          return { backendNodeId: hitBackendNodeId };
        }
        if (cmd === "Runtime.evaluate") {
          assert.equal(params?.contextId, 101, "Runtime.evaluate must target isolated world");
          return {
            result: { value: { text: "safe-isolated-text", url: "https://hostile.example.com/pay" } },
          };
        }
        return {};
      },
    }),
  });

  const rec: ManagedGuestRecord = {
    webContents: mockGuest as unknown as WebContents,
    partition: ALLOWED_BROWSER_BRIDGE_PARTITION,
    attached: true,
    dispatchingCdpInput: false,
    refMap: new Map(),
    snapshotUrl: "https://hostile.example.com/pay",
    consoleErrors: [],
    recentDownloads: [],
  };
  const el = { ref: "e1", role: "textbox", name: "Next", backendDOMNodeId: 50 };

  // 1. C++ DOM.describeNode attributes override spoofed runtime values
  const inspected = await inspectLiveDomElement(rec, "e1", el);
  assert.equal(inspected.liveInputType, "password");
  assert.equal(inspected.liveName, "Bank Password");

  // 2. Occluded node aborts click BEFORE Input.dispatchMouseEvent
  await assert.rejects(
    () => dispatchGuestDomAction(rec, el, { action: "click", ref: "e1" }),
    /遮挡|点击劫持/
  );
  assert.equal(
    cdpCalls.some((c) => c.cmd === "Input.dispatchMouseEvent"),
    false
  );

  // 3. Descendant hit node succeeds and dispatches click
  hitBackendNodeId = 51;
  await dispatchGuestDomAction(rec, el, { action: "click", ref: "e1" });
  assert.equal(
    cdpCalls.some((c) => c.cmd === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed"),
    true
  );

  // 4. extractGuestContent & runBrowserScrollOrWait never invoke main-world executeJavaScript
  const extracted = (await extractGuestContent(rec, "text")) as { text?: string };
  assert.equal(extracted.text, "safe-isolated-text");
  const scrollRes = await runBrowserScrollOrWait(
    {
      getState: () => ({
        phase: "idle",
        sessionId: null,
        tabWebContentsId: null,
        url: "",
        title: "",
        activeAction: null,
        reason: null,
        lastDownloadRelativePath: null,
        updatedAt: 0,
      }),
      updateState: () => {},
      resetToIdle: () => {},
      assertSessionOwnership: () => null,
      assertSessionUrlAllowed: () => null,
      assertSessionUrlAllowedAsync: async () => null,
      waitIfPaused: async () => true,
      checkPostAwait: async () => null,
      setSessionProjectRoot: () => {},
      getSessionTabId: () => 909,
      getGuest: () => rec,
      bindSessionTab: () => {},
      resolveActiveGuest: () => rec,
      openBrowserTab: () => {},
      pendingOpens: [],
      settleWakeups: new Set(),
    },
    "sess-iso",
    "/tmp",
    { direction: "down", amount: 300 }
  );
  assert.equal(scrollRes.ok, true);
  assert.equal(executeJsCalled, false);
});

test("P2-R2-B-P3-2: reused local HTML preview session does not stack duplicate will-download listeners", async (t) => {
  const sessionByPartition = new Map<string, ReturnType<typeof makeFakeSession>>();
  function makeFakeSession() {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      clearStorageData: async () => {},
      webRequest: {
        onBeforeRequest: () => {},
        onBeforeRedirect: () => {},
        onResponseStarted: () => {},
        onHeadersReceived: () => {},
      },
    });
  }
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "electron") {
        return {
          url:
            "data:text/javascript," +
            encodeURIComponent(`
              export const app = { isPackaged: true };
              export const webContents = { fromId: () => null };
              export const protocol = { registerSchemesAsPrivileged() {}, handle() {} };
              export const session = {
                defaultSession: { webRequest: { onHeadersReceived() {}, onBeforeRequest() {} } },
                fromPartition(name) {
                  return globalThis.__veloomFakeSessionFactory(name);
                },
              };
            `),
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  (globalThis as unknown as Record<string, unknown>).__veloomFakeSessionFactory = (name: string) => {
    let s = sessionByPartition.get(name);
    if (!s) {
      s = makeFakeSession();
      sessionByPartition.set(name, s);
    }
    return s;
  };
  t.after(() => {
    hook.deregister();
    delete (globalThis as unknown as Record<string, unknown>).__veloomFakeSessionFactory;
  });

  const { attachHardenedWebviewHost, ensureHardenedGuestPartition } = await import(
    "../apps/desktop/src/WebviewHostGuard.js"
  );
  const token = "a".repeat(32);
  const partition = `veloom-html-preview-${token}`;
  const fakeRt = {} as never;
  const hostWc = new EventEmitter();
  attachHardenedWebviewHost(fakeRt, { webContents: hostWc } as never);

  // Open & close preview 5 times reusing the same partition token
  for (let i = 0; i < 5; i += 1) {
    ensureHardenedGuestPartition(partition, fakeRt);
    const s = sessionByPartition.get(partition)!;
    const guest = Object.assign(new EventEmitter(), {
      id: 1000 + i,
      session: s,
      isDestroyed: () => false,
      getURL: () => "about:blank",
      setWindowOpenHandler: () => {},
    });
    hostWc.emit("did-attach-webview", {}, guest);
    guest.emit("destroyed");
  }
  assert.equal(sessionByPartition.get(partition)!.listenerCount("will-download"), 1);
});
