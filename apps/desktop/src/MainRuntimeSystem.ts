import { DEFAULT_APP_PREFERENCES, type SecretCodec } from "@veloom/config-store";
import type { AppPreferences } from "@veloom/shared/Types.js";
import { app, globalShortcut, Notification, nativeTheme, safeStorage, session } from "electron";
import { appendRuntimeDiagnostic, isWithinQuietHours } from "./BackupDiagnostics.js";
import { platformAdapter } from "./PlatformAdapter.js";

let activeQuietHours: AppPreferences["quietHours"] = DEFAULT_APP_PREFERENCES.quietHours;
let registeredGlobalShortcut: string | null = null;
let shortcutTriggerCallback: (() => void) | null = null;

function normalizeAcceleratorKey(shortcut: string | null): string | null {
  if (!shortcut) return null;
  const isMac = process.platform === "darwin";
  return shortcut
    .split("+")
    .map((part) => {
      const p = part.trim().toLowerCase();
      if (p === "commandorcontrol" || p === "cmdorctrl") return isMac ? "meta" : "ctrl";
      if (p === "command" || p === "cmd" || p === "super") return "meta";
      if (p === "control") return "ctrl";
      if (p === "option") return "alt";
      return p;
    })
    .filter(Boolean)
    .sort()
    .join("+");
}

export function setLoomiShortcutHandler(cb: () => void): void {
  shortcutTriggerCallback = cb;
}

export function prepareGlobalShortcut(shortcut: string | null | undefined) {
  const next = shortcut?.trim() || null;
  const previous = registeredGlobalShortcut;
  const sameNormalized = normalizeAcceleratorKey(next) === normalizeAcceleratorKey(previous);
  if (process.env.VELOOM_SMOKE_TEST === "1" || !app.isReady() || sameNormalized) {
    return {
      commit() {
        registeredGlobalShortcut = next;
      },
      rollback() {},
    };
  }
  if (next && !globalShortcut.register(next, () => shortcutTriggerCallback?.())) {
    throw new Error(`快捷键「${next}」已被系统或其他应用占用`);
  }
  return {
    commit() {
      if (previous) globalShortcut.unregister(previous);
      registeredGlobalShortcut = next;
    },
    rollback() {
      if (next) globalShortcut.unregister(next);
    },
  };
}

export function syncGlobalShortcut(shortcut: string | null | undefined) {
  try {
    prepareGlobalShortcut(shortcut).commit();
    return { ok: true, registered: registeredGlobalShortcut };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    appendRuntimeDiagnostic("warn", "shortcut", error);
    return { ok: false, registered: registeredGlobalShortcut, error };
  }
}

export function unregisterGlobalShortcuts(): void {
  try {
    if (registeredGlobalShortcut) {
      globalShortcut.unregister(registeredGlobalShortcut);
      registeredGlobalShortcut = null;
    }
  } catch {
    // ignore
  }
}

const INITIAL_PROXY_ENV = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  ALL_PROXY: process.env.ALL_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  http_proxy: process.env.http_proxy,
  https_proxy: process.env.https_proxy,
  all_proxy: process.env.all_proxy,
  no_proxy: process.env.no_proxy,
};

function restoreEnvKey(key: keyof typeof INITIAL_PROXY_ENV): void {
  const orig = INITIAL_PROXY_ENV[key];
  if (orig === undefined) delete process.env[key];
  else process.env[key] = orig;
}

export function isProxyPacResultActive(pacResult: string | null | undefined): boolean {
  if (typeof pacResult !== "string") return false;
  const firstDirective = pacResult
    .split(";")
    .map((part) => part.trim())
    .find(Boolean);
  if (!firstDirective) return false;
  return !/^DIRECT(?:\s|$)/i.test(firstDirective);
}

export function hasProxyEnvConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.http_proxy?.trim() ||
      env.all_proxy?.trim()
  );
}

