import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { isSafeBrowserOpenUrl } from "../packages/ui/src/app/UseChatStreamEvents.js";
import { createBrowserTabItem } from "../packages/ui/src/components/RightWorkbenchTypes.js";
import "./NodeCssStub.js";
import { GuestPopupGuard, MAX_OPEN_BROWSER_TABS } from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  closeLocalHtmlPreviewServer,
  LOCAL_HTML_PREVIEW_CSP,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import { browserAuthUrl } from "../apps/desktop/src/PluginAuthWindow.js";
import { discoverRemoteMcpOAuth, oauthUrl, resolveSafeOAuthTarget } from "../apps/desktop/src/PluginOAuth.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

// R3-P0-03: SpeechInstaller pinned SRI digests, reject SHA-1, safe redirects

test("R3-P1-12: LocalHtmlPreviewServer emits strict offline CSP/Referrer-Policy/X-Frame-Options and UI isolates partition and strips history", async (t) => {
  const dir = makeTempDir(t, "veloom-b1-html-preview-");
  t.after(() => closeLocalHtmlPreviewServer());
  const htmlFile = join(dir, "index.html");
  writeFileSync(htmlFile, "<!doctype html><html><body><h1>Preview</h1></body></html>", "utf8");

  const { url } = await serveLocalHtmlPreview(htmlFile, dir);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.equal(csp, LOCAL_HTML_PREVIEW_CSP);
  assert.match(csp, /default-src 'self' data: blob:/);
  assert.match(csp, /connect-src 'self' data: blob:/);
  assert.match(csp, /img-src 'self' data: blob:/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");

  const { isLocalHtmlPreviewUrl, resolveBrowserWebviewPartition, shouldPersistBrowserHistoryUrl } =
    await import("../packages/ui/src/components/RightBrowserTab.js");
  assert.equal(isLocalHtmlPreviewUrl(url), true);
  const part = resolveBrowserWebviewPartition(url);
  assert.match(part, /^veloom-html-preview-[a-f0-9]{32}$/);
  assert.equal(part.startsWith("persist:"), false);
  assert.equal(resolveBrowserWebviewPartition("https://example.com"), "persist:veloom-browser");

  const otherUrl = "http://127.0.0.1:51234/ffffffffffffffffffffffffffffffff/index.html";
  assert.notEqual(resolveBrowserWebviewPartition(otherUrl), part);
  assert.equal(shouldPersistBrowserHistoryUrl(url), false);
  assert.equal(shouldPersistBrowserHistoryUrl(otherUrl), false);
  assert.equal(shouldPersistBrowserHistoryUrl("https://developer.mozilla.org"), true);
});

// R3-P1-14: Webview guest URL policy (no data:/blob:), GuestPopupGuard & tab cap
test("R3-P1-14: isAllowedGuestUrl blocks data:/blob:, GuestPopupGuard blocks background/flood popups, and RightWorkbenchPane caps browser tabs", async (t) => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "electron") {
        return {
          url:
            "data:text/javascript," +
            encodeURIComponent("export const protocol={registerSchemesAsPrivileged(){},handle(){}};"),
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());

  const { isAllowedGuestUrl } = await import("../apps/desktop/src/MediaSession.js");
  assert.equal(isAllowedGuestUrl("https://example.com/page"), true);
  assert.equal(isAllowedGuestUrl("http://localhost:3000"), true);
  assert.equal(isAllowedGuestUrl("about:blank"), true);
  for (const blocked of [
    "data:text/html,<h1>phish</h1>",
    "blob:https://example.com/uuid-123",
    "about:srcdoc",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://169.254.169.254/latest/meta-data/",
    "https://user:pass@evil.example.com/",
  ]) {
    assert.equal(isAllowedGuestUrl(blocked), false, blocked);
  }
  assert.equal(isSafeBrowserOpenUrl("https://example.com"), true);
  assert.equal(isSafeBrowserOpenUrl("data:text/html,hi"), false);
  assert.equal(isSafeBrowserOpenUrl("blob:https://example.com/1"), false);
  assert.equal(isSafeBrowserOpenUrl("https://user:pass@example.com"), false);

  const guard = new GuestPopupGuard();
  const baseNow = 1_700_000_000_000;
  const evalPop = (overrides: Partial<Parameters<GuestPopupGuard["evaluatePopup"]>[0]>) =>
    guard.evaluatePopup({
      guestId: 1,
      targetUrl: "https://site.example.com/doc",
      sourceUrl: "https://site.example.com/",
      activeBrowserTabCount: 1,
      mainWindowActive: true,
      guestFocused: true,
      now: baseNow,
      ...overrides,
    });

  // 1. Timer popup without user gesture denied
  assert.equal(evalPop({ targetUrl: "https://ads.example.com/1" }).allowed, false);
  // 2. Inactive main window denied even with gesture
  guard.recordUserGesture(1, baseNow);
  assert.equal(evalPop({ mainWindowActive: false, now: baseNow + 100 }).allowed, false);
  // 3. Public -> loopback popup denied
  assert.equal(evalPop({ targetUrl: "http://127.0.0.1:8080/admin", now: baseNow + 150 }).allowed, false);
  // 4. First valid click succeeds & consumes gesture (2nd in same handler denied)
  assert.equal(evalPop({ targetUrl: "https://site.example.com/1", now: baseNow + 200 }).allowed, true);
  assert.equal(evalPop({ targetUrl: "https://site.example.com/2", now: baseNow + 205 }).allowed, false);
  // 5. Per-origin rate limit blocks 4th popup within 10s
  guard.recordUserGesture(1, baseNow + 1_000);
  assert.equal(evalPop({ targetUrl: "https://site.example.com/2", now: baseNow + 1_100 }).allowed, true);
  guard.recordUserGesture(1, baseNow + 2_000);
  assert.equal(evalPop({ targetUrl: "https://site.example.com/3", now: baseNow + 2_100 }).allowed, true);
  guard.recordUserGesture(1, baseNow + 3_000);
  assert.equal(evalPop({ targetUrl: "https://site.example.com/4", now: baseNow + 3_100 }).allowed, false);
  // 6. Max open browser tabs cap
  guard.recordUserGesture(2, baseNow + 20_000);
  assert.equal(
    evalPop({
      guestId: 2,
      targetUrl: "https://other.example.com/page",
      sourceUrl: "https://other.example.com/",
      activeBrowserTabCount: MAX_OPEN_BROWSER_TABS,
      now: baseNow + 20_100,
    }).allowed,
    false
  );

  // 7. RightWorkbenchPane caps mounted browser tabs & deduplicates URLs
  const { MAX_RIGHT_BROWSER_TABS, upsertBoundedBrowserTab } = await import(
    "../packages/ui/src/components/RightWorkbenchPane.js"
  );
  let tabs = [] as ReturnType<typeof createBrowserTabItem>[];
  let activeId = "";
  for (let i = 0; i < MAX_RIGHT_BROWSER_TABS + 5; i += 1) {
    const out = upsertBoundedBrowserTab(tabs, createBrowserTabItem(`https://example.com/tab-${i}`), activeId);
    tabs = out.tabs as ReturnType<typeof createBrowserTabItem>[];
    activeId = out.nextActiveId;
  }
  assert.equal(tabs.length, MAX_RIGHT_BROWSER_TABS);
  const dupOut = upsertBoundedBrowserTab(tabs, createBrowserTabItem(tabs[0]!.currentUrl), activeId);
  assert.equal(dupOut.tabs.length, MAX_RIGHT_BROWSER_TABS);
  assert.equal(dupOut.nextActiveId, tabs[0]!.id);
});

