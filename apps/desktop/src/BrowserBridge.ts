import { resolve } from "node:path";
import type { DownloadItem, WebContents } from "electron";
import type {
  BrowserBridgeActionResult,
  BrowserBridgeControlState,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
} from "@veloom/shared/BrowserBridgeTypes.js";
import {
  type ActLiveVerificationExpectation,
  captureAxSnapshotOnGuest,
  dispatchGuestDomAction,
  extractGuestContent,
  inspectLiveDomElement,
  type ManagedGuestRecord,
  safeWcMeta,
  verifyLiveElementBeforeAct,
} from "./BrowserBridgeDomOps.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  assertSafeBrowserNavigationUrl,
  classifyBrowserHostScope,
} from "./BrowserBridgePolicy.js";
import {
  type PendingHumanHandoff,
  type PendingOpenRequest,
  rejectPendingOpensForSession,
  resolveMatchingPendingOpen,
  sleepAbortable,
  waitForGuestLoadSettle,
  waitForPendingTabOpen,
} from "./BrowserBridgeWaiters.js";
import { routeManagedBrowserDownload } from "./BrowserDownloadGuard.js";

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

const USER_TAKEOVER_INPUT_TYPES = new Set([
  "mouseDown",
  "pointerDown",
  "touchStart",
  "keyDown",
  "rawKeyDown",
  "mouseWheel",
]);

const MANAGED_DOWNLOAD_GRACE_MS = 60_000;

export class BrowserBridge {
  private readonly host: BrowserBridgeHost;
  private readonly guests = new Map<number, ManagedGuestRecord>();
  private readonly sessionTabs = new Map<string, number>();
  private readonly tabOwners = new Map<number, string>();
  private readonly tabControlGraceUntil = new Map<number, { sessionId: string; until: number }>();
  private readonly sessionProjectRoots = new Map<string, string>();
  private readonly approvedPrivateHostsBySession = new Map<string, Set<string>>();
  private readonly reservedDownloadPaths = new Set<string>();
  private readonly cancelledSessions = new Set<string>();
  private readonly pendingOpens: PendingOpenRequest[] = [];
  private state: BrowserBridgeControlState = { ...IDLE_STATE };
  private pendingHuman: PendingHumanHandoff | null = null;
  private pauseResumeWaiters: Array<(decision: "resumed" | "cancelled") => void> = [];
  private readonly settleWakeups = new Set<() => void>();

  constructor(host: BrowserBridgeHost) {
    this.host = host;
  }

  private clearGraceForSession(sessionId: string): void {
    for (const [tabId, entry] of this.tabControlGraceUntil.entries()) {
      if (entry.sessionId === sessionId) this.tabControlGraceUntil.delete(tabId);
    }
  }

  private hasActiveDownloadGrace(tabId: number, sessionId: string, now = Date.now()): boolean {
    const entry = this.tabControlGraceUntil.get(tabId);
    if (!entry) return false;
    if (entry.until < now) {
      this.tabControlGraceUntil.delete(tabId);
      return false;
    }
    return entry.sessionId === sessionId && !this.cancelledSessions.has(sessionId);
  }

  getState(): BrowserBridgeControlState {
    return { ...this.state };
  }

