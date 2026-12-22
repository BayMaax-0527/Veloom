import { useCallback, useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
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
import { SettingsWebSearchSection } from "./SettingsWebSearchSection.js";

interface SettingsNetworkEnvSectionProps {
  embedded?: boolean;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice?: (message: string | null) => void;
}

export function SettingsNetworkEnvSection({
  embedded = false,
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
          onNotice?.(
            nextEnabled && trimmed ? `已启用网络代理：${trimmed}` : "已关闭自定义代理（恢复跟随系统网络）"
          );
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
  const readyToolCount = (envProbe?.tools ?? []).filter((t) => t.available).length;
  const totalToolCount = envProbe?.tools?.length ?? 0;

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

  const sections = (
    <>
      <section className="vl-settings-section">
        <header>
          <h3>网络代理</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">启用应用内网络代理</div>
              <p>支持 HTTP / HTTPS / SOCKS5 代理地址，同步透传给本机 CLI 与远程请求</p>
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

          <div className="vl-settings-row vl-settings-row-col">
            <div className="vl-rule-input-row">
              <input
                type="text"
                className="text-input"
                aria-label="代理地址"
                placeholder="例如：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                onBlur={() => void flushProxySave()}
              />
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={testingProxy || !proxyUrl.trim()}
                onClick={() => void handleTestProxy()}
              >
                {testingProxy ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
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
                className={`vl-settings-status-line${proxyTestMsg.ok ? " is-ok" : " is-err"}`}
              >
                {proxyTestMsg.text}
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>运行环境与工具链</h3>
        </header>
        <div className="vl-settings-list">
          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">本机运行环境自检</span>
                <span className="vl-disclosure-summary-sub">
                  {envProbe
                    ? `Veloom ${envProbe.appVersion} · Electron ${envProbe.electronVersion} · Node ${envProbe.nodeVersion}`
                    : "检查 CLI Agent 与本地 MCP 依赖的命令行工具"}
                </span>
              </div>
              {totalToolCount > 0 && (
                <span className="pill-tag">
                  {readyToolCount} / {totalToolCount} 就绪
                </span>
              )}
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">工具链探测状态</div>
                  <p>核对 Node、Python、Git 等命令行工具是否在 PATH 中</p>
                </div>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={probingEnv}
                  onClick={() => void runEnvProbe()}
                >
                  <RefreshCw size={12} className={probingEnv ? "spin" : ""} />
                  <span>重新检测</span>
                </button>
              </div>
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
                <div className="vl-settings-row vl-env-runtime-row">
                  <div className="vl-setting-label">运行时版本</div>
                  <span className="vl-env-runtime-val">
                    Veloom {envProbe.appVersion} · Electron {envProbe.electronVersion} · Node{" "}
                    {envProbe.nodeVersion} · {envProbe.platform}-{envProbe.arch}
                  </span>
                </div>
              )}
            </div>
          </details>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">子进程 PATH 与自定义环境变量</span>
                <span className="vl-disclosure-summary-sub">
                  解决 nvm / conda / Homebrew 或企业镜像源路径问题
                </span>
              </div>
              <span className="pill-tag">
                {extraPathDirs.length + customVarEntries.length > 0
                  ? `${extraPathDirs.length} 目录 · ${customVarEntries.length} 变量`
                  : "未配置"}
              </span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-settings-inline-spread">
                  <div>
                    <div className="vl-setting-label">附加可执行目录（PATH）</div>
                    <p>优先拼入子进程 PATH 头部，添加后自动重新探测</p>
                  </div>
                  <button type="button" className="vl-modal-pill-btn" onClick={() => void handleAddPathDir()}>
                    <FolderPlus size={13} />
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

              <div className="vl-settings-row vl-settings-row-col">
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
                    className="text-input vl-settings-env-key"
                    aria-label="环境变量名"
                    placeholder="变量名（如 PIP_INDEX_URL）"
                    value={newVarKey}
                    onChange={(e) => setNewVarKey(e.target.value)}
                  />
                  <input
                    type="text"
                    className="text-input vl-settings-env-val"
                    aria-label="环境变量值"
                    placeholder="变量值"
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
                    className="vl-modal-pill-btn"
                    disabled={!newVarKey.trim()}
                    onClick={() => void handleAddEnvVar()}
                  >
                    <Plus size={13} />
                    <span>添加</span>
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>
      </section>

      <SettingsWebSearchSection onNotice={onNotice} />
    </>
  );

  if (embedded) return sections;

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>网络与环境</h2>
      </header>
      {sections}
    </div>
  );
}
