import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { BrowserWindow } from "electron";
import * as MailClient from "../apps/desktop/src/MailClient.js";
import { listenMailOAuthCallback, runMailBrowserOAuthFlow } from "../apps/desktop/src/MailOAuth.js";
import { PluginAuthWindowManager } from "../apps/desktop/src/PluginAuthWindow.js";
import { importLocalGithubCliTokenToMcp } from "../apps/desktop/src/PluginBrowserAuthHelpers.js";
import { PluginIconCache } from "../apps/desktop/src/PluginIconCache.js";

const _execFileAsync = promisify(execFile);

test("R2-P2-10 & R4-P2-09: MailClient parses UIDVALIDITY, resets sinceUid on rebuild, and decodes HTML entities single-pass without double decoding", async (t) => {
  assert.equal(
    MailClient.decodeHtmlEntitiesSinglePass(
      "&#20013;&#x6587; &quot;OK&quot; &apos;hi&apos; &#39;x&#39; &mdash;"
    ),
    "中文 \"OK\" 'hi' 'x' —"
  );
  assert.equal(MailClient.decodeHtmlEntitiesSinglePass("&#38;lt;script&#38;gt;"), "&lt;script&gt;");
  assert.equal(MailClient.decodeHtmlEntitiesSinglePass("&amp;quot;safe&amp;quot;"), "&quot;safe&quot;");

  const parsedHtmlMail = MailClient.parseRawMimeMessage(
    "Subject: Entity Test\r\nFrom: a@example.com\r\nTo: b@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>&#20013;&#x6587; &quot;Quote&quot; &#38;lt;raw&#38;gt;</p>"
  );
  assert.equal(parsedHtmlMail.textBody, '中文 "Quote" &lt;raw&gt;');
  assert.deepEqual(
    MailClient.parseImapSelectMetadata(["* 5 EXISTS", "* OK [UIDVALIDITY 987654] UIDs valid"]),
    {
      mailboxCount: 5,
      uidValidity: 987654,
    }
  );

  const searchCommandsSeen: string[] = [];
  const rawMsg =
    "Message-ID: <m1@example.com>\r\nSubject: After Rebuild\r\nFrom: sender@example.com\r\nTo: me@example.com\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello rebuilt inbox";
  const rawBytes = Buffer.byteLength(rawMsg, "utf8");

  const imapServer = createTcpServer((sock: Socket) => {
    sock.write("* OK IMAP4rev1 ready\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const [tag, ...rest] = buf.slice(0, idx).split(" ");
        buf = buf.slice(idx + 2);
        const cmd = rest.join(" ");
        if (/^LOGIN\b/i.test(cmd)) sock.write(`${tag} OK LOGIN completed\r\n`);
        else if (/^SELECT INBOX$/i.test(cmd))
          sock.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 2002] UIDs valid\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`
          );
        else if (/^UID SEARCH\b/i.test(cmd)) {
          searchCommandsSeen.push(cmd);
          sock.write(`* SEARCH 1\r\n${tag} OK SEARCH completed\r\n`);
        } else if (/^UID FETCH\b.*RFC822\.SIZE/i.test(cmd))
          sock.write(`* 1 FETCH (UID 1 RFC822.SIZE ${rawBytes})\r\n${tag} OK FETCH completed\r\n`);
        else if (/^UID FETCH\b.*BODY\.PEEK\[\]/i.test(cmd))
          sock.write(`* 1 FETCH (UID 1 BODY[] {${rawBytes}}\r\n${rawMsg})\r\n${tag} OK FETCH completed\r\n`);
        else if (/^LOGOUT$/i.test(cmd)) {
          sock.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
        }
      }
    });
  });
  await new Promise<void>((r) => imapServer.listen(0, "127.0.0.1", r));
  t.after(() => imapServer.close());
  const imapPort = (imapServer.address() as { port: number }).port;

  const mailAcc = {
    id: "acc-1",
    name: "Local",
    preset: "custom" as const,
    email: "me@example.com",
    username: "me@example.com",
    password: "pw",
    hasPassword: true,
    imapHost: "127.0.0.1",
    imapPort,
    imapTls: false,
    smtpHost: "",
    smtpPort: 587,
    smtpTls: false,
    enabled: true,
  };
  const fetchRes = await MailClient.fetchRecentInboxMessages(mailAcc, {
    sinceUid: 500,
    expectedUidValidity: 1001,
    limit: 10,
  });
  assert.equal(fetchRes.uidValidity, 2002);
  assert.equal(fetchRes.uidValidityChanged, true);
  assert.equal(searchCommandsSeen[0], "UID SEARCH ALL");
  assert.equal(fetchRes.messages.length, 1);
  assert.equal(fetchRes.maxUid, 1);
});

test("R1-P3-04 & R2-P2-11: PluginAuthWindow timing-safe state & destroyed-parent safe dispose, GitHub CLI abort, MailOAuth close removes abort listener", {
  skip: process.platform === "win32",
}, async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-auth-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  let destroyed = false;
  let focusListeners = 0;
  const fakeParent = {
    isDestroyed: () => destroyed,
    on: () => ++focusListeners,
    off: () => {
      if (destroyed) throw new Error("Object has been destroyed");
      focusListeners = Math.max(0, focusListeners - 1);
    },
  } as unknown as BrowserWindow;
  const manager = new PluginAuthWindowManager({
    showWindow: false,
    getParentWindow: () => fakeParent,
    fetchImpl: (async () => new Response("", { status: 200 })) as typeof fetch,
    saveMcpToken: async () => {},
    probeAuth: async (input) => ({ pluginKey: input.pluginKey, state: "needs_login", detail: "pending" }),
    onAuthChanged: () => {},
    openExternal: async () => {},
  });
  const webFlowRes = await manager.openLoginAndMonitor({
    pluginKey: "cli:test",
    title: "Test CLI",
    targetKind: "web_url",
    authUrl: "https://auth.example.test/login",
    openExternal: true,
  });
  assert.ok(webFlowRes.ok && focusListeners === 1);
  const extFlow1 = manager.beginExternalFlow("mail-oauth:gmail");
  const extFlow2 = manager.beginExternalFlow("mail-oauth:gmail");
  const extFlow3 = manager.beginExternalFlow("gh-cli:github");
  assert.ok(extFlow1.signal.aborted && !extFlow2.signal.aborted);
  destroyed = true;
  assert.doesNotThrow(() => manager.dispose());
  assert.ok(extFlow2.signal.aborted && extFlow3.signal.aborted);

  const authWinSrc = await readFile("apps/desktop/src/PluginAuthWindow.ts", "utf8");
  assert.match(authWinSrc, /timingSafeEqual\(a,\s*b\)/);
  assert.match(authWinSrc, /!safeStateEquals\(state,\s*url\.searchParams\.get\("state"\)\)/);

  const fakeGh = join(workDir, "gh");
  await writeFile(
    fakeGh,
    '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "token" ]; then exit 1; fi\nsleep 30\n',
    { mode: 0o755 }
  );
  const ghAbort = new AbortController();
  setTimeout(() => ghAbort.abort(new Error("app quitting")), 80);
  const ghStart = Date.now();
  const ghSrv = {
    id: "gh-1",
    name: "GitHub",
    transport: "http" as const,
    url: "https://api.githubcopilot.com/mcp/",
    enabled: true,
    source: "user" as const,
  };
  const ghRes = await importLocalGithubCliTokenToMcp({
    mcpServerId: "gh-1",
    signal: ghAbort.signal,
    listMcpServersWithAuth: async () => [ghSrv],
    upsertMcpServer: async () => [],
    probeLocalCli: async () => ({ command: "gh", installed: true, cliPath: fakeGh, version: "2.0.0" }),
    getSearchDirs: () => [workDir],
    buildSpawnEnv: () => process.env,
    probeMcpAuth: async () => ({ pluginKey: "mcp:gh-1", state: "needs_login" }),
    onRevokeConnections: async () => {},
    openExternal: async () => {},
  });
  assert.ok(!ghRes.ok && Date.now() - ghStart < 3000);

  let addCount = 0;
  let removeCount = 0;
  const ctrl = new AbortController();
  const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
  const origRemove = ctrl.signal.removeEventListener.bind(ctrl.signal);
  ctrl.signal.addEventListener = ((...a: Parameters<typeof origAdd>) => {
    addCount += 1;
    return origAdd(...a);
  }) as typeof origAdd;
  ctrl.signal.removeEventListener = ((...a: Parameters<typeof origRemove>) => {
    removeCount += 1;
    return origRemove(...a);
  }) as typeof origRemove;
  const listener = await listenMailOAuthCallback({ state: "st-1", label: "Gmail", signal: ctrl.signal });
  listener.close();
  assert.deepEqual([addCount, removeCount], [1, 1]);
  await assert.rejects(
    () =>
      runMailBrowserOAuthFlow({
        input: { preset: "gmail", clientId: "cid-1" },
        openExternal: async () => {
          throw new Error("blocked");
        },
        signal: ctrl.signal,
      }),
    /无法打开系统浏览器/
  );
});

test("R2-P3-02: PluginIconCache cleans failed .tmp without trashing, and LoomiExecution guards files.release() immediately after prepareFiles", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-p3-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const iconSrc = await readFile("apps/desktop/src/PluginIconCache.ts", "utf8");
  assert.ok(
    iconSrc.includes("await rm(tmpPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp")
  );
  const blockedCacheFile = join(workDir, "not-a-dir");
  await writeFile(blockedCacheFile, "x");
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64"
  );
  const cache = new PluginIconCache({
    cacheDir: blockedCacheFile,
    fetchImpl: async () => new Response(tinyPng, { status: 200, headers: { "Content-Type": "image/png" } }),
    lookupImpl: async () => [{ address: "93.184.216.34" }],
    pinResolvedIp: false,
  });
  await cache.resolve(["https://example.com/icon.png"]).catch(() => {});
  const loomiSrc = await readFile("apps/desktop/src/LoomiExecution.ts", "utf8");
  assert.match(loomiSrc, /const files = await prepareFiles\(rt, project, r, popup, signal\);\r?\n\s*try \{/);
  assert.match(loomiSrc, /finally \{[\s\S]*files\.release\(\);/);
});
