import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import { AlertTriangle, ChevronRight } from "lucide-react";
import type { PluginAuthProbeResult } from "../../../shared/src/Types.js";

type AuthAlertTarget = { kind: "plugins"; pluginKey: string } | { kind: "loom_connectors" };

interface AuthAlertItem {
  id: string;
  label: string;
  target: AuthAlertTarget;
}

interface AuthAlertPillProps {
  refreshSignal?: number;
  pluginAuthProbes?: Record<string, PluginAuthProbeResult>;
  onOpenTarget: (target: AuthAlertTarget) => void;
}

export function AuthAlertPill({ refreshSignal = 0, pluginAuthProbes, onOpenTarget }: AuthAlertPillProps) {
  const [mailAlerts, setMailAlerts] = useState<AuthAlertItem[]>([]);

  useEffect(() => {
    let active = true;
    void getVeloomClient()
      .extensions.listMailAccounts()
      .then((mails) => {
        if (!active) return;
        const next: AuthAlertItem[] = [];
        for (const mail of mails) {
          if (mail.enabled && mail.lastError) {
            next.push({
              id: `mail:${mail.id}`,
              label: mail.name || mail.email,
              target: { kind: "loom_connectors" },
            });
          }
        }
        setMailAlerts(next);
      })
      .catch(() => {
        if (active) setMailAlerts([]);
      });
    return () => {
      active = false;
    };
  }, [refreshSignal]);

  const pluginAlerts: AuthAlertItem[] = Object.values(pluginAuthProbes ?? {})
    .filter((probe) => probe.state === "needs_login" || probe.state === "error")
    .map((probe) => ({
      id: `plugin:${probe.pluginKey}`,
      label: probe.pluginKey.replace(/^(?:mcp:|plugin:)/, ""),
      target: { kind: "plugins", pluginKey: probe.pluginKey },
    }));

  const alerts = [...mailAlerts, ...pluginAlerts];
  if (alerts.length === 0) return null;

  const primary = alerts[0];
  const label =
    alerts.length === 1
      ? `连接器「${primary.label}」授权异常或需重连`
      : `${alerts.length} 个连接器（含 ${primary.label}）授权异常或需重连`;

  return (
    <div className="vl-auth-alert-wrap">
      <button
        type="button"
        className="vl-auth-alert-pill"
        onClick={() => onOpenTarget(primary.target)}
        title="点击前往重新授权或检查连接器配置"
      >
        <AlertTriangle size={13} />
        <span>{label}</span>
        <span className="vl-auth-alert-action">
          前往处理
          <ChevronRight size={12} />
        </span>
      </button>
    </div>
  );
}
