import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  buildValidatedCliArgs,
  DispatchRegistry,
  runCoalaFastCycle,
  upsertExternalSource,
  LoomKernel,
} from "../packages/context-loom/src/Index.js";
import type { PluginManifest } from "../packages/shared/src/Types.js";
import { buildDeclarativeSenseArgv, collectDeclarativeCliPluginSense } from "../apps/desktop/src/DeclarativeCliSense.js";
import { buildRfc822Mail, fetchRecentInboxMessages } from "../apps/desktop/src/MailClient.js";
import { decodeXmlEntities, normalizePptxTargetPath, readPptxSlides } from "../apps/desktop/src/OfficePreview.js";
import { parseDelimitedRows } from "../apps/desktop/src/Spreadsheet.js";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test("DispatchRegistry omits optional empty CLI args, classifies ENOENT as failed (not unknown), and creates missing parent dirs", async () => {
  const dir = makeTempDir("veloom-b3-dispatch-");
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "default" });
  try {
    const argvWithoutProfile = buildValidatedCliArgs(
      {
        actionName: "send",
        label: "Send",
        description: "Send",
        params: [
          { name: "text", type: "string", required: true },
          { name: "profile", type: "string", required: false },
        ],
        argsTemplate: ["send", "--text", "{{text}}", "--profile", "{{profile}}", "--yes"],
        receiptPath: "id",
      },
      { text: "hello" }
    );
    assert.deepEqual(argvWithoutProfile, ["send", "--text", "hello", "--yes"]);

    // 1. Pre-flight ENOENT must mark action failed (NOT locked in unknown)
    const missingCliPlugin: PluginManifest = {
      id: "plug.missing-cli",
      name: "Missing CLI",
      version: "1.0.0",
      description: "test",
      enabled: true,
      bundled: false,
      category: "connector",
      path: dir,
      skillsCount: 0,
      mcpServersCount: 0,
      cli: { command: "veloom-definitely-nonexistent-binary-xyz" },
      dispatchActions: [
        {
          actionName: "send",
          label: "Send",
          description: "Send",
          params: [{ name: "text", type: "string", required: true }],
          argsTemplate: ["send", "--text", "{{text}}"],
          receiptPath: "id",
        },
      ],
    };
    const ev = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "t",
      channelId: "chat",
      isolationKey: "k1",
      eventAt: "2026-12-09T00:00:00Z",
      excerpt: "test",
    });
    const submitted = kernel.submitAction({
      actionKind: "draft",
      title: "Test CLI",
      shortLabel: "Test",
      ownerPrincipal: "me",
      reasoningView: { goal: "g", origin: "o", considerations: "c", simulationCheck: "ok", risks: [], appliedRules: [] },
      compiledAnchorIds: [],
      compiledInferenceIds: [],
      fingerprint: "fp-missing-cli",
      evidenceVersionIds: [ev.record.versionId],
      aiDraftText: "hello",
      dispatchPreview: {
        adapterKind: "declared_cli",
        pluginId: missingCliPlugin.id,
        actionName: "send",
        channelLabel: "Missing CLI",
        targetLabel: "room",
        payload: { text: "hello" },
        readableFields: [],
      },
    });
    const saved = kernel.saveDraftEdit({ actionId: submitted.actionId, draftText: "hello" });
    const registry = new DispatchRegistry();
    const res = await registry.executeAuthorizedDispatch({
      kernel,
      actionId: submitted.actionId,
      providedApprovalHash: saved.approvalHash!,
      context: { projectRoot: dir, plugins: [missingCliPlugin] },
    });
    assert.equal(res.attempt.status, "failed");
    assert.notEqual(res.action.status, "unknown");

    // 2. Local workspace write_file must auto-create missing parent directories
    const localSubmitted = kernel.submitAction({
      actionKind: "draft",
      title: "Save to nested folder",
      shortLabel: "Save",
      ownerPrincipal: "me",
      reasoningView: { goal: "g", origin: "o", considerations: "c", simulationCheck: "ok", risks: [], appliedRules: [] },
      compiledAnchorIds: [],
      compiledInferenceIds: [],
      fingerprint: "fp-local-nested",
      evidenceVersionIds: [ev.record.versionId],
      aiDraftText: "# Report\nDone",
      dispatchPreview: {
        adapterKind: "local_workspace",
        actionName: "write_file",
        channelLabel: "Workspace",
        targetLabel: "nested/sub/report.md",
        payload: { relativePath: "nested/sub/report.md" },
        readableFields: [],
      },
    });
    const localSaved = kernel.saveDraftEdit({ actionId: localSubmitted.actionId, draftText: "# Report\nDone" });
    const localRes = await registry.executeAuthorizedDispatch({
      kernel,
      actionId: localSubmitted.actionId,
      providedApprovalHash: localSaved.approvalHash!,
      context: { projectRoot: dir, plugins: [] },
    });
    assert.equal(localRes.attempt.status, "dispatched");
    assert.equal(readFileSync(join(dir, "nested/sub/report.md"), "utf8"), "# Report\nDone");
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeclarativeCliSense blocks '-' option injection, isolates single-item detail failures, and avoids cursor advance on maxPages truncation", async () => {
  assert.throws(
    () => buildDeclarativeSenseArgv(["get", "--id", "{{itemId}}"], { itemId: "--delete-all" }),
    /不允许以 '-'/
  );

  const dir = makeTempDir("veloom-b3-sense-");
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "default" });
  try {
    const plugin: PluginManifest = {
      id: "plug.sense",
      name: "Sense",
      version: "1.0.0",
      description: "test",
      enabled: true,
      bundled: false,
      category: "connector",
      path: dir,
      skillsCount: 0,
      mcpServersCount: 0,
      cli: { command: "fake" },
      senseSources: [
        {
          senseId: "items",
          label: "Items",
          argsTemplate: ["list", "--cursor", "{{cursor}}"],
          itemsPath: "items",
          idPath: "id",
          titlePath: "title",
          detailArgsTemplate: ["detail", "--id", "{{itemId}}"],
          detailTextPath: "summary",
          maxPages: 1,
        },
      ],
    };
    const items = await collectDeclarativeCliPluginSense({
      kernel,
      source: {
        projectId: "default",
        sourceId: "cli:plug.sense",
        pluginId: "plug.sense",
        displayName: "Sense",
        sourceType: "cli",
        enabled: true,
        domainScope: "work",
        scopeInstruction: "",
        allowedReadTools: [],
        enhancedCollectorId: null,
        updatedAt: "2026-12-09T00:00:00Z",
      },
      plugin,
      nowIso: "2026-12-09T10:00:00.000Z",
      execCli: async (_cmd, args) => {
        if (args[0] === "list") {
          return {
            stdout: JSON.stringify({
              items: [
                { id: "bad1", title: "Bad Item" },
                { id: "ok1", title: "Good Item" },
              ],
              nextPageToken: "page2-token",
            }),
            stderr: "",
          };
        }
        if (args.includes("bad1")) throw new Error("single item 500");
        return { stdout: JSON.stringify({ summary: "重要会议决策与排期推进事项详情说明" }), stderr: "" };
      },
    });
    // Good item still collected despite bad1 detail error
    assert.equal(items.length, 1);
    // Window cursor NOT attached when maxPages truncated remaining pages
    const hasWindowCheckpoint = items.some((s) =>
      (s.sourceCheckpoints ?? []).some((c) => c.sourceKey === "ext:cli:plug.sense:sense:items")
    );
    assert.equal(hasWindowCheckpoint, false);
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
        const err = new Error("服务返回 HTTP 400 (invalid_grant)") as Error & { oauthPermanentError?: string };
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

test("CLI resumes cursor pagination and retries missing details after a restart", async () => {
  const dir = makeTempDir("veloom-sense-resume-");
  const spec = {
    senseId: "minutes", label: "会议",
    argsTemplate: ["list", "--from", "{{fromIso}}", "--until", "{{untilIso}}", "--cursor", "{{cursor}}"],
    itemsPath: "items", nextCursorPath: "next", idPath: "id", detailArgsTemplate: ["detail", "{{itemId}}"], maxPages: 1,
  };
  const plugin: PluginManifest = {
    id: "minutes", version: "1", name: "会议", category: "connector", description: "", enabled: true,
    bundled: false, path: dir, skillsCount: 0, mcpServersCount: 0, cli: { command: "fixture" }, senseSources: [spec],
  };
  let kernel = new LoomKernel({ dataRoot: dir, projectId: "scope" });
  try {
    const source = upsertExternalSource(kernel, {
      sourceId: "cli:minutes", pluginId: plugin.id, displayName: plugin.name, sourceType: "cli", domainScope: "work",
      enabled: true, scopeInstruction: "", allowedReadTools: [], enhancedCollectorId: null,
    });
    const windowEnd = "2026-12-10T02:00:00.000Z";
    const later = "2026-12-10T03:00:00.000Z";
    const requests: string[][] = [];
    let detailAvailable = false;
    const collect = (nowIso: string) => collectDeclarativeCliPluginSense({
      kernel, source, plugin, nowIso, execCli: async (_cmd, args) => {
        requests.push(args);
        const reply = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: "" });
        if (args[0] === "detail") {
          if (args[1] === "retry" && !detailAvailable) throw new Error("详情暂不可读");
          return reply({ summary: "会议纪要确认的工作事项 " + args[1] });
        }
        if (args.includes("page-two")) return reply({ items: [{ id: "last" }] });
        return reply({ items: [{ id: "retry" }, { id: "first" }], next: "page-two" });
      },
    });
    const ingest = (items: Awaited<ReturnType<typeof collect>>) => runCoalaFastCycle({
      kernel, externalPluginItems: items, triggerSource: "scheduled_fast",
      runner: async () => ({ summaryText: "", toolCallsExecuted: 0 }),
    });
    const key = "ext:cli:minutes:sense:minutes";
    await collect(windowEnd);
    assert.equal(kernel.getIngestCursor(key + ":progress"), null, "unaccepted deltas must be listed again");
    const first = await ingest(await collect(windowEnd));
    assert.equal(first.recordedEvidenceIds.length, 1);
    assert.equal(kernel.getIngestCursor(key), null);
    kernel.close();
    kernel = new LoomKernel({ dataRoot: dir, projectId: "scope" });
    detailAvailable = true;
    requests.length = 0;
    const second = await ingest(await collect(later));
    const locators = kernel.readEvidence(second.recordedEvidenceIds).map((item) => item.sourceLocator).sort();
    assert.deepEqual(locators, ["cli:minutes/minutes/last", "cli:minutes/minutes/retry"]);
    assert.ok(requests.some((args) => args.includes("page-two") && args.includes(windowEnd)));
    assert.ok(!requests.some((args) => args.includes("first")));
    assert.equal(kernel.getIngestCursor(key)?.cursorValue, windowEnd);
    assert.equal(kernel.getIngestCursor(key + ":progress")?.cursorValue, "");
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
