import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCachedPluginIconUrl, PLUGIN_ICON_PROXY_ORIGIN } from "@veloom/shared";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  detectIconImageFormat,
  isSafeRemoteIconUrl,
  isSmallGoogleFaviconPng,
  PluginIconCache,
} from "../apps/desktop/src/PluginIconCache.js";

function makePngBytes(width: number, height: number, extraByte = 0): Buffer {
  // Minimal valid PNG header + IHDR chunk (25+ bytes)
  const buf = Buffer.alloc(32, 0);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  // IHDR type
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  buf[31] = extraByte;
  return buf;
}

const VALID_PNG = makePngBytes(64, 64, 1);
const UPDATED_PNG = makePngBytes(64, 64, 2);
const SMALL_PNG = makePngBytes(16, 16, 3);
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>', "utf8");
const MOCK_PUBLIC_LOOKUP = async () => [{ address: "93.184.216.34" }];

async function trashDir(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  await moveToSystemTrash(dir);
}

test("buildCachedPluginIconUrl canonicalizes, deduplicates, and caps HTTPS candidates", () => {
  assert.equal(buildCachedPluginIconUrl([]), null);
  assert.equal(
    buildCachedPluginIconUrl(["http://insecure.example/a.png", "data:image/png;base64,abc"]),
    null
  );

  const built = buildCachedPluginIconUrl([
    "https://cdn.example.com/icon.png",
    "https://cdn.example.com/icon.png",
    "https://fallback1.example.com/icon.svg",
    "http://ignored.example.com/icon.png",
    "https://fallback2.example.com/icon.webp",
    "https://fallback3.example.com/icon.ico",
    "https://fallback4.example.com/overflow.png",
  ]);
  assert.ok(built);
  assert.ok(built.startsWith(`${PLUGIN_ICON_PROXY_ORIGIN}/?`));
  const parsed = new URL(built);
  assert.equal(parsed.searchParams.get("u"), "https://cdn.example.com/icon.png");
  assert.deepEqual(parsed.searchParams.getAll("fb"), [
    "https://fallback1.example.com/icon.svg",
    "https://fallback2.example.com/icon.webp",
    "https://fallback3.example.com/icon.ico",
  ]);
});

test("isSafeRemoteIconUrl blocks non-HTTPS, credentials, localhost, private and link-local hosts", () => {
  assert.ok(isSafeRemoteIconUrl("https://github.githubassets.com/favicons/favicon.svg"));
  assert.equal(isSafeRemoteIconUrl("http://github.com/favicon.ico"), null);
  assert.equal(isSafeRemoteIconUrl("file:///etc/passwd"), null);
  assert.equal(isSafeRemoteIconUrl("https://user:pass@example.com/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://localhost/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://sub.localhost/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://127.0.0.1/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://10.0.0.1/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://172.16.0.1/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://192.168.1.5/icon.png"), null);
  assert.equal(isSafeRemoteIconUrl("https://169.254.169.254/latest/meta-data"), null);
  assert.equal(isSafeRemoteIconUrl("https://[::1]/icon.png"), null);
});

test("detectIconImageFormat & isSmallGoogleFaviconPng validate image magic bytes and reject HTML", () => {
  assert.deepEqual(detectIconImageFormat("application/octet-stream", VALID_PNG), {
    contentType: "image/png",
    ext: ".png",
  });
  assert.deepEqual(detectIconImageFormat("image/svg+xml", VALID_SVG), {
    contentType: "image/svg+xml",
    ext: ".svg",
  });
  assert.equal(
    detectIconImageFormat("text/html", Buffer.from("<!DOCTYPE html><html><body><svg></svg></body></html>")),
    null
  );
  assert.equal(
    isSmallGoogleFaviconPng(
      "https://www.google.com/s2/favicons?domain=x.test&sz=128",
      "image/png",
      SMALL_PNG
    ),
    true
  );
  assert.equal(
    isSmallGoogleFaviconPng(
      "https://www.google.com/s2/favicons?domain=x.test&sz=128",
      "image/png",
      VALID_PNG
    ),
    false
  );
  assert.equal(isSmallGoogleFaviconPng("https://cdn.example.com/icon.png", "image/png", SMALL_PNG), false);
});

