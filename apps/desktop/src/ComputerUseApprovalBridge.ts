import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerUseAppRule } from "@veloom/shared/ComputerUseTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { ComputerUseKillSwitch } from "./ComputerUseKillSwitch.js";
import {
  ComputerUseMonitorHub,
  type ObserverFinishPayload,
  type ObserverPreparePayload,
  type ObserverSubmitPayload,
} from "./ComputerUseMonitorHub.js";
import {
  normalizeAppKey,
  readComputerUsePolicy,
  removeComputerUseAppRule,
  upsertComputerUseAppRule,
} from "./ComputerUseRuntime.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { type MainRuntime, revokeExtensionConnections } from "./MainRuntime.js";
import { resolvePoolEventSession } from "./MainRuntimeWorkspace.js";
import { invalidateComputerUseMcpPools } from "./SessionMcpPool.js";
import { veloomLogger } from "./VeloomLogger.js";

const SELF_PROTECTED_TOKENS = ["veloom", "com.veloom.desktop", "com.veloom.app", "veloom helper"];

const HARD_BLOCKED_SENSITIVE_APPS = [
  "1password",
  "com.1password",
  "bitwarden",
  "com.bitwarden",
  "keepassxc",
  "keepass",
  "keychain access",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "apple passwords",
  "lastpass",
  "dashlane",
  "enpass",
  "nordpass",
  "钥匙串访问",
  "钥匙串",
];

// Exact normalized app-name blocks that must not trigger on arbitrary Chinese/English prose substrings.
const HARD_BLOCKED_EXACT_APP_NAMES = new Set(["passwords", "passwords.app", "密码", "密码.app"]);

const HIGH_RISK_CONFIRM_ONCE_APPS = [
  "system settings",
  "system preferences",
  "com.apple.systempreferences",
  "privacy & security",
  "windows security",
  "apple pay",
  "paypal",
  "wallet",
  "alipay",
  "wechat pay",
  "系统设置",
  "系统偏好设置",
  "安全性与隐私",
  "隐私与安全性",
  "支付宝",
  "微信支付",
  "钱包",
  "网银",
];

export interface ParsedCuaElicitation {
  appName: string;
  actionSummary: string;
  isPointerConsent: boolean;
}

export function parseDshElicitationMessage(message: string): ParsedCuaElicitation {
  const clean = message.trim();
  const lower = clean.toLowerCase();
  // Always extract an explicit target application name first so apps whose name/description
  // mentions "Keyboard" or "Mouse" are never misclassified as generic pointer consent.
  const appMatch =
    /control\s+([^?\n]+?)\?/i.exec(clean) ?? /access\s+(?:to\s+)?["“]?([^?"”\n]+?)["”]?\?/i.exec(clean);
  if (appMatch?.[1]) {
    const extracted = appMatch[1].trim();
    const extractedLower = extracted.toLowerCase();
    const isSystemInputTarget =
      /^(?:of\s+)?(?:the\s+)?(?:system\s+(?:input|pointer|mouse(?:\s+pointer)?|keyboard)|physical\s+(?:mouse|keyboard)|mouse\s+(?:pointer|and\s+keyboard)|pointer(?:\s+and\s+keyboard)?)$/i.test(
        extractedLower
      );
    if (!isSystemInputTarget) {
      return {
        appName: extracted,
        actionSummary: clean.split("\n")[0] || clean,
        isPointerConsent: false,
      };
    }
  }
  if (
    lower.includes("system input") ||
    lower.includes("pointer") ||
    lower.includes("mouse") ||
    lower.includes("keyboard")
  ) {
    return {
      appName: "系统物理键鼠输入",
      actionSummary: clean.split("\n")[0] || clean,
      isPointerConsent: true,
    };
  }
  return {
    appName: "桌面应用",
    actionSummary: clean.split("\n")[0] || "请求访问桌面应用",
    isPointerConsent: false,
  };
}

export type CuaPolicyVerdict =
  | { decision: "hard_block"; reason: string }
  | { decision: "deny"; reason: string }
  | { decision: "allow_session"; reason: string }
  | { decision: "prompt"; highRiskOnceOnly: boolean; appName: string; appKey: string };

