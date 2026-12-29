import type {
  AcpProviderId,
  AppPreferences,
  AppPreferencesPatch,
  CliTestResult,
  ProviderInfo,
} from "@veloom/shared";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
  RotateCcw,
  Wrench,
  XCircle,
} from "lucide-react";
import type React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { SettingsCliAuthPanel } from "./SettingsCliAuthPanel.js";

export interface SettingsAcpProvidersListProps {
  visibleAcpProviders: ProviderInfo[];
  hiddenAcpProviders: ProviderInfo[];
  targetProviderId: string | null;
  preferences: AppPreferences;
  preferencesRef: React.RefObject<AppPreferences>;
  expandedCliIds: Record<string, boolean>;
  activeAuthCliId: string | null;
  installingAdapterId: string | null;
  cliPathDrafts: Record<string, string>;
  testingAcpCliIds: ReadonlySet<string>;
  acpCliTestResults: Record<string, CliTestResult>;
  onToggleExpanded: (providerId: string) => void;
  onSetActiveAuthCliId: (providerId: string | null) => void;
  onCliPathDraftChange: (providerId: string, value: string) => void;
  onSaveCliPathOverride: (providerId: AcpProviderId, rawPath: string | null) => Promise<void>;
  onTestAcpCli: (providerId: AcpProviderId, overridePath?: string) => Promise<void>;
  onHideCliProvider: (provider: ProviderInfo) => Promise<void>;
  onInstallCliAdapter: (provider: ProviderInfo) => Promise<void>;
  onSetDefaultProvider: (
    providerId: ProviderInfo["id"],
    modelId: string | null,
    label: string
  ) => Promise<void>;
  onOpenHiddenDialog: () => void;
  onRefreshProviders: () => Promise<void>;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  runSafe: (fn: () => Promise<void>, fallback?: string) => Promise<void>;
}

