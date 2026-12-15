import { getVeloomClient } from "../services/VeloomClient.js";
import { useState } from "react";
import type { McpServerConfig, McpTestResult } from "../../../shared/src/Types.js";

export function BundleService({ server, enabled }: { server: McpServerConfig; enabled: boolean }) {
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
          {busy ? "测试中…" : "测试连接"}
        </button>
      </div>
      {(result || error) && (
        <p role="status">
          {error ||
            (result?.ok ? `已连通 · ${result.tools.length} 个工具 · ${result.latencyMs} ms` : result?.error)}
        </p>
      )}
    </div>
  );
}
