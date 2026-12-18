import type { KeyboardEvent } from "react";
import { normalizeVeloAppearance, type VeloAppearanceConfig, type VeloAppearancePatch } from "@veloom/shared";
import { VeloAvatar, VeloSwatch } from "./VeloAvatar.js";
import {
  VELO_ICON_STYLE_CATALOG,
  VELO_MOUTH_CATALOG,
  VELO_PALETTE_CATALOG,
  VELO_SPECIES_CATALOG,
} from "./VeloCatalog.js";
import { VeloNavIcon } from "./VeloNavIcon.js";
import styles from "./VeloAppearancePicker.module.css";

export interface VeloAppearancePickerProps {
  value?: Partial<VeloAppearanceConfig> | null;
  onChange: (patch: VeloAppearancePatch) => void | Promise<unknown>;
}

const mouths = { smile: "◡", cat: "ω", none: "·" };

function navigate(event: KeyboardEvent<HTMLDivElement>, columns = 1) {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
  if (!step || !(event.target instanceof HTMLButtonElement)) return;
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const index = radios.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = radios[(index + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

export function VeloAppearancePicker({ value, onChange }: VeloAppearancePickerProps) {
  const appearance = normalizeVeloAppearance(value);
  const index = VELO_ICON_STYLE_CATALOG.findIndex((style) => style.id === appearance.iconStyle);
  const current = VELO_ICON_STYLE_CATALOG[index];
  const next = VELO_ICON_STYLE_CATALOG[(index + 1) % VELO_ICON_STYLE_CATALOG.length];
  return (
    <div className={styles.picker}>
      <div className={styles.header}>
        <strong>Loomi 形象</strong>
        <button
          className={styles.preview}
          type="button"
          aria-label={"切换侧栏图标，当前为" + current.label}
          title={"切换侧栏图标为" + next.label}
          onClick={() => void onChange({ iconStyle: next.id })}
        >
          <VeloNavIcon appearance={appearance} />
          {current.label}
        </button>
      </div>
      <div
        className={styles.species}
        role="radiogroup"
        aria-label="选择 Loomi 伙伴生物"
        onKeyDown={(event) => navigate(event, 4)}
      >
        {VELO_SPECIES_CATALOG.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            tabIndex={item.id === appearance.species ? 0 : -1}
            aria-checked={item.id === appearance.species}
            onClick={() => void onChange({ species: item.id })}
          >
            <VeloAvatar
              species={item.id}
              palette={appearance.palette}
              mouth={appearance.mouth}
              size={46}
              showShadow={false}
              animated={false}
            />
            {item.name}
          </button>
        ))}
      </div>
      <div className={styles.controls}>
        <div className={styles.swatches} role="radiogroup" aria-label="选择 Loomi 色系" onKeyDown={navigate}>
          {VELO_PALETTE_CATALOG.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              tabIndex={item.id === appearance.palette ? 0 : -1}
              aria-checked={item.id === appearance.palette}
              aria-label={item.label}
              title={item.label}
              onClick={() => void onChange({ palette: item.id })}
            >
              <VeloSwatch palette={item.id} selected={item.id === appearance.palette} />
            </button>
          ))}
        </div>
        <span className={styles.mouthLabel} aria-hidden="true">
          {VELO_MOUTH_CATALOG.find((item) => item.id === appearance.mouth)?.label}
        </span>
        <div className={styles.mouths} role="radiogroup" aria-label="头像嘴型" onKeyDown={navigate}>
          {VELO_MOUTH_CATALOG.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              tabIndex={item.id === appearance.mouth ? 0 : -1}
              aria-checked={item.id === appearance.mouth}
              aria-label={item.label}
              title={item.label}
              onClick={() => void onChange({ mouth: item.id })}
            >
              {mouths[item.id]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
