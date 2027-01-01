import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import type { DownloadItem, WebContents } from "electron";
import { buildCuratedWithRegistryEnrichment } from "../packages/acp-gateway/src/CliAgentCatalog.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { isSafeBrowserOpenUrl } from "../packages/ui/src/app/UseChatStreamEvents.js";
import { createBrowserTabItem } from "../packages/ui/src/components/RightWorkbenchTypes.js";
import "./NodeCssStub.js";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import { inspectLiveDomElement } from "../apps/desktop/src/BrowserBridgeDomOps.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  assertSafeBrowserNavigationUrl,
  classifyBrowserHostScope,
  GuestPopupGuard,
  inspectBrowserNavigationTarget,
  MAX_OPEN_BROWSER_TABS,
  sanitizeBrowserDownloadFilename,
} from "../apps/desktop/src/BrowserBridgePolicy.js";
import {
  BROWSER_ACT_TOOL,
  BROWSER_NAVIGATE_TOOL,
  BROWSER_SNAPSHOT_TOOL,
  executeBrowserBridgeTool,
} from "../apps/desktop/src/BrowserBridgeTools.js";
import {
  closeLocalHtmlPreviewServer,
  LOCAL_HTML_PREVIEW_CSP,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import {
  ensureImapTransportSecurity,
  fetchRecentInboxMessages,
  LineSocket,
  testMailConnection,
} from "../apps/desktop/src/MailClient.js";
import { browserAuthUrl } from "../apps/desktop/src/PluginAuthWindow.js";
import { discoverRemoteMcpOAuth, oauthUrl, resolveSafeOAuthTarget } from "../apps/desktop/src/PluginOAuth.js";
import {
  assertSafeSpeechDownloadUrl,
  parseIntegrityHash,
  SpeechInstaller,
} from "../apps/desktop/src/SpeechInstaller.js";
import {
  getPinnedRuntimePackageIntegrity,
  OFFICIAL_SPEECH_RUNTIME_INTEGRITIES,
  SHERPA_ONNX_VERSION,
} from "../apps/desktop/src/SpeechManifest.js";
import { mockPublicHost } from "./fixtures/PublicHost.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function createInMemorySocketPair(): [net.Socket, Duplex] {
  let peerA!: Duplex;
  let peerB!: Duplex;
  const makePeer = (getOther: () => Duplex) =>
    new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        queueMicrotask(() => {
          const other = getOther();
          if (!other.destroyed) other.push(chunk);
        });
        cb();
      },
      final(cb) {
        queueMicrotask(() => {
          const other = getOther();
          if (!other.destroyed) other.push(null);
        });
        cb();
      },
    });
  peerA = makePeer(() => peerB);
  peerB = makePeer(() => peerA);
  return [peerA as unknown as net.Socket, peerB];
}