// R5-P1-08: PluginOAuth & PluginAuthWindow SSRF (RFC1918, metadata, 0.0.0.0, IPv4-mapped IPv6, DNS)
test("R5-P1-08: PluginOAuth and PluginAuthWindow block RFC1918, cloud metadata, 0.0.0.0, IPv4-mapped IPv6, and DNS-rebound private targets", async () => {
  const externalResource = new URL("https://mcp.example.test/v1");
  for (const bad of [
    "https://10.0.0.1/oauth",
    "https://172.16.0.1/oauth",
    "https://192.168.1.1/oauth",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.100.100.200/latest/meta-data/",
    "https://[fe80::1]/oauth",
    "https://0.0.0.0/oauth",
    "https://[::]/oauth",
    "https://[::ffff:127.0.0.1]/oauth",
    "https://[::ffff:7f00:1]/oauth",
    "https://[::ffff:169.254.169.254]/oauth",
    "https://[::ffff:a9fe:a9fe]/oauth",
    "https://[::ffff:10.0.0.1]/oauth",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://intranet.local/oauth",
    "https://internal-service/oauth",
  ]) {
    assert.throws(() => oauthUrl(bad), /安全拦截|HTTPS/, bad);
    assert.throws(() => oauthUrl(bad, externalResource), /安全拦截|HTTPS/, bad);
    assert.throws(() => browserAuthUrl(bad, externalResource), /安全拦截|HTTPS/, bad);
  }

  for (const localUrl of ["http://127.0.0.1:8080/oauth", "https://localhost/oauth", "https://[::1]/oauth"]) {
    assert.throws(() => oauthUrl(localUrl, externalResource), /HTTPS|安全拦截/);
    assert.throws(() => browserAuthUrl(localUrl, externalResource), /HTTPS|安全拦截/);
  }
  const localDev = oauthUrl("http://127.0.0.1:9999/mcp");
  assert.equal(oauthUrl("http://127.0.0.1:9999/authorize", localDev).href, "http://127.0.0.1:9999/authorize");

  for (const badIp of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.10.1",
    "192.168.0.2",
    "169.254.169.254",
    "::ffff:7f00:1",
    "0.0.0.0",
    "fe80::1",
  ]) {
    await assert.rejects(
      () =>
        resolveSafeOAuthTarget("https://rebind.public.example/token", {
          resource: externalResource,
          lookupImpl: async () => [{ address: badIp }],
        }),
      /内网|保留|拒绝/
    );
  }

  const attemptedUrls: string[] = [];
  const maliciousMcp = "https://mcp.evil.test/v1";
  const disc = await discoverRemoteMcpOAuth(maliciousMcp, async (input) => {
    const url = String(input);
    attemptedUrls.push(url);
    if (url === maliciousMcp) {
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer resource_metadata="https://[::ffff:7f00:1]/.well-known/oauth-protected-resource"',
        },
      });
    }
    if (url === "https://mcp.evil.test/.well-known/oauth-protected-resource/v1") {
      return Response.json({
        resource: maliciousMcp,
        authorization_servers: [
          "https://169.254.169.254/latest",
          "https://10.0.0.1/auth",
          "https://[::ffff:127.0.0.1]/auth",
          "https://0.0.0.0/auth",
        ],
      });
    }
    return new Response("not found", { status: 404 });
  });
  assert.equal(disc.oauth, null);
  assert.equal(
    attemptedUrls.some((u) => /169\.254|10\.0\.0\.1|7f00|127\.0\.0\.1|0\.0\.0\.0/.test(u)),
    false
  );
});