export function evaluateComputerUseTargetPolicy(params: {
  appName: string;
  rawMessage?: string;
  selfPid?: number;
  selfBundleId?: string;
  appRules: readonly ComputerUseAppRule[];
}): CuaPolicyVerdict {
  const appName = params.appName.trim() || "桌面应用";
  const appKey = normalizeAppKey(appName);
  const hay = `${appName} ${params.rawMessage ?? ""}`.toLowerCase();

  // 1. Hard self-approval immunity: NEVER allow controlling Veloom itself (unoverridable).
  if (
    SELF_PROTECTED_TOKENS.some((tok) => hay.includes(tok)) ||
    (params.selfBundleId && hay.includes(params.selfBundleId.toLowerCase())) ||
    (params.selfPid && hay.includes(`pid:${params.selfPid}`))
  ) {
    return {
      decision: "hard_block",
      reason: "安全护栏：禁止操控 Veloom 自身窗口，防止自我审批或篡改安全设置。",
    };
  }

  // 2. Password managers & OS keychains (including Apple Passwords): hard-blocked by default.
  if (
    HARD_BLOCKED_EXACT_APP_NAMES.has(appKey) ||
    HARD_BLOCKED_SENSITIVE_APPS.some((tok) => hay.includes(tok))
  ) {
    return {
      decision: "hard_block",
      reason: `安全护栏：已默认拦截对高敏凭据应用「${appName}」的自动操控。`,
    };
  }

  // 3. Explicit user denylist always takes precedence (including over high-risk prompt rules).
  const saved = params.appRules.find((r) => r.appKey === appKey);
  if (saved?.decision === "always_deny") {
    return { decision: "deny", reason: `你已在权限设置中禁止操控「${appName}」。` };
  }

  // 4. System security settings & payment/banking apps: NEVER auto-allow; force once-only high-risk confirmation.
  const highRisk = HIGH_RISK_CONFIRM_ONCE_APPS.some((tok) => hay.includes(tok));
  if (highRisk) {
    return { decision: "prompt", highRiskOnceOnly: true, appName, appKey };
  }

  // 5. User persistent per-app allowlist stored in Veloom (revocable in Settings -> 权限与安全).
  if (saved?.decision === "always_allow") {
    return { decision: "allow_session", reason: `命中已保存的应用白名单「${appName}」` };
  }

  return { decision: "prompt", highRiskOnceOnly: false, appName, appKey };
}

function tokenMatches(expected: string, candidate: unknown): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

interface BridgeRequestMessage {
  id: string;
  token: string;
  type:
    | "elicit"
    | "activity"
    | "session_fallback_confirm"
    | "cua_submit"
    | "cua_finish"
    | "cua_prepare"
    | "cua_frame";
  sessionId: string;
  message?: string;
  description?: string;
  state?: "start" | "end";
  label?: string;
  pid?: number;
  opId?: string;
  method?: string;
  target?: { appId?: string; appName?: string; windowId?: string };
  useSystemInput?: boolean;
  windowId?: string;
  input?: ObserverPreparePayload["input"];
  mimeType?: string;
  data?: string;
  at?: number;
}

export interface ComputerUseBridgeHost {
  readonly endpoint: string;
  readonly token: string;
  readonly killSwitch: ComputerUseKillSwitch;
  readonly monitorHub: ComputerUseMonitorHub;
  resetActiveProxies(reason?: string): void;
  close(): Promise<void>;
}

const hostByRuntime = new WeakMap<MainRuntime, Promise<ComputerUseBridgeHost>>();

export function getComputerUseKillSwitch(rt: MainRuntime): ComputerUseKillSwitch | null {
  return killSwitchByRuntime.get(rt) ?? null;
}

export function getComputerUseMonitorHub(rt: MainRuntime): ComputerUseMonitorHub | null {
  return monitorHubByRuntime.get(rt) ?? null;
}

/**
 * Notifies Computer Use monitor & kill-switch that a conversation turn or Loomi run has ended,
 * releasing turn-bound top-bar hold cleanly without flickering between rapid tool steps.
 */
export function notifyComputerUseTurnEnded(rt: MainRuntime, sessionId: string): void {
  if (!sessionId) return;
  getComputerUseKillSwitch(rt)?.onTurnEnded(sessionId);
  getComputerUseMonitorHub(rt)?.onTurnEnded(sessionId);
}

