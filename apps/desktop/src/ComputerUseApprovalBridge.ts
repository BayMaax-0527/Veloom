import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdtemp } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isVeloomDevSelfProtectEnabled, VELOOM_SELF_BUNDLE_IDS } from "@veloom/shared/AsarPath.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { getActiveTurnTaintGuard } from "./ActiveTaintRegistry.js";
import { ComputerUseKillSwitch } from "./ComputerUseKillSwitch.js";
import {
  ComputerUseMonitorHub,
  type ObserverFinishPayload,
  type ObserverPreparePayload,
  type ObserverSubmitPayload,
} from "./ComputerUseMonitorHub.js";
import { normalizeAppKey, readComputerUsePolicy, removeComputerUseAppRule } from "./ComputerUseRuntime.js";
import {
  type CuaPolicyVerdict,
  evaluateComputerUseTargetPolicy,
  type ParsedCuaElicitation,
  parseDshElicitationMessage,
} from "./ComputerUseTargetPolicy.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { type MainRuntime, revokeExtensionConnections } from "./MainRuntime.js";
import { resolvePoolEventSession } from "./MainRuntimeWorkspace.js";
import { invalidateComputerUseMcpPools } from "./SessionMcpPool.js";
import { veloomLogger } from "./VeloomLogger.js";

export {
  type CuaPolicyVerdict,
  evaluateComputerUseTargetPolicy,
  type ParsedCuaElicitation,
  parseDshElicitationMessage,
};

interface SessionTokenEntry {
  sessionId: string;
  role: "control" | "observer";
  digest: Buffer;
}

