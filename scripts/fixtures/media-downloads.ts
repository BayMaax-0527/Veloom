import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, session, webContents, type DownloadItem, type WebContents } from "electron";
import { attachMediaPortalGuestHandlers, bindMediaPortalGuest, configureMediaPortalSession } from "../../apps/desktop/src/media-session.js";
import { MEDIA_PORTAL_PARTITION, type MediaDownloadNotice, type MediaPortalContextPayload, type MountedMediaPortal } from "../../packages/shared/src/media-portals.js";

async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  const limit = Date.now() + 6000;
  while (Date.now() < limit) {
    const value = read();
    if (value !== undefined) return value;
    await delay(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

app.setPath("userData", join(process.cwd(), "profile"));
async function checkDownloads() {
  await app.whenReady();
  const rootA = join(process.cwd(), "A");
  const rootB = join(process.cwd(), "B");
  await Promise.all([mkdir(rootA), mkdir(rootB)]);
  const renderer = await readFile(join(process.cwd(), "renderer.js"));
  const held = new Map<string, ServerResponse>();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end('<div id="app"></div><script src="/renderer.js"></script>');
    } else if (url.pathname === "/renderer.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      response.end(renderer);
    } else if (url.pathname === "/download") {
      const id = url.searchParams.get("id")!;
      const name = url.searchParams.get("name")!;
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Disposition": `attachment; filename="${name}"`,
        "Content-Length": 4 + id.length,
      });
      response.write("art-");
      if (url.searchParams.has("hold")) held.set(id, response);
      else response.end(id);
    } else {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<title>Media fixture</title>");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const host = new BrowserWindow({ show: false, webPreferences: { webviewTag: true, contextIsolation: true, preload: join(process.cwd(), "preload.cjs") } });
  const notices: MediaDownloadNotice[] = [];
  const registeredRoot = (root: string) => {
    assert.ok(root === rootA || root === rootB);
    return root;
  };
  const media = configureMediaPortalSession({ registeredRoot, onDownloadCompleted: n => notices.push(n), onFileChanged: () => {} });
  host.webContents.on("did-attach-webview", (_event, guest) => {
    attachMediaPortalGuestHandlers({ guest, getParentWindow: () => host, chromeUserAgent: media.chromeUserAgent });
  });
  const guests = new Map<string, WebContents>();
  ipcMain.handle("media-fixture:bind", (event, binding: MediaPortalContextPayload) => {
    const ok = bindMediaPortalGuest(event.sender, binding, registeredRoot);
    if (ok) guests.set(binding.projectRoot + binding.providerId, webContents.fromId(binding.guestId)!);
    return { ok };
  });
  const items = new Map<string, DownloadItem>();
  session.fromPartition(MEDIA_PORTAL_PARTITION).on("will-download", (_event, item) => {
    const id = new URL(item.getURL()).searchParams.get("id")!;
    items.set(id, item);
    if (id === "unknown") {
      assert.equal(item.getSavePath(), "");
      item.setSavePath(join(process.cwd(), "user-chosen.png"));
    }
  });
  const launch = (source: WebContents, id: string, name: string, hold = false) => {
    const url = new URL("/download", origin);
    url.searchParams.set("id", id);
    url.searchParams.set("name", name);
    if (hold) url.searchParams.set("hold", "1");
    source.downloadURL(url.href);
  };
  const frames: MountedMediaPortal[] = [{ projectRoot: rootA, providerId: "google-image" }];
  const render = async (project: string, provider: string) => {
    await host.webContents.executeJavaScript(`window.showPortals(${JSON.stringify(project)}, ${JSON.stringify(provider)}, ${JSON.stringify(frames)})`);
  };
  const readyGuest = (root: string, provider: string) => until(() => {
    const guest = guests.get(root + provider);
    return guest?.getURL().startsWith(origin) && !guest.isLoading() ? guest : undefined;
  }, `${root} / ${provider}`);
  try {
    await host.loadURL(origin);
    await render(rootA, "google-image");
    const original = await readyGuest(rootA, "google-image");
    frames.push({ projectRoot: rootB, providerId: "codex-image" }, { projectRoot: rootB, providerId: "google-image" });
    await render(rootB, "codex-image");
    const codex = await readyGuest(rootB, "codex-image");
    const google = await readyGuest(rootB, "google-image");
    assert.notEqual(original.id, google.id);
    assert.equal(bindMediaPortalGuest(host.webContents, { guestId: original.id, projectRoot: rootB, providerId: "codex-image" }, registeredRoot), false);

    launch(original, "original", "report.png");
    const report = await until(() => notices.find(n => n.fileName === "report.png"), "background download");
    assert.equal(report.filePath, join(rootA, "assets/images/report.png"));
    assert.equal(report.providerId, "google-image");
    assert.equal(report.projectRoot, rootA);

    const assetsB = join(rootB, "assets", "images");
    await mkdir(assetsB, { recursive: true });
    await writeFile(join(assetsB, "shared.png"), "existing file");
    launch(codex, "one", "shared.png", true);
    launch(google, "two", "shared.png", true);
    await until(() => items.has("one") && items.has("two") ? true : undefined, "both filenames");
    assert.notEqual(items.get("one")!.getSavePath(), items.get("two")!.getSavePath());
    held.get("two")!.end("two");
    held.get("one")!.end("one");
    await until(() => notices.length === 3 ? true : undefined, "both completions");
    const concurrent = notices.slice(1);
    assert.deepEqual(concurrent.map(n => n.fileName).sort(), ["shared-1.png", "shared-2.png"]);
    assert.equal(await readFile(join(assetsB, "shared.png"), "utf8"), "existing file");
    for (const notice of concurrent) {
      assert.equal(notice.projectRoot, rootB);
      assert.equal(await readFile(notice.filePath, "utf8"), notice.providerId === "codex-image" ? "art-one" : "art-two");
    }

    launch(google, "cancel", "retry.png", true);
    const cancelled = await until(() => items.get("cancel"), "cancellable download");
    const cancelledPath = cancelled.getSavePath();
    const cancellation = once(cancelled, "done");
    cancelled.cancel();
    const [, finalState] = await cancellation;
    assert.equal(finalState, "cancelled");
    held.get("cancel")!.end("cancel");
    // Chromium can emit done before removing its partial file on disk.
    await until(() => existsSync(cancelledPath) ? undefined : true, "cancelled file cleanup");
    launch(google, "retry", "retry.png");
    const retry = await until(() => notices.find(n => n.fileName === "retry.png"), "released cancelled name");
    assert.equal(retry.filePath, cancelledPath);
    assert.equal(await readFile(retry.filePath, "utf8"), "art-retry");

    const popupReady = once(original, "did-create-window", { signal: AbortSignal.timeout(3000) });
    await original.executeJavaScript('void window.open("about:blank", "fixture-auth", "width=260,height=200")', true);
    const [popup] = await popupReady as [BrowserWindow, unknown];
    popup.hide();
    launch(popup.webContents, "popup", "popup.png");
    const popupNotice = await until(() => notices.find(n => n.fileName === "popup.png"), "popup download");
    assert.equal(popupNotice.projectRoot, rootA);
    assert.equal(popupNotice.providerId, "google-image");

    const unknown = new BrowserWindow({ show: false, webPreferences: { partition: MEDIA_PORTAL_PARTITION } });
    await unknown.loadURL(origin + "/unknown");
    launch(unknown.webContents, "unknown", "unknown.png", true);
    const unknownItem = await until(() => items.get("unknown"), "unbound source");
    const unknownDone = once(unknownItem, "done");
    held.get("unknown")!.end("unknown");
    await unknownDone;
    assert.equal(await readFile(join(process.cwd(), "user-chosen.png"), "utf8"), "art-unknown");
    assert.equal(notices.length, 5);
  } finally {
    server.closeAllConnections();
    server.close();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  }
}

checkDownloads().then(() => { console.log("VELOOM_MEDIA_VERIFIED"); app.exit(0); }, (error) => { console.error(error); app.exit(1); });
