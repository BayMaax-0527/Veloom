import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, session, type Session } from "electron";
import { PluginAuthWindowManager } from "../../apps/desktop/src/PluginAuthWindow.js";

if (process.platform === "darwin") app.setActivationPolicy("prohibited");
app.setPath("userData", join(process.cwd(), "profile"));
app.on("window-all-closed", () => {});

function waitForConsentPage() {
  return new Promise<BrowserWindow>((resolve) => {
    app.once("browser-window-created", (_event, window) => {
      window.webContents.once("did-finish-load", () => resolve(window));
    });
  });
}

async function run() {
  await app.whenReady();
  let consentCallback: URL | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/authorize") {
      consentCallback = new URL(url.searchParams.get("redirect_uri")!);
      consentCallback.search = new URLSearchParams({
        state: url.searchParams.get("state")!,
        code: "fixture-code",
      }).toString();
      res
        .writeHead(200, { "Content-Type": "text/html" })
        .end('<form action="/consent"><button id="allow">Allow fixture</button></form>');
    } else if (url.pathname === "/consent" && consentCallback) {
      res.writeHead(302, { Location: consentCallback.href }).end();
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const resource = origin + "/mcp";
  let startExchange!: () => void, finishExchange!: () => void;
  const exchanging = new Promise<void>((resolve) => {
    startExchange = resolve;
  });
  const released = new Promise<void>((resolve) => {
    finishExchange = resolve;
  });
  const sessions: Session[] = [];
  let saved = false;
  const manager = new PluginAuthWindowManager({
    showWindow: false,
    getParentWindow: () => null,
    configureAuthSession: async (value) => {
      sessions.push(value);
    },
    fetchImpl: async (raw) => {
      const url = new URL(String(raw));
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource, authorization_servers: [origin] });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: origin + "/authorize",
          token_endpoint: origin + "/token",
          registration_endpoint: origin + "/register",
          code_challenge_methods_supported: ["S256"],
        });
      if (url.pathname === "/register") return Response.json({ client_id: "fixture" });
      if (url.pathname === "/token") {
        startExchange();
        await released;
        return Response.json({ access_token: "fixture", token_type: "Bearer" });
      }
      throw new Error("Unexpected local OAuth endpoint");
    },
    saveMcpToken: async (_id, grant) => {
      saved = grant.accessToken === "fixture";
    },
    probeAuth: async ({ pluginKey }) => ({ pluginKey, state: saved ? "ready" : "error" }),
    onAuthChanged: () => {},
  });
  const input = {
    title: "Fixture",
    targetKind: "mcp_oauth" as const,
    pluginKey: "fixture",
    mcpServerId: "fixture",
    mcpUrl: resource,
  };
  const binding = { url: resource, generation: "fixture" };
  try {
    const ready = waitForConsentPage();
    const login = manager.openLoginAndMonitor(input, binding);
    const earlyEnd = login.then((result) => {
      throw new Error(result.error ?? "Login ended before consent");
    });
    const window = await Promise.race([ready, earlyEnd]);
    assert.equal(window.isVisible(), false);
    assert.equal(window.isFocused(), false);
    assert.equal(window.webContents.session, sessions[0]);
    assert.notEqual(sessions[0], session.defaultSession);
    assert.equal(sessions[0].isPersistent(), false);
    assert.deepEqual(
      await window.webContents.executeJavaScript("[typeof require, typeof process, typeof window.veloom]"),
      ["undefined", "undefined", "undefined"]
    );
    await sessions[0].cookies.set({ url: origin, name: "fixture", value: "temporary" });
    await window.webContents.executeJavaScript('document.getElementById("allow").click()');
    await Promise.race([exchanging, earlyEnd]);
    window.close();
    finishExchange();
    assert.equal((await login).result?.state, "ready");
    const secondPage = waitForConsentPage();
    const second = manager.openLoginAndMonitor(input, binding);
    const secondWindow = await Promise.race([
      secondPage,
      second.then((result) => {
        throw new Error(result.error ?? "Second login ended early");
      }),
    ]);
    assert.notEqual(sessions[0], sessions[1]);
    assert.deepEqual(await sessions[1].cookies.get({ url: origin }), []);
    secondWindow.close();
    assert.equal((await second).ok, false);
  } finally {
    finishExchange();
    manager.dispose();
    server.close();
    server.closeAllConnections();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  }
}

run().then(
  () => {
    console.log("VELOOM_AUTH_WINDOW_VERIFIED");
    app.exit(0);
  },
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
