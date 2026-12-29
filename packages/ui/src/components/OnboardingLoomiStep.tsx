import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import type { LoomiAppearanceConfig, LoomiAppearancePatch } from "@veloom/shared";
import { useMemo } from "react";
import { useT } from "../app/UseLocale.js";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import {
  getLoomiMouthLabel,
  getLoomiPaletteLabel,
  getLoomiSpeciesLabel,
  LOOMI_MOUTH_CATALOG,
  LOOMI_PALETTE_CATALOG,
  LOOMI_SPECIES_CATALOG,
} from "./LoomiCatalog.js";
import { TimePickerPopover } from "./TimePickerPopover.js";

const FEATURED_SPECIES_IDS = ["miu", "puff", "koko", "pip"] as const;

export interface OnboardingLoomiStepProps {
  active: boolean;
  loomiShortcutLabel: string;
  appearance: LoomiAppearanceConfig;
  loomBackgroundDeferred?: boolean;
  enableLoom: boolean;
  reminderMode: "instant" | "digest";
  digestTime: string;
  ownerName: string;
  saving: boolean;
  loaded: boolean;
  onPatchAppearance: (patch: LoomiAppearancePatch) => void;
  onToggleEnableLoom: (checked: boolean) => void;
  onChangeReminderMode: (mode: "instant" | "digest") => void;
  onChangeDigestTime: (time: string) => void;
  onChangeOwnerName: (name: string) => void;
}