  approvePrivateHost(sessionId: string, host: string): void {
    const clean = host
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    if (!clean) return;
    let set = this.approvedPrivateHostsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.approvedPrivateHostsBySession.set(sessionId, set);
    }
    set.add(clean);
  }

  isPrivateHostApproved(sessionId: string, host: string): boolean {
    const clean = host
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    return Boolean(clean && this.approvedPrivateHostsBySession.get(sessionId)?.has(clean));
  }

  isGuestDispatchingCdpInput(guestId: number): boolean {
    return Boolean(this.guests.get(guestId)?.dispatchingCdpInput);
  }

  checkGuestNavigationAllowed(guestId: number, rawUrl: string): { allowed: boolean; reason?: string } {
    if (!rawUrl || rawUrl === "about:blank") return { allowed: true };
    const scope = classifyBrowserHostScope(rawUrl);
    if (scope.scope === "blocked_metadata") {
      return { allowed: false, reason: "安全拦截：禁止访问链路本地、未指定或云元数据地址。" };
    }
    const ownerSessionId =
      this.state.phase !== "idle" && this.state.tabWebContentsId === guestId
        ? this.state.sessionId
        : (this.tabOwners.get(guestId) ?? null);
    if (
      ownerSessionId &&
      (scope.scope === "loopback" || scope.scope === "private_network") &&
      !this.isPrivateHostApproved(ownerSessionId, scope.host)
    ) {
      return {
        allowed: false,
        reason: `安全拦截：AI 操控标签页试图跳转到未经授权的本机/内网地址（${scope.host}），已阻止。`,
      };
    }
    return { allowed: true };
  }

  private assertSessionUrlAllowed(sessionId: string, rawUrl: string): string | null {
    if (!rawUrl || rawUrl === "about:blank") return null;
    const scope = classifyBrowserHostScope(rawUrl);
    if (scope.scope === "blocked_metadata") {
      return `安全拦截：禁止访问链路本地、未指定或云元数据地址（${scope.host || rawUrl}）。`;
    }
    if (
      (scope.scope === "loopback" || scope.scope === "private_network") &&
      !this.isPrivateHostApproved(sessionId, scope.host)
    ) {
      return `安全拦截：当前页面位于未经确认的本机/内网地址（${scope.host}），请先通过导航工具逐主机确认授权。`;
    }
    return null;
  }

  private updateState(patch: Partial<BrowserBridgeControlState>): void {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: Date.now(),
    };
    this.host.emitState(this.getState());
  }

  private bindSessionTab(sessionId: string, tabId: number): void {
    const prevOwner = this.tabOwners.get(tabId);
    if (prevOwner && prevOwner !== sessionId && this.sessionTabs.get(prevOwner) === tabId) {
      this.sessionTabs.delete(prevOwner);
    }
    const prevTab = this.sessionTabs.get(sessionId);
    if (prevTab !== undefined && prevTab !== tabId && this.tabOwners.get(prevTab) === sessionId) {
      this.tabOwners.delete(prevTab);
    }
    this.sessionTabs.set(sessionId, tabId);
    this.tabOwners.set(tabId, sessionId);
  }

  private assertSessionOwnership(sessionId: string): string | null {
    if (this.cancelledSessions.has(sessionId)) {
      return "用户已停止本轮浏览器操控，请等下一轮再试或由用户手动操作。";
    }
    if (this.state.phase !== "idle" && this.state.sessionId && this.state.sessionId !== sessionId) {
      return "另一会话正在操控右栏浏览器，请稍候其完成后再试。";
    }
    return null;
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
      snapshotUrl: "",
      consoleErrors: [],
      recentDownloads: [],
    };
    this.guests.set(id, record);

    guest.on("console-message", (...args: unknown[]) => {
      let isWarnOrErr = false;
      let msg = "";
      const first = args[0] as { level?: string | number; message?: string } | undefined;
      if (first && typeof first === "object" && typeof first.message === "string") {
        msg = first.message;
        isWarnOrErr =
          first.level === "warning" ||
          first.level === "error" ||
          (typeof first.level === "number" && first.level >= 2);
      } else if (typeof args[1] === "number" && typeof args[2] === "string") {
        isWarnOrErr = args[1] >= 2;
        msg = args[2];
      }
      if (isWarnOrErr && msg.trim()) {
        record.consoleErrors.push(msg.trim().slice(0, 300));
        if (record.consoleErrors.length > 40) record.consoleErrors.shift();
      }
    });

    guest.on("did-navigate", () => {
      record.refMap.clear();
      record.snapshotUrl = "";
    });
    const guardGuestNavigation = (event: { preventDefault: () => void }, targetUrl: string) => {
      const check = this.checkGuestNavigationAllowed(id, targetUrl);
      if (!check.allowed) {
        event.preventDefault();
      }
    };
    guest.on("will-navigate", guardGuestNavigation);
    guest.on("will-redirect", guardGuestNavigation);

    const onPhysicalInput = (inputType?: string) => {
      if (record.dispatchingCdpInput) return;
      if (
        this.state.phase === "controlling" &&
        this.state.tabWebContentsId === id &&
        inputType &&
        USER_TAKEOVER_INPUT_TYPES.has(inputType)
      ) {
        this.pauseByUser("你在页面内进行了手动操作，已暂停 AI 操控");
      }
    };
    guest.on("input-event", (_event, inputEvent) => {
      onPhysicalInput((inputEvent as { type?: string } | undefined)?.type);
    });
    guest.on("before-input-event", (_event, input) => {
      onPhysicalInput(input?.type);
    });

    guest.once("destroyed", () => {
      this.guests.delete(id);
      this.tabControlGraceUntil.delete(id);
      const owner = this.tabOwners.get(id);
      if (owner) {
        this.tabOwners.delete(id);
        if (this.sessionTabs.get(owner) === id) this.sessionTabs.delete(owner);
      }
      if (this.state.tabWebContentsId === id) {
        this.resetToIdle("cancelled");
      }
    });

    resolveMatchingPendingOpen(this.pendingOpens, id, safeWcMeta(guest).url);
    return true;
  }

  /**
   * SYNCHRONOUSLY routes downloads triggered by an actively AI-managed browser tab straight
   * into the owning project's `待整理文件/` directory (Electron requires `item.setSavePath()`
   * before the `will-download` listener returns).
   */
  handleManagedDownload(
    guestWebContentsId: number,
    item: DownloadItem
  ): { managed: boolean; blocked?: boolean; reason?: string; savePath?: string; relativePath?: string } {
    const guestRec = this.guests.get(guestWebContentsId);
    if (!guestRec) return { managed: false };

    const activeOwner =
      this.state.phase !== "idle" && this.state.tabWebContentsId === guestWebContentsId
        ? this.state.sessionId
        : null;
    const ownerSessionId = activeOwner ?? this.tabOwners.get(guestWebContentsId) ?? null;
    if (!ownerSessionId) return { managed: false };
    const inGrace = this.hasActiveDownloadGrace(guestWebContentsId, ownerSessionId);
    if (!activeOwner && this.state.sessionId !== ownerSessionId && !inGrace) {
      return { managed: false };
    }

    const projectRoot = this.sessionProjectRoots.get(ownerSessionId);
    if (!projectRoot) return { managed: false };

    return routeManagedBrowserDownload({
      projectRoot,
      item,
      reservedPaths: this.reservedDownloadPaths,
      onSaved: (absPath, relativePath) => {
        guestRec.recentDownloads.push(relativePath);
        if (guestRec.recentDownloads.length > 20) guestRec.recentDownloads.shift();
        this.updateState({ lastDownloadRelativePath: relativePath });
        this.host.onDownloadSaved?.(absPath, relativePath);
      },
    });
  }

  pauseByUser(reason = "你已暂停 AI 操控，可直接在页面操作"): BrowserBridgeControlState {
    if (this.state.phase === "idle") return this.getState();
    this.updateState({ phase: "paused_by_user", reason, activeAction: null });
    return this.getState();
  }

  resumeByUser(): BrowserBridgeControlState {
    if (this.state.sessionId) this.cancelledSessions.delete(this.state.sessionId);
    const human = this.pendingHuman;
    this.pendingHuman = null;
    if (human) human.resolve("resumed");
    const waiters = this.pauseResumeWaiters.splice(0);
    for (const w of waiters) w("resumed");
    if (this.state.phase === "paused_by_user" || this.state.phase === "awaiting_human") {
      this.updateState({ phase: "controlling", reason: null });
    }
    return this.getState();
  }

  getApprovedPrivateHostsForGuest(guestWebContentsId: number): ReadonlySet<string> | undefined {
    const ownerSessionId =
      (this.state.phase !== "idle" && this.state.tabWebContentsId === guestWebContentsId
        ? this.state.sessionId
        : null) ?? this.tabOwners.get(guestWebContentsId);
    if (!ownerSessionId) return undefined;
    return this.approvedPrivateHostsBySession.get(ownerSessionId);
  }

  private detachDebuggerForGuest(guestWebContentsId: number | null): void {
    if (guestWebContentsId === null) return;
    const rec = this.guests.get(guestWebContentsId);
    if (!rec || rec.webContents.isDestroyed()) return;
    try {
      if (rec.webContents.debugger.isAttached()) rec.webContents.debugger.detach();
    } catch {
      // ignore detach errors on closing guest
    }
  }

  cancelControl(): BrowserBridgeControlState {
    const activeSid = this.state.sessionId;
    const controlledTabId = this.state.tabWebContentsId;
    if (activeSid) {
      this.cancelledSessions.add(activeSid);
      this.clearGraceForSession(activeSid);
      rejectPendingOpensForSession(this.pendingOpens, activeSid, "用户已取消浏览器操控。");
    }
    this.detachDebuggerForGuest(controlledTabId);
    this.resetToIdle("cancelled");
    return this.getState();
  }

  endSessionControl(sessionId: string): void {
    const wasCancelled = this.cancelledSessions.has(sessionId);
    this.cancelledSessions.delete(sessionId);
    const managedTabId =
      this.state.sessionId === sessionId && this.state.tabWebContentsId !== null
        ? this.state.tabWebContentsId
        : (this.sessionTabs.get(sessionId) ?? null);
    if (!wasCancelled && managedTabId !== null && this.tabOwners.get(managedTabId) === sessionId) {
      this.tabControlGraceUntil.set(managedTabId, {
        sessionId,
        until: Date.now() + MANAGED_DOWNLOAD_GRACE_MS,
      });
    }
    if (this.state.sessionId === sessionId) {
      this.detachDebuggerForGuest(this.state.tabWebContentsId ?? managedTabId);
      this.resetToIdle("cancelled");
    }
  }

  clearSession(sessionId: string): void {
    this.clearGraceForSession(sessionId);
    this.cancelledSessions.delete(sessionId);
    if (this.state.sessionId === sessionId) {
      this.resetToIdle("cancelled");
    }
    this.sessionProjectRoots.delete(sessionId);
    this.approvedPrivateHostsBySession.delete(sessionId);
    const tabId = this.sessionTabs.get(sessionId);
    if (tabId !== undefined) {
      this.sessionTabs.delete(sessionId);
      this.tabControlGraceUntil.delete(tabId);
      if (this.tabOwners.get(tabId) === sessionId) this.tabOwners.delete(tabId);
    }
  }

  private resetToIdle(decision: "cancelled" = "cancelled"): void {
    const human = this.pendingHuman;
    this.pendingHuman = null;
    if (human) human.resolve(decision);
    for (const w of this.pauseResumeWaiters.splice(0)) w(decision);
    for (const wake of [...this.settleWakeups]) wake();
    this.state = { ...IDLE_STATE, updatedAt: Date.now() };
    this.host.emitState(this.getState());
  }

  private async checkPostAwait(
    sessionId: string,
    rec: ManagedGuestRecord,
    signal?: AbortSignal
  ): Promise<BrowserBridgeActionResult | null> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, paused: true, error: ownerErr };
    if (!(await this.waitIfPaused(sessionId, signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const recheckErr = this.assertSessionOwnership(sessionId);
    if (recheckErr) return { ok: false, paused: true, error: recheckErr };
    if (rec.webContents.isDestroyed()) return { ok: false, error: "浏览器标签页已关闭。" };
    return null;
  }

  private async waitIfPaused(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || this.cancelledSessions.has(sessionId)) return false;
    if (this.state.phase !== "paused_by_user" && this.state.phase !== "awaiting_human") return true;
    if (this.state.sessionId && this.state.sessionId !== sessionId) return false;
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
      if (this.tabOwners.get(boundId) === sessionId) this.tabOwners.delete(boundId);
    }
    const candidates = [...this.guests.values()].filter((g) => {
      if (g.webContents.isDestroyed()) return false;
      const owner = this.tabOwners.get(g.webContents.id);
      return !owner || owner === sessionId;
    });
    return candidates[candidates.length - 1] ?? null;
  }

  async navigate(
    sessionId: string,
    projectRoot: string,
    rawUrl: string,
    opts?: { newTab?: boolean; signal?: AbortSignal }
  ): Promise<BrowserBridgeActionResult> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, paused: true, error: ownerErr };

    const safeUrl = assertSafeBrowserNavigationUrl(rawUrl);
    const urlGuardErr = this.assertSessionUrlAllowed(sessionId, safeUrl);
    if (urlGuardErr) return { ok: false, error: urlGuardErr };
    this.sessionProjectRoots.set(sessionId, resolve(projectRoot));
    if (!(await this.waitIfPaused(sessionId, opts?.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const postEntryOwner = this.assertSessionOwnership(sessionId);
    if (postEntryOwner) return { ok: false, paused: true, error: postEntryOwner };

    const existingId = this.sessionTabs.get(sessionId);
    const existing = existingId !== undefined ? this.guests.get(existingId) : undefined;
    const shouldOpenNew = Boolean(opts?.newTab) || !existing || existing.webContents.isDestroyed();

    let rec: ManagedGuestRecord;
    try {
      if (shouldOpenNew) {
        this.updateState({
          phase: "controlling",
          sessionId,
          tabWebContentsId: null,
          url: safeUrl,
          activeAction: "正在打开页面",
          reason: null,
        });
        const openedId = await waitForPendingTabOpen({
          pendingOpens: this.pendingOpens,
          sessionId,
          url: safeUrl,
          openBrowserTab: (url) => this.host.openBrowserTab(url),
          signal: opts?.signal,
        });
        const found = this.guests.get(openedId);
        if (!found || found.webContents.isDestroyed()) {
          return { ok: false, error: "新建浏览器标签页未注册成功或已关闭。" };
        }
        rec = found;
        const postOpenErr = await this.checkPostAwait(sessionId, rec, opts?.signal);
        if (postOpenErr) return postOpenErr;
        this.bindSessionTab(sessionId, openedId);
      } else {
        rec = existing!;
        rec.refMap.clear();
        rec.snapshotUrl = "";
        this.updateState({
          phase: "controlling",
          sessionId,
          tabWebContentsId: rec.webContents.id,
          url: safeUrl,
          activeAction: "正在打开页面",
          reason: null,
        });
        try {
          await rec.webContents.loadURL(safeUrl);
        } catch (err) {
          const code = (err as { errno?: number })?.errno;
          if (code !== -3 && !String(err).includes("ERR_ABORTED")) throw err;
        }
        const postLoadErr = await this.checkPostAwait(sessionId, rec, opts?.signal);
        if (postLoadErr) return postLoadErr;
      }

      this.updateState({
        phase: "controlling",
        sessionId,
        tabWebContentsId: rec.webContents.id,
        url: safeUrl,
        activeAction: "等待页面加载",
        reason: null,
      });
      await waitForGuestLoadSettle(rec.webContents, this.settleWakeups, 15_000, opts?.signal);
      const postSettleErr = await this.checkPostAwait(sessionId, rec, opts?.signal);
      if (postSettleErr) return postSettleErr;

      const { url, title } = safeWcMeta(rec.webContents);
      const landedErr = this.assertSessionUrlAllowed(sessionId, url);
      if (landedErr) {
        if (this.state.sessionId === sessionId) this.updateState({ activeAction: null });
        return { ok: false, error: landedErr };
      }
      if (this.state.sessionId === sessionId) this.updateState({ url, title, activeAction: null });
      return {
        ok: true,
        tabId: rec.webContents.id,
        url,
        title,
        recentDownloads: [...rec.recentDownloads],
      };
    } catch (err) {
      if (this.state.sessionId === sessionId) {
        if (this.state.tabWebContentsId === null) this.resetToIdle("cancelled");
        else this.updateState({ activeAction: null });
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async snapshot(
    sessionId: string,
    projectRoot: string,
    opts?: { maxElements?: number; signal?: AbortSignal }
  ): Promise<BrowserSnapshotResult> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, error: ownerErr };

    this.sessionProjectRoots.set(sessionId, resolve(projectRoot));
    if (!(await this.waitIfPaused(sessionId, opts?.signal))) {
      return { ok: false, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) {
      return {
        ok: false,
        error: "当前没有已打开的右栏浏览器标签页，请先调用 veloom_browser_navigate 打开网址。",
      };
    }
    this.bindSessionTab(sessionId, rec.webContents.id);
    const metaStart = safeWcMeta(rec.webContents);
    const snapUrlErr = this.assertSessionUrlAllowed(sessionId, metaStart.url);
    if (snapUrlErr) return { ok: false, error: snapUrlErr };
    this.updateState({
      phase: "controlling",
      sessionId,
      tabWebContentsId: rec.webContents.id,
      url: metaStart.url,
      title: metaStart.title,
      activeAction: "读取页面交互结构",
    });

    try {
      const { elements, summaryText, metrics } = await captureAxSnapshotOnGuest(rec, opts);
      const { url, title } = safeWcMeta(rec.webContents);
      rec.snapshotUrl = url;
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
    } catch (err) {
      this.updateState({ activeAction: null });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getCachedElement(sessionId: string, ref: string): { url: string; element: BrowserSnapshotElement } | null {
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return null;
    const el = rec.refMap.get(ref.trim());
    if (!el) return null;
    return { url: safeWcMeta(rec.webContents).url, element: el };
  }

  async inspectElementForAct(sessionId: string, ref: string) {
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return null;
    const el = rec.refMap.get(ref.trim());
    if (!el) return null;
    return inspectLiveDomElement(rec, ref, el);
  }

  async act(
    sessionId: string,
    projectRoot: string,
    params: {
      action: "click" | "fill" | "select";
      ref: string;
      value?: string;
      signal?: AbortSignal;
      verification?: ActLiveVerificationExpectation;
    }
  ): Promise<BrowserBridgeActionResult> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, paused: true, error: ownerErr };

    this.sessionProjectRoots.set(sessionId, resolve(projectRoot));
    if (!(await this.waitIfPaused(sessionId, params.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    this.bindSessionTab(sessionId, rec.webContents.id);
    const el = rec.refMap.get(params.ref.trim());
    if (!el) {
      return {
        ok: false,
        error: `未找到元素引用 ${params.ref}，请先调用 veloom_browser_snapshot 刷新页面编号。`,
      };
    }

    const verified = await verifyLiveElementBeforeAct(rec, el, params);
    if (!verified.ok) return { ok: false, error: verified.error };
    const postVerifyErr = await this.checkPostAwait(sessionId, rec, params.signal);
    if (postVerifyErr) return postVerifyErr;
    const liveUrlErr = this.assertSessionUrlAllowed(sessionId, verified.url);
    if (liveUrlErr) return { ok: false, error: liveUrlErr };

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

    try {
      await dispatchGuestDomAction(rec, el, params);
      const { url, title } = safeWcMeta(rec.webContents);
      this.updateState({ url, title, activeAction: null });
      return {
        ok: true,
        tabId: rec.webContents.id,
        url,
        title,
        recentDownloads: [...rec.recentDownloads],
      };
    } catch (err) {
      rec.dispatchingCdpInput = false;
      const { url, title } = safeWcMeta(rec.webContents);
      this.updateState({ url, title, activeAction: null });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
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
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, paused: true, error: ownerErr };

    this.sessionProjectRoots.set(sessionId, resolve(projectRoot));
    if (!(await this.waitIfPaused(sessionId, params.signal))) {
      return { ok: false, paused: true, error: "浏览器操控已由用户取消或暂停。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    const scrollUrlErr = this.assertSessionUrlAllowed(sessionId, safeWcMeta(rec.webContents).url);
    if (scrollUrlErr) return { ok: false, error: scrollUrlErr };
    this.bindSessionTab(sessionId, rec.webContents.id);

    if (params.direction) {
      const delta = Math.max(120, Math.min(2400, Math.round(params.amount ?? 600)));
      const signed = params.direction === "up" ? -delta : delta;
      await rec.webContents.executeJavaScript(`window.scrollBy(0, ${signed})`).catch(() => {});
    }

    if (params.waitForText?.trim()) {
      const needle = params.waitForText.trim();
      const timeoutMs = Math.min(15_000, Math.max(1000, params.waitMs ?? 8000));
      let matched = false;
      let elapsedMs = 0;
      while (elapsedMs < timeoutMs) {
        const prePollErr = await this.checkPostAwait(sessionId, rec, params.signal);
        if (prePollErr) return prePollErr;
        const stepStart = Date.now();
        const found = await rec.webContents
          .executeJavaScript(`(document.body?.innerText || "").includes(${JSON.stringify(needle)})`)
          .catch(() => false);
        if (found) {
          matched = true;
          break;
        }
        const postPollErr = await this.checkPostAwait(sessionId, rec, params.signal);
        if (postPollErr) return postPollErr;
        const remain = timeoutMs - (elapsedMs + (Date.now() - stepStart));
        if (remain <= 0) break;
        await sleepAbortable(Math.min(300, remain), this.settleWakeups, params.signal);
        elapsedMs += Date.now() - stepStart;
      }
      if (!matched) {
        const finalErr = await this.checkPostAwait(sessionId, rec, params.signal);
        if (finalErr) return finalErr;
        const { url, title } = safeWcMeta(rec.webContents);
        return {
          ok: false,
          tabId: rec.webContents.id,
          url,
          title,
          error: `等待页面出现文本「${needle.slice(0, 60)}」超时（${Math.round(timeoutMs / 1000)}s）。`,
        };
      }
    } else if (params.waitMs && params.waitMs > 0) {
      await sleepAbortable(Math.min(10_000, params.waitMs), this.settleWakeups, params.signal);
      const postWaitErr = await this.checkPostAwait(sessionId, rec, params.signal);
      if (postWaitErr) return postWaitErr;
    }

    const { url, title } = safeWcMeta(rec.webContents);
    return { ok: true, tabId: rec.webContents.id, url, title, recentDownloads: [...rec.recentDownloads] };
  }

  async extract(
    sessionId: string,
    mode: "text" | "tables" | "console",
    signal?: AbortSignal
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, error: ownerErr };
    if (!(await this.waitIfPaused(sessionId, signal))) {
      return { ok: false, error: "浏览器操控已由用户暂停或取消，已阻止读取页面内容。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    const { url, title } = safeWcMeta(rec.webContents);
    const extractUrlErr = this.assertSessionUrlAllowed(sessionId, url);
    if (extractUrlErr) return { ok: false, error: extractUrlErr };
    this.bindSessionTab(sessionId, rec.webContents.id);
    if (mode === "console") {
      return {
        ok: true,
        data: {
          url,
          title,
          errors: [...rec.consoleErrors],
          recentDownloads: [...rec.recentDownloads],
        },
      };
    }
    try {
      const data = await extractGuestContent(rec, mode);
      return {
        ok: true,
        data: {
          ...(typeof data === "object" && data ? data : { value: data }),
          recentDownloads: [...rec.recentDownloads],
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async screenshot(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; dataBase64?: string; url?: string; title?: string; error?: string }> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, error: ownerErr };
    if (!(await this.waitIfPaused(sessionId, signal))) {
      return { ok: false, error: "浏览器操控已由用户暂停或取消，已阻止截取页面画面。" };
    }
    const rec = this.resolveActiveGuest(sessionId);
    if (!rec) return { ok: false, error: "没有可用的右栏浏览器标签页。" };
    const shotUrlErr = this.assertSessionUrlAllowed(sessionId, safeWcMeta(rec.webContents).url);
    if (shotUrlErr) return { ok: false, error: shotUrlErr };
    this.bindSessionTab(sessionId, rec.webContents.id);
    try {
      const image = await rec.webContents.capturePage();
      const png = image.toPNG();
      const { url, title } = safeWcMeta(rec.webContents);
      return { ok: true, dataBase64: png.toString("base64"), url, title };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async requestHuman(
    sessionId: string,
    reason: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; resumed: boolean; url?: string; title?: string; error?: string }> {
    const ownerErr = this.assertSessionOwnership(sessionId);
    if (ownerErr) return { ok: false, resumed: false, error: ownerErr };
    if (signal?.aborted) {
      return { ok: false, resumed: false, error: "等待人工接管已中止。" };
    }
    if (this.pendingHuman) {
      if (this.pendingHuman.sessionId !== sessionId) {
        return { ok: false, resumed: false, error: "另一会话正在等待人工接管浏览器。" };
      }
      return {
        ok: false,
        resumed: false,
        error: "当前会话已在等待人工接管浏览器，请勿并发重复发起。",
      };
    }

    const rec = this.resolveActiveGuest(sessionId);
    const { url, title } = rec ? safeWcMeta(rec.webContents) : { url: "", title: "" };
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
        if (this.state.sessionId === sessionId && this.state.phase === "awaiting_human") {
          this.resetToIdle("cancelled");
        }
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
    const latestMeta = latestRec ? safeWcMeta(latestRec.webContents) : { url, title };
    return {
      ok: decision === "resumed",
      resumed: decision === "resumed",
      url: latestMeta.url,
      title: latestMeta.title,
      ...(decision !== "resumed" ? { error: "用户取消了人工接管续跑。" } : {}),
    };
  }

  dispose(): void {
    this.resetToIdle("cancelled");
    for (const p of this.pendingOpens.splice(0)) {
      p.cleanup();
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
    this.sessionTabs.clear();
    this.tabOwners.clear();
    this.tabControlGraceUntil.clear();
    this.approvedPrivateHostsBySession.clear();
    this.reservedDownloadPaths.clear();
  }
}
