import type {
  BrowserBridgeActionResult,
  BrowserBridgeControlState,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
} from "@veloom/shared/BrowserBridgeTypes.js";
import type { DownloadItem, WebContents } from "electron";
import {
  type BrowserBridgeActionContext,
  runBrowserAct,
  runBrowserExtract,
  runBrowserNavigate,
  runBrowserScreenshot,
  runBrowserScrollOrWait,
  runBrowserSnapshot,
} from "./BrowserBridgeActions.js";
import {
  type ActLiveVerificationExpectation,
  inspectLiveDomElement,
  type ManagedGuestRecord,
  safeWcMeta,
} from "./BrowserBridgeDomOps.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  classifyBrowserHostScope,
  inspectBrowserNavigationTarget,
} from "./BrowserBridgePolicy.js";
import {
  type PendingHumanHandoff,
  type PendingOpenRequest,
  rejectPendingOpensForSession,
  resolveMatchingPendingOpen,
} from "./BrowserBridgeWaiters.js";
import { routeManagedBrowserDownload } from "./BrowserDownloadGuard.js";

export interface BrowserBridgeHost {
  dataDir?: string | null;
  openBrowserTab: (url: string, meta?: { sessionId?: string; projectRoot?: string }) => void;
  emitState: (
    state: BrowserBridgeControlState,
    meta?: { previousSessionId?: string | null; previousTabWebContentsId?: number | null }
  ) => void;
  onDownloadSaved?: (absPath: string, relativePath: string) => void;
  lookupImpl?: Parameters<typeof inspectBrowserNavigationTarget>[1];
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
  private readonly blockedSsrfByGuest = new Map<number, string>();
  private readonly preApprovedNavUrls = new WeakMap<WebContents, Map<string, number>>();
  private readonly reservedDownloadPaths = new Set<string>();
  private readonly cancelledSessions = new Set<string>();
  private readonly pendingOpens: PendingOpenRequest[] = [];
  private state: BrowserBridgeControlState = { ...IDLE_STATE };
  private pendingHuman: PendingHumanHandoff | null = null;
  private pauseResumeWaiters: Array<(decision: "resumed" | "cancelled") => void> = [];
  private readonly settleWakeups = new Set<() => void>();
  private readonly actionCtx: BrowserBridgeActionContext;

