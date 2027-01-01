import type { AppPreferences, AppPreferencesPatch, RuntimeEnvProbeResult } from "@veloom/shared";
import {
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  FolderPlus,
  Plus,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { SettingsPortableRuntimeCard } from "./SettingsPortableRuntimeCard.js";

const MASKED_SECRET = "••••••••";
const BLOCKED_ENV_PREFIX_RE = /^(?:LD_|DYLD_|ELECTRON_|VELOOM_|CHROME_)/i;
const BLOCKED_ENV_EXACT = new Set([
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_PATH",
  "NODE_REDIRECT_WARNINGS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONINSPECT",
  "PYTHONUSERBASE",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "SHELLOPTS",
  "PS4",
  "PROMPT_COMMAND",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_TEMPLATE_DIR",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "GCONV_PATH",
  "HOSTALIASES",
  "LOCALDOMAIN",
  "MALLOC_CONF",
  "COMSPEC",
  "PATHEXT",
]);

function isBlockedEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return !upper || BLOCKED_ENV_EXACT.has(upper) || BLOCKED_ENV_PREFIX_RE.test(upper);
}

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
  const [envProbe, setEnvProbe] = useState<RuntimeEnvProbeResult | null>(null);
  const [probingEnv, setProbingEnv] = useState(false);
  const [savingEnv, setSavingEnv] = useState(false);
  const [newVarKey, setNewVarKey] = useState("");
  const [newVarVal, setNewVarVal] = useState("");
  const [showNewVarVal, setShowNewVarVal] = useState(false);
  const mountedRef = useRef(true);
  const pickingDirRef = useRef(false);
  const inFlightEnvRef = useRef(0);
  const envQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const latestRuntimeEnvRef = useRef<{
    extraPathDirs: string[];
    customVars: Record<string, string>;
  }>({
    extraPathDirs: preferences.runtimeEnv?.extraPathDirs ?? [],
    customVars: preferences.runtimeEnv?.customVars ?? {},
  });
  if (inFlightEnvRef.current === 0) {
    latestRuntimeEnvRef.current = {
      extraPathDirs: preferences.runtimeEnv?.extraPathDirs ?? [],
      customVars: preferences.runtimeEnv?.customVars ?? {},
    };
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runEnvProbe = useCallback(async () => {
    setProbingEnv(true);
    try {
      const res = await getVeloomClient().settings.getRuntimeEnvCheck();
      if (mountedRef.current) setEnvProbe(res);
    } catch {
      // ignore probe errors
    } finally {
      if (mountedRef.current) setProbingEnv(false);
    }
  }, []);

  useEffect(() => {
    void runEnvProbe();
  }, [runEnvProbe]);

  const handleRuntimeChanged = useCallback(() => {
    void runEnvProbe();
  }, [runEnvProbe]);

  const extraPathDirs = preferences.runtimeEnv?.extraPathDirs ?? [];
  const customVars = preferences.runtimeEnv?.customVars ?? {};
  const customVarEntries = Object.entries(customVars);
  const readyToolCount = (envProbe?.tools ?? []).filter((tool) => tool.available).length;
  const totalToolCount = envProbe?.tools?.length ?? 0;

  function enqueueRuntimeEnvMutation(
    build: (current: { extraPathDirs: string[]; customVars: Record<string, string> }) => {
      patch: AppPreferencesPatch;
      nextEnv: { extraPathDirs: string[]; customVars: Record<string, string> };
    } | null,
    onSuccess?: () => void
  ): Promise<void> {
    inFlightEnvRef.current += 1;
    setSavingEnv(true);
    const execute = async () => {
      try {
        const plan = build(latestRuntimeEnvRef.current);
        if (!plan) return;
        const saved = await onUpdatePreferences(plan.patch);
        latestRuntimeEnvRef.current = saved?.runtimeEnv
          ? {
              extraPathDirs: saved.runtimeEnv.extraPathDirs ?? [],
              customVars: saved.runtimeEnv.customVars ?? {},
            }
          : plan.nextEnv;
        if (mountedRef.current) onSuccess?.();
      } catch (err) {
        if (mountedRef.current) {
          onNotice?.(err instanceof Error ? err.message : String(err));
        }
      } finally {
        inFlightEnvRef.current = Math.max(0, inFlightEnvRef.current - 1);
        if (mountedRef.current) setSavingEnv(inFlightEnvRef.current > 0);
      }
    };
    const next = envQueueRef.current.then(execute, execute);
    envQueueRef.current = next;
    return next;
  }

  async function handleAddPathDir() {
    if (savingEnv || pickingDirRef.current) return;
    pickingDirRef.current = true;
    let picked: string | null = null;
    try {
      picked = await getVeloomClient().settings.pickDirectory(t("sc.net.pickPathTitle"));
    } catch (err) {
      if (mountedRef.current) onNotice?.(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      pickingDirRef.current = false;
    }
    if (!picked || !mountedRef.current) return;
    const chosen = picked;
    await enqueueRuntimeEnvMutation(
      (current) => {
        if (current.extraPathDirs.includes(chosen)) {
          onNotice?.(t("sc.net.pathDuplicate"));
          return null;
        }
        const nextDirs = [...current.extraPathDirs, chosen];
        return {
          patch: { runtimeEnv: { extraPathDirs: nextDirs } },
          nextEnv: { ...current, extraPathDirs: nextDirs },
        };
      },
      () => {
        onNotice?.(t("sc.net.pathAdded"));
        void runEnvProbe();
      }
    );
  }

  function handleRemovePathDir(dir: string) {
    void enqueueRuntimeEnvMutation(
      (current) => {
        const nextDirs = current.extraPathDirs.filter((d) => d !== dir);
        return {
          patch: { runtimeEnv: { extraPathDirs: nextDirs } },
          nextEnv: { ...current, extraPathDirs: nextDirs },
        };
      },
      () => {
        void runEnvProbe();
      }
    );
  }

  async function handleAddEnvVar() {
    if (savingEnv) return;
    const k = newVarKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      onNotice?.(t("sc.net.envInvalidKey"));
      return;
    }
    if (isBlockedEnvKey(k)) {
      onNotice?.(t("settings.secret.envBlockedKey", { key: k }));
      return;
    }
    const val = newVarVal;
    await enqueueRuntimeEnvMutation(
      (current) => {
        const nextVars = { ...current.customVars, [k]: val };
        return {
          patch: { runtimeEnv: { customVars: nextVars } },
          nextEnv: { ...current, customVars: nextVars },
        };
      },
      () => {
        setNewVarKey("");
        setNewVarVal("");
        setShowNewVarVal(false);
        onNotice?.(t("sc.net.envSaved", { key: k }));
      }
    );
  }

  function handleRemoveEnvVar(key: string) {
    void enqueueRuntimeEnvMutation((current) => {
      const nextVars = { ...current.customVars };
      delete nextVars[key];
      return {
        patch: { runtimeEnv: { customVars: nextVars } },
        nextEnv: { ...current, customVars: nextVars },
      };
    });
  }

  const sections = (
    <section className="vl-settings-section" data-setting-id="data-network">
      <header>
        <h3>{t("sc.net.envHeading")}</h3>
      </header>
      <div className="vl-settings-list">
        <SettingsPortableRuntimeCard onNotice={onNotice} onRuntimeChanged={handleRuntimeChanged} />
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
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={savingEnv}
                  onClick={() => void handleAddPathDir()}
                >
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
                        disabled={savingEnv}
                        data-tooltip={t("sc.net.removePathDir", { dir })}
                        aria-label={t("sc.net.removePathDir", { dir })}
                        onClick={() => handleRemovePathDir(dir)}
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
                        <strong>{k}</strong>={v ? MASKED_SECRET : ""}
                      </span>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        disabled={savingEnv}
                        data-tooltip={t("sc.net.deleteEnvVar", { key: k })}
                        aria-label={t("sc.net.deleteEnvVar", { key: k })}
                        onClick={() => handleRemoveEnvVar(k)}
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
                  type={showNewVarVal ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  className="text-input vl-settings-env-val"
                  aria-label={t("sc.net.envValAria")}
                  placeholder={t("sc.net.envValPlaceholder")}
                  value={newVarVal}
                  onChange={(e) => setNewVarVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAddEnvVar();
                    }
                  }}
                />
                {newVarVal.length > 0 && (
                  <button
                    type="button"
                    className="vl-modal-pill-btn is-icon"
                    data-tooltip={
                      showNewVarVal ? t("settings.secret.hideValue") : t("settings.secret.showValue")
                    }
                    aria-label={
                      showNewVarVal ? t("settings.secret.hideValue") : t("settings.secret.showValue")
                    }
                    onClick={() => setShowNewVarVal((v) => !v)}
                  >
                    {showNewVarVal ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                )}
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={savingEnv || !newVarKey.trim()}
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
  );

  if (embedded) return sections;

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.runtime")}</h2>
      </header>
      {sections}
    </div>
  );
}