test("PluginIconCache persists icons across restarts (miss -> hit-mem -> hit-disk)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-icon-cache-"));
  try {
    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(new Uint8Array(VALID_PNG), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    };

    const cache1 = new PluginIconCache({
      cacheDir: dir,
      fetchImpl: mockFetch,
      lookupImpl: MOCK_PUBLIC_LOOKUP,
    });
    const urls = ["https://cdn.example.com/notion.png"];

    // 1. Cold miss -> fetches once and writes to disk
    const r1 = await cache1.resolve(urls);
    assert.ok(r1);
    assert.equal(r1.cacheStatus, "miss");
    assert.equal(r1.contentType, "image/png");
    assert.deepEqual(r1.bytes, VALID_PNG);
    assert.equal(fetchCount, 1);

    // 2. Warm L1 memory hit -> 0 extra fetches
    const r2 = await cache1.resolve(urls);
    assert.ok(r2);
    assert.equal(r2.cacheStatus, "hit-mem");
    assert.deepEqual(r2.bytes, VALID_PNG);
    assert.equal(fetchCount, 1);

    // 3. New cache instance (simulating app restart) -> L2 disk hit with 0 network fetches!
    const cache2 = new PluginIconCache({
      cacheDir: dir,
      fetchImpl: async () => {
        throw new Error("should not hit network when disk cache is warm");
      },
    });
    const r3 = await cache2.resolve(urls);
    assert.ok(r3);
    assert.equal(r3.cacheStatus, "hit-disk");
    assert.deepEqual(r3.bytes, VALID_PNG);
  } finally {
    await trashDir(dir);
  }
});