  constructor(host: BrowserBridgeHost) {
    this.host = host;
    this.actionCtx = {
      getState: () => this.state,
      updateState: (patch) => this.updateState(patch),
      resetToIdle: (decision) => this.resetToIdle(decision),
      assertSessionOwnership: (sessionId) => this.assertSessionOwnership(sessionId),
      assertSessionUrlAllowed: (sessionId, rawUrl) => this.assertSessionUrlAllowed(sessionId, rawUrl),
      assertSessionUrlAllowedAsync: (sessionId, rawUrl, guestId) =>
        this.assertSessionUrlAllowedAsync(sessionId, rawUrl, guestId),
      clearGuestSsrfBlock: (guestId) => this.clearGuestSsrfBlock(guestId),
      waitIfPaused: (sessionId, signal) => this.waitIfPaused(sessionId, signal),
      checkPostAwait: (sessionId, rec, signal) => this.checkPostAwait(sessionId, rec, signal),
      setSessionProjectRoot: (sessionId, projectRoot) => {
        this.sessionProjectRoots.set(sessionId, projectRoot);
      },
      getSessionTabId: (sessionId) => this.sessionTabs.get(sessionId),
      getGuest: (tabId) => this.guests.get(tabId),
      bindSessionTab: (sessionId, tabId) => this.bindSessionTab(sessionId, tabId),
      resolveActiveGuest: (sessionId) => this.resolveActiveGuest(sessionId),
      openBrowserTab: (url, meta) => this.host.openBrowserTab(url, meta),
      pendingOpens: this.pendingOpens,
      settleWakeups: this.settleWakeups,
    };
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

  getGuestHostWebContentsId(guestId: number): number | null {
    const rec = this.guests.get(guestId);
    if (!rec || rec.webContents.isDestroyed()) return null;
    const hostWc = (rec.webContents as WebContents & { hostWebContents?: WebContents | null })
      .hostWebContents;
    return hostWc && !hostWc.isDestroyed?.() ? hostWc.id : null;
  }

  getSessionGuestHostWebContentsId(sessionId: string): number | null {
    const tabId =
      (this.state.phase !== "idle" && this.state.sessionId === sessionId
        ? this.state.tabWebContentsId
        : null) ??
      this.sessionTabs.get(sessionId) ??
      null;
    return tabId !== null ? this.getGuestHostWebContentsId(tabId) : null;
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

  markGuestBlockedForSsrf(guestId: number, reason: string): void {
    this.blockedSsrfByGuest.set(guestId, reason);
    const rec = this.guests.get(guestId);
    if (!rec) return;
    rec.refMap.clear();
    rec.snapshotUrl = "";
    if (!rec.webContents.isDestroyed()) {
      try {
        rec.webContents.stop?.();
      } catch {
        // ignore stop failure on closing guest
      }
      try {
        void rec.webContents.loadURL?.("about:blank")?.catch?.(() => {});
      } catch {
        // ignore blank failure on mock/closing guest
      }
    }
  }

  getGuestSsrfBlockReason(guestId: number): string | undefined {
    return this.blockedSsrfByGuest.get(guestId);
  }

  clearGuestSsrfBlock(guestId: number): void {
    this.blockedSsrfByGuest.delete(guestId);
  }

  private getOwnerSessionIdForGuest(guestId: number): string | null {
    return this.state.phase !== "idle" && this.state.tabWebContentsId === guestId
      ? this.state.sessionId
      : (this.tabOwners.get(guestId) ?? null);
  }

  private grantPreApprovedNavUrl(guest: WebContents, url: string): void {
    let map = this.preApprovedNavUrls.get(guest);
    if (!map) {
      map = new Map();
      this.preApprovedNavUrls.set(guest, map);
    }
    map.set(url, Date.now() + 5_000);
  }

  private consumePreApprovedNavUrl(guest: WebContents, url: string): boolean {
    const map = this.preApprovedNavUrls.get(guest);
    if (!map) return false;
    const expiresAt = map.get(url);
    if (expiresAt === undefined) return false;
    map.delete(url);
    return expiresAt > Date.now();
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

  inspectNavigationTarget(rawUrl: string): ReturnType<typeof inspectBrowserNavigationTarget> {
    return inspectBrowserNavigationTarget(rawUrl, this.host.lookupImpl);
  }

  private async assertSessionUrlAllowedAsync(
    sessionId: string,
    rawUrl: string,
    guestId?: number
  ): Promise<string | null> {
    if (guestId !== undefined) {
      const blockedReason = this.blockedSsrfByGuest.get(guestId);
      if (blockedReason) return blockedReason;
    }
    const syncErr = this.assertSessionUrlAllowed(sessionId, rawUrl);
    if (syncErr) return syncErr;
    if (!rawUrl || rawUrl === "about:blank") return null;
    try {
      const target = await inspectBrowserNavigationTarget(rawUrl, this.host.lookupImpl);
      if (target.scope === "blocked_metadata") {
        return `安全拦截：域名「${target.host}」解析至链路本地、未指定或云元数据地址，已拒绝访问。`;
      }
      if (
        (target.scope === "loopback" || target.scope === "private_network") &&
        !this.isPrivateHostApproved(sessionId, target.host)
      ) {
        return `安全拦截：域名「${target.host}」解析至未经确认的本机/内网地址${target.resolvedIp ? `（${target.resolvedIp}）` : ""}，请先通过导航工具逐主机确认授权。`;
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : `安全拦截：无法核验目标地址（${rawUrl}）。`;
    }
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
    const guardGuestNavigation = (
      event: { preventDefault: () => void; isMainFrame?: boolean },
      targetUrl: string,
      isRedirect: boolean,
      isMainFrame?: boolean
    ) => {
      if (!targetUrl || targetUrl === "about:blank") return;
      if (this.consumePreApprovedNavUrl(guest, targetUrl)) return;
      const check = this.checkGuestNavigationAllowed(id, targetUrl);
      if (!check.allowed) {
        event.preventDefault();
        return;
      }
      const effectiveMainFrame = typeof isMainFrame === "boolean" ? isMainFrame : event?.isMainFrame;
      if (effectiveMainFrame === false) return;
      const ownerSessionId = this.getOwnerSessionIdForGuest(id);
      if (!ownerSessionId) return;
      const scope = classifyBrowserHostScope(targetUrl);
      const isIpHost = /^[0-9.]+$/.test(scope.host) || scope.host.includes(":");
      if (scope.scope === "public" && !isIpHost) {
        const interceptWithReload = Boolean(this.host.lookupImpl) && !isRedirect;
        if (interceptWithReload) {
          event.preventDefault();
        }
        void this.inspectNavigationTarget(targetUrl)
          .then((target) => {
            if (guest.isDestroyed()) return;
            const currentOwner = this.getOwnerSessionIdForGuest(id);
            if (
              target.scope === "blocked_metadata" ||
              ((target.scope === "loopback" || target.scope === "private_network") &&
                currentOwner &&
                !this.isPrivateHostApproved(currentOwner, target.host))
            ) {
              this.blockedSsrfByGuest.set(
                id,
                `安全拦截：导航/重定向域名「${target.host}」解析至未授权的本机/内网或元数据地址${target.resolvedIp ? `（${target.resolvedIp}）` : ""}。`
              );
              if (!interceptWithReload) {
                guest.stop?.();
              }
              return;
            }
            if (interceptWithReload) {
              this.grantPreApprovedNavUrl(guest, target.safeUrl);
              void guest.loadURL?.(target.safeUrl)?.catch?.(() => {});
            }
          })
          .catch((err) => {
            if (guest.isDestroyed()) return;
            this.blockedSsrfByGuest.set(
              id,
              err instanceof Error ? err.message : `安全拦截：无法核验跳转域名（${scope.host}）。`
            );
            if (!interceptWithReload) {
              guest.stop?.();
            }
          });
      }
    };
    guest.on(
      "will-navigate",
      (event: { preventDefault: () => void; isMainFrame?: boolean }, targetUrl: string) =>
        guardGuestNavigation(event, targetUrl, false)
    );
    guest.on(
      "will-redirect",
      (
        event: { preventDefault: () => void; isMainFrame?: boolean },
        targetUrl: string,
        _isInPlace?: boolean,
        isMainFrame?: boolean
      ) => guardGuestNavigation(event, targetUrl, true, isMainFrame)
    );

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
      const wasActivelyControlled = this.state.phase !== "idle" && this.state.tabWebContentsId === id;
      const controlledSessionId = wasActivelyControlled
        ? (this.state.sessionId ?? this.tabOwners.get(id) ?? null)
        : null;
      this.guests.delete(id);
      this.blockedSsrfByGuest.delete(id);
      this.tabControlGraceUntil.delete(id);
      const owner = this.tabOwners.get(id);
      if (owner) {
        this.tabOwners.delete(id);
        if (this.sessionTabs.get(owner) === id) this.sessionTabs.delete(owner);
      }
      if (wasActivelyControlled) {
        if (controlledSessionId) {
          this.cancelledSessions.add(controlledSessionId);
          this.clearGraceForSession(controlledSessionId);
          rejectPendingOpensForSession(
            this.pendingOpens,
            controlledSessionId,
            "浏览器标签页已关闭，已中止本轮浏览器操控。"
          );
        }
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
      dataDir: this.host.dataDir,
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
    const previousSessionId = this.state.sessionId;
    const previousTabWebContentsId = this.state.tabWebContentsId;
    const human = this.pendingHuman;
    this.pendingHuman = null;
    if (human) human.resolve(decision);
    for (const w of this.pauseResumeWaiters.splice(0)) w(decision);
    for (const wake of [...this.settleWakeups]) wake();
    this.state = { ...IDLE_STATE, updatedAt: Date.now() };
    this.host.emitState(this.getState(), { previousSessionId, previousTabWebContentsId });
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

  navigate(
    sessionId: string,
    projectRoot: string,
    rawUrl: string,
    opts?: { newTab?: boolean; signal?: AbortSignal }
  ): Promise<BrowserBridgeActionResult> {
    return runBrowserNavigate(this.actionCtx, sessionId, projectRoot, rawUrl, opts);
  }

  snapshot(
    sessionId: string,
    projectRoot: string,
    opts?: { maxElements?: number; signal?: AbortSignal }
  ): Promise<BrowserSnapshotResult> {
    return runBrowserSnapshot(this.actionCtx, sessionId, projectRoot, opts);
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

  act(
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
    return runBrowserAct(this.actionCtx, sessionId, projectRoot, params);
  }

  scrollOrWait(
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
    return runBrowserScrollOrWait(this.actionCtx, sessionId, projectRoot, params);
  }

  extract(
    sessionId: string,
    mode: "text" | "tables" | "console",
    signal?: AbortSignal
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    return runBrowserExtract(this.actionCtx, sessionId, mode, signal);
  }

  screenshot(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; dataBase64?: string; url?: string; title?: string; error?: string }> {
    return runBrowserScreenshot(this.actionCtx, sessionId, signal);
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
    this.blockedSsrfByGuest.clear();
    this.sessionTabs.clear();
    this.tabOwners.clear();
    this.tabControlGraceUntil.clear();
    this.approvedPrivateHostsBySession.clear();
    this.reservedDownloadPaths.clear();
  }
}
