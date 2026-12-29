import type { ApiProtocol } from "@veloom/shared/Types.js";
import { ChevronRight, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";

const MASKED_SECRET = "••••••••";

export interface SettingsApiAdvancedFieldsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apiName: string;
  onApiNameChange: (value: string) => void;
  apiProtocol: ApiProtocol;
  onApiProtocolChange: (protocol: ApiProtocol) => void;
  apiBaseUrl: string;
  onBaseUrlChange: (value: string) => void;
  onBaseUrlBlur: () => void;
  apiThoughtText: string;
  onApiThoughtTextChange: (value: string) => void;
  storedHeaders: Record<string, string>;
  onRemoveStoredHeader: (headerKey: string) => void;
  apiHeadersText: string;
  onApiHeadersTextChange: (value: string) => void;
}

export function SettingsApiAdvancedFields({
  open,
  onOpenChange,
  apiName,
  onApiNameChange,
  apiProtocol,
  onApiProtocolChange,
  apiBaseUrl,
  onBaseUrlChange,
  onBaseUrlBlur,
  apiThoughtText,
  onApiThoughtTextChange,
  storedHeaders,
  onRemoveStoredHeader,
  apiHeadersText,
  onApiHeadersTextChange,
}: SettingsApiAdvancedFieldsProps) {
  const { t } = useT();
  const storedHeaderKeys = Object.keys(storedHeaders);

  return (
    <details
      className="vl-settings-disclosure vl-api-advanced"
      open={open}
      onToggle={(e) => onOpenChange(e.currentTarget.open)}
    >
      <summary>
        <span>{t("sp.api.advancedSummary")}</span>
        <small>{t("sp.api.advancedSub")}</small>
        <ChevronRight size={14} />
      </summary>
      <div className="vl-api-advanced-grid">
        <label className="vl-api-adv-field">
          <span>{t("sp.api.displayName")}</span>
          <input
            className="text-input"
            aria-label={t("sp.api.displayNameAria")}
            placeholder={t("sp.api.displayNamePlaceholder")}
            value={apiName}
            onChange={(e) => onApiNameChange(e.target.value)}
          />
        </label>
        <label className="vl-api-adv-field">
          <span>{t("sp.api.protocolLabel")}</span>
          <select
            className="text-input"
            aria-label={t("sp.api.protocolAria")}
            value={apiProtocol}
            onChange={(e) => onApiProtocolChange(e.target.value as ApiProtocol)}
          >
            <option value="openai-compatible">{t("sp.api.protocolOpenAiOption")}</option>
            <option value="gemini">Google Gemini API</option>
          </select>
        </label>
        <label className="vl-api-adv-field is-full">
          <span>API Base URL</span>
          <input
            className="text-input"
            style={{ fontFamily: "var(--mono)" }}
            aria-label="API Base URL"
            placeholder={t("sp.api.baseUrlPlaceholder")}
            value={apiBaseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            onBlur={onBaseUrlBlur}
          />
        </label>
        <label className="vl-api-adv-field is-full">
          <span>{t("sp.api.thoughtLevelsLabel")}</span>
          <input
            className="text-input"
            aria-label={t("sp.api.thoughtLevelsAria")}
            placeholder={t("sp.api.thoughtLevelsPlaceholder")}
            value={apiThoughtText}
            onChange={(e) => onApiThoughtTextChange(e.target.value)}
          />
        </label>
        <label className="vl-api-adv-field is-full">
          <span>{t("sp.api.customHeadersLabel")}</span>
          {storedHeaderKeys.length > 0 && (
            <div
              className="vl-rule-tags"
              role="group"
              aria-label={t("settings.secret.configuredHeadersLabel")}
            >
              {storedHeaderKeys.map((headerKey) => (
                <span key={headerKey} className="vl-rule-chip">
                  <code>
                    {headerKey}: {MASKED_SECRET}
                  </code>
                  <button
                    type="button"
                    className="vl-rule-chip-rm"
                    data-tooltip={t("settings.secret.removeHeaderAria", { name: headerKey })}
                    aria-label={t("settings.secret.removeHeaderAria", { name: headerKey })}
                    onClick={() => onRemoveStoredHeader(headerKey)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            className="sched-textarea"
            rows={2}
            autoComplete="off"
            spellCheck={false}
            aria-label={t("sp.api.customHeadersAria")}
            placeholder={
              storedHeaderKeys.length > 0
                ? t("settings.secret.addOrReplaceHeadersPlaceholder")
                : t("sp.api.customHeadersPlaceholder")
            }
            value={apiHeadersText}
            onChange={(e) => onApiHeadersTextChange(e.target.value)}
          />
        </label>
      </div>
    </details>
  );
}
