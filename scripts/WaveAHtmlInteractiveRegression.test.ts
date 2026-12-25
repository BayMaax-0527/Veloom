import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildIsolatedPdfHtml,
  buildSandboxHtmlDocument,
  computeInlineHtmlScale,
  extractHtmlDocumentTitle,
  isCompleteHtmlDocument,
  stripAuthorCspMeta,
} from "../packages/shared/src/HtmlPreviewCsp.js";
import {
  closeLocalHtmlPreviewServer,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";

test("Wave A: structural HTML detector never uses length and extracts clean title", () => {
  assert.equal(isCompleteHtmlDocument("<!doctype html><html><body>Hi</body></html>"), true);
  assert.equal(isCompleteHtmlDocument("<!-- comment -->\n<html lang='zh'><body>ok</body></html>"), true);
  assert.equal(isCompleteHtmlDocument("<button>Click</button>"), false);
  assert.equal(isCompleteHtmlDocument("<div>" + "a".repeat(5000) + "</div>"), false);

  assert.equal(
    extractHtmlDocumentTitle("<!doctype html><html><head><title>  像素画板  </title></head></html>"),
    "像素画板"
  );
  assert.equal(extractHtmlDocumentTitle("<!doctype html><html><body>no title</body></html>"), null);
});

test("Wave A: bounded inline HTML scale honors [0.75, 1.0], 0.05 steps, and long-page scroll protection", () => {
  // Fits naturally -> 1.0
  assert.equal(computeInlineHtmlScale({ contentW: 600, contentH: 380, stageW: 700, stageH: 460 }), 1);

  // Slightly tall (1.25x <= 1.45x) -> scales down cleanly to fit one view (1/1.25 = 0.80)
  assert.equal(computeInlineHtmlScale({ contentW: 600, contentH: 500, stageW: 700, stageH: 400 }), 0.8);

  // Long multi-screen page (2.5x > 1.45x) with narrow width -> keeps 1.0 so vertical scroll stays readable
  assert.equal(computeInlineHtmlScale({ contentW: 600, contentH: 1000, stageW: 700, stageH: 400 }), 1);

  // Very wide canvas (2x stage width) -> clamps strictly at 0.75 floor (never illegible)
  assert.equal(computeInlineHtmlScale({ contentW: 1400, contentH: 400, stageW: 700, stageH: 450 }), 0.75);

  // Moderate wide canvas (stageW / contentW = 700 / 820 = 0.8536) -> steps down to 0.85
  assert.equal(computeInlineHtmlScale({ contentW: 820, contentH: 360, stageW: 700, stageH: 450 }), 0.85);
});

test("Wave A: SurfaceSandbox raw mode preserves pristine author HTML without AppBlock CSS and strips author CSP", () => {
  const authorHtml =
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><style>body{margin:0;background:red}</style></head><body><button>Go</button></body></html>';
  assert.doesNotMatch(stripAuthorCspMeta(authorHtml), /Content-Security-Policy/i);

  const rawRightPane = buildSandboxHtmlDocument({ html: authorHtml, mode: "raw", inlineStage: false });
  assert.doesNotMatch(rawRightPane, /Content-Security-Policy/i);
  assert.doesNotMatch(rawRightPane, /window\.veloomApp/);
  assert.doesNotMatch(rawRightPane, /margin:12px/);
  assert.match(rawRightPane, /body\{margin:0;background:red\}/);

  const rawInline = buildSandboxHtmlDocument({ html: authorHtml, mode: "raw", inlineStage: true });
  assert.doesNotMatch(rawInline, /window\.veloomApp/);
  assert.doesNotMatch(rawInline, /margin:12px/);
  assert.match(rawInline, /postMessage\(\{type:"measure"/);

  const appDoc = buildSandboxHtmlDocument({ html: "<canvas></canvas>", mode: "app", inlineStage: true });
  assert.match(appDoc, /window\.veloomApp/);
  assert.match(appDoc, /postMessage\(\{type:"measure"/);

  const isolatedPdf = buildIsolatedPdfHtml(authorHtml);
  assert.match(isolatedPdf, /default-src 'none'/);
  assert.doesNotMatch(isolatedPdf, /default-src \*/);

  // Audit P0 fix: attribute containing "<head>" must not hijack CSP meta injection
  const trickyHead = '<!doctype html><div data-x="<head>"></div><html><head></head><body>ok</body></html>';
  const safePdf = buildIsolatedPdfHtml(trickyHead);
  assert.ok(
    safePdf.indexOf("Content-Security-Policy") > 0 &&
      safePdf.indexOf("Content-Security-Policy") < safePdf.indexOf('data-x="<head>"'),
    "CSP meta must be injected right after DOCTYPE before any attribute containing <head>"
  );

  // Audit P0 fix: script literal containing "</body>" must not split bootstrap injection
  const trickyBody =
    '<!doctype html><html><body><script>const s = "</body>";</script><p>tail</p></body></html>';
  const rawInlineTricky = buildSandboxHtmlDocument({ html: trickyBody, mode: "raw", inlineStage: true });
  assert.ok(
    rawInlineTricky.lastIndexOf('postMessage({type:"measure"') > rawInlineTricky.indexOf("<p>tail</p>"),
    "inline stage script must be injected before the LAST </body>"
  );
});

test("Wave A: LocalHtmlPreviewServer serves verified workspace HTML on 127.0.0.1 with token & traversal guard", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave-a-preview-"));
  const subDir = join(dir, "sub");
  const outsideDir = mkdtempSync(join(tmpdir(), "veloom-wave-a-outside-"));
  t.after(() => {
    closeLocalHtmlPreviewServer();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const { mkdirSync } = await import("node:fs");
  mkdirSync(subDir, { recursive: true });
  const htmlFile = join(subDir, "demo.html");
  const dotEnvFile = join(subDir, ".env");
  const keyFile = join(subDir, "private.key");
  const shellFile = join(subDir, "script.sh");
  const parentFile = join(dir, "parent.html");
  const secretFile = join(outsideDir, "secret.txt");
  writeFileSync(htmlFile, "<!doctype html><html><body><h1>Hello Preview</h1></body></html>", "utf8");
  writeFileSync(dotEnvFile, "SECRET=1", "utf8");
  writeFileSync(keyFile, "PRIVATE_KEY", "utf8");
  writeFileSync(shellFile, "#!/bin/sh\necho hi\n", "utf8");
  writeFileSync(parentFile, "<html><body>parent</body></html>", "utf8");
  writeFileSync(secretFile, "TOP_SECRET", "utf8");

  const { url } = await serveLocalHtmlPreview(htmlFile, dir);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/demo\.html$/);

  const okRes = await fetch(url);
  assert.equal(okRes.status, 200);
  assert.match(await okRes.text(), /Hello Preview/);

  // Wrong token returns 404
  const badTokenUrl = url.replace(/\/[a-f0-9]{32}\//, "/00000000000000000000000000000000/");
  const badRes = await fetch(badTokenUrl);
  assert.equal(badRes.status, 404);

  // Audit P0 fixes: dotfile (.env), sensitive file (.key), disallowed ext (.sh), and parent traversal outside baseDir are blocked
  const baseGrantUrl = url.slice(0, url.lastIndexOf("/") + 1);
  assert.equal((await fetch(`${baseGrantUrl}.env`)).status, 404);
  assert.equal((await fetch(`${baseGrantUrl}private.key`)).status, 404);
  assert.equal((await fetch(`${baseGrantUrl}script.sh`)).status, 403);
  assert.equal((await fetch(`${baseGrantUrl}..%2Fparent.html`)).status, 404);

  // Outside project rejected before serving
  await assert.rejects(() => serveLocalHtmlPreview(secretFile, dir), /项目范围|HTML/);
});
