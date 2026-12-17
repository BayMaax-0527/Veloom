import { useState } from "react";
import {
  normalizeVeloAppearance,
  type VeloAppearanceConfig,
  type VeloAppearancePatch,
  type VeloAvatarState,
  type VeloPaletteId,
} from "@veloom/shared";
import { VeloAvatar } from "./VeloAvatar.js";
import {
  getVeloSpeciesMeta,
  VELO_ICON_STYLE_CATALOG,
  VELO_MOUTH_CATALOG,
  VELO_PALETTE_CATALOG,
  VELO_SPECIES_CATALOG,
  VELO_STATE_CATALOG,
} from "./VeloCatalog.js";
import { VeloNavIcon } from "./VeloNavIcon.js";
import styles from "./VeloAppearancePicker.module.css";

export interface VeloAppearancePickerProps {
  value?: Partial<VeloAppearanceConfig> | null;
  onChange: (patch: VeloAppearancePatch) => void | Promise<unknown>;
  variant?: "settings" | "popover";
  className?: string;
}

const SWATCH_CLASS: Record<VeloPaletteId, string> = {
  sky: styles.swatchSky,
  mint: styles.swatchMint,
  iris: styles.swatchIris,
  peach: styles.swatchPeach,
};

export function VeloAppearancePicker({
  value,
  onChange,
  variant = "settings",
  className,
}: VeloAppearancePickerProps) {
  const appearance = normalizeVeloAppearance(value);
  const [previewState, setPreviewState] = useState<VeloAvatarState>("idle");
  const activeMeta = getVeloSpeciesMeta(appearance.species);

  const emitPatch = (patch: VeloAppearancePatch) => {
    void onChange(patch);
  };

  if (variant === "popover") {
    return (
      <div className={[styles.picker, styles.pickerPopover, className ?? ""].filter(Boolean).join(" ")}>
        <div className={styles.popoverHeader}>
          <span className={styles.popoverTitle}>自定义 Velo 形象</span>
          <span className={styles.sidebarPillPreview}>
            <VeloNavIcon species={appearance.species} iconStyle={appearance.iconStyle} size={14} />
            <span>Velo</span>
          </span>
        </div>

        <div
          className={[styles.speciesGrid, styles.speciesGridCompact].join(" ")}
          role="radiogroup"
          aria-label="选择 Velo 伙伴生物"
        >
          {VELO_SPECIES_CATALOG.map((item) => {
            const active = item.id === appearance.species;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={`${item.name} ${item.enName}：${item.description}`}
                className={[
                  styles.speciesCard,
                  styles.speciesCardCompact,
                  active ? styles.speciesCardActive : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => emitPatch({ species: item.id })}
              >
                <VeloAvatar
                  species={item.id}
                  palette={appearance.palette}
                  mouth={appearance.mouth}
                  size={30}
                  showShadow={false}
                  animated={active}
                />
                <span className={[styles.speciesName, styles.speciesNameCompact].join(" ")}>{item.name}</span>
              </button>
            );
          })}
        </div>

        <div className={styles.popoverFooter}>
          <span className={styles.popoverLabel}>海玻璃色系</span>
          <div className={styles.swatchRow} role="radiogroup" aria-label="选择 Velo 色系">
            {VELO_PALETTE_CATALOG.map((pal) => {
              const active = pal.id === appearance.palette;
              return (
                <button
                  key={pal.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={pal.label}
                  title={pal.label}
                  className={[
                    styles.swatchDotOnly,
                    SWATCH_CLASS[pal.id],
                    active ? styles.swatchDotOnlyActive : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => emitPatch({ palette: pal.id })}
                />
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={[styles.picker, styles.pickerSettings, className ?? ""].filter(Boolean).join(" ")}>
      {/* Live animated preview stage */}
      <div className={styles.previewStage}>
        <div className={styles.previewLeft}>
          <div className={styles.previewAvatarFrame}>
            <VeloAvatar
              appearance={appearance}
              state={previewState}
              size={52}
              label={`Velo 当前形象：${activeMeta.name}`}
            />
          </div>
          <div className={styles.previewMeta}>
            <div className={styles.previewTitleRow}>
              <span className={styles.previewName}>{activeMeta.name}</span>
              <span className={styles.previewEn}>{activeMeta.enName}</span>
              <span className={styles.sidebarPillPreview} aria-label="16px 侧边栏图标预览">
                <VeloNavIcon species={appearance.species} iconStyle={appearance.iconStyle} size={16} />
                <span>Velo</span>
                <span className={styles.sidebarPillCaption}>16px</span>
              </span>
            </div>
            <p className={styles.previewDesc}>{activeMeta.description}</p>
          </div>
        </div>

        <div className={styles.previewRight}>
          <div className="vl-segmented" role="tablist" aria-label="预览 Velo 活态动效">
            {VELO_STATE_CATALOG.map((st) => (
              <button
                key={st.id}
                type="button"
                role="tab"
                aria-selected={previewState === st.id}
                className="vl-segmented-tab"
                onClick={() => setPreviewState(st.id)}
              >
                <span>{st.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 8-creature spirit grid */}
      <div className={styles.speciesGrid} role="radiogroup" aria-label="选择 Velo 伙伴生物">
        {VELO_SPECIES_CATALOG.map((item) => {
          const active = item.id === appearance.species;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={[styles.speciesCard, active ? styles.speciesCardActive : ""]
                .filter(Boolean)
                .join(" ")}
              onClick={() => emitPatch({ species: item.id })}
            >
              <VeloAvatar
                species={item.id}
                palette={appearance.palette}
                mouth={appearance.mouth}
                state={active ? previewState : "idle"}
                size={42}
                showShadow
                animated={active}
              />
              <span className={styles.speciesName}>{item.name}</span>
              <span className={styles.speciesTag}>{item.tag}</span>
            </button>
          );
        })}
      </div>

      {/* Color palette, mouth style & 16px icon controls */}
      <div className={styles.controlsList}>
        <div className={styles.controlRow}>
          <div className={styles.controlLabel}>
            <span className={styles.controlTitle}>海玻璃色系</span>
            <span className={styles.controlHint}>柔和低饱和通透材质，自动适配浅色与深色模式</span>
          </div>
          <div className={styles.swatchRow} role="radiogroup" aria-label="海玻璃色系">
            {VELO_PALETTE_CATALOG.map((pal) => {
              const active = pal.id === appearance.palette;
              return (
                <button
                  key={pal.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={[styles.swatchButton, active ? styles.swatchButtonActive : ""]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => emitPatch({ palette: pal.id })}
                >
                  <span className={[styles.swatchDot, SWATCH_CLASS[pal.id]].join(" ")} aria-hidden="true" />
                  <span>{pal.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.controlRow}>
          <div className={styles.controlLabel}>
            <span className={styles.controlTitle}>头像嘴型</span>
            <span className={styles.controlHint}>自定义大头像表情神态（雪团雀默认保留迷你喙点）</span>
          </div>
          <div className="vl-segmented" role="tablist" aria-label="头像嘴型">
            {VELO_MOUTH_CATALOG.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={appearance.mouth === item.id}
                className="vl-segmented-tab"
                onClick={() => emitPatch({ mouth: item.id })}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={styles.controlRow}>
          <div className={styles.controlLabel}>
            <span className={styles.controlTitle}>16px 侧边栏图标风格</span>
            <span className={styles.controlHint}>与所选伙伴轮廓联动，保持单色线性清晰度</span>
          </div>
          <div className="vl-segmented" role="tablist" aria-label="16px 侧边栏图标风格">
            {VELO_ICON_STYLE_CATALOG.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={appearance.iconStyle === item.id}
                className="vl-segmented-tab"
                onClick={() => emitPatch({ iconStyle: item.id })}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
