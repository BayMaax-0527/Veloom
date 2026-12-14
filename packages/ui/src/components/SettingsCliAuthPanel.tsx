import type React from "react";
import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Send,
  X,
  XCircle,
} from "lucide-react";
import type { CliAuthEvent } from "../../../shared/src/Types.js";

interface SettingsCliAuthPanelProps {
  providerId: string;
  providerLabel: string;
  authStatus?: "authenticated" | "needs_login" | "unknown";
  authDetail?: string | null;
  loginHint?: string | null;
  autoStart?: boolean;
  onAuthCompleted?: () => Promise<void> | void;
  onClose?: () => void;
}

export function SettingsCliAuthPanel({
  providerId,
  providerLabel,
  authStatus,
  authDetail,
  loginHint,
  autoStart = false,
  onAuthCompleted,
  onClose,
}: SettingsCliAuthPanelProps) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [phase, setPhase] = useState<
    "idle" | "running" | "authenticated" | "error"
  >(authStatus === "authenticated" ? "authenticated" : "idle");
  const [statusMessage, setStatusMessage] = useState<string | null>(authDetail ?? null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [supportsInput, setSupportsInput] = useState(false);
  const [replyInput, setReplyInput] = useState("");
  const [logs, setLogs] = useState("");
  const [checking, setChecking] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const sessionRef = useRef<string | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    sessionRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logs]);

  useEffect(() => {
    const unsubscribe = window.veloom.providers.onCliAuthEvent((ev: CliAuthEvent) => {
      if (ev.providerId !== providerId) return;
      if (sessionRef.current && ev.sessionId !== sessionRef.current) return;

      if (ev.authUrl) setAuthUrl(ev.authUrl);
      if (ev.deviceCode) setDeviceCode(ev.deviceCode);
      if (ev.logChunk) {
        setLogs((prev) => `${prev}${ev.logChunk}`.slice(-6000));
      }

      if (ev.phase === "starting" || ev.phase === "waiting_browser" || ev.phase === "device_code") {
        setPhase("running");
        if (ev.message) setStatusMessage(ev.message);
      } else if (ev.phase === "authenticated") {
        setPhase("authenticated");
        setStatusMessage(ev.message || `${providerLabel} 登录授权已完成`);
        setSessionId(null);
        void onAuthCompleted?.();
      } else if (ev.phase === "completed") {
        setPhase("idle");
        setStatusMessage(ev.message || "登录进程已结束，请点击“检测状态”确认");
        setSessionId(null);
        void onAuthCompleted?.();
      } else if (ev.phase === "canceled") {
        setPhase("idle");
        setStatusMessage("已取消登录授权");
        setSessionId(null);
      } else if (ev.phase === "error") {
        setPhase("error");
        setStatusMessage(ev.error || "登录授权失败");
        setSessionId(null);
      }
    });
    return unsubscribe;
  }, [providerId, providerLabel, onAuthCompleted]);

  useEffect(() => {
    if (autoStart) {
      void handleStartAuth();
    }
  }, [autoStart, providerId]);

  useEffect(() => {
    return () => {
      const sid = sessionRef.current;
      if (sid && typeof window.veloom?.providers?.cancelCliAuth === "function") {
        sessionRef.current = null;
        void window.veloom.providers.cancelCliAuth(sid).catch(() => {});
      }
    };
  }, []);

  async function handleStartAuth() {
    setPhase("running");
    setStatusMessage(`正在启动 ${providerLabel} 官方登录并打开浏览器…`);
    setAuthUrl(null);
    setDeviceCode(null);
    setLogs("");
    try {
      const res = await window.veloom.providers.startCliAuth(providerId);
      if (!res.ok) {
        setPhase("error");
        setStatusMessage(res.error || "无法启动官方登录流程");
        return;
      }
      if (res.authUrl) setAuthUrl(res.authUrl);
      if (res.deviceCode) setDeviceCode(res.deviceCode);
      setSupportsInput(Boolean(res.supportsInput));
      if (res.status === "already_authenticated") {
        setPhase("authenticated");
        setStatusMessage(res.message || `${providerLabel} 已处于登录状态`);
        setSessionId(null);
        await onAuthCompleted?.();
        return;
      }
      if (res.status === "manual_required") {
        setPhase("idle");
        setStatusMessage(res.message || "请按官方提示完成登录后点击检测");
        setSessionId(null);
        return;
      }
      setSessionId(res.sessionId ?? null);
      if (res.message) setStatusMessage(res.message);
    } catch (err) {
      setPhase("error");
      setStatusMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCheckAuth() {
    setChecking(true);
    try {
      const res = await window.veloom.providers.checkCliAuth(providerId);
      if (res.authStatus === "authenticated") {
        setPhase("authenticated");
        setStatusMessage(res.detail || `${providerLabel} 登录授权已生效`);
        if (sessionId) {
          await window.veloom.providers.cancelCliAuth(sessionId);
          setSessionId(null);
        }
        await onAuthCompleted?.();
      } else if (res.authStatus === "needs_login") {
        setStatusMessage(res.detail || "暂未检测到有效登录态，请先完成浏览器授权");
      } else {
        setStatusMessage(res.detail || "已完成刷新，该 CLI 未暴露独立登录状态检测接口，可直接尝试对话");
        await onAuthCompleted?.();
      }
    } finally {
      setChecking(false);
    }
  }

  async function handleCancelAuth() {
    if (sessionId) {
      await window.veloom.providers.cancelCliAuth(sessionId);
      setSessionId(null);
    }
    setPhase("idle");
    setStatusMessage("已取消登录授权");
  }

  async function handleSendInput(e: React.FormEvent) {
    e.preventDefault();
    if (!sessionId) return;
    await window.veloom.providers.sendCliAuthInput(sessionId, replyInput);
    setReplyInput("");
  }

  async function handleCopyDeviceCode() {
    if (!deviceCode) return;
    try {
      await navigator.clipboard.writeText(deviceCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // ignore clipboard failures
    }
  }

  return (
    <div className="vl-cli-auth-panel" role="region" aria-label={`${providerLabel} 登录授权`}>
      <div className="vl-cli-auth-head">
        <div>
          <div className="vl-cli-auth-title">
            <KeyRound size={14} />
            <span>{providerLabel} · 官方登录授权</span>
          </div>
          <p className="vl-cli-auth-hint">
            {loginHint || "点击下方按钮将调用官方 CLI 登录并在系统默认浏览器中完成授权，Veloom 不会读取或保存您的登录令牌。"}
          </p>
        </div>
        {onClose && (
          <button
            type="button"
            className="vl-settings-close"
            data-tooltip="收起登录授权面板"
            aria-label="收起登录授权面板"
            onClick={() => {
              if (sessionId) void handleCancelAuth();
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
            phase === "authenticated"
              ? "is-ok"
              : phase === "error"
                ? "is-error"
                : "is-info"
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
            <div className="vl-cli-device-label">设备授权码（请在浏览器中输入）</div>
            <div className="vl-cli-device-code">{deviceCode}</div>
          </div>
          <button
            type="button"
            className="vl-modal-pill-btn"
            onClick={() => void handleCopyDeviceCode()}
          >
            <Copy size={12} />
            <span>{copiedCode ? "已复制" : "复制授权码"}</span>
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
            <ExternalLink size={13} />
            <span>{phase === "authenticated" ? "重新浏览器授权" : "打开浏览器登录授权"}</span>
          </button>
        ) : (
          <button
            type="button"
            className="vl-modal-pill-btn is-concentric"
            onClick={() => void handleCancelAuth()}
          >
            <X size={13} />
            <span>取消授权</span>
          </button>
        )}

        {authUrl && (
          <button
            type="button"
            className="vl-modal-pill-btn is-concentric"
            onClick={() => void window.veloom.files.openExternalUrl(authUrl)}
          >
            <ExternalLink size={13} />
            <span>重新打开授权链接</span>
          </button>
        )}

        <button
          type="button"
          className="vl-modal-pill-btn is-concentric"
          disabled={checking}
          onClick={() => void handleCheckAuth()}
        >
          {checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
          <span>{phase === "running" ? "我已完成授权，立即检测" : "检测登录状态"}</span>
        </button>
      </div>

      {phase === "running" && supportsInput && sessionId && (
        <form className="vl-cli-auth-input-row" onSubmit={(e) => void handleSendInput(e)}>
          <input
            className="text-input"
            style={{ flex: 1, fontSize: 12 }}
            placeholder="如 CLI 等待终端交互（例如按回车或输入选项编号），可在此发送…"
            value={replyInput}
            onChange={(e) => setReplyInput(e.target.value)}
          />
          <button type="submit" className="vl-modal-pill-btn is-concentric" data-tooltip="发送到登录进程">
            <Send size={13} />
            <span>发送</span>
          </button>
        </form>
      )}

      {logs && (
        <details open={phase === "error"}>
          <summary style={{ fontSize: 11.5, color: "var(--vl-ink-2)", cursor: "pointer" }}>
            查看官方 CLI 输出日志
          </summary>
          <pre ref={logRef} className="vl-cli-log-box" style={{ marginTop: 6 }}>
            {logs}
          </pre>
        </details>
      )}
    </div>
  );
}
