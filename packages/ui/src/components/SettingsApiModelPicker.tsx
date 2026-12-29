import { isChatCandidate } from "@veloom/shared/ApiChatModels.js";
import { Check, Plus, Search, Star, X } from "lucide-react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";

export interface SettingsApiModelPickerProps {
  apiBaseUrl: string;
  selectedModels: string[];
  defaultModel: string;
  fetchedModels: string[];
  filteredFetchedModels: string[];
  modelSearch: string;
  manualModelInput: string;
  onModelSearchChange: (value: string) => void;
  onManualModelInputChange: (value: string) => void;
  onSetDefaultModel: (modelId: string) => void;
  onToggleModel: (modelId: string) => void;
  onSelectShownModels: () => void;
  onClearSelectedModels: () => void;
  onAddManualModels: () => void;
}

export function SettingsApiModelPicker({
  apiBaseUrl,
  selectedModels,
  defaultModel,
  fetchedModels,
  filteredFetchedModels,
  modelSearch,
  manualModelInput,
  onModelSearchChange,
  onManualModelInputChange,
  onSetDefaultModel,
  onToggleModel,
  onSelectShownModels,
  onClearSelectedModels,
  onAddManualModels,
}: SettingsApiModelPickerProps) {
  const { t } = useT();

  return (
    <div className="vl-settings-row vl-api-form-col">
      <div className="vl-api-field-head">
        <div className="vl-setting-label">
          {t("sp.api.enabledModelsLabel", { count: selectedModels.length })}
        </div>
        <span className="vl-api-field-tip">{t("sp.api.starToSetDefaultHint")}</span>
      </div>

      {selectedModels.length > 0 && !defaultModel && <p role="status">{t("sp.api.notChat")}</p>}
      <div className="vl-api-selected-chips" role="group" aria-label={t("sp.api.enabledModelsAria")}>
        {selectedModels.length === 0 ? (
          <span className="vl-rule-empty">{t("sp.api.noModelsSelected")}</span>
        ) : (
          selectedModels.map((modelId) => {
            const isDefault = defaultModel === modelId;
            return (
              <span key={modelId} className={`vl-api-model-chip${isDefault ? " is-default" : ""}`}>
                <button
                  type="button"
                  className={`vl-api-model-star${isDefault ? " is-active" : ""}`}
                  data-tooltip={
                    isDefault
                      ? t("sp.api.currentDefaultModel")
                      : t("sp.api.setDefaultModel", { model: modelId })
                  }
                  aria-label={
                    isDefault
                      ? t("sp.api.isDefaultModelAria", { model: modelId })
                      : t("sp.api.setDefaultModel", { model: modelId })
                  }
                  disabled={!isChatCandidate(apiBaseUrl, modelId)}
                  onClick={() => onSetDefaultModel(modelId)}
                >
                  <Star size={11} fill={isDefault ? "currentColor" : "none"} />
                </button>
                <code>{modelId}</code>
                <button
                  type="button"
                  className="vl-rule-chip-rm"
                  data-tooltip={t("sp.api.removeModel", { model: modelId })}
                  aria-label={t("sp.api.removeModel", { model: modelId })}
                  onClick={() => onToggleModel(modelId)}
                >
                  <X size={11} />
                </button>
              </span>
            );
          })
        )}
      </div>

      {fetchedModels.length > 0 && (
        <div className="vl-api-fetched-box">
          <div className="vl-api-fetched-bar">
            <div className="vl-api-search-pill is-compact">
              <Search size={12} />
              <input
                type="search"
                aria-label={t("sp.api.filterFetchedModelsAria")}
                placeholder={t("sp.api.searchAvailableModelsPlaceholder", {
                  count: fetchedModels.length,
                })}
                value={modelSearch}
                onChange={(e) => onModelSearchChange(e.target.value)}
              />
            </div>
            <button type="button" className="vl-modal-text-btn" onClick={onSelectShownModels}>
              {filteredFetchedModels.length > 30 ? t("sp.api.selectFirst30") : t("sp.api.selectAllShown")}
            </button>
            {selectedModels.length > 0 && (
              <button type="button" className="vl-modal-text-btn" onClick={onClearSelectedModels}>
                {t("sp.api.clearSelected")}
              </button>
            )}
          </div>
          <div className="vl-api-fetched-list" role="listbox" aria-label={t("sp.api.fetchedModelsListAria")}>
            {filteredFetchedModels.map((modelId) => {
              const checked = selectedModels.includes(modelId);
              return (
                <button
                  key={modelId}
                  type="button"
                  role="option"
                  aria-selected={checked}
                  className={`vl-api-fetched-item${checked ? " is-checked" : ""}`}
                  onClick={() => onToggleModel(modelId)}
                >
                  <span className="vl-api-fetched-check">{checked && <Check size={11} />}</span>
                  <code>{modelId}</code>
                </button>
              );
            })}
            {filteredFetchedModels.length === 0 && (
              <div className="vl-api-fetched-empty">
                {t("sp.api.noMatchingModel", { query: modelSearch })}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="vl-rule-input-row">
        <input
          type="text"
          className="text-input"
          style={{ fontFamily: "var(--mono)" }}
          aria-label={t("sp.api.manualModelAria")}
          placeholder={t("sp.api.manualModelPlaceholder")}
          value={manualModelInput}
          onChange={(e) => onManualModelInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onAddManualModels();
            }
          }}
        />
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={!manualModelInput.trim()}
          onClick={onAddManualModels}
        >
          <Plus size={13} />
          <span>{t("sp.api.add")}</span>
        </button>
      </div>
    </div>
  );
}
