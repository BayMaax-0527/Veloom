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
import { useT } from "../app/UseLocale.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { SettingsPortableRuntimeCard } from "./SettingsPortableRuntimeCard.js";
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
  const { t } = useT();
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
          setProxyTestMsg({ ok: false, text: t("sc.net.proxyNeedUrl") });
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
            nextEnabled && trimmed
              ? t("sc.net.proxyEnabledNotice", { url: trimmed })
              : t("sc.net.proxyDisabledNotice")
          );
        }
      } catch (err) {
        onNotice?.(formatIpcError(err, t("sc.net.proxySaveFailed")));
      }
    },
    [proxyEnabled, proxyUrl, proxyBypass, onUpdatePreferences, onNotice, t]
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
        text: res.ok
          ? t("sc.net.proxyTestOk", { ms: res.latencyMs })
          : res.error || t("sc.net.proxyTestConnFail"),
      });
    } catch (err) {
      setProxyTestMsg({ ok: false, text: formatIpcError(err, t("sc.net.proxyTestFailed")) });
    } finally {
      setTestingProxy(false);
    }
  }

  const extraPathDirs = preferences.runtimeEnv?.extraPathDirs ?? [];
  const customVars = preferences.runtimeEnv?.customVars ?? {};
  const customVarEntries = Object.entries(customVars);
  const readyToolCount = (envProbe?.tools ?? []).filter((tool) => tool.available).length;
  const totalToolCount = envProbe?.tools?.length ?? 0;

  async function handleAddPathDir() {
    const picked = await window.veloom.settings.pickDirectory(t("sc.net.pickPathTitle"));
    if (!picked) return;
    if (extraPathDirs.includes(picked)) {
      onNotice?.(t("sc.net.pathDuplicate"));
      return;
    }
    await onUpdatePreferences({ runtimeEnv: { extraPathDirs: [...extraPathDirs, picked] } });
    onNotice?.(t("sc.net.pathAdded"));
    void runEnvProbe();
  }

  async function handleAddEnvVar() {
    const k = newVarKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      onNotice?.(t("sc.net.envInvalidKey"));
      return;
    }
    const next = { ...customVars, [k]: newVarVal };
    await onUpdatePreferences({ runtimeEnv: { customVars: next } });
    setNewVarKey("");
    setNewVarVal("");
    onNotice?.(t("sc.net.envSaved", { key: k }));
  }

  const sections = (
    <>
      <section className="vl-settings-section">
        <header>
          <h3>{t("sc.net.proxyHeading")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("sc.net.proxyToggleLabel")}</div>
              <p>{t("sc.net.proxyToggleDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("sc.net.proxyToggleLabel")}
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
                aria-label={t("sc.net.proxyUrlAria")}
                placeholder={t("sc.net.proxyUrlPlaceholder")}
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
                <span>{t("sc.net.proxyTestBtn")}</span>
              </button>
            </div>
            <input
              type="text"
              className="text-input"
              aria-label={t("sc.net.proxyBypassAria")}
              placeholder={t("sc.net.proxyBypassPlaceholder")}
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
          <h3>{t("sc.net.envHeading")}</h3>
        </header>
        <div className="vl-settings-list">
          <SettingsPortableRuntimeCard onNotice={onNotice} onRuntimeChanged={() => void runEnvProbe()} />
          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("sc.net.probeTitle")}</span>
                <span className="vl-disclosure-summary-sub">
                  {envProbe
                    ? `Veloom ${envProbe.appVersion} · Electron ${envProbe.electronVersion} · Node ${envProbe.nodeVersion}`
                    : t("sc.net.probeDesc")}
                </span>
              </div>
              {totalToolCount > 0 && (
                <span className={readyToolCount === totalToolCount ? "pill-tag is-ok" : "pill-tag is-warn"}>
                  {t("sc.net.probeReadyCount", { ready: readyToolCount, total: totalToolCount })}
                </span>
              )}
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.net.probeStatusLabel")}</div>
                  <p>{t("sc.net.probeStatusDesc")}</p>
                </div>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={probingEnv}
                  onClick={() => void runEnvProbe()}
                >
                  <RefreshCw size={12} className={probingEnv ? "spin" : ""} />
                  <span>{t("sc.net.reprobe")}</span>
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
                      <span className="vl-env-ver">
                        {tool.available ? tool.version : t("sc.net.notDetected")}
                      </span>
                    </div>
                    <div className="vl-env-path" title={tool.path ?? undefined}>
                      {tool.path || t("sc.net.cmdNotInPath", { command: tool.command })}
                    </div>
                  </div>
                ))}
              </div>
              {envProbe && (
                <div className="vl-settings-row vl-env-runtime-row">
                  <div className="vl-setting-label">{t("sc.net.runtimeVersion")}</div>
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
                <span className="vl-setting-label">{t("sc.net.pathEnvTitle")}</span>
                <span className="vl-disclosure-summary-sub">{t("sc.net.pathEnvDesc")}</span>
              </div>
              <span className="pill-tag">
                {extraPathDirs.length + customVarEntries.length > 0
                  ? t("sc.net.pathEnvSummary", {
                      dirs: extraPathDirs.length,
                      vars: customVarEntries.length,
                    })
                  : t("sc.net.unconfigured")}
              </span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row vl-settings-row-col">
                <div className="vl-settings-inline-spread">
                  <div>
                    <div className="vl-setting-label">{t("sc.net.extraPathLabel")}</div>
                    <p>{t("sc.net.extraPathDesc")}</p>
                  </div>
                  <button type="button" className="vl-modal-pill-btn" onClick={() => void handleAddPathDir()}>
                    <FolderPlus size={13} />
                    <span>{t("sc.common.addDir")}</span>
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
                          data-tooltip={t("sc.net.removePathDir", { dir })}
                          aria-label={t("sc.net.removePathDir", { dir })}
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
                <div className="vl-setting-label">{t("sc.net.customEnvLabel")}</div>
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
                          data-tooltip={t("sc.net.deleteEnvVar", { key: k })}
                          aria-label={t("sc.net.deleteEnvVar", { key: k })}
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
                    aria-label={t("sc.net.envKeyAria")}
                    placeholder={t("sc.net.envKeyPlaceholder")}
                    value={newVarKey}
                    onChange={(e) => setNewVarKey(e.target.value)}
                  />
                  <input
                    type="text"
                    className="text-input vl-settings-env-val"
                    aria-label={t("sc.net.envValAria")}
                    placeholder={t("sc.net.envValPlaceholder")}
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
                    <span>{t("sc.common.add")}</span>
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
        <h2>{t("settings.data.tabNetwork")}</h2>
      </header>
      {sections}
    </div>
  );
}
