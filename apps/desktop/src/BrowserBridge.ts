import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DownloadItem, WebContents } from "electron";
import type {
  BrowserBridgeActionResult,
  BrowserBridgeControlState,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
} from "@veloom/shared/BrowserBridgeTypes.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  assertSafeBrowserNavigationUrl,
  buildCompactAxSnapshot,
  buildInboxDownloadTarget,
  type RawCdpAxNode,
} from "./BrowserBridgePolicy.js";

interface ManagedGuestRecord {
  webContents: WebContents;
  partition: string;
  attached: boolean;
  dispatchingCdpInput: boolean;
  refMap: Map<string, BrowserSnapshotElement>;
  consoleErrors: string[];
  recentDownloads: string[];
}

interface PendingOpenRequest {
  url: string;
  resolve: (guestId: number) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingHumanHandoff {
  sessionId: string;
  resolve: (decision: "resumed" | "cancelled") => void;
}

export interface BrowserBridgeHost {
  openBrowserTab: (url: string) => void;
  emitState: (state: BrowserBridgeControlState) => void;
  onDownloadSaved?: (absPath: string, relativePath: string) => void;
}

const IDLE_STATE: BrowserBridgeControlState = {
  phase: "idle",
  sessionId: null,
  tabWebContentsId: null,
  url: "",
  title: "",
  activeAction: null,
  reason: null,
  lastDownloadRelativePath: null,
  updatedAt: 0,
};

const EXTRACT_PAGE_SCRIPT = `(() => {
  const mode = __MODE__;
  if (mode === "tables") {
    const tables = Array.from(document.querySelectorAll("table")).slice(0, 12);
    const results = tables.map((tbl, idx) => {
      const rows = Array.from(tbl.querySelectorAll("tr")).slice(0, 80).map((tr) =>
        Array.from(tr.querySelectorAll("th,td")).slice(0, 24).map((cell) =>
          (cell.innerText || cell.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120)
        )
      ).filter((r) => r.some(Boolean));
      return { index: idx + 1, rowCount: rows.length, rows };
    });
    return { title: document.title || "", url: location.href, tables: results };
  }
  const source =
    document.querySelector("main") ||
    document.querySelector("article") ||
    document.querySelector('[role="main"]') ||
    document.body;
  const clone = source ? source.cloneNode(true) : null;
  if (clone && clone.querySelectorAll) {
    clone.querySelectorAll("script,style,noscript,svg,iframe").forEach((el) => el.remove());
  }
  const text = clone
    ? (clone.innerText || clone.textContent || "")
        .replace(/\\r/g, "")
        .replace(/[ \\t]+/g, " ")
        .replace(/\\n{3,}/g, "\\n\\n")
        .trim()
        .slice(0, 16000)
    : "";
  return {
    title: document.title || "",
    url: location.href,
    scrollY: Math.round(window.scrollY || 0),
    scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
    viewportHeight: Math.round(window.innerHeight || 0),
    text,
  };
})()`;

export class BrowserBridge {
  private readonly host: BrowserBridgeHost;
  private readonly guests = new Map<number, ManagedGuestRecord>();
  private readonly sessionTabs = new Map<string, number>();
  private readonly sessionProjectRoots = new Map<string, string>();
  private readonly pendingOpens: PendingOpenRequest[] = [];
  private state: BrowserBridgeControlState = { ...IDLE_STATE };
  private pendingHuman: PendingHumanHandoff | null = null;
  private pauseResumeWaiters: Array<(decision: "resumed" | "cancelled") => void> = [];

  constructor(host: BrowserBridgeHost) {
    this.host = host;
  }

  getState(): BrowserBridgeControlState {
    return { ...this.state };
  }

  private updateState(patch: Partial<BrowserBridgeControlState>): void {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: Date.now(),
    };
    this.host.emitState(this.getState());
  }