export async function resolveSystemProxyActive(
  targetUrl: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    resolveProxy?: (url: string) => Promise<string>;
  }
): Promise<boolean> {
  const trimmed = targetUrl.trim();
  if (!trimmed) return false;
  let normalizedHref: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    normalizedHref = parsed.href;
  } catch {
    return false;
  }
  let resolver = options?.resolveProxy ?? null;
  if (!resolver) {
    try {
      if (typeof app?.isReady === "function" && !app.isReady()) {
        return hasProxyEnvConfigured(options?.env);
      }
      const defaultSess = session?.defaultSession;
      if (typeof defaultSess?.resolveProxy === "function") {
        resolver = (url: string) => defaultSess.resolveProxy(url);
      }
    } catch {
      return hasProxyEnvConfigured(options?.env);
    }
  }
  if (!resolver) return hasProxyEnvConfigured(options?.env);
  try {
    const pac = await resolver(normalizedHref);
    return isProxyPacResultActive(pac);
  } catch {
    return false;
  }
}

/**
 * Built-in in-app proxy testing has been removed (app always follows OS system proxy).
 * Retained as a fail-closed stub for legacy re-exports; never opens any socket.
 */
export async function testNetworkProxy(
  _rawUrl: string
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  return {
    ok: false,
    latencyMs: 0,
    error: "内置代理探测已停用，应用统一跟随系统网络设置",
  };
}

