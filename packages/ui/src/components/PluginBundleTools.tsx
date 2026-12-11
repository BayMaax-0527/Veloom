import React, { useState } from "react";
import { FolderOpen, RefreshCw } from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type { LoomProfile, McpServerConfig, McpTestResult } from "../../../shared/src/Types.js";

export function BundleService({ server, enabled }: { server: McpServerConfig; enabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<McpTestResult | null>(null);
  const [error, setError] = useState("");
  return <div className="vl-bundle-service">
    <div className="vl-detail-config-row"><span>{server.name}</span>
      <button type="button" className="vl-mp-secondary-btn" disabled={!enabled || !server.enabled || busy}
        onClick={async () => {
          setBusy(true); setError(""); setResult(null);
          try { setResult(await window.veloom.extensions.testMcpServer(server.id)); }
          catch (err) { setError(err instanceof Error ? err.message : String(err)); }
          finally { setBusy(false); }
        }}>{busy ? "测试中…" : "测试连接"}</button></div>
    {(result || error) && <p role="status">{error || (result?.ok ? `已连通 · ${result.tools.length} 个工具 · ${result.latencyMs} ms` : result?.error)}</p>}
  </div>;
}

interface LoomToolsProps {
  enabled: boolean;
  active: LoomProfile | null;
  open: () => void;
  pick?: () => Promise<boolean>;
  rebuild?: () => Promise<boolean>;
}

export function LoomPluginTools({ enabled, active, open, pick, rebuild }: LoomToolsProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function act(kind: "pick" | "rebuild" | "reveal") {
    if (!active) return;
    setBusy(true); setNotice("");
    try {
      if (kind === "pick") await pick?.();
      else if (kind === "rebuild") { if (await rebuild?.()) setNotice("索引已重建"); }
      else await window.veloom.loom.openInFinder(active.id);
    } catch (err) { setNotice(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <section className="vl-detail-config-card"><div className="vl-detail-config-row">
    <div><h3>{active?.name || "脉络"}</h3>{active && <p>{active.dir}</p>}</div>
    <button type="button" className="vl-mp-secondary-btn" onClick={open}><LoomGraphIcon size={14} />打开脉络</button></div>
    <div className="vl-detail-config-actions"><button type="button" className="vl-mp-secondary-btn" disabled={!active || !pick || busy} onClick={() => void act("pick")}><FolderOpen size={14}/>选择目录</button>
      <button type="button" className="vl-mp-secondary-btn" disabled={!active || busy} onClick={() => void act("reveal")}>在访达中显示</button>
      <button type="button" className="vl-mp-secondary-btn" disabled={!active || !rebuild || !enabled || busy} onClick={() => void act("rebuild")}><RefreshCw size={14}/>重建索引</button></div>
    {notice && <p role="status">{notice}</p>}</section>;
}
