import React, { useCallback, useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Activity,
  CheckCircle2,
  FolderPlus,
  Loader2,
  Plus,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  RuntimeEnvProbeResult,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";

interface SettingsNetworkEnvSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice?: (message: string | null) => void;
}

export function SettingsNetworkEnvSection({
  preferences,
  onUpdatePreferences,
  onNotice,
}: SettingsNetworkEnvSectionProps) {
  const [proxyEnabled, setProxyEnabled] = useState(Boolean(preferences.networkProxy?.enabled));
  const [proxyUrl, setProxyUrl] = useState(preferences.networkProxy?.url ?? "");
  const [proxyBypass, setProxyBypass] = useState(
    preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1"
  );
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyTestMsg, setProxyTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [envProbe, setEnvProbe] = useState<RuntimeEnvProbeResult | null>(null);
  const [probingEnv, setProbingEnv] = useState(false);
  const [newVarKey, setNewVarKey] = useState("");
  const [newVarVal, setNewVarVal] = useState("");

  useEffect(() => {
    setProxyEnabled(Boolean(preferences.networkProxy?.enabled));
    setProxyUrl(preferences.networkProxy?.url ?? "");
    setProxyBypass(preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1");
  }, [preferences.networkProxy?.enabled, preferences.networkProxy?.url, preferences.networkProxy?.bypass]);

  const runEnvProbe = useCallback(async () => {
    setProbingEnv(true);
    try {
      const res = await window.veloom.settings.getRuntimeEnvCheck();
      setEnvProbe(res);
    } catch {
      // ignore probe errors
    } finally {
      setProbingEnv(false);
    }
  }, []);

  useEffect(() => {
    void runEnvProbe();
  }, [runEnvProbe]);

  const persistProxy = useCallback(
    async (nextEnabled = proxyEnabled, silent = false) => {
      setProxyTestMsg(null);
      const trimmed = proxyUrl.trim();
      const nextBypass = proxyBypass.trim() || "localhost,127.0.0.1,::1";
      if (nextEnabled && !trimmed) {
        if (!silent) {
          setProxyTestMsg({ ok: false, text: "启用代理前请先填写代理地址（如 http://127.0.0.1:7890）" });
        }
        return;
      }
      try {
        await onUpdatePreferences({
          networkProxy: {
            enabled: nextEnabled && Boolean(trimmed),
            url: trimmed,
            bypass: nextBypass,
          },
        });
        if (!silent) {
          onNotice?.(nextEnabled && trimmed ? `已启用网络代理：${trimmed}` : "已关闭自定义代理（恢复跟随系统网络）");
        }
      } catch (err) {
        onNotice?.(formatIpcError(err, "保存代理配置失败"));
      }
    },
    [proxyEnabled, proxyUrl, proxyBypass, onUpdatePreferences, onNotice]
  );

  const proxyDirty =
    proxyUrl.trim() !== (preferences.networkProxy?.url ?? "").trim() ||
    (proxyBypass.trim() || "localhost,127.0.0.1,::1") !==
      (preferences.networkProxy?.bypass ?? "localhost,127.0.0.1,::1");

  const { flushNow: flushProxySave } = useDebouncedAutoSave({
    dirty: proxyDirty,
    changeKey: `${proxyEnabled}|${proxyUrl}|${proxyBypass}`,
    delayMs: 650,
    onSave: () => persistProxy(proxyEnabled, true),
  });

  async function handleTestProxy() {
    setTestingProxy(true);
    setProxyTestMsg(null);
    try {
      const res = await window.veloom.settings.testProxy(proxyUrl);
      setProxyTestMsg({
        ok: res.ok,
        text: res.ok ? `代理端口已连通（${res.latencyMs}ms）` : res.error || "连接失败",
      });
    } catch (err) {
      setProxyTestMsg({ ok: false, text: formatIpcError(err, "测试失败") });
    } finally {
      setTestingProxy(false);
    }
  }

  const extraPathDirs = preferences.runtimeEnv?.extraPathDirs ?? [];
  const customVars = preferences.runtimeEnv?.customVars ?? {};
  const customVarEntries = Object.entries(customVars);

  async function handleAddPathDir() {
    const picked = await window.veloom.settings.pickDirectory("选择附加到 PATH 的可执行文件目录");
    if (!picked) return;
    if (extraPathDirs.includes(picked)) {
      onNotice?.("该目录已在扩展 PATH 列表中");
      return;
    }
    await onUpdatePreferences({ runtimeEnv: { extraPathDirs: [...extraPathDirs, picked] } });
    onNotice?.("已添加扩展 PATH 目录");
    void runEnvProbe();
  }

  async function handleAddEnvVar() {
    const k = newVarKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      onNotice?.("变量名需符合标识符格式（字母/下划线开头，如 PIP_INDEX_URL）");
      return;
    }
    const next = { ...customVars, [k]: newVarVal };
    await onUpdatePreferences({ runtimeEnv: { customVars: next } });
    setNewVarKey("");
    setNewVarVal("");
    onNotice?.(`已保存环境变量 ${k}`);
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>网络与环境</h2>
        <p>配置全局网络代理、检测本机 CLI/MCP 依赖工具链，并向子进程注入自定义 PATH 与环境变量。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>网络代理</h3>
          <p>用于直连 API、远程 MCP 与插件库访问；关闭时默认跟随系统网络设置。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用应用内网络代理</div>
              <p>支持 HTTP / HTTPS / SOCKS5 代理地址，同步透传给本机 CLI 与远程请求。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="启用应用内网络代理"
              checked={proxyEnabled}
              onCheckedChange={(checked) => {
                setProxyEnabled(checked);
                if (!checked || proxyUrl.trim()) {
                  void persistProxy(checked, false);
                }
              }}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                className="text-input"
                aria-label="代理地址"
                placeholder="例如：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                style={{ flex: "1 1 240px" }}
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                onBlur={() => void flushProxySave()}
              />
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={testingProxy || !proxyUrl.trim()}
                onClick={() => void handleTestProxy()}
              >
                {testingProxy ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                <span>测试连通</span>
              </button>
            </div>
            <input
              type="text"
              className="text-input"
              aria-label="不走代理的主机列表"
              placeholder="绕过列表（逗号分隔）：localhost,127.0.0.1,::1"
              value={proxyBypass}
              onChange={(e) => setProxyBypass(e.target.value)}
              onBlur={() => void flushProxySave()}
            />
            {proxyTestMsg && (
              <div
                role="status"
                style={{
                  fontSize: 12,
                  color: proxyTestMsg.ok ? "var(--vl-success-ink, #16a34a)" : "var(--vl-danger, #dc2626)",
                }}
              >
                {proxyTestMsg.text}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div>
            <h3>本机运行环境自检</h3>
            <p>检查官方 CLI Agent 与本地 MCP 服务依赖的命令行工具是否已就绪。</p>
          </div>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={probingEnv}
            onClick={() => void runEnvProbe()}
          >
            <RefreshCw size={12} className={probingEnv ? "spin" : ""} />
            <span>重新检测</span>
          </button>
        </header>
        <div className="vl-settings-list">
          <div className="vl-env-grid">
            {(envProbe?.tools ?? []).map((tool) => (
              <div className="vl-env-card" key={tool.id}>
                <div className="vl-env-card-head">
                  {tool.available ? (
                    <CheckCircle2 size={14} className="vl-env-ok" />
                  ) : (
                    <XCircle size={14} className="vl-env-miss" />
                  )}
                  <strong>{tool.label}</strong>
                  <span className="vl-env-ver">{tool.available ? tool.version : "未检测到"}</span>
                </div>
                <div className="vl-env-path" title={tool.path ?? undefined}>
                  {tool.path || `命令 ${tool.command} 不在当前 PATH 中`}
                </div>
              </div>
            ))}
          </div>
          {envProbe && (
            <div className="vl-settings-row">
              <div className="vl-setting-label">运行时版本</div>
              <span style={{ fontSize: 12, color: "var(--vl-muted)", fontFamily: "var(--mono)" }}>
                Veloom {envProbe.appVersion} · Electron {envProbe.electronVersion} · Node {envProbe.nodeVersion} · {envProbe.platform}-{envProbe.arch}
              </span>
            </div>
          )}
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>子进程 PATH 与自定义环境变量</h3>
          <p>解决桌面端应用找不到 nvm / conda / Homebrew 工具或企业内网镜像源的问题，同步注入 CLI 与 Shell。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div>
                <div className="vl-setting-label">附加可执行目录（PATH）</div>
                <p>优先拼入子进程 PATH 头部，添加后可点上方「重新检测」立即验证。</p>
              </div>
              <button type="button" className="btn-ghost btn-sm" onClick={() => void handleAddPathDir()}>
                <FolderPlus size={12} />
                <span>添加目录</span>
              </button>
            </div>
            {extraPathDirs.length > 0 && (
              <div className="vl-trusted-dir-list">
                {extraPathDirs.map((dir) => (
                  <div className="vl-trusted-dir-item" key={dir}>
                    <span title={dir}>{dir}</span>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      data-tooltip={`移除 PATH 目录 ${dir}`}
                      aria-label={`移除 PATH 目录 ${dir}`}
                      onClick={() => {
                        void onUpdatePreferences({
                          runtimeEnv: { extraPathDirs: extraPathDirs.filter((d) => d !== dir) },
                        }).then(() => runEnvProbe());
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="vl-setting-label">自定义环境变量（ENV）</div>
            {customVarEntries.length > 0 && (
              <div className="vl-trusted-dir-list">
                {customVarEntries.map(([k, v]) => (
                  <div className="vl-trusted-dir-item" key={k}>
                    <span>
                      <strong>{k}</strong>={v}
                    </span>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      data-tooltip={`删除环境变量 ${k}`}
                      aria-label={`删除环境变量 ${k}`}
                      onClick={() => {
                        const next = { ...customVars };
                        delete next[k];
                        void onUpdatePreferences({ runtimeEnv: { customVars: next } });
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="vl-rule-input-row">
              <input
                type="text"
                className="text-input"
                aria-label="环境变量名"
                placeholder="变量名（如 UV_DEFAULT_INDEX）"
                style={{ flex: "0 1 210px", fontFamily: "var(--mono)" }}
                value={newVarKey}
                onChange={(e) => setNewVarKey(e.target.value)}
              />
              <input
                type="text"
                className="text-input"
                aria-label="环境变量值"
                placeholder="变量值"
                style={{ flex: 1, fontFamily: "var(--mono)" }}
                value={newVarVal}
                onChange={(e) => setNewVarVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddEnvVar();
                  }
                }}
              />
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={!newVarKey.trim()}
                onClick={() => void handleAddEnvVar()}
              >
                <Plus size={12} />
                <span>添加</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