export function OnboardingLoomiStep({
  active,
  loomiShortcutLabel,
  appearance,
  loomBackgroundDeferred,
  enableLoom,
  reminderMode,
  digestTime,
  ownerName,
  saving,
  loaded,
  onPatchAppearance,
  onToggleEnableLoom,
  onChangeReminderMode,
  onChangeDigestTime,
  onChangeOwnerName,
}: OnboardingLoomiStepProps) {
  const { locale, t } = useT();
  const featuredSpecies = useMemo(
    () =>
      FEATURED_SPECIES_IDS.map((id) => LOOMI_SPECIES_CATALOG.find((s) => s.id === id)).filter(
        (s): s is NonNullable<typeof s> => Boolean(s)
      ),
    []
  );

  const currentSpeciesMeta =
    LOOMI_SPECIES_CATALOG.find((s) => s.id === appearance.species) ?? LOOMI_SPECIES_CATALOG[0]!;
  const currentPaletteMeta =
    LOOMI_PALETTE_CATALOG.find((p) => p.id === appearance.palette) ?? LOOMI_PALETTE_CATALOG[0]!;
  const currentSpeciesName = getLoomiSpeciesLabel(currentSpeciesMeta, locale);
  const currentPaletteLabel = getLoomiPaletteLabel(currentPaletteMeta, locale);

  return (
    <>
      <div className="vl-onboarding-head">
        {active ? (
          <>
            <Dialog.Title className="vl-onboarding-title">{t("onboarding.step3Title")}</Dialog.Title>
            <Dialog.Description className="vl-onboarding-desc">
              {t("onboarding.step3DescPrefix")} <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd>{" "}
              {t("onboarding.step3DescSuffix")}
            </Dialog.Description>
          </>
        ) : (
          <>
            <h2 className="vl-onboarding-title">{t("onboarding.step3Title")}</h2>
            <p className="vl-onboarding-desc">
              {t("onboarding.step3DescPrefix")} <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd>{" "}
              {t("onboarding.step3DescSuffix")}
            </p>
          </>
        )}
      </div>

      <div className="vl-onboarding-group vl-onboarding-loomi-card">
        <div className="vl-onboarding-loomi-stage">
          <div className="vl-onboarding-loomi-preview">
            <LoomiAvatar
              species={appearance.species}
              palette={appearance.palette}
              mouth={appearance.mouth}
              size={52}
              showShadow={false}
            />
            <span className="vl-onboarding-loomi-caption">
              {currentSpeciesName} · {currentPaletteLabel}
            </span>
          </div>

          <div className="vl-onboarding-loomi-picker">
            <div
              className="vl-onboarding-species-grid"
              role="radiogroup"
              aria-label={t("onboarding.speciesAria")}
            >
              {featuredSpecies.map((sp) => {
                const isSelected = appearance.species === sp.id;
                return (
                  <button
                    key={sp.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`vl-onboarding-species-btn${isSelected ? " is-active" : ""}`}
                    onClick={() => onPatchAppearance({ species: sp.id })}
                  >
                    <LoomiAvatar
                      species={sp.id}
                      palette={appearance.palette}
                      mouth={appearance.mouth}
                      size={26}
                      showShadow={false}
                      animated={false}
                    />
                    <span>{getLoomiSpeciesLabel(sp, locale)}</span>
                  </button>
                );
              })}
            </div>

            <div className="vl-onboarding-loomi-bar">
              <div
                className="vl-onboarding-swatches"
                role="radiogroup"
                aria-label={t("onboarding.paletteAria")}
              >
                {LOOMI_PALETTE_CATALOG.map((pal) => {
                  const palLabel = getLoomiPaletteLabel(pal, locale);
                  return (
                    <button
                      key={pal.id}
                      type="button"
                      role="radio"
                      aria-checked={appearance.palette === pal.id}
                      aria-label={palLabel}
                      title={palLabel}
                      className="vl-onboarding-swatch-btn"
                      onClick={() => onPatchAppearance({ palette: pal.id })}
                    >
                      <LoomiSwatch palette={pal.id} selected={appearance.palette === pal.id} />
                    </button>
                  );
                })}
              </div>

              <div className="vl-onboarding-segmented" role="group" aria-label={t("onboarding.mouthAria")}>
                {LOOMI_MOUTH_CATALOG.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={appearance.mouth === m.id}
                    className="vl-onboarding-seg-tab"
                    onClick={() => onPatchAppearance({ mouth: m.id })}
                  >
                    {getLoomiMouthLabel(m, locale)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="vl-onboarding-group">
        <div className="vl-onboarding-row is-compact">
          <div className="vl-onboarding-row-copy">
            <div className="vl-onboarding-row-title">{t("onboarding.enableLoomTitle")}</div>
            <p className="vl-onboarding-row-sub">
              {loomBackgroundDeferred ? t("onboarding.enableLoomDeferred") : t("onboarding.enableLoomDesc")}
            </p>
          </div>
          <Switch.Root
            className="vl-switch"
            aria-label={t("onboarding.enableLoomTitle")}
            checked={enableLoom}
            disabled={saving || !loaded}
            onCheckedChange={onToggleEnableLoom}
          >
            <Switch.Thumb className="vl-switch-thumb" />
          </Switch.Root>
        </div>

        <div className={`vl-onboarding-row is-compact${enableLoom ? "" : " is-disabled"}`}>
          <div className="vl-onboarding-row-title">{t("onboarding.reminderCadence")}</div>
          <div className="vl-onboarding-inline-controls">
            <div
              className="vl-onboarding-segmented"
              role="group"
              aria-label={t("onboarding.reminderCadence")}
            >
              <button
                type="button"
                aria-pressed={reminderMode === "instant"}
                className="vl-onboarding-seg-tab"
                disabled={!enableLoom || saving || !loaded}
                onClick={() => onChangeReminderMode("instant")}
              >
                {t("onboarding.reminderInstant")}
              </button>
              <button
                type="button"
                aria-pressed={reminderMode === "digest"}
                className="vl-onboarding-seg-tab"
                disabled={!enableLoom || saving || !loaded}
                onClick={() => onChangeReminderMode("digest")}
              >
                {t("onboarding.reminderDigest")}
              </button>
            </div>
            {reminderMode === "digest" && (
              <TimePickerPopover
                ariaLabel={t("onboarding.reminderDigest")}
                value={digestTime}
                disabled={!enableLoom || saving || !loaded}
                onChange={onChangeDigestTime}
              />
            )}
          </div>
        </div>

        <div className="vl-onboarding-row is-compact">
          <label htmlFor="vl-onboarding-owner-name" className="vl-onboarding-row-title">
            {t("onboarding.ownerNameLabel")}{" "}
            <span className="vl-onboarding-optional">{t("common.optional")}</span>
          </label>
          <input
            id="vl-onboarding-owner-name"
            type="text"
            className="vl-onboarding-input is-inline"
            placeholder={t("onboarding.ownerNamePlaceholder")}
            value={ownerName}
            disabled={saving || !loaded}
            onChange={(e) => onChangeOwnerName(e.target.value)}
          />
        </div>
      </div>
    </>
  );
}
