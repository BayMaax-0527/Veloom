import { ArrowLeft, Search } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { API_VENDOR_CATALOG, API_VENDOR_GROUPS, type ApiVendorPreset } from "./ApiProviderCatalog.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

export interface SettingsApiVendorPickerProps {
  vendorSearch: string;
  onVendorSearchChange: (value: string) => void;
  onCancel: () => void;
  onSelectPreset: (preset: ApiVendorPreset) => void;
}

export function SettingsApiVendorPicker({
  vendorSearch,
  onVendorSearchChange,
  onCancel,
  onSelectPreset,
}: SettingsApiVendorPickerProps) {
  const { t } = useT();
  const vendorQuery = vendorSearch.trim().toLowerCase();
  const filteredGroups = API_VENDOR_GROUPS.map((group) => ({
    ...group,
    items: API_VENDOR_CATALOG.filter((item) => {
      if (item.group !== group.id) return false;
      if (!vendorQuery) return true;
      return [item.label, item.name, item.description, item.baseUrl, item.keywords ?? "", ...item.models]
        .join(" ")
        .toLowerCase()
        .includes(vendorQuery);
    }),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="vl-api-inline-panel">
      <div className="vl-api-inline-head">
        <button type="button" className="vl-modal-text-btn" onClick={onCancel}>
          <ArrowLeft size={13} />
          <span>{t("sp.common.backToList")}</span>
        </button>
        <span className="vl-api-inline-title">{t("sp.api.pickVendorTitle")}</span>
        <div className="vl-api-search-pill">
          <Search size={13} />
          <input
            type="search"
            aria-label={t("sp.api.searchVendorAria")}
            placeholder={t("sp.api.searchVendorPlaceholder")}
            value={vendorSearch}
            onChange={(e) => onVendorSearchChange(e.target.value)}
          />
        </div>
      </div>

      <div className="vl-api-vendor-groups">
        {filteredGroups.map((group) => (
          <div className="vl-api-vendor-group" key={group.id}>
            <div className="vl-api-vendor-group-title">{group.label}</div>
            <div className="vl-api-vendor-grid">
              {group.items.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="vl-api-vendor-card"
                  onClick={() => onSelectPreset(preset)}
                >
                  <ProviderBrandIcon
                    brandId={preset.brandId ?? null}
                    provider={{
                      kind: "api",
                      id: `api:${preset.id}`,
                      label: preset.name || preset.label,
                      protocol: preset.protocol,
                      baseUrl: preset.baseUrl,
                    }}
                    size={18}
                    className="vl-engine-brand"
                  />
                  <div className="vl-api-vendor-card-body">
                    <strong>{preset.label}</strong>
                    <small>{preset.description}</small>
                  </div>
                </button>
              ))}
            </div>
          </div>
        ))}
        {filteredGroups.length === 0 && (
          <div className="vl-cli-empty-channels">{t("sp.api.noMatchingVendor")}</div>
        )}
      </div>
    </div>
  );
}