/**
 * Revokes an application's in-memory session approval cache, top-bar grant badge,
 * and active CUA MCP connections so denied/revoked rules take effect immediately.
 */
export async function clearComputerUseAppGrantState(rt: MainRuntime, appKeyOrName: string): Promise<void> {
  const normalized = normalizeAppKey(appKeyOrName);
  for (const set of rt.apiSessionApprovedPermissions.values()) {
    set.delete(`cua_app::${normalized}`);
  }
  getComputerUseMonitorHub(rt)?.dropSessionGrantLocal(normalized);
  const hostPromise = hostByRuntime.get(rt);
  if (hostPromise) {
    const host = await hostPromise.catch(() => null);
    host?.resetActiveProxies(`revoke:${normalized}`);
  }
  await revokeExtensionConnections(rt, { preserveActiveTurns: true }).catch(() => {});
}

const killSwitchByRuntime = new WeakMap<MainRuntime, ComputerUseKillSwitch>();
const monitorHubByRuntime = new WeakMap<MainRuntime, ComputerUseMonitorHub>();

export async function ensureComputerUseApprovalBridge(rt: MainRuntime): Promise<ComputerUseBridgeHost> {
  const existing = hostByRuntime.get(rt);
  if (existing) return existing;

  const created = createBridgeHost(rt);
  hostByRuntime.set(rt, created);
  try {
    return await created;
  } catch (err) {
    hostByRuntime.delete(rt);
    throw err;
  }
}

export async function closeComputerUseApprovalBridge(rt: MainRuntime): Promise<void> {
  const existing = hostByRuntime.get(rt);
  if (!existing) return;
  hostByRuntime.delete(rt);
  const host = await existing.catch(() => null);
  await host?.close().catch(() => {});
}

