import { useState } from "react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type { LoomProfile, McpServerConfig, McpTestResult } from "../../../shared/src/Types.js";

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
              setResult(await window.veloom.extensions.testMcpServer(server.id));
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

interface LoomToolsProps {
  enabled: boolean;
  active: LoomProfile | null;
  open: () => void;
  pick?: () => Promise<boolean>;
  rebuild?: () => Promise<boolean>;
}

export function LoomPluginTools({ enabled, open }: LoomToolsProps) {
  return (
    <section className="vl-detail-config-card">
      <h3>个人脉络</h3>
      <p>事项和版本保存在本机数据库中。范围由你勾选，点击更新才会读取和归纳。</p>
      <button type="button" className="vl-mp-secondary-btn" disabled={!enabled} onClick={open}>
        <LoomGraphIcon size={16} />
        打开脉络
      </button>
    </section>
  );
}
