import { useState } from "react";
import type { McpServerConfig, McpTestResult } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";

export function BundleService({ server, enabled }: { server: McpServerConfig; enabled: boolean }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<McpTestResult | null>(null);
  const [error, setError] = useState("");
  return (
    <div className="vl-bundle-service">
      <div className="vl-detail-config-row">
        <span>{server.name}</span>
        <button
          type="button"
          className="vl-mp-secondary-btn"
          disabled={!enabled || !server.enabled || busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            setResult(null);
            try {
              setResult(await getVeloomClient().extensions.testMcpServer(server.id));
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? t("pc.common.testing") : t("pc.common.testConnection")}
        </button>
      </div>
      {(result || error) && (
        <p role="status">
          {error ||
            (result?.ok
              ? t("pc.bundle.connected", { count: result.tools.length, latencyMs: result.latencyMs })
              : result?.error)}
        </p>
      )}
    </div>
  );
}