test("PluginIconCache falls back across 404/HTML/16x16 Google globe/unsafe redirect and deduplicates in-flight calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-icon-fallback-"));
  try {
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("broken.example.com")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("html.example.com")) {
        return new Response("<!doctype html><html>error</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url.includes("google.com/s2/favicons")) {
        return new Response(new Uint8Array(SMALL_PNG), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (url.includes("evil-redirect.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1:8080/secret.png" },
        });
      }
      if (url.includes("good.example.com")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(new Uint8Array(VALID_SVG), {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const cache = new PluginIconCache({
      cacheDir: dir,
      fetchImpl: mockFetch,
      lookupImpl: MOCK_PUBLIC_LOOKUP,
    });
    const candidates = [
      "https://broken.example.com/logo.png",
      "https://google.com/s2/favicons?domain=demo.test&sz=128",
      "https://evil-redirect.example.com/logo.png",
      "https://good.example.com/logo.svg",
    ];

    // 5 concurrent requests should coalesce into a single upstream pass
    const results = await Promise.all(Array.from({ length: 5 }, () => cache.resolve(candidates)));
    for (const res of results) {
      assert.ok(res);
      assert.equal(res.contentType, "image/svg+xml");
      assert.deepEqual(res.bytes, VALID_SVG);
    }
    assert.equal(
      requestedUrls.filter((u) => u.includes("good.example.com")).length,
      1,
      "in-flight requests must be coalesced"
    );
    assert.equal(
      requestedUrls.some((u) => u.includes("127.0.0.1")),
      false,
      "unsafe redirect target must never be fetched"
    );
  } finally {
    await trashDir(dir);
  }
});

test("PluginIconCache serves stale-while-revalidate, respects negative cache, and prunes disk quota to trash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-icon-lifecycle-"));
  try {
    let clock = 1_000_000;
    let payload = VALID_PNG;
    let upstreamCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      upstreamCalls += 1;
      if (url.includes("fail.example.com")) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    };

    const cache = new PluginIconCache({
      cacheDir: dir,
      fetchImpl: mockFetch,
      lookupImpl: MOCK_PUBLIC_LOOKUP,
      ttlMs: 1_000,
      negativeTtlMs: 5_000,
      maxDiskEntries: 2,
      now: () => clock,
    });

    // Negative cache stops repeated failures until clearNegativeCache()
    assert.equal(await cache.resolve(["https://fail.example.com/a.png"]), null);
    assert.equal(upstreamCalls, 1);
    assert.equal(await cache.resolve(["https://fail.example.com/a.png"]), null);
    assert.equal(upstreamCalls, 1);
    cache.clearNegativeCache();
    assert.equal(await cache.resolve(["https://fail.example.com/a.png"]), null);
    assert.equal(upstreamCalls, 2);

    // Seed entry, advance past TTL, verify immediate stale return + background refresh
    const first = await cache.resolve(["https://cdn.example.com/one.png"]);
    assert.equal(first?.cacheStatus, "miss");
    assert.deepEqual(first?.bytes, VALID_PNG);

    payload = UPDATED_PNG;
    clock += 2_000;
    const stale = await cache.resolve(["https://cdn.example.com/one.png"]);
    assert.equal(stale?.cacheStatus, "stale");
    assert.deepEqual(stale?.bytes, VALID_PNG);

    // Wait briefly for background refresh to complete
    await new Promise((resolve) => setTimeout(resolve, 40));
    const refreshed = await cache.resolve(["https://cdn.example.com/one.png"]);
    assert.equal(refreshed?.cacheStatus, "hit-mem");
    assert.deepEqual(refreshed?.bytes, UPDATED_PNG);

    // Disk quota pruning (maxDiskEntries = 2) moves oldest file to trash
    await cache.resolve(["https://cdn.example.com/two.png"]);
    await cache.resolve(["https://cdn.example.com/three.png"]);
    const filesBefore = readdirSync(dir).filter((f) => f.endsWith(".png"));
    assert.equal(filesBefore.length, 3);
    // Give deterministic distinct mtimes so oldest file is unambiguous
    filesBefore.forEach((name, idx) => {
      const t = new Date(1_700_000_000_000 + idx * 10_000);
      utimesSync(join(dir, name), t, t);
    });
    await cache.pruneDiskIfNeeded();
    const filesAfter = readdirSync(dir).filter((f) => f.endsWith(".png"));
    assert.equal(filesAfter.length, 2);
  } finally {
    await trashDir(dir);
  }
});

test("PluginIconCache.handleProtocolRequest sets immutable cache headers, SVG sandbox CSP, and supports HEAD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-icon-proto-"));
  try {
    const cache = new PluginIconCache({
      cacheDir: dir,
      lookupImpl: MOCK_PUBLIC_LOOKUP,
      fetchImpl: async () =>
        new Response(new Uint8Array(VALID_SVG), {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        }),
    });

    const iconUrl = buildCachedPluginIconUrl(["https://cdn.example.com/brand.svg"]);
    assert.ok(iconUrl);

    const getRes = await cache.handleProtocolRequest(new Request(iconUrl, { method: "GET" }));
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(getRes.headers.get("cache-control"), "public, max-age=604800, immutable");
    assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(getRes.headers.get("x-veloom-icon-cache"), "miss");
    assert.ok(getRes.headers.get("content-security-policy")?.includes("sandbox"));
    assert.equal(await getRes.text(), VALID_SVG.toString("utf8"));

    const headRes = await cache.handleProtocolRequest(new Request(iconUrl, { method: "HEAD" }));
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("x-veloom-icon-cache"), "hit-mem");
    assert.equal(headRes.headers.get("content-length"), String(VALID_SVG.length));
    assert.equal(await headRes.text(), "");

    const badRes = await cache.handleProtocolRequest(
      new Request(`${PLUGIN_ICON_PROXY_ORIGIN}/`, { method: "GET" })
    );
    assert.equal(badRes.status, 400);
  } finally {
    await trashDir(dir);
  }
});