async function createBridgeHost(rt: MainRuntime): Promise<ComputerUseBridgeHost> {
  const token = randomBytes(24).toString("hex");
  const killSwitch = new ComputerUseKillSwitch();
  killSwitchByRuntime.set(rt, killSwitch);
  const monitorHub = new ComputerUseMonitorHub(
    rt,
    killSwitch,
    async (appKey) => {
      await removeComputerUseAppRule(rt.dataDir, appKey).catch(() => {});
      await clearComputerUseAppGrantState(rt, appKey);
    },
    { idleGraceMs: 7_000 }
  );
  monitorHubByRuntime.set(rt, monitorHub);
  const handleTurnEnded = (sessionId: string) => {
    if (!sessionId) return;
    killSwitch.onTurnEnded(sessionId);
    monitorHub.onTurnEnded(sessionId);
  };
  rt.onComputerUseTurnEnded = handleTurnEnded;
  killSwitch.onKill(() => {
    monitorHub.onEmergencyStop();
    invalidateComputerUseMcpPools(1100);
  });

  const dir = process.platform === "win32" ? null : await mkdtemp(join(tmpdir(), "vl-cua-"));
  if (dir) await chmod(dir, 0o700);
  const endpoint =
    process.platform === "win32" ? `\\\\.\\pipe\\veloom-cua-${randomUUID()}` : join(dir!, "bridge.sock");

  const activeSockets = new Set<Socket>();
  const proxySocketsBySession = new Map<string, Socket>();

  const server: Server = createServer((socket) => {
    activeSockets.add(socket);
    let buffer = "";
    const send = (payload: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(payload)}\n`);
    };

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 12 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        void handleLine(line, socket, send);
      }
    });

    socket.on("close", () => {
      activeSockets.delete(socket);
      for (const [sid, sock] of proxySocketsBySession) {
        if (sock === socket) {
          proxySocketsBySession.delete(sid);
          const liveEventId = resolvePoolEventSession(rt, sid);
          const turnStillActive = rt.activeTurns.has(liveEventId) || rt.activeTurns.has(sid);
          if (turnStillActive) {
            killSwitch.endActivity(sid);
            monitorHub.onRunActivity(liveEventId, "end");
          } else {
            killSwitch.onTurnEnded(sid);
            monitorHub.onTurnEnded(liveEventId);
          }
        }
      }
    });
  });

  async function handleLine(
    line: string,
    socket: Socket,
    send: (payload: Record<string, unknown>) => void
  ): Promise<void> {
    let msg: BridgeRequestMessage;
    try {
      msg = JSON.parse(line) as BridgeRequestMessage;
    } catch {
      return;
    }
    if (!tokenMatches(token, msg.token)) {
      veloomLogger.warn("computer-use-security", "拒绝未鉴权的本地 CUA 桥接请求");
      socket.destroy();
      return;
    }
    const poolSessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : "cua";
    const eventSessionId = resolvePoolEventSession(rt, poolSessionId);

    if (msg.type === "cua_submit") {
      monitorHub.onObserverSubmit(eventSessionId, {
        opId: msg.opId,
        method: msg.method || "unknown",
        target: msg.target,
        useSystemInput: msg.useSystemInput,
        at: msg.at,
      } satisfies ObserverSubmitPayload);
      return;
    }

    if (msg.type === "cua_finish") {
      monitorHub.onObserverFinish(eventSessionId, {
        opId: msg.opId,
        method: msg.method || "unknown",
        target: msg.target,
        windowId: msg.windowId,
        at: msg.at,
      } satisfies ObserverFinishPayload);
      return;
    }

    if (msg.type === "cua_prepare") {
      monitorHub.onObserverPrepare(eventSessionId, {
        method: msg.method || "unknown",
        windowId: msg.windowId,
        input: msg.input,
        at: msg.at,
      } satisfies ObserverPreparePayload);
      return;
    }

    if (msg.type === "cua_frame") {
      if (typeof msg.data === "string" && msg.data) {
        void monitorHub.onFreeProxyFrame(eventSessionId, msg.mimeType || "image/png", msg.data);
      }
      send({ id: msg.id, ok: true });
      return;
    }

    if (msg.type === "activity") {
      if (msg.state === "start") {
        proxySocketsBySession.set(poolSessionId, socket);
        const turnBound = rt.activeTurns.has(eventSessionId) || rt.activeTurns.has(poolSessionId);
        const turnSessionIds =
          eventSessionId !== poolSessionId ? [poolSessionId, eventSessionId] : [poolSessionId];
        killSwitch.startActivity(
          poolSessionId,
          msg.label || "正在操控桌面",
          () => {
            const liveEventId = resolvePoolEventSession(rt, poolSessionId);
            const err = new Error("已触发桌面操控紧急停止");
            rt.activeTurns.get(liveEventId)?.abort(err);
            if (liveEventId !== poolSessionId) {
              rt.activeTurns.get(poolSessionId)?.abort(err);
            }
            send({ type: "kill", sessionId: poolSessionId });
          },
          { turnBound, turnSessionIds }
        );
        monitorHub.onRunActivity(eventSessionId, "start", msg.label, { turnBound, turnSessionIds });
      } else {
        killSwitch.endActivity(poolSessionId);
        monitorHub.onRunActivity(eventSessionId, "end");
      }
      send({ id: msg.id, ok: true });
      return;
    }

    if (msg.type === "session_fallback_confirm") {
      const turnSignal =
        rt.activeTurns.get(eventSessionId)?.signal ?? rt.activeTurns.get(poolSessionId)?.signal;
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "execute",
          title: "允许本会话执行桌面操控脚本",
          summary: msg.description || "执行桌面自动化操作",
          permKey: `cua_session_fallback::${poolSessionId}`,
          onceOnly: false,
        },
        turnSignal,
        poolSessionId
      );
      send({ id: msg.id, ok: granted, decision: granted ? "Allow for this session" : "Deny" });
      return;
    }

    if (msg.type === "elicit") {
      const parsed = parseDshElicitationMessage(msg.message || "");
      const policy = await readComputerUsePolicy(rt.dataDir);
      const verdict = evaluateComputerUseTargetPolicy({
        appName: parsed.appName,
        rawMessage: msg.message,
        selfPid: process.pid,
        selfBundleId: "com.veloom.desktop",
        appRules: policy.appRules,
      });

      if (verdict.decision === "hard_block" || verdict.decision === "deny") {
        veloomLogger.warn("computer-use-security", "已拦截桌面操控应用访问请求", {
          appName: parsed.appName,
          decision: verdict.decision,
          reason: verdict.reason,
        });
        send({ id: msg.id, ok: false, decision: "Deny", reason: verdict.reason });
        return;
      }

      if (verdict.decision === "allow_session") {
        // Always return session-scoped approval to upstream so Veloom remains the revocable source of truth.
        monitorHub.onAuthResolved(
          eventSessionId,
          normalizeAppKey(parsed.appName),
          parsed.appName,
          true,
          "always"
        );
        send({ id: msg.id, ok: true, decision: "Allow for this session" });
        return;
      }

      const isGenericAppName =
        verdict.appName === "桌面应用" || verdict.appKey === normalizeAppKey("桌面应用");
      const forceOnceOnly = verdict.highRiskOnceOnly || parsed.isPointerConsent || isGenericAppName;
      const permKey = `cua_app::${verdict.appKey}`;
      const turnSignal =
        rt.activeTurns.get(eventSessionId)?.signal ?? rt.activeTurns.get(poolSessionId)?.signal;
      const beforeApproved = new Set(rt.apiSessionApprovedPermissions.get(poolSessionId) ?? []);
      const title = verdict.highRiskOnceOnly
        ? `高危确认：操控「${verdict.appName}」`
        : `允许桌面操控「${verdict.appName}」`;
      const summary = verdict.highRiskOnceOnly
        ? `${parsed.actionSummary}\n注意：该应用属于系统安全或支付高敏范围，仅允许本次授权，不可记住为始终允许。`
        : isGenericAppName || parsed.isPointerConsent
          ? `${parsed.actionSummary}\n注意：本次操作仅允许单次授权，不自动保存为长期白名单。`
          : `${parsed.actionSummary}\n（若选择“本会话记住”将同步保存至应用白名单，可在「设置 → 权限与安全」随时撤销）`;

      monitorHub.onPendingAuth(eventSessionId, {
        sessionId: eventSessionId,
        appName: verdict.appName,
        appKey: verdict.appKey,
        summary: parsed.actionSummary,
        highRiskOnceOnly: verdict.highRiskOnceOnly,
        requestedAt: Date.now(),
      });

      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "execute",
          title,
          summary,
          permKey,
          onceOnly: forceOnceOnly,
        },
        turnSignal,
        poolSessionId
      );

      if (!granted) {
        monitorHub.onAuthResolved(eventSessionId, verdict.appKey, verdict.appName, false, "once");
        send({ id: msg.id, ok: false, decision: "Deny" });
        return;
      }

      // If user clicked "本会话记住", also persist to Veloom's revocable per-app allowlist (never generic fallback).
      const afterApproved = rt.apiSessionApprovedPermissions.get(poolSessionId);
      const remembered =
        !forceOnceOnly && !beforeApproved.has(permKey) && Boolean(afterApproved?.has(permKey));
      if (remembered) {
        await upsertComputerUseAppRule(rt.dataDir, verdict.appName, "always_allow").catch(() => {});
      }

      monitorHub.onAuthResolved(
        eventSessionId,
        verdict.appKey,
        verdict.appName,
        true,
        forceOnceOnly ? "once" : remembered ? "always" : "session"
      );
      send({
        id: msg.id,
        ok: true,
        decision: "Allow for this session",
        onceOnly: forceOnceOnly,
      });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });

  if (process.platform !== "win32") {
    await chmod(endpoint, 0o600).catch(() => {});
  }

  return {
    endpoint,
    token,
    killSwitch,
    monitorHub,
    resetActiveProxies(reason?: string) {
      const payload = `${JSON.stringify({ type: "reset", reason: reason || "revoke" })}\n`;
      for (const sock of activeSockets) {
        if (!sock.destroyed) {
          try {
            sock.write(payload);
          } catch {
            // ignore broken proxy socket
          }
        }
      }
    },
    async close() {
      if (rt.onComputerUseTurnEnded === handleTurnEnded) {
        rt.onComputerUseTurnEnded = undefined;
      }
      monitorHub.dispose();
      killSwitch.dispose();
      for (const sock of activeSockets) sock.destroy();
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (dir) await moveToSystemTrash(dir).catch(() => {});
    },
  };
}