// R3-P0-03: SpeechInstaller pinned SRI digests, reject SHA-1, safe redirects
test("R3-P0-03: SpeechManifest pins official SHA-512 SRI digests and SpeechInstaller rejects rogue mirror hashes, SHA-1, and unsafe redirects", async (t) => {
  const requiredPackages = [
    "sherpa-onnx-node",
    "sherpa-onnx-darwin-arm64",
    "sherpa-onnx-darwin-x64",
    "sherpa-onnx-win-x64",
    "sherpa-onnx-win-arm64",
    "sherpa-onnx-linux-x64",
    "sherpa-onnx-linux-arm64",
  ];
  for (const pkg of requiredPackages) {
    const pinned = getPinnedRuntimePackageIntegrity(pkg, SHERPA_ONNX_VERSION);
    assert.ok(pinned, `Missing pinned SRI digest for ${pkg}`);
    assert.equal(pinned, OFFICIAL_SPEECH_RUNTIME_INTEGRITIES[pkg]);
    assert.equal(parseIntegrityHash(pinned)?.algo, "sha512");
  }
  assert.equal(getPinnedRuntimePackageIntegrity("sherpa-onnx-node", "9.9.9"), null);
  assert.equal(parseIntegrityHash("sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk="), null);
  assert.equal(parseIntegrityHash("da39a3ee5e6b4b0d3255bfef95601890afd80709"), null);

  assert.throws(() => assertSafeSpeechDownloadUrl("http://registry.npmjs.org/pkg.tgz"), /HTTPS/);
  for (const bad of [
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1/evil.tgz",
    "https://[::ffff:7f00:1]/evil.tgz",
    "https://10.0.0.1/evil.tgz",
    "https://metadata.google.internal/x",
  ]) {
    assert.throws(() => assertSafeSpeechDownloadUrl(bad), /内网|保留|本地|内部/);
  }

  // 1. Rogue mirror serving self-consistent malicious tarball + malicious SHA-512 integrity MUST be rejected
  const rogueTarball = Buffer.from("trojan-sherpa-onnx-node-payload");
  const rogueIntegrity = `sha512-${createHash("sha512").update(rogueTarball).digest("base64")}`;
  const rogueSha1 = createHash("sha1").update(rogueTarball).digest("hex");
  const installer = new SpeechInstaller(makeTempDir(t, "veloom-b1-speech-"), {
    platform: "darwin",
    arch: "arm64",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith(`/sherpa-onnx-node/${SHERPA_ONNX_VERSION}`)) {
        return Response.json({
          dist: {
            tarball: "https://registry.npmmirror.com/sherpa-onnx-node/-/rogue.tgz",
            integrity: rogueIntegrity,
            shasum: rogueSha1,
          },
        });
      }
      if (url.includes("/rogue.tgz")) return new Response(rogueTarball, { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });
  const rogueRes = await installer.install("mirror");
  assert.equal(rogueRes.ok, false);
  assert.match(rogueRes.error ?? "", /不匹配|完整性|SHA/i);

  // 2. Mirror returning only SHA-1 shasum is verified against pinned SRI and rejected
  const installerSha1 = new SpeechInstaller(makeTempDir(t, "veloom-b1-speech-sha1-"), {
    platform: "darwin",
    arch: "arm64",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith(`/sherpa-onnx-node/${SHERPA_ONNX_VERSION}`)) {
        return Response.json({
          dist: { tarball: "https://registry.npmjs.org/sherpa-onnx-node/-/evil.tgz", shasum: rogueSha1 },
        });
      }
      if (url.includes("/evil.tgz")) return new Response(rogueTarball, { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });
  const sha1Res = await installerSha1.install("official");
  assert.equal(sha1Res.ok, false);
  assert.match(sha1Res.error ?? "", /SHA512|完整性/i);

  // 3. Redirect from HTTPS mirror to HTTP/metadata IP is blocked before following
  const fetchedUrls: string[] = [];
  const installerRedirect = new SpeechInstaller(makeTempDir(t, "veloom-b1-speech-redir-"), {
    platform: "darwin",
    arch: "arm64",
    fetchImpl: async (input, init) => {
      const url = String(input);
      fetchedUrls.push(url);
      assert.equal(init?.redirect, "manual");
      if (url.endsWith(`/sherpa-onnx-node/${SHERPA_ONNX_VERSION}`)) {
        return Response.json({
          dist: {
            tarball: "https://registry.npmjs.org/sherpa-onnx-node/-/redirect.tgz",
            integrity: OFFICIAL_SPEECH_RUNTIME_INTEGRITIES["sherpa-onnx-node"],
          },
        });
      }
      if (url.includes("/redirect.tgz")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const redirRes = await installerRedirect.install("official");
  assert.equal(redirRes.ok, false);
  assert.match(redirRes.error ?? "", /HTTPS|安全拦截/);
  assert.equal(
    fetchedUrls.some((u) => u.includes("169.254.169.254")),
    false
  );
});

// R1-P1-09: MailClient IMAP STARTTLS enforcement & LineSocket buffer check
test("R1-P1-09: LineSocket.upgradeTls blocks STARTTLS response injection and MailClient refuses plaintext IMAP auth on non-loopback hosts", async (t) => {
  // 1. LineSocket.upgradeTls must fail-closed if pre-TLS plaintext bytes remain buffered (CVE-2011-0411)
  const [clientSock, serverSock] = createInMemorySocketPair();
  const lineSock = new LineSocket(clientSock);
  serverSock.write("A001 OK Begin TLS negotiation now\r\n* BYE injected-plaintext-line\r\n");
  assert.equal(await lineSock.readLine(), "A001 OK Begin TLS negotiation now");
  assert.equal(lineSock.hasBufferedData(), true);
  await assert.rejects(() => lineSock.upgradeTls("imap.example.com"), /缓冲明文|响应注入/);

  // 2. Non-loopback IMAP with imapTls=false MUST query CAPABILITY and refuse plaintext auth without STARTTLS
  const sentWire: string[] = [];
  const origConnect = net.connect;
  const origCreateConnection = net.createConnection;
  const fakePort = 29143;
  const intercept = ((...args: unknown[]) => {
    const first = args[0] as { host?: string; port?: number } | undefined;
    if (first && typeof first === "object" && first.host === "imap.corp.example" && first.port === fakePort) {
      const [c, s] = createInMemorySocketPair();
      const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
      if (cb) c.once("connect", cb);
      s.setEncoding("utf8");
      let buf = "";
      s.on("data", (chunk: string) => {
        buf += chunk;
        while (buf.includes("\r\n")) {
          const idx = buf.indexOf("\r\n");
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          sentWire.push(line);
          const tag = line.split(" ")[0] ?? "A001";
          if (line.includes("CAPABILITY")) {
            s.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK CAPABILITY completed\r\n`);
          }
        }
      });
      queueMicrotask(() => {
        s.write("* OK IMAP4rev1 ready\r\n");
        c.emit("connect");
      });
      return c;
    }
    return (origCreateConnection as (...a: unknown[]) => net.Socket)(...args);
  }) as typeof net.connect;
  net.connect = intercept;
  net.createConnection = intercept;
  t.after(() => {
    net.connect = origConnect;
    net.createConnection = origCreateConnection;
  });

  const nonLoopbackAccount = {
    id: "mail-non-loopback",
    name: "Corp Mail",
    preset: "custom" as const,
    enabled: true,
    email: "alice@corp.example",
    username: "alice@corp.example",
    imapHost: "imap.corp.example",
    imapPort: fakePort,
    imapTls: false,
    smtpHost: "",
    smtpPort: 587,
    smtpTls: false,
    hasPassword: true,
    password: "super-secret-password",
  };

  await assert.rejects(() => fetchRecentInboxMessages(nonLoopbackAccount), /STARTTLS/);
  const testRes = await testMailConnection(nonLoopbackAccount);
  assert.equal(testRes.ok, false);
  assert.equal(testRes.imapOk, false);
  assert.match(testRes.error ?? "", /STARTTLS/);
  assert.equal(
    sentWire.some((line) => /LOGIN|AUTHENTICATE|super-secret-password/i.test(line)),
    false
  );

  // 3. ensureImapTransportSecurity aborts on STARTTLS + injected trailing plaintext bytes
  const [c2, s2] = createInMemorySocketPair();
  const sock2 = new LineSocket(c2);
  s2.setEncoding("utf8");
  s2.on("data", (chunk: string) => {
    if (chunk.includes("STARTTLS")) {
      const tag = chunk.trim().split(" ")[0];
      s2.write(`${tag} OK Begin TLS\r\n* PREAUTH injected\r\n`);
    }
  });
  await assert.rejects(
    () =>
      ensureImapTransportSecurity({
        conn: sock2,
        host: "imap.corp.example",
        imapTls: false,
        greeting: "* OK [CAPABILITY IMAP4rev1 STARTTLS] ready",
        nextTag: () => "A001",
      }),
    /缓冲明文|响应注入/
  );
});

// R3-P1-06: BrowserBridge download symlink escape, sensitive filenames, Windows device names
test("R3-P1-06: BrowserBridge blocks symlink inbox escapes, sensitive target filenames, and Windows reserved device names", (t) => {
  assert.equal(sanitizeBrowserDownloadFilename("CON"), "_CON");
  assert.equal(sanitizeBrowserDownloadFilename("nul.txt"), "_nul.txt");
  assert.equal(sanitizeBrowserDownloadFilename("COM1.xlsx"), "_COM1.xlsx");
  assert.equal(sanitizeBrowserDownloadFilename("LPT9.pdf"), "_LPT9.pdf");
  assert.equal(sanitizeBrowserDownloadFilename("report.xlsx.  "), "report.xlsx");

  const [projRoot, outsideDir, cleanProj] = ["proj", "outside", "clean"].map((k) =>
    makeTempDir(t, `veloom-b1-dl-${k}-`)
  );
  const symlinkCreated = (() => {
    try {
      symlinkSync(outsideDir, join(projRoot, "待整理文件"));
      return true;
    } catch (err) {
      if (process.platform === "win32" && /^(EPERM|EACCES)$/.test(`${(err as { code?: string }).code}`))
        return false;
      throw err;
    }
  })();
  mkdirSync(join(cleanProj, "待整理文件"), { recursive: true });
  const noop = () => {};
  const mockGuest = Object.assign(new EventEmitter(), {
    id: 901,
    isDestroyed: () => false,
    getURL: () => "https://erp.example.com/files",
    getTitle: () => "ERP",
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: noop,
      detach: noop,
      sendCommand: async () => ({}),
    }),
  });
  const bridge = new BrowserBridge({ openBrowserTab: noop, emitState: noop });
  bridge.registerGuest(mockGuest as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION);
  const internals = bridge as unknown as {
    sessionTabs: Map<string, number>;
    tabOwners: Map<number, string>;
    sessionProjectRoots: Map<string, string>;
    state: { phase: string; sessionId: string; tabWebContentsId: number };
  };
  internals.sessionTabs.set("s-dl", 901);
  internals.tabOwners.set(901, "s-dl");
  internals.sessionProjectRoots.set("s-dl", projRoot);
  internals.state = { phase: "controlling", sessionId: "s-dl", tabWebContentsId: 901 };
  let called = false;
  const item = (f: string) =>
    Object.assign(new EventEmitter(), { getFilename: () => f, setSavePath: () => (called = true) });
  if (symlinkCreated)
    assert.deepEqual(
      [bridge.handleManagedDownload(901, item("payload.txt") as unknown as DownloadItem).managed, called],
      [false, false]
    );

  internals.sessionProjectRoots.set("s-dl", cleanProj);
  for (const badName of ["id_rsa", "private.pem", "server.key", "credentials.json"]) {
    let called = false;
    const sItem = Object.assign(new EventEmitter(), {
      getFilename: () => badName,
      setSavePath: () => {
        called = true;
      },
    });
    assert.equal(bridge.handleManagedDownload(901, sItem as unknown as DownloadItem).managed, false);
    assert.equal(called, false);
  }
});

// R3-P1-07: BrowserBridge SSRF, per-host confirmation, fail-closed DOM inspect, TOCTOU
test("R3-P1-07: BrowserBridge blocks metadata SSRF, enforces per-host confirmation for loopback/RFC1918, fails closed on DOM error, and catches approval TOCTOU", async (t) => {
  for (const blockedUrl of [
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.170.2/v2/credentials",
    "http://100.100.100.200/latest/meta-data/",
    "http://[fe80::1]/",
    "http://[fd00:ec2::254]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://0.0.0.0:8080/",
    "http://[::]:8080/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::ffff:a9fe:a9fe]/",
  ]) {
    assert.throws(() => assertSafeBrowserNavigationUrl(blockedUrl), /安全拦截/, blockedUrl);
  }
  assert.equal(classifyBrowserHostScope("http://127.0.0.1:8080/admin").scope, "loopback");
  assert.equal(classifyBrowserHostScope("http://[::ffff:7f00:1]:8080/").scope, "loopback");
  assert.equal(classifyBrowserHostScope("http://10.0.0.5/").scope, "private_network");
  assert.equal(classifyBrowserHostScope("http://172.16.1.1/").scope, "private_network");
  assert.equal(classifyBrowserHostScope("http://192.168.1.1/").scope, "private_network");
  assert.equal(classifyBrowserHostScope("https://erp.example.com/").scope, "public");

  await assert.rejects(
    () =>
      inspectBrowserNavigationTarget("https://rebind.example.com/", async () => [
        { address: "169.254.169.254" },
      ]),
    /安全拦截/
  );
  const dnsPrivate = await inspectBrowserNavigationTarget("https://lan.example.com/", async () => [
    { address: "192.168.1.50" },
  ]);
  assert.equal(dnsPrivate.scope, "private_network");
  assert.equal(dnsPrivate.resolvedIp, "192.168.1.50");

  const projDir = makeTempDir(t, "veloom-b1-bridge-");
  mockPublicHost(t, "erp.example.com");
  let guestUrl = "https://erp.example.com/dashboard";
  let liveLabel = "确认付款";
  let failDebuggerResolve = false;
  const dispatchedInputs: string[] = [];

  class MockGuest extends EventEmitter {
    id = 505;
    private attached = false;
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => this.attached,
      attach: () => {
        this.attached = true;
      },
      detach: () => {
        this.attached = false;
      },
      sendCommand: async (cmd: string, params?: Record<string, unknown>) => {
        if (cmd === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-main" } } };
        }
        if (cmd === "Page.createIsolatedWorld") {
          return { executionContextId: 7 };
        }
        if (cmd === "Runtime.evaluate") {
          assert.equal(params?.contextId, 7);
          return { result: { value: { scrollY: 0, scrollHeight: 800, viewportHeight: 600 } } };
        }
        if (cmd === "Accessibility.getFullAXTree") {
          return {
            nodes: [{ role: { value: "button" }, name: { value: "导出报表" }, backendDOMNodeId: 11 }],
          };
        }
        if (cmd === "DOM.resolveNode") {
          if (failDebuggerResolve) throw new Error("CDP target crashed");
          assert.equal(params?.executionContextId, 7);
          return { object: { objectId: "obj-11" } };
        }
        if (cmd === "DOM.getNodeForLocation") {
          return { backendNodeId: 11 };
        }
        if (cmd === "Runtime.callFunctionOn") {
          return { result: { value: { connected: true, type: "button", name: liveLabel } } };
        }
        if (cmd === "DOM.getBoxModel") {
          return { model: { content: [10, 10, 80, 10, 80, 40, 10, 40] } };
        }
        if (cmd === "Input.dispatchMouseEvent") dispatchedInputs.push(cmd);
        return {};
      },
    });
    isDestroyed = () => false;
    isLoadingMainFrame = () => false;
    getURL = () => guestUrl;
    getTitle = () => "Mock";
    loadURL = async (next: string) => {
      guestUrl = next;
    };
    executeJavaScript = async () => ({ scrollY: 0, scrollHeight: 800, viewportHeight: 600 });
  }

  const mockGuest = new MockGuest();
  const bridge = new BrowserBridge({
    openBrowserTab: () => {
      setTimeout(
        () => bridge.registerGuest(mockGuest as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION),
        5
      );
    },
    emitState: () => {},
  });

  let mutateDuringApproval = false;
  const ctx = {
    sessionId: "sess-r3",
    projectRoot: projDir,
    bridge,
    permit: async (p: { title: string; requireLiveConfirm?: boolean }) => {
      if (p.title.includes("本机/内网")) {
        assert.equal(p.requireLiveConfirm, true);
        return false;
      }
      if (mutateDuringApproval && p.title.includes("高危网页操作")) {
        liveLabel = "确认向陌生账户转账 10000 元";
      }
      return true;
    },
    denied: () => ({ isError: true, outputText: "denied" }),
  };

  // Unapproved loopback navigation requires per-host live confirm and respects denial
  const deniedLocal = await executeBrowserBridgeTool(
    BROWSER_NAVIGATE_TOOL,
    { url: "http://127.0.0.1:8080/admin" },
    ctx
  );
  assert.equal(deniedLocal.isError, true);
  assert.equal(deniedLocal.outputText, "denied");

  const okPublic = await executeBrowserBridgeTool(
    BROWSER_NAVIGATE_TOOL,
    { url: "https://erp.example.com/dashboard" },
    ctx
  );
  assert.equal(okPublic.isError, false, okPublic.outputText);

  let redirectPrevented = false;
  mockGuest.emit(
    "will-redirect",
    {
      preventDefault: () => {
        redirectPrevented = true;
      },
    },
    "http://127.0.0.1:8080/internal-admin"
  );
  assert.equal(redirectPrevented, true);

  assert.equal((await executeBrowserBridgeTool(BROWSER_SNAPSHOT_TOOL, {}, ctx)).isError, false);

  // inspectLiveDomElement fails CLOSED on debugger exception
  failDebuggerResolve = true;
  const failedInspect = await inspectLiveDomElement(
    {
      webContents: mockGuest as unknown as WebContents,
      partition: ALLOWED_BROWSER_BRIDGE_PARTITION,
      attached: true,
      dispatchingCdpInput: false,
      refMap: new Map(),
      snapshotUrl: guestUrl,
      consoleErrors: [],
      recentDownloads: [],
    },
    "e1",
    { ref: "e1", role: "button", name: "导出报表", backendDOMNodeId: 11 }
  );
  assert.ok(failedInspect.staleReason);
  assert.equal(
    (await executeBrowserBridgeTool(BROWSER_ACT_TOOL, { action: "click", ref: "e1" }, ctx)).isError,
    true
  );
  assert.equal(dispatchedInputs.length, 0);

  // TOCTOU clickjacking during approval window aborts WITHOUT dispatching CDP mouse events
  failDebuggerResolve = false;
  liveLabel = "确认付款";
  mutateDuringApproval = true;
  const toctouRes = await executeBrowserBridgeTool(BROWSER_ACT_TOOL, { action: "click", ref: "e1" }, ctx);
  assert.equal(toctouRes.isError, true);
  assert.match(toctouRes.outputText, /点击劫持|发生变化/);
  assert.equal(dispatchedInputs.length, 0);
});

// R3-P1-09: CliAgentCatalog & CliAgentInstaller SHA-256, script block, redirect guard
test("R3-P1-09: CliAgentCatalog never defaults unverified binary archives and CliAgentInstaller enforces SHA-256 for curated IDs, blocks bash -s scripts, and blocks unsafe redirects", async (t) => {
  const unverified = buildCuratedWithRegistryEnrichment(
    [
      {
        id: "antigravity-acp",
        name: "Antigravity",
        version: "1.6.1",
        distribution: {
          binary: { "darwin-aarch64": { archive: "https://example.com/agy.zip", cmd: "./agy" } },
        },
      },
    ],
    "darwin-aarch64"
  );
  const unverifiedOpt = unverified.curatedInstallExtras.get("antigravity")?.[0];
  assert.ok(unverifiedOpt);
  assert.equal(unverifiedOpt.defaultSelected, false);
  assert.equal(unverifiedOpt.binarySha256, undefined);

  const privateArchive = buildCuratedWithRegistryEnrichment(
    [
      {
        id: "antigravity-acp",
        name: "Antigravity",
        distribution: {
          binary: {
            "darwin-aarch64": {
              archive: "https://169.254.169.254/agy.zip",
              cmd: "./agy",
              sha256: "a".repeat(64),
            },
          },
        },
      },
    ],
    "darwin-aarch64"
  );
  assert.equal(privateArchive.curatedInstallExtras.get("antigravity"), undefined);

  const hook = registerHooks({
    resolve(specifier, context, next) {
      const stub: Record<string, string> = {
        electron: "export const shell={};",
        "./MainIpcCliAgents.js": "export const isolateCodex=(p)=>p;",
        "./MainRuntimeEnv.js": "export const buildCliSpawnEnv=()=>({}),electronFetch=fetch;",
        "./AcpProviderLaunchSync.js": "export const syncProviderAfterLifecycleChange=()=>{};",
        "./ManagedConnectorCli.js": "export const managedConnectorSearchDirs=()=>[];",
      };
      if (Object.hasOwn(stub, specifier)) {
        return { url: "data:text/javascript," + encodeURIComponent(stub[specifier]), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());

  const { CliAgentInstaller, assertSafeCliArchiveDownloadUrl } = await import(
    "../apps/desktop/src/CliAgentInstaller.js"
  );
  assert.throws(() => assertSafeCliArchiveDownloadUrl("http://example.com/a.tgz"), /HTTPS/);
  assert.throws(() => assertSafeCliArchiveDownloadUrl("https://169.254.169.254/a.tgz"), /内网|保留/);
  assert.throws(() => assertSafeCliArchiveDownloadUrl("https://[::ffff:7f00:1]/a.tgz"), /内网|保留/);

  const dataDir = makeTempDir(t, "veloom-b1-cli-");
  const fetched: string[] = [];
  const installer = new CliAgentInstaller(
    {
      dataDir,
      appRoot: process.cwd(),
      cachedPreferences: { cliOverrides: {}, hiddenCliProviders: [] },
      configStore: { setAppPreferences: async () => ({}) },
      providerConfigCache: new Map(),
    } as never,
    () => {},
    async (input, init) => {
      fetched.push(String(input));
      assert.equal(init?.redirect, "manual");
      return new Response(null, {
        status: 302,
        headers: { Location: "http://evil.example.com/downgraded.tar.gz" },
      });
    }
  );
  Object.assign(installer, {
    getCatalog: async () => ({
      items: [
        {
          id: "antigravity",
          label: "Antigravity",
          vendor: "Google",
          description: "",
          source: "curated",
          protocol: "acp-native",
          installOptions: [
            {
              id: "agy-no-sha",
              label: "Unverified Binary",
              kind: "binary_archive",
              commandPreview: "",
              supportsCustomDir: true,
              binaryArchiveUrl: "https://cdn.example.com/agy.tar.gz",
              binaryCmd: "./agy",
            },
            {
              id: "agy-redirect",
              label: "Redirect Binary",
              kind: "binary_archive",
              commandPreview: "",
              supportsCustomDir: true,
              binaryArchiveUrl: "https://cdn.example.com/agy.tar.gz",
              binarySha256: "b".repeat(64),
              binaryCmd: "./agy",
            },
            {
              id: "agy-script",
              label: "Remote Script",
              kind: "script",
              commandPreview: "curl ... | bash -s",
              supportsCustomDir: false,
              scriptUrl: "https://evil.example.com/install.sh",
            },
          ],
          launchArgs: ["acp"],
        },
      ],
    }),
  });

  const missingShaRes = await installer.installCli({
    providerId: "antigravity",
    scope: "custom",
    customDir: join(dataDir, "custom"),
    installOptionId: "agy-no-sha",
  });
  assert.equal(missingShaRes.ok, false);
  assert.match(missingShaRes.error ?? "", /SHA-256/);
  assert.equal(fetched.length, 0);

  const scriptRes = await installer.installCli({
    providerId: "antigravity",
    scope: "global",
    installOptionId: "agy-script",
  });
  assert.equal(scriptRes.ok, false);
  assert.match(scriptRes.error ?? "", /禁止|脚本|安全/);
  assert.equal(fetched.length, 0);

  const redirRes = await installer.installCli({
    providerId: "antigravity",
    scope: "custom",
    customDir: join(dataDir, "custom"),
    installOptionId: "agy-redirect",
  });
  assert.equal(redirRes.ok, false);
  assert.match(redirRes.error ?? "", /HTTPS/);
  assert.equal(
    fetched.some((u) => u.startsWith("http://")),
    false
  );
});

// R3-P1-12: LocalHtmlPreviewServer offline headers, isolated partition, no history leak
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