  /**
   * Registers a right-pane `<webview>` guest strictly limited to `persist:veloom-browser`.
   * Rejects any non-browser partition, main window, or `veloom-app://` sandbox.
   */
  registerGuest(guest: WebContents, partition: string): boolean {
    if (partition !== ALLOWED_BROWSER_BRIDGE_PARTITION) return false;
    if (guest.isDestroyed()) return false;
    const id = guest.id;
    if (this.guests.has(id)) return true;

    const record: ManagedGuestRecord = {
      webContents: guest,
      partition,
      attached: false,
      dispatchingCdpInput: false,
      refMap: new Map(),
      consoleErrors: [],
      recentDownloads: [],
    };
    this.guests.set(id, record);

    guest.on("console-message", (_event, level, message) => {
      if (level >= 2 && typeof message === "string" && message.trim()) {
        record.consoleErrors.push(message.trim().slice(0, 300));
        if (record.consoleErrors.length > 40) record.consoleErrors.shift();
      }
    });

    // User direct interaction inside an AI-controlled tab immediately triggers pause/takeover
    guest.on("before-input-event", (_event, input) => {
      if (record.dispatchingCdpInput) return;
      if (
        this.state.phase === "controlling" &&
        this.state.tabWebContentsId === id &&
        (input.type === "keyDown" || input.type === "rawKeyDown")
      ) {
        this.pauseByUser("你在页面内进行了手动操作，已暂停 AI 操控");
      }
    });

    guest.once("destroyed", () => {
      this.guests.delete(id);
      for (const [sid, tid] of this.sessionTabs.entries()) {
        if (tid === id) this.sessionTabs.delete(sid);
      }
      if (this.state.tabWebContentsId === id) {
        this.resetToIdle();
      }
    });

    // Resolve any pending AI open-tab request waiting for this new guest
    const pending = this.pendingOpens.shift();
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(id);
    }
    return true;
  }

  /**
   * Routes downloads triggered by an AI-managed browser tab straight into the active
   * project's `待整理文件/` directory and records the saved path for the AI tool response.
   */
  async handleManagedDownload(
    guestWebContentsId: number,
    item: DownloadItem
  ): Promise<{ managed: boolean; savePath?: string; relativePath?: string }> {
    const guestRec = this.guests.get(guestWebContentsId);
    if (!guestRec) return { managed: false };

    let ownerSessionId: string | null = null;
    for (const [sid, tid] of this.sessionTabs.entries()) {
      if (tid === guestWebContentsId) {
        ownerSessionId = sid;
        break;
      }
    }
    if (!ownerSessionId) return { managed: false };
    const projectRoot = this.sessionProjectRoots.get(ownerSessionId);
    if (!projectRoot) return { managed: false };

    const inboxDir = join(projectRoot, SPACE_INBOX_DIR_NAME);
    await mkdir(inboxDir, { recursive: true });
    const existing = new Set((await readdir(inboxDir).catch(() => [])).map((name) => name.toLowerCase()));
    const target = buildInboxDownloadTarget(projectRoot, item.getFilename(), existing);
    item.setSavePath(target.absPath);
    item.once("done", (_event, state) => {
      if (state === "completed") {
        guestRec.recentDownloads.push(target.relativePath);
        if (guestRec.recentDownloads.length > 20) guestRec.recentDownloads.shift();
        this.updateState({ lastDownloadRelativePath: target.relativePath });
        this.host.onDownloadSaved?.(target.absPath, target.relativePath);
      }
    });
    return { managed: true, savePath: target.absPath, relativePath: target.relativePath };
  }

  pauseByUser(reason = "你已暂停 AI 操控，可直接在页面操作"): BrowserBridgeControlState {
    if (this.state.phase === "idle") return this.getState();
    this.updateState({ phase: "paused_by_user", reason, activeAction: null });
    return this.getState();
  }

  resumeByUser(): BrowserBridgeControlState {
    const human = this.pendingHuman;
    this.pendingHuman = null;
    if (human) {
      human.resolve("resumed");
    }
    const waiters = this.pauseResumeWaiters.splice(0);
    for (const w of waiters) w("resumed");
    if (this.state.phase === "paused_by_user" || this.state.phase === "awaiting_human") {
      this.updateState({ phase: "controlling", reason: null });
    }
    return this.getState();
  }

  cancelControl(): BrowserBridgeControlState {
    const human = this.pendingHuman;
    this.pendingHuman = null;
    if (human) {
      human.resolve("cancelled");
    }
    const waiters = this.pauseResumeWaiters.splice(0);
    for (const w of waiters) w("cancelled");
    this.resetToIdle();
    return this.getState();
  }

  endSessionControl(sessionId: string): void {
    if (this.state.sessionId === sessionId) {
      this.resetToIdle();
    }
  }

  private resetToIdle(): void {
    this.state = { ...IDLE_STATE, updatedAt: Date.now() };
    this.host.emitState(this.getState());
  }

  private async waitIfPaused(signal?: AbortSignal): Promise<boolean> {
    if (this.state.phase !== "paused_by_user") return true;
    return await new Promise<boolean>((resolve) => {
      const onDecision = (d: "resumed" | "cancelled") => {
        signal?.removeEventListener("abort", onAbort);
        resolve(d === "resumed");
      };
      const onAbort = () => {
        const idx = this.pauseResumeWaiters.indexOf(onDecision);
        if (idx >= 0) this.pauseResumeWaiters.splice(idx, 1);
        resolve(false);
      };
      this.pauseResumeWaiters.push(onDecision);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private resolveActiveGuest(sessionId: string): ManagedGuestRecord | null {
    const boundId = this.sessionTabs.get(sessionId);
    if (boundId !== undefined) {
      const bound = this.guests.get(boundId);
      if (bound && !bound.webContents.isDestroyed()) return bound;
      this.sessionTabs.delete(sessionId);
    }
    // Fall back to most recently registered alive right-pane browser guest if user already opened one
    const alive = [...this.guests.values()].filter((g) => !g.webContents.isDestroyed());
    return alive[alive.length - 1] ?? null;
  }

  private async ensureDebugger(rec: ManagedGuestRecord): Promise<void> {
    if (rec.webContents.isDestroyed()) {
      throw new Error("目标浏览器标签页已关闭。");
    }
    if (!rec.webContents.debugger.isAttached()) {
      rec.webContents.debugger.attach("1.3");
      rec.attached = true;
      rec.webContents.debugger.once("detach", () => {
        rec.attached = false;
      });
    }
  }

  private async waitForLoadSettle(wc: WebContents, timeoutMs = 15_000): Promise<void> {
    if (!wc.isLoadingMainFrame()) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wc.off("did-stop-loading", done);
        wc.off("did-fail-load", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      wc.once("did-stop-loading", done);
      wc.once("did-fail-load", done);
    });
  }

  async navigate(
    sessionId: string,
    projectRoot: string,
    rawUrl: string,
    opts?: { newTab?: boolean; signal?: AbortSignal }
  ): Promise<BrowserBridgeActionResult> {
    const safeUrl = assertSafeBrowserNavigationUrl(rawUrl);
    this.sessionProjectRoots.set(sessionId, projectRoot);
    if (!(await this.waitIfPaused(opts?.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }

    const existingId = this.sessionTabs.get(sessionId);
    const existing = existingId !== undefined ? this.guests.get(existingId) : undefined;
    const shouldOpenNew = Boolean(opts?.newTab) || !existing || existing.webContents.isDestroyed();

    let rec: ManagedGuestRecord;
    if (shouldOpenNew) {
      const openedId = await new Promise<number>((resolve, reject) => {
        const entry: PendingOpenRequest = {
          url: safeUrl,
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = this.pendingOpens.indexOf(entry);
            if (idx >= 0) this.pendingOpens.splice(idx, 1);
            reject(new Error("等待右栏新浏览器标签页就绪超时，请确认主窗口处于打开状态。"));
          }, 12_000),
        };
        this.pendingOpens.push(entry);
        this.host.openBrowserTab(safeUrl);
      });
      const found = this.guests.get(openedId);
      if (!found) return { ok: false, error: "新建浏览器标签页未注册成功。" };
      rec = found;
      this.sessionTabs.set(sessionId, openedId);
    } else {
      rec = existing!;
      this.updateState({
        phase: "controlling",
        sessionId,
        tabWebContentsId: rec.webContents.id,
        url: safeUrl,
        activeAction: "正在打开页面",
        reason: null,
      });
      await rec.webContents.loadURL(safeUrl);
    }

    this.updateState({
      phase: "controlling",
      sessionId,
      tabWebContentsId: rec.webContents.id,
      url: safeUrl,
      activeAction: "等待页面加载",
      reason: null,
    });
    await this.waitForLoadSettle(rec.webContents, 15_000);
    const url = rec.webContents.getURL();
    const title = rec.webContents.getTitle();
    this.updateState({ url, title, activeAction: null });
    return {
      ok: true,
      tabId: rec.webContents.id,
      url,
      title,
      recentDownloads: [...rec.recentDownloads],
    };
  }

  async snapshot(
    sessionId: string,
    projectRoot: string,
    opts?: { maxElements?: number; signal?: AbortSignal }
  ): Promise<BrowserSnapshotResult> {
    this.sessionProjectRoots.set(sessionId, projectRoot);
    if (!(await this.waitIfPaused(opts?.signal))) {
      return { ok: false, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) {
      return {
        ok: false,
        error: "当前没有已打开的右栏浏览器标签页，请先调用 veloom_browser_navigate 打开网址。",
      };
    }
    this.sessionTabs.set(sessionId, rec.webContents.id);
    this.updateState({
      phase: "controlling",
      sessionId,
      tabWebContentsId: rec.webContents.id,
      url: rec.webContents.getURL(),
      title: rec.webContents.getTitle(),
      activeAction: "读取页面交互结构",
    });

    await this.ensureDebugger(rec);
    await rec.webContents.debugger.sendCommand("Accessibility.enable").catch(() => {});
    const axRes = (await rec.webContents.debugger.sendCommand("Accessibility.getFullAXTree")) as {
      nodes?: RawCdpAxNode[];
    };
    const { elements, summaryText } = buildCompactAxSnapshot(axRes.nodes ?? [], opts?.maxElements ?? 120);

    // Enrich textbox elements with actual inputType where possible via DOM.describeNode
    rec.refMap.clear();
    for (const el of elements) {
      if (el.role === "textbox" || el.role === "searchbox" || el.role === "button") {
        try {
          const desc = (await rec.webContents.debugger.sendCommand("DOM.describeNode", {
            backendNodeId: el.backendDOMNodeId,
          })) as { node?: { attributes?: string[] } };
          const attrs = desc?.node?.attributes ?? [];
          for (let i = 0; i + 1 < attrs.length; i += 2) {
            if (attrs[i]?.toLowerCase() === "type" && attrs[i + 1]) {
              el.inputType = attrs[i + 1]!.toLowerCase();
              break;
            }
          }
        } catch {
          // ignore per-node describe failure
        }
      }
      rec.refMap.set(el.ref, el);
    }

    const metrics = (await rec.webContents
      .executeJavaScript(
        `({scrollY:Math.round(window.scrollY||0),scrollHeight:Math.round(document.documentElement?.scrollHeight||0),viewportHeight:Math.round(window.innerHeight||0)})`
      )
      .catch(() => ({ scrollY: 0, scrollHeight: 0, viewportHeight: 0 }))) as {
      scrollY: number;
      scrollHeight: number;
      viewportHeight: number;
    };

    const url = rec.webContents.getURL();
    const title = rec.webContents.getTitle();
    this.updateState({ url, title, activeAction: null });
    return {
      ok: true,
      tabId: rec.webContents.id,
      url,
      title,
      scrollY: metrics.scrollY,
      scrollHeight: metrics.scrollHeight,
      viewportHeight: metrics.viewportHeight,
      elements,
      summaryText,
      recentDownloads: [...rec.recentDownloads],
    };
  }

  getCachedElement(
    sessionId: string,
    ref: string
  ): {
    url: string;
    element: BrowserSnapshotElement;
  } | null {
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return null;
    const el = rec.refMap.get(ref.trim());
    if (!el) return null;
    return { url: rec.webContents.getURL(), element: el };
  }

  async act(
    sessionId: string,
    projectRoot: string,
    params: {
      action: "click" | "fill" | "select";
      ref: string;
      value?: string;
      signal?: AbortSignal;
    }
  ): Promise<BrowserBridgeActionResult> {
    this.sessionProjectRoots.set(sessionId, projectRoot);
    if (!(await this.waitIfPaused(params.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    const el = rec.refMap.get(params.ref.trim());
    if (!el) {
      return {
        ok: false,
        error: `未找到元素引用 ${params.ref}，请先调用 veloom_browser_snapshot 刷新页面编号。`,
      };
    }

    this.updateState({
      phase: "controlling",
      sessionId,
      tabWebContentsId: rec.webContents.id,
      activeAction:
        params.action === "click"
          ? `点击 ${el.name || el.ref}`
          : params.action === "fill"
            ? `输入 ${el.name || el.ref}`
            : `选择 ${el.name || el.ref}`,
    });

    await this.ensureDebugger(rec);
    const dbg = rec.webContents.debugger;
    await dbg.sendCommand("DOM.enable").catch(() => {});
    await dbg
      .sendCommand("DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backendDOMNodeId })
      .catch(() => {});

    rec.dispatchingCdpInput = true;
    try {
      if (params.action === "click") {
        const box = (await dbg.sendCommand("DOM.getBoxModel", {
          backendNodeId: el.backendDOMNodeId,
        })) as { model?: { content?: number[] } };
        const quad = box?.model?.content;
        if (!quad || quad.length < 8) {
          throw new Error(`元素 ${params.ref} 当前不可见或无几何坐标，请重新快照。`);
        }
        const x = Math.round((quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4);
        const y = Math.round((quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4);
        await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left" });
        await dbg.sendCommand("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        await dbg.sendCommand("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        await new Promise((r) => setTimeout(r, 350));
      } else if (params.action === "fill") {
        const text = params.value ?? "";
        await dbg.sendCommand("DOM.focus", { backendNodeId: el.backendDOMNodeId });
        const resolved = (await dbg.sendCommand("DOM.resolveNode", {
          backendNodeId: el.backendDOMNodeId,
        })) as { object?: { objectId?: string } };
        if (resolved?.object?.objectId) {
          await dbg.sendCommand("Runtime.callFunctionOn", {
            objectId: resolved.object.objectId,
            functionDeclaration: `function() {
              if (this && typeof this.select === "function") this.select();
              else if (this && "value" in this) this.value = "";
            }`,
          });
        }
        await dbg.sendCommand("Input.insertText", { text });
      } else if (params.action === "select") {
        const val = params.value ?? "";
        const resolved = (await dbg.sendCommand("DOM.resolveNode", {
          backendNodeId: el.backendDOMNodeId,
        })) as { object?: { objectId?: string } };
        if (!resolved?.object?.objectId) {
          throw new Error(`无法定位下拉控件 ${params.ref}。`);
        }
        await dbg.sendCommand("Runtime.callFunctionOn", {
          objectId: resolved.object.objectId,
          arguments: [{ value: val }],
          functionDeclaration: `function(targetVal) {
            if (this && this.tagName === "SELECT") {
              const opt = Array.from(this.options).find(o => o.value === targetVal || o.text.trim() === targetVal);
              if (opt) {
                this.value = opt.value;
                this.dispatchEvent(new Event("input", { bubbles: true }));
                this.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }
          }`,
        });
      }
    } finally {
      rec.dispatchingCdpInput = false;
      this.updateState({
        url: rec.webContents.getURL(),
        title: rec.webContents.getTitle(),
        activeAction: null,
      });
    }

    return {
      ok: true,
      tabId: rec.webContents.id,
      url: rec.webContents.getURL(),
      title: rec.webContents.getTitle(),
      recentDownloads: [...rec.recentDownloads],
    };
  }

  async scrollOrWait(
    sessionId: string,
    projectRoot: string,
    params: {
      direction?: "down" | "up";
      amount?: number;
      waitForText?: string;
      waitMs?: number;
      signal?: AbortSignal;
    }
  ): Promise<BrowserBridgeActionResult> {
    this.sessionProjectRoots.set(sessionId, projectRoot);
    if (!(await this.waitIfPaused(params.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };

    if (params.direction) {
      const delta = Math.max(120, Math.min(2400, Math.round(params.amount ?? 600)));
      const signed = params.direction === "up" ? -delta : delta;
      await rec.webContents.executeJavaScript(`window.scrollBy(0, ${signed})`).catch(() => {});
    }

    if (params.waitForText?.trim()) {
      const needle = params.waitForText.trim();
      const deadline = Date.now() + Math.min(15_000, Math.max(1000, params.waitMs ?? 8000));
      while (Date.now() < deadline) {
        if (params.signal?.aborted) return { ok: false, error: "等待已中止。" };
        const found = await rec.webContents
          .executeJavaScript(`(document.body?.innerText || "").includes(${JSON.stringify(needle)})`)
          .catch(() => false);
        if (found) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    } else if (params.waitMs && params.waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(10_000, params.waitMs!)));
    }

    return {
      ok: true,
      tabId: rec.webContents.id,
      url: rec.webContents.getURL(),
      title: rec.webContents.getTitle(),
      recentDownloads: [...rec.recentDownloads],
    };
  }

  async extract(
    sessionId: string,
    mode: "text" | "tables" | "console"
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    if (mode === "console") {
      return {
        ok: true,
        data: {
          url: rec.webContents.getURL(),
          title: rec.webContents.getTitle(),
          errors: [...rec.consoleErrors],
          recentDownloads: [...rec.recentDownloads],
        },
      };
    }
    const script = EXTRACT_PAGE_SCRIPT.replace("__MODE__", JSON.stringify(mode));
    const data = await rec.webContents.executeJavaScript(script);
    return {
      ok: true,
      data: {
        ...(typeof data === "object" && data ? data : { value: data }),
        recentDownloads: [...rec.recentDownloads],
      },
    };
  }

  async screenshot(
    sessionId: string
  ): Promise<{ ok: boolean; dataBase64?: string; url?: string; title?: string; error?: string }> {
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    const image = await rec.webContents.capturePage();
    const png = image.toPNG();
    return {
      ok: true,
      dataBase64: png.toString("base64"),
      url: rec.webContents.getURL(),
      title: rec.webContents.getTitle(),
    };
  }

  async requestHuman(
    sessionId: string,
    reason: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; resumed: boolean; url?: string; title?: string; error?: string }> {
    const rec = this.resolveActiveGuest(sessionId);
    const url = rec?.webContents.getURL() ?? "";
    const title = rec?.webContents.getTitle() ?? "";
    this.updateState({
      phase: "awaiting_human",
      sessionId,
      tabWebContentsId: rec?.webContents.id ?? null,
      url,
      title,
      activeAction: null,
      reason: reason.trim() || "请在右栏浏览器完成登录或校验后点击继续",
    });

    const decision = await new Promise<"resumed" | "cancelled">((resolve) => {
      const onAbort = () => {
        if (this.pendingHuman?.resolve === finish) this.pendingHuman = null;
        resolve("cancelled");
      };
      const finish = (d: "resumed" | "cancelled") => {
        signal?.removeEventListener("abort", onAbort);
        resolve(d);
      };
      this.pendingHuman = { sessionId, resolve: finish };
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    const latestRec = this.resolveActiveGuest(sessionId);
    return {
      ok: decision === "resumed",
      resumed: decision === "resumed",
      url: latestRec?.webContents.getURL() ?? url,
      title: latestRec?.webContents.getTitle() ?? title,
      ...(decision !== "resumed" ? { error: "用户取消了人工接管续跑。" } : {}),
    };
  }

  dispose(): void {
    this.cancelControl();
    for (const p of this.pendingOpens.splice(0)) {
      clearTimeout(p.timer);
      p.reject(new Error("应用正在退出"));
    }
    for (const rec of this.guests.values()) {
      if (!rec.webContents.isDestroyed() && rec.webContents.debugger.isAttached()) {
        try {
          rec.webContents.debugger.detach();
        } catch {
          // ignore
        }
      }
    }
    this.guests.clear();
  }
}
