import { getVeloomClient } from "../services/VeloomClient.js";
import { useEffect, useState } from "react";
import { AlertTriangle, ChevronRight } from "lucide-react";
import type { PluginAuthProbeResult } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";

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
  const { t } = useT();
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
      ? t("cc.authAlert.single", { label: primary.label })
      : t("cc.authAlert.multi", { count: alerts.length, label: primary.label });

  return (
    <div className="vl-auth-alert-wrap">
      <button
        type="button"
        className="vl-auth-alert-pill"
        onClick={() => onOpenTarget(primary.target)}
        title={t("cc.authAlert.tooltip")}
      >
        <AlertTriangle size={13} />
        <span>{label}</span>
        <span className="vl-auth-alert-action">
          {t("cc.authAlert.action")}
          <ChevronRight size={12} />
        </span>
      </button>
    </div>
  );
}
