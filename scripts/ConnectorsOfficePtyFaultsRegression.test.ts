import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { buildRfc822Mail, fetchRecentInboxMessages } from "../apps/desktop/src/MailClient.js";
import {
  decodeXmlEntities,
  normalizePptxTargetPath,
  readPptxSlides,
} from "../apps/desktop/src/OfficePreview.js";
import { parseDelimitedRows } from "../apps/desktop/src/Spreadsheet.js";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test("MailClient drains >1MB IMAP literals without stream desync and strips CRLF from RFC822 headers", async () => {
  // 1. SMTP CRLF header injection guard
  const mail = buildRfc822Mail({
    from: "a@example.com\r\nBcc: evil@attacker.test",
    to: "b@example.com\nX-Injected: 1",
    subject: "Hello\r\nBcc: evil@attacker.test",
    body: "Body",
  });
  const headerPart = mail.rawMessage.split("\r\n\r\n")[0];
  assert.equal(/\r\nBcc:/i.test(headerPart), false);
  assert.equal(/\r\nX-Injected:/i.test(headerPart), false);

  // 2. Oversized >1MB IMAP literal drained cleanly without desyncing UID FETCH sequence
  const hugeBody = `From: boss@example.com\r\nTo: me@example.com\r\nSubject: Big Attachment\r\nMessage-ID: <m1@test>\r\nDate: Wed, 09 Dec 2026 01:00:00 GMT\r\n\r\nImportant summary\r\n${"A".repeat(1_200_000)}`;
  const smallBody = `From: peer@example.com\r\nTo: me@example.com\r\nSubject: Followup\r\nMessage-ID: <m2@test>\r\nDate: Wed, 09 Dec 2026 02:00:00 GMT\r\n\r\nSecond message`;

  const server = net.createServer((sock) => {
    sock.write("* OK Mock IMAP ready\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const [tag, ...rest] = line.split(" ");
        const cmd = rest.join(" ");
        if (cmd.startsWith("LOGIN")) sock.write(`${tag} OK LOGIN\r\n`);
        else if (cmd.startsWith("SELECT")) sock.write(`* 2 EXISTS\r\n${tag} OK SELECT\r\n`);
        else if (cmd.startsWith("UID SEARCH")) sock.write(`* SEARCH 101 102\r\n${tag} OK SEARCH\r\n`);
        else if (cmd.startsWith("UID FETCH 101")) {
          const bytes = Buffer.byteLength(hugeBody, "utf8");
          sock.write(`* 1 FETCH (UID 101 BODY[] {${bytes}}\r\n`);
          sock.write(hugeBody);
          sock.write(`)\r\n${tag} OK FETCH\r\n`);
        } else if (cmd.startsWith("UID FETCH 102")) {
          const bytes = Buffer.byteLength(smallBody, "utf8");
          sock.write(`* 2 FETCH (UID 102 BODY[] {${bytes}}\r\n`);
          sock.write(smallBody);
          sock.write(`)\r\n${tag} OK FETCH\r\n`);
        } else if (cmd.startsWith("LOGOUT")) {
          sock.write(`* BYE\r\n${tag} OK LOGOUT\r\n`);
          sock.end();
        }
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const fetched = await fetchRecentInboxMessages(
      {
        id: "m1",
        name: "Mock",
        preset: "custom",
        enabled: true,
        email: "me@example.com",
        username: "me@example.com",
        imapHost: "127.0.0.1",
        imapPort: port,
        imapTls: false,
        smtpHost: "127.0.0.1",
        smtpPort: 25,
        smtpTls: false,
        hasPassword: true,
        password: "secret",
      },
      { sinceUid: 100, limit: 10 }
    );
    assert.equal(fetched.messages.length, 2);
    assert.equal(fetched.maxUid, 102);
    assert.equal(fetched.messages[0].subject, "Big Attachment");
    assert.equal(fetched.messages[1].subject, "Followup");
  } finally {
    server.close();
  }
});

test("OfficePreview decodes XML entities safely, resolves /ppt/slide paths regardless of attr order, and Spreadsheet CSV handles BOM/quotes/CR", async () => {
  // 1. Safe XML entity decoding (&amp; decoded LAST, out-of-range code point guarded)
  assert.equal(decodeXmlEntities("&amp;#9999999;"), "&#9999999;");
  assert.equal(decodeXmlEntities("&#9999999;"), "&#9999999;");
  assert.equal(decodeXmlEntities("A &amp; B &lt;C&gt;"), "A & B <C>");
  assert.equal(normalizePptxTargetPath("/ppt/slides/slide1.xml"), "ppt/slides/slide1.xml");

  // 2. PPTX with leading-slash Target and swapped Target/Id attribute order
  const dir = makeTempDir("veloom-b3-pptx-");
  try {
    const zip = new JSZip();
    zip.file(
      "ppt/presentation.xml",
      `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId r:id="rId1" id="256"/></p:sldIdLst><p:sldSz cy="6858000" cx="12192000"/></p:presentation>`
    );
    zip.file(
      "ppt/_rels/presentation.xml.rels",
      `<Relationships><Relationship Target="/ppt/slides/slide1.xml" Id="rId1"/></Relationships>`
    );
    zip.file(
      "ppt/slides/slide1.xml",
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Google Slides Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
    const pptxPath = join(dir, "deck.pptx");
    writeFileSync(pptxPath, await zip.generateAsync({ type: "nodebuffer" }));
    const parsed = await readPptxSlides(pptxPath);
    assert.equal(parsed.slides.length, 1);
    assert.equal(parsed.slides[0].title, "Google Slides Deck");

    // 3. CSV BOM + mid-field quotes + standalone CR line endings
    const csvRows = parseDelimitedRows('\uFEFFItem,Size,Note\rWidget 5" Pro,10,"ok, fine"\rPlain,20,done');
    assert.deepEqual(csvRows, [
      ["Item", "Size", "Note"],
      ['Widget 5" Pro', "10", "ok, fine"],
      ["Plain", "20", "done"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ConfigStore clears permanently revoked OAuth refreshToken on invalid_grant to stop retry loops", async () => {
  const dir = makeTempDir("veloom-b3-oauth-");
  let refreshCalls = 0;
  try {
    const store = new ConfigStore(
      join(dir, "config"),
      join(dir, "bundled"),
      {
        isAvailable: () => true,
        encrypt: (v) => Buffer.from(v).toString("base64"),
        decrypt: (v) => Buffer.from(v, "base64").toString("utf8"),
      },
      async () => {
        refreshCalls += 1;
        const err = new Error("服务返回 HTTP 400 (invalid_grant)") as Error & {
          oauthPermanentError?: string;
        };
        err.oauthPermanentError = "invalid_grant";
        throw err;
      }
    );
    await store.upsertMcpServer({
      id: "remote",
      name: "remote",
      transport: "http",
      url: "https://mcp.example.invalid",
      enabled: true,
    });
    const binding = await store.getMcpAuthBinding("remote");
    await store.setMcpOAuthGrant(
      "remote",
      {
        accessToken: "expired-token",
        refreshToken: "revoked-refresh",
        expiresAt: Date.now() - 60_000,
        tokenEndpoint: "https://mcp.example.invalid/token",
        clientId: "cid",
      },
      binding
    );
    // First call triggers refresh, hits invalid_grant, and strips revoked refreshToken
    await store.listMcpServersWithAuth();
    assert.equal(refreshCalls, 1);
    // Second call must NOT loop retrying the dead refreshToken
    await store.listMcpServersWithAuth();
    assert.equal(refreshCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