async function applyNetworkProxy(): Promise<void> {
  // Built-in in-app proxy settings have been removed: always restore inherited env
  // and configure Electron sessions to follow the operating system network proxy.
  restoreEnvKey("HTTP_PROXY");
  restoreEnvKey("HTTPS_PROXY");
  restoreEnvKey("ALL_PROXY");
  restoreEnvKey("NO_PROXY");
  restoreEnvKey("http_proxy");
  restoreEnvKey("https_proxy");
  restoreEnvKey("all_proxy");
  restoreEnvKey("no_proxy");
  try {
    if (app.isReady()) {
      const config: Electron.ProxyConfig = { mode: "system" };
      await Promise.all(
        [session.defaultSession, session.fromPartition("persist:veloom-browser")].map((target) =>
          target.setProxy(config)
        )
      );
    }
  } catch (err) {
    appendRuntimeDiagnostic(
      "warn",
      "network_proxy",
      `系统代理模式同步失败：${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function applyServicePreferences(prefs: AppPreferences): Promise<void> {
  activeQuietHours = prefs.quietHours;
  await applyNetworkProxy();
}

let preferencesSideEffectsQueue: Promise<void> = Promise.resolve();

export function applyPreferencesSideEffects(prefs: AppPreferences, syncShortcut = true): Promise<void> {
  const next = preferencesSideEffectsQueue
    .catch(() => {})
    .then(async () => {
      nativeTheme.themeSource = prefs.theme;
      activeQuietHours = prefs.quietHours;
      if (syncShortcut) syncGlobalShortcut(prefs.globalShortcut);
      await applyNetworkProxy();
      try {
        if (
          process.env.VELOOM_SMOKE_TEST !== "1" &&
          app.isPackaged &&
          platformAdapter.supportsLoginItemSettings
        ) {
          app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin });
        }
      } catch {
        // ignore login item errors on unsupported platforms
      }
    });
  preferencesSideEffectsQueue = next;
  return next;
}

const liveNotifications = new Set<Notification>();
const taggedNotifications = new Map<string, { notification: Notification; cleanup: () => void }>();

export function dismissDesktopNotification(tag: string): boolean {
  const entry = taggedNotifications.get(tag);
  if (!entry) return false;
  taggedNotifications.delete(tag);
  try {
    entry.notification.close();
  } catch {
    // ignore close error on dismissed/destroyed notification
  }
  entry.cleanup();
  return true;
}

const OPEN_LOOMI_TODO_STATUSES = new Set([
  "pending",
  "draft_saved",
  "plan_saved",
  "executing",
  "awaiting_review",
  "issued",
  "unknown",
]);

function isBadgeHeadlessOrSmoke(): boolean {
  return (
    process.env.VELOOM_HEADLESS === "1" ||
    process.env.VELOOM_SMOKE_TEST === "1" ||
    (typeof app?.isReady === "function" && !app.isReady())
  );
}

function applyOsBadgeCount(total: number): void {
  if (isBadgeHeadlessOrSmoke()) return;
  const normalized = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  try {
    if (process.platform === "darwin" && app.dock) {
      app.dock.setBadge(normalized > 0 ? (normalized > 99 ? "99+" : String(normalized)) : "");
    } else if (typeof app.setBadgeCount === "function") {
      app.setBadgeCount(normalized);
    }
  } catch {
    // ignore badge errors on unsupported platforms
  }
}

export function computeOpenLoomiTodoCount(rt: {
  loomCore?: { cachedActions?: ReadonlyArray<{ status: string; snoozedUntil?: string | null }> };
}): number {
  const actions = rt.loomCore?.cachedActions;
  if (!actions?.length) return 0;
  const nowMs = Date.now();
  let count = 0;
  for (const item of actions) {
    if (!OPEN_LOOMI_TODO_STATUSES.has(item.status)) continue;
    if (item.snoozedUntil && Date.parse(item.snoozedUntil) > nowMs) continue;
    count += 1;
  }
  return count;
}

export function syncAppAttentionBadge(rt: {
  pendingPermissions?: ReadonlyMap<string, unknown>;
  pendingElicitations?: ReadonlyMap<string, unknown>;
  loomCore?: { cachedActions?: ReadonlyArray<{ status: string; snoozedUntil?: string | null }> };
}): void {
  const approvals = (rt.pendingPermissions?.size ?? 0) + (rt.pendingElicitations?.size ?? 0);
  const todos = computeOpenLoomiTodoCount(rt);
  applyOsBadgeCount(approvals + todos);
}

export function updatePendingAttentionBadge(pendingCount: number): void {
  applyOsBadgeCount(pendingCount);
}

export function getKeyringDiagnostic(): { keyringAvailable: boolean; keyringBackend: string } {
  const available = platformAdapter.supportsSecureKeyring(safeStorage);
  let backend = "unknown";
  try {
    const fn = (safeStorage as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend;
    if (typeof fn === "function") {
      backend = fn.call(safeStorage) || "unknown";
    } else if (process.platform === "darwin") {
      backend = "keychain";
    } else if (process.platform === "win32") {
      backend = "dpapi";
    }
  } catch {
    backend = "unknown";
  }
  return { keyringAvailable: available, keyringBackend: backend };
}

export function showDesktopNotification(
  title: string,
  body: string,
  onClick?: () => void,
  onFailed?: () => void,
  override?: { authorized: boolean; modelDecision: boolean },
  options?: { tag?: string }
): void {
  const tag = typeof options?.tag === "string" && options.tag.trim() ? options.tag.trim() : undefined;
  let notified = false;
  let cleanup = () => {};
  const failed = () => {
    if (notified) return;
    notified = true;
    cleanup();
    onFailed?.();
  };
  try {
    if (
      process.env.VELOOM_SMOKE_TEST === "1" ||
      (isWithinQuietHours(activeQuietHours) &&
        !(override?.authorized === true && override.modelDecision === true)) ||
      !Notification.isSupported()
    ) {
      failed();
      return;
    }
    if (tag) {
      dismissDesktopNotification(tag);
    }
    const notification = new Notification({ title, body });
    liveNotifications.add(notification);
    const gcTimer = setTimeout(() => cleanup(), 20_000);
    gcTimer.unref?.();
    cleanup = () => {
      notified = true;
      liveNotifications.delete(notification);
      if (tag && taggedNotifications.get(tag)?.notification === notification) {
        taggedNotifications.delete(tag);
      }
      clearTimeout(gcTimer);
    };
    if (tag) {
      taggedNotifications.set(tag, { notification, cleanup });
    }
    notification.on("failed", failed);
    notification.on("show", () => {
      notified = true;
    });
    notification.on("close", cleanup);
    if (onClick) {
      notification.on("click", () => {
        cleanup();
        try {
          onClick();
        } catch {
          /* Ignore navigation handler errors. */
        }
      });
    }
    notification.show();
  } catch {
    failed();
  }
}

export function createElectronSecretCodec(): SecretCodec {
  return {
    isAvailable: () => platformAdapter.supportsSecureKeyring(safeStorage),
    encrypt: (plaintext: string) => safeStorage.encryptString(plaintext).toString("base64"),
    decrypt: (ciphertextBase64: string) => safeStorage.decryptString(Buffer.from(ciphertextBase64, "base64")),
  };
}
