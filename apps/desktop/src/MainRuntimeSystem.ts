import { createConnection } from "node:net";
import { app, globalShortcut, nativeTheme, Notification, safeStorage, session } from "electron";
import { DEFAULT_APP_PREFERENCES, type SecretCodec } from "@veloom/config-store";
import type { AppPreferences } from "@veloom/shared/Types.js";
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
  if (hasProxyEnvConfigured(options?.env)) return true;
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
      if (typeof app?.isReady === "function" && !app.isReady()) return false;
      const defaultSess = session?.defaultSession;
      if (typeof defaultSess?.resolveProxy === "function") {
        resolver = (url: string) => defaultSess.resolveProxy(url);
      }
    } catch {
      return false;
    }
  }
  if (!resolver) return false;
  try {
    const pac = await resolver(normalizedHref);
    return isProxyPacResultActive(pac);
  } catch {
    return false;
  }
}

export async function testNetworkProxy(
  rawUrl: string
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, latencyMs: 0, error: "请输入代理地址（如 http://127.0.0.1:7890）" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, latencyMs: 0, error: "代理地址格式无效，请包含协议（如 http:// 或 socks5://）" };
  }
  const proto = parsed.protocol.toLowerCase();
  if (!["http:", "https:", "socks5:", "socks5h:", "socks4:"].includes(proto)) {
    return { ok: false, latencyMs: 0, error: `不支持的代理协议：${proto}` };
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (proto === "https:" ? 443 : proto.startsWith("socks") ? 1080 : 80));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) {
    return { ok: false, latencyMs: 0, error: "代理主机或端口无效" };
  }
  const started = Date.now();
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (res: { ok: boolean; latencyMs: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolveProbe(res);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(4000);
    socket.once("connect", () => finish({ ok: true, latencyMs: Date.now() - started }));
    socket.once("timeout", () =>
      finish({ ok: false, latencyMs: Date.now() - started, error: `连接 ${host}:${port} 超时` })
    );
    socket.once("error", (err) =>
      finish({
        ok: false,
        latencyMs: Date.now() - started,
        error: `无法连接 ${host}:${port}：${err.message}`,
      })
    );
  });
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

export function showDesktopNotification(
  title: string,
  body: string,
  onClick?: () => void,
  onFailed?: () => void,
  override?: { authorized: boolean; modelDecision: boolean }
): void {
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
    const notification = new Notification({ title, body });
    liveNotifications.add(notification);
    const gcTimer = setTimeout(() => cleanup(), 20_000);
    gcTimer.unref?.();
    cleanup = () => {
      notified = true;
      liveNotifications.delete(notification);
      clearTimeout(gcTimer);
    };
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
