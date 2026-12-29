import type { CliAuthEvent } from "@veloom/shared";
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Send,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import type React from "react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";

const LazySettingsCliAuthTerminal = lazy(() => import("./SettingsCliAuthTerminal.js"));

interface SettingsCliAuthPanelProps {
  providerId: string;
  providerLabel: string;
  authStatus?: "authenticated" | "needs_login" | "unknown";
  authDetail?: string | null;
  loginHint?: string | null;
  interactiveLogin?: boolean;
  autoStart?: boolean;
  onAuthCompleted?: (authenticated?: boolean) => Promise<void> | void;
  onClose?: () => void;
}

export function SettingsCliAuthPanel({
  providerId,
  providerLabel,
  authStatus,
  authDetail,
  loginHint,
  interactiveLogin = false,
  autoStart = false,
  onAuthCompleted,
  onClose,
}: SettingsCliAuthPanelProps) {
  const { t } = useT();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "running" | "authenticated" | "error">(
    authStatus === "authenticated" ? "authenticated" : "idle"
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(authDetail ?? null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [supportsInput, setSupportsInput] = useState(false);
  const [ptyMode, setPtyMode] = useState(false);
  const [terminalChunks, setTerminalChunks] = useState<Array<{ id: number; data: string }>>([]);
  const [replyInput, setReplyInput] = useState("");
  const [logs, setLogs] = useState("");
  const [checking, setChecking] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const sessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const startSeqRef = useRef(0);
  const startingRef = useRef(false);
  const earlyEventsRef = useRef<CliAuthEvent[]>([]);
  const previousSessionIdsRef = useRef(new Set<string>());
  const terminalSessionIdsRef = useRef(new Set<string>());
  const onAuthCompletedRef = useRef(onAuthCompleted);
  onAuthCompletedRef.current = onAuthCompleted;
  const copiedTimerRef = useRef<number | null>(null);
  const chunkSeqRef = useRef(0);
  const logRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (sessionRef.current) return;
    if (authStatus === "authenticated") {
      setPhase("authenticated");
      if (authDetail) setStatusMessage(authDetail);
    } else if (authDetail && !statusMessage) {
      setStatusMessage(authDetail);
    }
  }, [authStatus, authDetail, statusMessage]);

  useEffect(() => {
    sessionRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    if (logs && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logs]);

  useEffect(() => {
    const unsubscribe = getVeloomClient().providers.onCliAuthEvent((ev: CliAuthEvent) => {
      if (!mountedRef.current || ev.providerId !== providerId) return;
      if (previousSessionIdsRef.current.has(ev.sessionId)) return;
      if (sessionRef.current && ev.sessionId !== sessionRef.current) return;
      if (!sessionRef.current && !startingRef.current && terminalSessionIdsRef.current.has(ev.sessionId)) {
        return;
      }
      if (startingRef.current) {
        if (earlyEventsRef.current.length >= 500) earlyEventsRef.current.shift();
        earlyEventsRef.current.push(ev);
      }

      if (ev.authUrl) setAuthUrl(ev.authUrl);
      if (ev.deviceCode) setDeviceCode(ev.deviceCode);
      if (ev.ptyMode) setPtyMode(true);
      if (ev.terminalChunk) {
        const entry = { id: ++chunkSeqRef.current, data: ev.terminalChunk };
        setTerminalChunks((prev) => (prev.length >= 400 ? [...prev.slice(-300), entry] : [...prev, entry]));
      }
      if (ev.logChunk) {
        setLogs((prev) => `${prev}${ev.logChunk}`.slice(-6000));
      }

      if (ev.phase === "starting" || ev.phase === "waiting_browser" || ev.phase === "device_code") {
        setPhase("running");
        if (ev.message) setStatusMessage(ev.message);
      } else if (ev.phase === "authenticated") {
        terminalSessionIdsRef.current.add(ev.sessionId);
        previousSessionIdsRef.current.add(ev.sessionId);
        sessionRef.current = null;
        setPhase("authenticated");
        setStatusMessage(ev.message || t("sp.cliAuth.authCompleted", { label: providerLabel }));
        setSessionId(null);
        void onAuthCompletedRef.current?.(true);
      } else if (ev.phase === "completed") {
        terminalSessionIdsRef.current.add(ev.sessionId);
        previousSessionIdsRef.current.add(ev.sessionId);
        sessionRef.current = null;
        setPhase("idle");
        setStatusMessage(ev.message || t("sp.cliAuth.processEnded"));
        setSessionId(null);
        void onAuthCompletedRef.current?.(false);
      } else if (ev.phase === "canceled") {
        terminalSessionIdsRef.current.add(ev.sessionId);
        previousSessionIdsRef.current.add(ev.sessionId);
        sessionRef.current = null;
        setPhase("idle");
        setStatusMessage(t("sp.cliAuth.authCanceled"));
        setSessionId(null);
      } else if (ev.phase === "error") {
        terminalSessionIdsRef.current.add(ev.sessionId);
        previousSessionIdsRef.current.add(ev.sessionId);
        sessionRef.current = null;
        setPhase("error");
        setStatusMessage(ev.error || t("sp.cliAuth.authFailed"));
        setSessionId(null);
      }
    });
    return unsubscribe;
  }, [providerId, providerLabel, t]);

  const startAuthRef = useRef(handleStartAuth);
  startAuthRef.current = handleStartAuth;

  useEffect(() => {
    if (autoStart && providerId) {
      void startAuthRef.current();
    }
  }, [autoStart, providerId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startSeqRef.current += 1;
      startingRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      const sid = sessionRef.current;
      const cancelCliAuth = tryGetVeloomClient()?.providers?.cancelCliAuth;
      if (sid && typeof cancelCliAuth === "function") {
        sessionRef.current = null;
        previousSessionIdsRef.current.add(sid);
        void cancelCliAuth(sid).catch(() => {});
      }
    };
  }, []);

  async function handleStartAuth() {
    const prevSid = sessionRef.current;
    if (prevSid) {
      sessionRef.current = null;
      previousSessionIdsRef.current.add(prevSid);
      setSessionId(null);
      const cancelCliAuth = tryGetVeloomClient()?.providers?.cancelCliAuth;
      if (typeof cancelCliAuth === "function") {
        void cancelCliAuth(prevSid).catch(() => {});
      }
    }
    const seq = ++startSeqRef.current;
    startingRef.current = true;
    earlyEventsRef.current = [];
    setPhase("running");
    setStatusMessage(
      interactiveLogin
        ? t("sp.cliAuth.startingInteractive", { label: providerLabel })
        : t("sp.cliAuth.startingStandard", { label: providerLabel })
    );
    setAuthUrl(null);
    setDeviceCode(null);
    setPtyMode(false);
    chunkSeqRef.current = 0;
    setTerminalChunks([]);
    setLogs("");
    try {
      const res = await getVeloomClient().providers.startCliAuth(providerId);
      if (seq === startSeqRef.current) startingRef.current = false;
      if (!mountedRef.current || seq !== startSeqRef.current) {
        const cancelCliAuth = tryGetVeloomClient()?.providers?.cancelCliAuth;
        if (
          res.ok &&
          res.sessionId &&
          !terminalSessionIdsRef.current.has(res.sessionId) &&
          typeof cancelCliAuth === "function"
        ) {
          previousSessionIdsRef.current.add(res.sessionId);
          void cancelCliAuth(res.sessionId).catch(() => {});
        }
        return;
      }
      const matchingEarly = earlyEventsRef.current.filter(
        (ev) => !res.sessionId || ev.sessionId === res.sessionId
      );
      earlyEventsRef.current = [];
      const alreadyTerminated = Boolean(res.sessionId && terminalSessionIdsRef.current.has(res.sessionId));
      if (!res.ok) {
        if (!alreadyTerminated) {
          setPhase("error");
          setStatusMessage(res.error || t("sp.cliAuth.cannotStart"));
        }
        return;
      }
      if (res.authUrl) setAuthUrl(res.authUrl);
      if (res.deviceCode) setDeviceCode(res.deviceCode);
      setSupportsInput(Boolean(res.supportsInput));
      if (res.ptyMode) setPtyMode(true);
      if (res.status === "already_authenticated") {
        if (!alreadyTerminated) {
          setPhase("authenticated");
          setStatusMessage(res.message || t("sp.cliAuth.alreadyAuthed", { label: providerLabel }));
          sessionRef.current = null;
          setSessionId(null);
          await onAuthCompletedRef.current?.(true);
        }
        return;
      }
      if (res.status === "manual_required") {
        if (!alreadyTerminated) {
          setPhase("idle");
          setStatusMessage(res.message || t("sp.cliAuth.manualHint"));
          sessionRef.current = null;
          setSessionId(null);
        }
        return;
      }
      if (alreadyTerminated) {
        sessionRef.current = null;
        setSessionId(null);
        return;
      }
      sessionRef.current = res.sessionId ?? null;
      setSessionId(res.sessionId ?? null);
      if (res.message && !matchingEarly.some((ev) => Boolean(ev.message))) {
        setStatusMessage(res.message);
      }
    } catch (err) {
      if (seq === startSeqRef.current) {
        startingRef.current = false;
        earlyEventsRef.current = [];
      }
      if (!mountedRef.current || seq !== startSeqRef.current) return;
      setPhase("error");
      setStatusMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCheckAuth() {
    setChecking(true);
    try {
      const res = await getVeloomClient().providers.checkCliAuth(providerId);
      if (!mountedRef.current) return;
      if (res.authStatus === "authenticated") {
        setPhase("authenticated");
        setStatusMessage(res.detail || t("sp.cliAuth.authActive", { label: providerLabel }));
        const sid = sessionRef.current;
        if (sid) {
          sessionRef.current = null;
          previousSessionIdsRef.current.add(sid);
          setSessionId(null);
          await getVeloomClient()
            .providers.cancelCliAuth(sid)
            .catch(() => {});
        }
        await onAuthCompletedRef.current?.(true);
      } else if (res.authStatus === "needs_login") {
        setStatusMessage(res.detail || t("sp.cliAuth.notDetected"));
      } else {
        setStatusMessage(res.detail || t("sp.cliAuth.noProbeInterface"));
        await onAuthCompletedRef.current?.(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  }

  async function handleCancelAuth() {
    const sid = sessionRef.current;
    sessionRef.current = null;
    startSeqRef.current += 1;
    startingRef.current = false;
    earlyEventsRef.current = [];
    if (sid) {
      previousSessionIdsRef.current.add(sid);
      setSessionId(null);
      try {
        await getVeloomClient().providers.cancelCliAuth(sid);
      } catch (err) {
        if (mountedRef.current) {
          setPhase("error");
          setStatusMessage(err instanceof Error ? err.message : String(err));
        }
        return;
      }
    }
    if (!mountedRef.current) return;
    setPhase("idle");
    setStatusMessage(t("sp.cliAuth.authCanceled"));
  }

  async function handleSendInput(e: React.FormEvent) {
    e.preventDefault();
    const sid = sessionRef.current;
    if (!sid) return;
    try {
      await getVeloomClient().providers.sendCliAuthInput(sid, replyInput);
      if (mountedRef.current) setReplyInput("");
    } catch (err) {
      if (mountedRef.current) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function handleCopyDeviceCode() {
    if (!deviceCode) return;
    try {
      await navigator.clipboard.writeText(deviceCode);
      if (!mountedRef.current) return;
      setCopiedCode(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedCode(false);
      }, 1800);
    } catch {
      // ignore clipboard failures
    }
  }

  return (
    <div
      className="vl-cli-auth-panel"
      role="region"
      aria-label={t("sp.cliAuth.regionAria", { label: providerLabel })}
    >
      <div className="vl-cli-auth-head">
        <div>
          <div className="vl-cli-auth-title">
            <KeyRound size={14} />
            <span>{t("sp.cliAuth.title", { label: providerLabel })}</span>
          </div>
          <p className="vl-cli-auth-hint">{loginHint || t("sp.cliAuth.defaultHint")}</p>
        </div>
        {onClose && (
          <button
            type="button"
            className="vl-settings-close"
            data-tooltip={t("sp.cliAuth.collapsePanel")}
            aria-label={t("sp.cliAuth.collapsePanel")}
            onClick={() => {
              if (sessionRef.current || startingRef.current) void handleCancelAuth();
              onClose();
            }}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {statusMessage && (
        <div
          className={`vl-cli-auth-status ${
            phase === "authenticated" ? "is-ok" : phase === "error" ? "is-error" : "is-info"
          }`}
        >
          {phase === "running" && <Loader2 size={14} className="spin" />}
          {phase === "authenticated" && <CheckCircle2 size={14} />}
          {phase === "error" && <XCircle size={14} />}
          <span>{statusMessage}</span>
        </div>
      )}

      {deviceCode && (
        <div className="vl-cli-device-box">
          <div>
            <div className="vl-cli-device-label">{t("sp.cliAuth.deviceCodeLabel")}</div>
            <div className="vl-cli-device-code">{deviceCode}</div>
          </div>
          <button type="button" className="vl-modal-pill-btn" onClick={() => void handleCopyDeviceCode()}>
            <Copy size={12} />
            <span>{copiedCode ? t("sp.cliAuth.copied") : t("sp.cliAuth.copyCode")}</span>
          </button>
        </div>
      )}

      <div className="vl-cli-auth-actions">
        {phase !== "running" ? (
          <button
            type="button"
            className="vl-modal-pill-btn is-primary is-concentric"
            onClick={() => void handleStartAuth()}
          >
            {interactiveLogin ? <Terminal size={13} /> : <ExternalLink size={13} />}
            <span>
              {interactiveLogin
                ? phase === "authenticated"
                  ? t("sp.cliAuth.reauthTerminal")
                  : t("sp.cliAuth.authTerminal")
                : phase === "authenticated"
                  ? t("sp.cliAuth.reauthBrowser")
                  : t("sp.cliAuth.authBrowser")}
            </span>
          </button>
        ) : (
          <button
            type="button"
            className="vl-modal-pill-btn is-concentric"
            onClick={() => void handleCancelAuth()}
          >
            <X size={13} />
            <span>{t("sp.cliAuth.cancelAuth")}</span>
          </button>
        )}

        {authUrl && (
          <button
            type="button"
            className="vl-modal-pill-btn is-concentric"
            onClick={() => void getVeloomClient().files.openExternalUrl(authUrl)}
          >
            <ExternalLink size={13} />
            <span>{t("sp.cliAuth.reopenAuthUrl")}</span>
          </button>
        )}

        <button
          type="button"
          className="vl-modal-pill-btn is-concentric"
          disabled={checking}
          onClick={() => void handleCheckAuth()}
        >
          {checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
          <span>{phase === "running" ? t("sp.cliAuth.checkAfterDone") : t("sp.cliAuth.checkStatus")}</span>
        </button>
      </div>

      {ptyMode && (phase === "running" || terminalChunks.length > 0) && (
        <Suspense
          fallback={
            <div className="vl-cli-auth-status is-info">
              <Loader2 size={14} className="spin" />
              <span>{t("sp.cliAuth.loadingTerminal")}</span>
            </div>
          }
        >
          <LazySettingsCliAuthTerminal
            chunks={terminalChunks}
            active={phase === "running" && Boolean(sessionId)}
            onData={(data) => {
              if (sessionRef.current) {
                void getVeloomClient()
                  .providers.sendCliAuthInput(sessionRef.current, data, true)
                  .catch(() => {});
              }
            }}
            onResize={(cols, rows) => {
              if (sessionRef.current) {
                void getVeloomClient()
                  .providers.resizeCliAuth(sessionRef.current, cols, rows)
                  .catch(() => {});
              }
            }}
          />
        </Suspense>
      )}

      {!ptyMode && phase === "running" && supportsInput && sessionId && (
        <form className="vl-cli-auth-input-row" onSubmit={(e) => void handleSendInput(e)}>
          <input
            className="text-input"
            style={{ flex: 1, fontSize: "var(--vl-text-xs)" }}
            placeholder={t("sp.cliAuth.replyPlaceholder")}
            value={replyInput}
            onChange={(e) => setReplyInput(e.target.value)}
          />
          <button
            type="submit"
            className="vl-modal-pill-btn is-concentric"
            data-tooltip={t("sp.cliAuth.sendToProcess")}
          >
            <Send size={13} />
            <span>{t("common.send")}</span>
          </button>
        </form>
      )}

      {logs && (!ptyMode || phase === "error") && (
        <details className="vl-settings-disclosure" open={phase === "error"}>
          <summary style={{ fontSize: "var(--vl-text-xs)", color: "var(--vl-ink-2)", cursor: "pointer" }}>
            {t("sp.cliAuth.viewLogs")}
          </summary>
          <pre ref={logRef} className="vl-cli-log-box" style={{ marginTop: 6 }}>
            {logs}
          </pre>
        </details>
      )}
    </div>
  );
}