export function SettingsAcpProvidersList({
  visibleAcpProviders,
  hiddenAcpProviders,
  targetProviderId,
  preferences,
  preferencesRef,
  expandedCliIds,
  activeAuthCliId,
  installingAdapterId,
  cliPathDrafts,
  testingAcpCliIds,
  acpCliTestResults,
  onToggleExpanded,
  onSetActiveAuthCliId,
  onCliPathDraftChange,
  onSaveCliPathOverride,
  onTestAcpCli,
  onHideCliProvider,
  onInstallCliAdapter,
  onSetDefaultProvider,
  onOpenHiddenDialog,
  onRefreshProviders,
  onUpdatePreferences,
  runSafe,
}: SettingsAcpProvidersListProps) {
  const { t } = useT();

  return (
    <section className="vl-settings-section">
      <header>
        <h3>{t("settings.providers.acpGroup")}</h3>
        <p>{t("sp.providers.acpDesc")}</p>
      </header>

      <div className="vl-provider-cards">
        {visibleAcpProviders.length === 0 && (
          <div className="vl-cli-empty-channels">{t("sp.providers.acpEmpty")}</div>
        )}

        {visibleAcpProviders.map((p) => {
          const acpId = p.id as AcpProviderId;
          const savedOverride = preferences.cliOverrides[acpId]?.cliPath ?? "";
          const draftPath = cliPathDrafts[p.id] ?? savedOverride;
          const cliTest = acpCliTestResults[p.id];
          const isTestingCli = testingAcpCliIds.has(p.id);
          const isExpanded = Boolean(expandedCliIds[p.id]);
          const isAuthOpen = activeAuthCliId === p.id;
          const isInstallingAdapter = installingAdapterId === p.id;
          const needsAdapter = p.cliInstalled && !p.adapterAvailable && Boolean(p.canAutoInstallAdapter);
          const needsLogin = p.authStatus === "needs_login";
          const dotClass = needsLogin ? "warn" : !p.ready ? "missing" : "ready";
          const stateLabel = needsAdapter
            ? t("sp.providers.stateMissingAdapter")
            : needsLogin
              ? t("sp.providers.stateNeedsLogin")
              : !p.ready
                ? t("sp.providers.stateNotReady")
                : p.authStatus === "authenticated"
                  ? t("sp.providers.stateAuthedReady")
                  : t("common.ready");
          const pillClass = !p.ready || needsLogin ? "is-warn" : "is-ready";

          return (
            <div className="vl-cli-card" key={p.id}>
              <div className="vl-cli-card-head">
                <button
                  type="button"
                  className="vl-cli-card-toggle"
                  aria-expanded={isExpanded}
                  onClick={() => onToggleExpanded(p.id)}
                >
                  <span className={`vl-cred-dot ${dotClass}`} />
                  <ProviderBrandIcon provider={p} size={15} className="vl-engine-brand" />
                  <strong>{p.label}</strong>
                  <small>
                    {p.catalogSource === "acp_registry"
                      ? t("sp.providers.acpEcosystem")
                      : t("sp.common.officialCli")}
                  </small>
                  {p.id === targetProviderId && (
                    <span className="pill-tag is-accent">{t("sp.common.defaultChat")}</span>
                  )}
                  <span className={`vl-cli-state-pill ${pillClass}`}>{stateLabel}</span>
                  <ChevronRight size={14} className={`vl-cli-chevron ${isExpanded ? "open" : ""}`} />
                </button>

                <div className="vl-cli-card-actions">
                  {needsAdapter && (
                    <button
                      type="button"
                      className="vl-modal-pill-btn is-primary"
                      disabled={isInstallingAdapter}
                      data-tooltip={t("sp.providers.installAdapterTip", {
                        pkg: p.adapterPackage ?? "",
                      })}
                      onClick={() => void onInstallCliAdapter(p)}
                    >
                      {isInstallingAdapter ? <Loader2 size={12} className="spin" /> : <Wrench size={12} />}
                      <span>
                        {isInstallingAdapter
                          ? t("sp.providers.installingAdapter")
                          : t("sp.common.installAdapter")}
                      </span>
                    </button>
                  )}

                  {p.ready && !needsLogin && p.id !== targetProviderId && (
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      onClick={() => void onSetDefaultProvider(p.id, null, p.label)}
                    >
                      <span>{t("sp.common.setDefault")}</span>
                    </button>
                  )}

                  {p.cliInstalled && (
                    <button
                      type="button"
                      className={needsLogin ? "vl-modal-pill-btn is-primary" : "vl-modal-pill-btn"}
                      data-tooltip={t("sp.providers.openBrowserAuthTip", { label: p.label })}
                      onClick={() => onSetActiveAuthCliId(isAuthOpen ? null : p.id)}
                    >
                      <KeyRound size={12} />
                      <span>
                        {p.authStatus === "authenticated"
                          ? t("sp.providers.reAuth")
                          : t("sp.common.signInAuth")}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="icon-btn-sm"
                    data-tooltip={t("sp.providers.hideCliTip", { label: p.label })}
                    aria-label={t("sp.providers.hideCliAria", { label: p.label })}
                    onClick={() => void onHideCliProvider(p)}
                  >
                    <EyeOff size={13} />
                  </button>
                </div>
              </div>

              {isAuthOpen && (
                <SettingsCliAuthPanel
                  providerId={p.id}
                  providerLabel={p.label}
                  authStatus={p.authStatus}
                  authDetail={p.authDetail}
                  interactiveLogin={p.interactiveLogin}
                  onAuthCompleted={(authenticated) =>
                    runSafe(async () => {
                      await onRefreshProviders();
                      if (!authenticated) return;
                      const freshList = await getVeloomClient()
                        .providers.list()
                        .catch(() => null);
                      const verified = freshList?.find((item) => item.id === p.id);
                      const isReadyNow = verified
                        ? verified.ready && verified.authStatus !== "needs_login"
                        : authenticated;
                      if (isReadyNow && !preferencesRef.current.defaultProviderId) {
                        await onUpdatePreferences({
                          defaultProviderId: p.id,
                          defaultModelId: null,
                          defaultThoughtLevel: null,
                        });
                      }
                    })
                  }
                  onClose={() => onSetActiveAuthCliId(null)}
                />
              )}

              {isExpanded && (
                <div className="vl-engine-details">
                  <p>
                    {p.protocol === "acp-native"
                      ? t("sp.common.nativeAcp")
                      : t("sp.providers.officialAcpAdapter")}{" "}
                    · {p.vendor}
                    {p.authDetail ? ` · ${p.authDetail}` : ""}
                  </p>
                  <p className="vl-engine-path">
                    {p.cliPath || t("sp.providers.executableNotFound")}
                    {p.cliVersion && ` · ${p.cliVersion}`}
                  </p>
                  {p.installDir && (
                    <p className="vl-engine-path">{t("sp.providers.installDir", { dir: p.installDir })}</p>
                  )}
                  <label className="vl-field-label" htmlFor={`cli-path-${acpId}`}>
                    {t("sp.providers.executablePath")}
                  </label>
                  <div className="api-key-field">
                    <input
                      className="text-input"
                      style={{ flex: 1, fontFamily: "var(--mono)" }}
                      id={`cli-path-${acpId}`}
                      placeholder={t("sp.providers.executablePlaceholder", {
                        bin: acpId === "antigravity" ? "agy" : acpId,
                      })}
                      value={draftPath}
                      onChange={(e) => onCliPathDraftChange(p.id, e.target.value)}
                      onBlur={() => {
                        if (draftPath.trim() !== savedOverride.trim()) {
                          void onSaveCliPathOverride(acpId, draftPath);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === "Enter" && draftPath.trim() !== savedOverride.trim()) {
                          e.preventDefault();
                          void onSaveCliPathOverride(acpId, draftPath);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      onClick={() =>
                        void runSafe(async () => {
                          const picked = await getVeloomClient().settings.pickCliExecutable();
                          if (picked) {
                            onCliPathDraftChange(p.id, picked);
                            void onSaveCliPathOverride(acpId, picked);
                          }
                        })
                      }
                    >
                      <FolderOpen size={13} />
                      <span>{t("sp.common.browse")}</span>
                    </button>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
                    {savedOverride && (
                      <button
                        type="button"
                        className="vl-modal-text-btn"
                        onClick={() => void onSaveCliPathOverride(acpId, null)}
                      >
                        <RotateCcw size={12} />
                        <span>{t("sp.providers.resetAutoDetect")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={isTestingCli}
                      onClick={() => void onTestAcpCli(acpId, draftPath)}
                    >
                      {isTestingCli ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                      <span>{isTestingCli ? t("sp.providers.checking") : t("sp.providers.testLaunch")}</span>
                    </button>
                  </div>
                  {cliTest && (
                    <div className={`mcp-test-box ${cliTest.ok ? "ok" : "fail"}`}>
                      <div className="mcp-test-head">
                        {cliTest.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                        <span>
                          {cliTest.ok
                            ? t("sp.providers.cliLaunchOk", {
                                ms: cliTest.latencyMs,
                                target: cliTest.version || cliTest.cliPath || "",
                              })
                            : t("sp.providers.cliCheckFailed", {
                                ms: cliTest.latencyMs,
                                error: cliTest.error ?? "",
                              })}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {hiddenAcpProviders.length > 0 && (
        <div className="vl-cli-hidden-bar">
          <span>{t("sp.providers.hiddenCountBar", { count: hiddenAcpProviders.length })}</span>
          <button type="button" className="vl-modal-pill-btn" onClick={onOpenHiddenDialog}>
            <Eye size={12} />
            <span>{t("sp.providers.manageRestore")}</span>
          </button>
        </div>
      )}
    </section>
  );
}