function hashToken(tok: string): Buffer {
  return createHash("sha256").update(tok, "utf8").digest();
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

export interface SessionBridgeTokens {
  controlToken: string;
  observerToken: string;
}

export interface ComputerUseBridgeHost {
  readonly endpoint: string;
  readonly killSwitch: ComputerUseKillSwitch;
  readonly monitorHub: ComputerUseMonitorHub;
  issueSessionTokens(sessionId: string): SessionBridgeTokens;
  revokeSessionTokens(sessionId: string): void;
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
export function resetComputerUseProxies(rt: MainRuntime, reason = "revoke"): void {
  const hostPromise = hostByRuntime.get(rt);
  if (!hostPromise) return;
  void hostPromise.then((host) => host?.resetActiveProxies(reason)).catch(() => {});
}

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
  await revokeExtensionConnections(rt, { preserveActiveTurns: true, preserveDirect: true }).catch(() => {});
}

export function registerComputerUseMonitorHub(rt: MainRuntime, hub: ComputerUseMonitorHub): void {
  monitorHubByRuntime.set(rt, hub);
}

export function clearAllComputerUseRuntimeGrants(rt: MainRuntime): void {
  getComputerUseMonitorHub(rt)?.clearAllSessionGrants();
  resetComputerUseProxies(rt, "backup_restore");
  rt.cuaKillSwitchTrippedSessions?.clear();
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

const OBSERVER_ONLY_MESSAGE_TYPES = new Set<BridgeRequestMessage["type"]>([
  "cua_submit",
  "cua_finish",
  "cua_prepare",
]);

function observerTargetMatchesAppKey(target: BridgeRequestMessage["target"], appKey: string): boolean {
  if (!target || !appKey) return false;
  const hay = normalizeAppKey([target.appName, target.appId].filter(Boolean).join(" "));
  if (!hay) return false;
  return hay === appKey || hay.includes(appKey) || appKey.includes(hay);
}

async function createBridgeHost(rt: MainRuntime): Promise<ComputerUseBridgeHost> {
  const tokenEntriesByDigest = new Map<string, SessionTokenEntry>();
  const tokenDigestsBySession = new Map<string, Set<string>>();

  const revokeSessionTokens = (sessionId: string): void => {
    const digests = tokenDigestsBySession.get(sessionId);
    if (!digests) return;
    for (const digestHex of digests) {
      tokenEntriesByDigest.delete(digestHex);
    }
    tokenDigestsBySession.delete(sessionId);
  };

  const issueSessionTokens = (sessionId: string): SessionBridgeTokens => {
    const cleanSessionId = sessionId.trim() || "cua";
    revokeSessionTokens(cleanSessionId);
    const controlToken = randomBytes(32).toString("hex");
    const observerToken = randomBytes(32).toString("hex");
    const digests = new Set<string>();
    const register = (tok: string, role: "control" | "observer") => {
      const digest = hashToken(tok);
      const digestHex = digest.toString("hex");
      tokenEntriesByDigest.set(digestHex, { sessionId: cleanSessionId, role, digest });
      digests.add(digestHex);
    };
    register(controlToken, "control");
    register(observerToken, "observer");
    tokenDigestsBySession.set(cleanSessionId, digests);
    return { controlToken, observerToken };
  };

  const resolveSessionToken = (candidate: unknown): SessionTokenEntry | null => {
    if (typeof candidate !== "string" || candidate.length === 0) return null;
    const candidateDigest = hashToken(candidate);
    let matched: SessionTokenEntry | null = null;
    for (const entry of tokenEntriesByDigest.values()) {
      if (timingSafeEqual(entry.digest, candidateDigest)) {
        matched = entry;
      }
    }
    return matched;
  };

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
  const onceOnlyGrantsBySession = new Map<
    string,
    Map<string, { appKey: string; isPointer: boolean; used: boolean; activeOpId?: string }>
  >();
  const isDevSelfProtect = isVeloomDevSelfProtectEnabled();

  const resolveTaintGuard = (poolSessionId: string, eventSessionId: string) =>
    getActiveTurnTaintGuard(rt, eventSessionId, poolSessionId) ??
    rt.liveSessions.get(poolSessionId)?.turnTaintGuard;

  const forceKillSession = (poolSessionId: string, eventSessionId: string, reason: string) => {
    rt.cuaKillSwitchTrippedSessions?.add(eventSessionId);
    onceOnlyGrantsBySession.delete(poolSessionId);
    revokeSessionTokens(poolSessionId);
    const err = new Error(reason);
    rt.activeTurns.get(eventSessionId)?.abort(err);
    if (eventSessionId !== poolSessionId) {
      rt.activeTurns.get(poolSessionId)?.abort(err);
    }
    const controlSock = proxySocketsBySession.get(poolSessionId);
    if (controlSock && !controlSock.destroyed) {
      try {
        controlSock.write(`${JSON.stringify({ type: "kill", sessionId: poolSessionId, reason })}\n`);
      } catch {
        // ignore broken socket
      }
    }
    void killSwitch.trigger("ipc").catch(() => {});
  };

  const server: Server = createServer((socket) => {
    activeSockets.add(socket);
    socket.on("error", () => {
      socket.destroy();
    });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const send = (payload: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(payload)}\n`);
    };

    socket.on("data", (chunk) => {
      buffer += decoder.write(chunk);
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
      decoder.end();
      activeSockets.delete(socket);
      for (const [sid, sock] of proxySocketsBySession) {
        if (sock === socket) {
          proxySocketsBySession.delete(sid);
          onceOnlyGrantsBySession.delete(sid);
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
    const tokenEntry = resolveSessionToken(msg.token);
    if (!tokenEntry) {
      veloomLogger.warn("computer-use-security", "拒绝未鉴权的本地 CUA 桥接请求");
      socket.destroy();
      return;
    }
    if (tokenEntry.role === "observer" && !OBSERVER_ONLY_MESSAGE_TYPES.has(msg.type)) {
      veloomLogger.warn("computer-use-security", "拒绝观察者令牌越权调用 CUA 控制指令", {
        type: msg.type,
      });
      socket.destroy();
      return;
    }
    if (typeof msg.sessionId !== "string" || msg.sessionId !== tokenEntry.sessionId) {
      veloomLogger.warn("computer-use-security", "拒绝跨会话伪造 sessionId 的本地 CUA 桥接请求", {
        type: msg.type,
        boundSessionId: tokenEntry.sessionId,
      });
      socket.destroy();
      return;
    }
    const poolSessionId = tokenEntry.sessionId;
    const eventSessionId = resolvePoolEventSession(rt, poolSessionId);
    const resuming = Boolean(rt.cuaKillSwitchTrippedSessions?.has(eventSessionId));

    if (msg.type === "cua_submit") {
      if (msg.target && (msg.target.appName || msg.target.appId || msg.target.windowId)) {
        const targetCheck = evaluateComputerUseTargetPolicy({
          appName: msg.target.appName || msg.target.appId || "",
          rawMessage: [msg.target.appId, msg.target.appName, msg.target.windowId].filter(Boolean).join(" "),
          selfPid: process.pid,
          selfBundleId: VELOOM_SELF_BUNDLE_IDS[0],
          isDev: isDevSelfProtect,
          appRules: [],
        });
        if (targetCheck.decision === "hard_block") {
          veloomLogger.warn("computer-use-security", "运行时 OS 目标核验拦截受保护目标，已触发急停", {
            appId: msg.target.appId,
            appName: msg.target.appName,
            reason: targetCheck.reason,
          });
          forceKillSession(poolSessionId, eventSessionId, targetCheck.reason);
          return;
        }
      }
      const sessionOnceGrants = onceOnlyGrantsBySession.get(poolSessionId);
      if (sessionOnceGrants) {
        for (const onceGrant of sessionOnceGrants.values()) {
          const matchesGrant = onceGrant.isPointer
            ? msg.useSystemInput === true
            : observerTargetMatchesAppKey(msg.target, onceGrant.appKey);
          if (!matchesGrant) continue;
          if (onceGrant.used) {
            veloomLogger.warn("computer-use-security", "高危单次授权在同脚本内被重复使用，已强制终止", {
              appKey: onceGrant.appKey,
              method: msg.method,
            });
            forceKillSession(
              poolSessionId,
              eventSessionId,
              "高危单次桌面授权仅允许单次操作，已自动终止后续动作"
            );
            return;
          }
          onceGrant.used = true;
          onceGrant.activeOpId = msg.opId;
        }
      }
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
            // Only the event owner of this desktop activity is stopped. A pool may
            // later serve another conversation, and other active turns may be text-only.
            rt.cuaKillSwitchTrippedSessions?.add(eventSessionId);
            onceOnlyGrantsBySession.delete(poolSessionId);
            revokeSessionTokens(poolSessionId);
            const err = new Error("已触发桌面操控紧急停止");
            rt.activeTurns.get(eventSessionId)?.abort(err);
            if (
              eventSessionId !== poolSessionId &&
              resolvePoolEventSession(rt, poolSessionId) === eventSessionId
            ) {
              rt.activeTurns.get(poolSessionId)?.abort(err);
            }
            send({ type: "kill", sessionId: poolSessionId });
          },
          { turnBound, turnSessionIds }
        );
        monitorHub.onRunActivity(eventSessionId, "start", msg.label, { turnBound, turnSessionIds });
      } else {
        onceOnlyGrantsBySession.delete(poolSessionId);
        killSwitch.endActivity(poolSessionId);
        monitorHub.onRunActivity(eventSessionId, "end");
      }
      send({ id: msg.id, ok: true, ...(msg.state === "start" && resuming ? { resetBeforeRun: true } : {}) });
      return;
    }

    if (msg.type === "session_fallback_confirm") {
      const isPlanMode =
        !eventSessionId.startsWith("loomi:") &&
        !eventSessionId.startsWith("loomi-scope:") &&
        Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId));
      if (isPlanMode) {
        send({ id: msg.id, ok: false, decision: "Deny", reason: "计划模式下禁止桌面操控" });
        return;
      }
      const taintGuard = resolveTaintGuard(poolSessionId, eventSessionId);
      const isTainted = Boolean(taintGuard?.isTainted());
      const taintSources = isTainted ? (taintGuard?.getTaintedSources().slice(0, 4).join(", ") ?? "") : "";
      const taintNote = isTainted
        ? `[Taint Gate: this turn read external untrusted input (${taintSources || "external"}); single-use confirmation required]`
        : "";
      const requireLive = resuming || isTainted;
      const turnSignal =
        rt.activeTurns.get(eventSessionId)?.signal ?? rt.activeTurns.get(poolSessionId)?.signal;
      const description = msg.description || t("rt.perm.cuaFallbackDefaultSummary");
      const fallbackSummary = [
        ...(resuming ? [t("rt.perm.cuaResume")] : []),
        description,
        ...(taintNote ? [taintNote] : []),
      ].join("\n");
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "execute",
          title: t("rt.perm.cuaFallbackTitle"),
          requireLiveConfirm: requireLive,
          summary: fallbackSummary,
          permKey: `cua_session_fallback::${poolSessionId}`,
          onceOnly: isTainted,
          cua: { highRisk: isTainted },
        },
        turnSignal,
        poolSessionId
      );
      if (granted && resuming) rt.cuaKillSwitchTrippedSessions?.delete(eventSessionId);
      const remembered = rt.apiSessionApprovedPermissions
        .get(poolSessionId)
        ?.has("cua_session_fallback::" + poolSessionId);
      send({
        id: msg.id,
        ok: granted,
        decision: granted ? "Allow for this session" : "Deny",
        onceOnly: !remembered,
      });
      return;
    }

    if (msg.type === "elicit") {
      const isPlanMode =
        !eventSessionId.startsWith("loomi:") &&
        !eventSessionId.startsWith("loomi-scope:") &&
        Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId));
      if (isPlanMode) {
        send({ id: msg.id, ok: false, decision: "Deny", reason: "计划模式下禁止桌面操控" });
        return;
      }
      const taintGuard = resolveTaintGuard(poolSessionId, eventSessionId);
      const isTainted = Boolean(taintGuard?.isTainted());
      const taintSources = isTainted ? (taintGuard?.getTaintedSources().slice(0, 4).join(", ") ?? "") : "";
      const taintNote = isTainted
        ? `[Taint Gate: this turn read external untrusted input (${taintSources || "external"}); single-use confirmation required]`
        : "";
      const parsed = parseDshElicitationMessage(msg.message || "");
      const policy = await readComputerUsePolicy(rt.dataDir);
      const verdict = evaluateComputerUseTargetPolicy({
        appName: parsed.appName,
        rawMessage: msg.message,
        selfPid: process.pid,
        selfBundleId: VELOOM_SELF_BUNDLE_IDS[0],
        isDev: isDevSelfProtect,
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

      if (verdict.decision === "allow_session" && !resuming && !isTainted) {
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

      // A stopped session must get a fresh, explicit decision even for an
      // already granted app. Fold it into the normal target-specific card.
      const { appName, appKey, highRiskOnceOnly } =
        verdict.decision === "allow_session"
          ? { appName: parsed.appName, appKey: normalizeAppKey(parsed.appName), highRiskOnceOnly: false }
          : verdict;
      const isGenericAppName = appName === "桌面应用" || appKey === normalizeAppKey("桌面应用");
      const forceOnceOnly = highRiskOnceOnly || parsed.isPointerConsent || isGenericAppName || isTainted;
      const permKey = `cua_app::${appKey}`;
      const turnSignal =
        rt.activeTurns.get(eventSessionId)?.signal ?? rt.activeTurns.get(poolSessionId)?.signal;
      const title = highRiskOnceOnly
        ? t("rt.perm.cuaHighRiskTitle", { app: appName })
        : t("rt.perm.cuaAppTitle", { app: appName });
      const summary = highRiskOnceOnly
        ? t("rt.perm.cuaHighRiskSummary", { action: parsed.actionSummary })
        : isGenericAppName || parsed.isPointerConsent
          ? t("rt.perm.cuaOnceSummary", { action: parsed.actionSummary })
          : t("rt.perm.cuaSessionSummary", { action: parsed.actionSummary });
      const finalSummary = [
        ...(resuming ? [t("rt.perm.cuaResume")] : []),
        summary,
        ...(taintNote ? [taintNote] : []),
      ].join("\n");

      monitorHub.onPendingAuth(eventSessionId, {
        sessionId: eventSessionId,
        appName,
        appKey,
        summary: parsed.actionSummary,
        highRiskOnceOnly: highRiskOnceOnly || isTainted,
        requestedAt: Date.now(),
      });

      const approvalCacheKey = eventSessionId.startsWith("loomi:") ? eventSessionId : poolSessionId;
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "execute",
          title,
          summary: finalSummary,
          requireLiveConfirm: resuming || isTainted,
          permKey,
          onceOnly: forceOnceOnly,
          cua: { targetApp: appName, highRisk: highRiskOnceOnly || isTainted },
        },
        turnSignal,
        approvalCacheKey
      );

      if (!granted) {
        monitorHub.onAuthResolved(eventSessionId, appKey, appName, false, "once");
        send({ id: msg.id, ok: false, decision: "Deny" });
        return;
      }

      if (resuming) rt.cuaKillSwitchTrippedSessions?.delete(eventSessionId);
      // A host session decision must never create a permanent application rule.
      const onceOnly = forceOnceOnly || !rt.apiSessionApprovedPermissions.get(approvalCacheKey)?.has(permKey);
      const grantSlotKey = parsed.isPointerConsent ? "__pointer__" : appKey;
      if (forceOnceOnly) {
        let sessionGrants = onceOnlyGrantsBySession.get(poolSessionId);
        if (!sessionGrants) {
          sessionGrants = new Map();
          onceOnlyGrantsBySession.set(poolSessionId, sessionGrants);
        }
        sessionGrants.set(grantSlotKey, {
          appKey,
          isPointer: parsed.isPointerConsent,
          used: false,
        });
      } else {
        const sessionGrants = onceOnlyGrantsBySession.get(poolSessionId);
        if (sessionGrants) {
          sessionGrants.delete(grantSlotKey);
          if (sessionGrants.size === 0) onceOnlyGrantsBySession.delete(poolSessionId);
        }
      }
      monitorHub.onAuthResolved(eventSessionId, appKey, appName, true, onceOnly ? "once" : "session");
      send({
        id: msg.id,
        ok: true,
        decision: "Allow for this session",
        onceOnly,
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
    killSwitch,
    monitorHub,
    issueSessionTokens,
    revokeSessionTokens,
    resetActiveProxies(reason?: string) {
      const payload = `${JSON.stringify({ type: "reset", reason: reason || "revoke" })}\n`;
      for (const sock of proxySocketsBySession.values()) {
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
      tokenEntriesByDigest.clear();
      tokenDigestsBySession.clear();
      onceOnlyGrantsBySession.clear();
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
