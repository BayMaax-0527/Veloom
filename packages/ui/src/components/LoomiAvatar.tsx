import { useId } from "react";
import {
  DEFAULT_LOOMI_APPEARANCE,
  type LoomiAppearanceConfig,
  type LoomiAvatarState,
  type LoomiMouthStyle,
  type LoomiPaletteId,
  type LoomiSpeciesId,
} from "@veloom/shared";
import { getLoomiSpeciesMeta, type LoomiSpeciesMeta } from "./LoomiCatalog.js";
import styles from "./LoomiAvatar.module.css";

export interface LoomiAvatarProps {
  species?: LoomiSpeciesId;
  palette?: LoomiPaletteId;
  mouth?: LoomiMouthStyle;
  /** Convenience shorthand that supplies defaults for species/palette/mouth when individual props are omitted. */
  appearance?: Partial<LoomiAppearanceConfig>;
  state?: LoomiAvatarState;
  size?: number;
  showShadow?: boolean;
  animated?: boolean;
  className?: string;
  label?: string;
}

const PALETTE_CLASS: Record<LoomiPaletteId, string> = {
  sky: styles.paletteSky,
  mint: styles.paletteMint,
  iris: styles.paletteIris,
  peach: styles.palettePeach,
};

/** Draw the colour and selection ring inside one viewport, clear of its edges. */
export function LoomiSwatch({ palette, selected }: { palette: LoomiPaletteId; selected: boolean }) {
  const gradient = useId();
  return (
    <svg className={PALETTE_CLASS[palette]} aria-hidden="true" width="30" height="30" viewBox="0 0 30 30">
      <defs>
        <linearGradient id={gradient} x1="6" y1="6" x2="24" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--loomi-s0)" />
          <stop offset="48%" stopColor="var(--loomi-s1)" />
          <stop offset="100%" stopColor="var(--loomi-s2)" />
        </linearGradient>
      </defs>
      <circle cx="15" cy="15" r="11" fill={`url(#${gradient})`} />
      {selected && (
        <circle cx="15" cy="15" r="13.5" stroke="var(--vl-accent)" strokeWidth="1.5" fill="none" />
      )}
    </svg>
  );
}

const STATE_CLASS: Record<LoomiAvatarState, string> = {
  idle: styles.stateIdle,
  thinking: styles.stateThinking,
  alert: styles.stateAlert,
};

function renderMouth(meta: LoomiSpeciesMeta, mouth: LoomiMouthStyle, state: LoomiAvatarState) {
  const cx = meta.eyeCx ?? 32;
  const y = meta.mouthY;

  if (meta.isBird) {
    if (state === "thinking") {
      return (
        <path
          d={`M${cx - 2.1} ${y} Q${cx} ${y - 1.3} ${cx + 2.1} ${y} Q${cx} ${y + 2.2} ${cx - 2.1} ${y} Z`}
          fill="var(--vl-loomi-beak)"
        />
      );
    }
    if (mouth === "none") {
      return <circle cx={cx} cy={y + 0.5} r={1.45} fill="var(--vl-loomi-beak)" />;
    }
    if (mouth === "cat") {
      return (
        <path
          d={`M${cx - 2.7} ${y - 0.1} Q${cx} ${y - 1.9} ${cx + 2.7} ${y - 0.1} Q${cx + 1.1} ${y + 2.3} ${cx} ${y + 1.4} Q${cx - 1.1} ${y + 2.3} ${cx - 2.7} ${y - 0.1} Z`}
          fill="var(--vl-loomi-beak)"
        />
      );
    }
    return (
      <path
        d={`M${cx - 2.4} ${y - 0.2} Q${cx} ${y - 1.4} ${cx + 2.4} ${y - 0.2} Q${cx} ${y + 2.8} ${cx - 2.4} ${y - 0.2} Z`}
        fill="var(--vl-loomi-beak)"
      />
    );
  }

  if (mouth === "none") return null;

  if (state === "thinking") {
    return <circle cx={cx} cy={y + 0.6} r={1.25} fill="var(--loomi-eye)" fillOpacity={0.72} />;
  }

  if (mouth === "cat") {
    return (
      <path
        d={`M${cx - 3.3} ${y} Q${cx - 1.65} ${y + 1.8} ${cx} ${y - 0.15} Q${cx + 1.65} ${y + 1.8} ${cx + 3.3} ${y}`}
        stroke="var(--loomi-eye)"
        strokeWidth={1.45}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={0.88}
        fill="none"
      />
    );
  }

  return (
    <path
      d={`M${cx - 2.7} ${y} Q${cx} ${y + 1.85} ${cx + 2.7} ${y}`}
      stroke="var(--loomi-eye)"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeOpacity={0.88}
      fill="none"
    />
  );
}

function renderFace(meta: LoomiSpeciesMeta, mouth: LoomiMouthStyle, state: LoomiAvatarState) {
  const cx = meta.eyeCx ?? 32;
  const lx = cx - meta.eyeSpread;
  const rx = cx + meta.eyeSpread;
  const ey = meta.eyeY;
  const cheekY = ey + 3.4;

  return (
    <g className={styles.face}>
      {state === "alert" ? (
        <>
          <path
            d={`M${lx - 2.3} ${ey + 0.6} Q${lx} ${ey - 2.2} ${lx + 2.3} ${ey + 0.6}`}
            stroke="var(--loomi-eye)"
            strokeWidth={2}
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={`M${rx - 2.3} ${ey + 0.6} Q${rx} ${ey - 2.2} ${rx + 2.3} ${ey + 0.6}`}
            stroke="var(--loomi-eye)"
            strokeWidth={2}
            strokeLinecap="round"
            fill="none"
          />
        </>
      ) : (
        <>
          <g className={styles.eye}>
            <circle cx={lx} cy={ey} r={2.35} fill="var(--loomi-eye)" />
            <circle
              cx={lx - 0.72}
              cy={ey - 0.75}
              r={0.75}
              fill="var(--vl-loomi-specular)"
              fillOpacity={0.92}
            />
          </g>
          <g className={styles.eye}>
            <circle cx={rx} cy={ey} r={2.35} fill="var(--loomi-eye)" />
            <circle
              cx={rx - 0.72}
              cy={ey - 0.75}
              r={0.75}
              fill="var(--vl-loomi-specular)"
              fillOpacity={0.92}
            />
          </g>
        </>
      )}
      <ellipse cx={lx - 3.3} cy={cheekY} rx={2.4} ry={1.25} fill="var(--loomi-cheek)" fillOpacity={0.34} />
      <ellipse cx={rx + 3.3} cy={cheekY} rx={2.4} ry={1.25} fill="var(--loomi-cheek)" fillOpacity={0.34} />
      {renderMouth(meta, mouth, state)}
    </g>
  );
}

function renderBody(species: LoomiSpeciesId, bgUrl: string) {
  switch (species) {
    case "miu":
      return (
        <>
          <path
            d="M19 13 C22.5 11.8, 26 16.5, 32 16.8 C38 16.5, 41.5 11.8, 45 13 C48.8 14.5, 51 23.8, 51 34 C51 45.4, 42.8 52.5, 32 52.5 C21.2 52.5, 13 45.4, 13 34 C13 23.8, 15.2 14.5, 19 13 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <path
            d="M20 15.5 C21.5 15, 23 17, 23.5 19.5 C21 19.5, 19.2 18.2, 20 15.5 Z"
            fill="var(--loomi-inner)"
            fillOpacity={0.32}
          />
          <path
            d="M44 15.5 C42.5 15, 41 17, 40.5 19.5 C43 19.5, 44.8 18.2, 44 15.5 Z"
            fill="var(--loomi-inner)"
            fillOpacity={0.32}
          />
          <ellipse
            cx={24}
            cy={22.5}
            rx={6.2}
            ry={3.2}
            transform="rotate(-18 24 22.5)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.52}
          />
          <ellipse cx={32} cy={48.5} rx={9} ry={2.6} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );

    case "puff":
      return (
        <>
          <path
            d="M22.5 23.5 C19.5 13.5, 21 6.5, 25 6.8 C28.5 7, 29.2 14, 28.2 22 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={1}
          />
          <path
            className={styles.earRight}
            d="M35.5 22.5 C37.2 13.2, 42 7.2, 46.2 9.2 C49.5 10.8, 46.5 18.2, 41.2 24.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={1}
          />
          <path
            d="M32 19.8 C43.2 19.8, 50.2 27.2, 50.2 36.8 C50.2 46.8, 42.5 53, 32 53 C21.5 53, 13.8 46.8, 13.8 36.8 C13.8 27.2, 20.8 19.8, 32 19.8 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <ellipse
            cx={24.5}
            cy={25.8}
            rx={6}
            ry={3}
            transform="rotate(-18 24.5 25.8)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.52}
          />
          <ellipse cx={32} cy={49.2} rx={8.5} ry={2.4} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );

    case "koko":
      return (
        <>
          <circle
            cx={19.2}
            cy={19}
            r={6.4}
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={1}
          />
          <circle
            cx={44.8}
            cy={19}
            r={6.4}
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={1}
          />
          <circle cx={19.2} cy={19} r={3} fill="var(--loomi-inner)" fillOpacity={0.32} />
          <circle cx={44.8} cy={19} r={3} fill="var(--loomi-inner)" fillOpacity={0.32} />
          <path
            d="M32 16.5 C43.5 16.5, 50.8 24, 50.8 34.8 C50.8 45.8, 42.6 52.8, 32 52.8 C21.4 52.8, 13.2 45.8, 13.2 34.8 C13.2 24, 20.5 16.5, 32 16.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <ellipse
            cx={24.5}
            cy={23.2}
            rx={6.5}
            ry={3.2}
            transform="rotate(-18 24.5 23.2)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.52}
          />
          <ellipse cx={32} cy={49} rx={8.8} ry={2.5} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );

    case "pip":
      return (
        <>
          <path
            className={styles.wingLeft}
            d="M15.2 31.5 C9.2 33.2, 9.2 40.5, 15.8 42.2 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={0.9}
          />
          <path
            className={styles.wingRight}
            d="M48.8 31.5 C54.8 33.2, 54.8 40.5, 48.2 42.2 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={0.9}
          />
          <path
            d="M30 16.5 C29.5 11.5, 33 9.2, 35.8 11 C34.5 12.6, 33.8 14.5, 34 16.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.7}
            strokeWidth={0.9}
          />
          <path
            d="M32 16 C43 16, 50 23.8, 50 34.5 C50 45.2, 42.2 52.5, 32 52.5 C21.8 52.5, 14 45.2, 14 34.5 C14 23.8, 21 16, 32 16 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.78}
            strokeWidth={1.1}
          />
          <ellipse
            cx={24.5}
            cy={23}
            rx={6.2}
            ry={3.2}
            transform="rotate(-20 24.5 23)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.56}
          />
          <ellipse cx={32} cy={48.8} rx={8.8} ry={2.6} fill="var(--vl-loomi-specular)" fillOpacity={0.32} />
        </>
      );

    case "nori":
      return (
        <>
          <g className={styles.spoutDrop}>
            <path
              d="M30 6.5 C31.8 9.2, 33 10.6, 32.8 12.2 C32.6 13.8, 31.4 14.5, 30 14.5 C28.6 14.5, 27.4 13.8, 27.2 12.2 C27 10.6, 28.2 9.2, 30 6.5 Z"
              fill="var(--loomi-s1)"
              stroke="var(--vl-loomi-rim)"
              strokeOpacity={0.8}
              strokeWidth={0.8}
            />
          </g>
          <path
            d="M13 35.5 C13 24, 21.2 18, 31.8 18.5 C40.2 19, 45.5 24.8, 45.8 34.2 C46 39, 49.5 38.2, 53 33.6 C54.6 37.8, 52.6 43.8, 46.8 46.2 C42.4 50.4, 36 52.6, 28.8 52.6 C19 52.6, 13 46, 13 35.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <ellipse
            cx={23.5}
            cy={25}
            rx={6.2}
            ry={3}
            transform="rotate(-20 23.5 25)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.54}
          />
          <ellipse cx={29} cy={49} rx={8.5} ry={2.4} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );

    case "mori":
      return (
        <>
          <g className={styles.sprout}>
            <path
              d="M32 18.8 C32 14, 33 11, 35 9.5"
              stroke="var(--vl-loomi-sprout-stem)"
              strokeWidth={2}
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M33.2 12.5 C37.5 7.5, 44 8.2, 43.2 12.6 C42.6 16, 36.8 15.6, 33.2 12.5 Z"
              fill="var(--vl-loomi-sprout-leaf)"
              stroke="var(--vl-loomi-rim)"
              strokeOpacity={0.65}
              strokeWidth={0.8}
            />
            <path
              d="M32 14 C28.5 10.6, 24.4 11.4, 25.4 14.2 C26.2 16.4, 29.8 15.8, 32 14 Z"
              fill="var(--vl-loomi-sprout-bud)"
              stroke="var(--vl-loomi-rim)"
              strokeOpacity={0.6}
              strokeWidth={0.7}
            />
          </g>
          <path
            d="M32 18.5 C42.5 18.5, 49.5 26, 49.5 36.2 C49.5 46.4, 42 53, 32 53 C22 53, 14.5 46.4, 14.5 36.2 C14.5 26, 21.5 18.5, 32 18.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <ellipse
            cx={24.5}
            cy={25.5}
            rx={6}
            ry={3}
            transform="rotate(-18 24.5 25.5)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.52}
          />
          <ellipse cx={32} cy={49.2} rx={8.5} ry={2.4} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );

    case "bloop":
      return (
        <>
          <g className={styles.tendrils}>
            <path
              d="M23 41 C21.5 45.8, 24.5 49, 22.8 53"
              stroke="var(--loomi-s2)"
              strokeOpacity={0.62}
              strokeWidth={3.2}
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M32 41 C33.5 46, 30.5 50, 32 54.2"
              stroke="var(--loomi-s2)"
              strokeOpacity={0.72}
              strokeWidth={3.4}
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M41 41 C42.5 45.8, 39.5 49, 41.2 53"
              stroke="var(--loomi-s2)"
              strokeOpacity={0.62}
              strokeWidth={3.2}
              strokeLinecap="round"
              fill="none"
            />
          </g>
          <path
            d="M14.5 35.5 C14.5 21.8, 22 13.5, 32 13.5 C42 13.5, 49.5 21.8, 49.5 35.5 C49.5 39.2, 46.2 41, 43.2 40.2 C40.5 39.4, 38.8 42, 36 42 C33.4 42, 32 39.6, 29.5 39.6 C27 39.6, 25.5 42, 23 42 C20.2 42, 19 39.4, 16.8 40 C15.2 40.3, 14.5 38.2, 14.5 35.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.78}
            strokeWidth={1.1}
          />
          <ellipse
            cx={24.5}
            cy={21}
            rx={6.2}
            ry={3.2}
            transform="rotate(-22 24.5 21)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.56}
          />
        </>
      );

    case "foxy":
      return (
        <>
          <path
            className={styles.tail}
            d="M45.5 46 C53.5 45.5, 58.2 38.5, 55.2 31.2 C52.8 33.8, 50.6 34.8, 47.5 36.2 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1}
          />
          <path
            d="M15.8 10.5 C20.2 10, 25 15.8, 32 16.2 C39 15.8, 43.8 10, 48.2 10.5 C50.8 13, 50.2 23.5, 49.2 32.8 C48 44.2, 41.2 51.8, 32 51.8 C22.8 51.8, 16 44.2, 14.8 32.8 C13.8 23.5, 13.2 13, 15.8 10.5 Z"
            fill={bgUrl}
            stroke="var(--vl-loomi-rim)"
            strokeOpacity={0.75}
            strokeWidth={1.1}
          />
          <path
            d="M17.8 13.5 C20 13.5, 22.2 16.2, 23 19 C20 19.2, 17.5 17.2, 17.8 13.5 Z"
            fill="var(--loomi-inner)"
            fillOpacity={0.38}
          />
          <path
            d="M46.2 13.5 C44 13.5, 41.8 16.2, 41 19 C44 19.2, 46.5 17.2, 46.2 13.5 Z"
            fill="var(--loomi-inner)"
            fillOpacity={0.38}
          />
          <ellipse
            cx={24.5}
            cy={22.8}
            rx={6}
            ry={3}
            transform="rotate(-18 24.5 22.8)"
            fill="var(--vl-loomi-specular)"
            fillOpacity={0.52}
          />
          <ellipse cx={32} cy={48} rx={8.2} ry={2.4} fill="var(--vl-loomi-specular)" fillOpacity={0.28} />
        </>
      );
  }
}

export function LoomiAvatar({
  species,
  palette,
  mouth,
  appearance,
  state = "idle",
  size = 36,
  showShadow = true,
  animated = true,
  className,
  label,
}: LoomiAvatarProps) {
  const uid = useId();
  const resolvedSpecies = species ?? appearance?.species ?? DEFAULT_LOOMI_APPEARANCE.species;
  const resolvedPalette = palette ?? appearance?.palette ?? DEFAULT_LOOMI_APPEARANCE.palette;
  const resolvedMouth = mouth ?? appearance?.mouth ?? DEFAULT_LOOMI_APPEARANCE.mouth;
  const meta = getLoomiSpeciesMeta(resolvedSpecies);

  const bgGradId = `loomi-bg-${uid}`;
  const shGradId = `loomi-sh-${uid}`;
  const rootClass = [
    styles.root,
    PALETTE_CLASS[resolvedPalette],
    STATE_CLASS[state],
    animated ? "" : styles.static,
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const svg = (
    <svg
      className={styles.svg}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgGradId} x1="16" y1="8" x2="48" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--loomi-s0)" />
          <stop offset="48%" stopColor="var(--loomi-s1)" />
          <stop offset="100%" stopColor="var(--loomi-s2)" />
        </linearGradient>
        {showShadow && (
          <radialGradient id={shGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--loomi-shadow)" stopOpacity={0.3} />
            <stop offset="100%" stopColor="var(--loomi-shadow)" stopOpacity={0} />
          </radialGradient>
        )}
      </defs>

      {showShadow && (
        <ellipse className={styles.shadow} cx={32} cy={57} rx={13} ry={2.6} fill={`url(#${shGradId})`} />
      )}

      <g className={styles.body}>
        {renderBody(resolvedSpecies, `url(#${bgGradId})`)}
        {renderFace(meta, resolvedMouth, state)}
      </g>

      <g className={styles.alertBadge}>
        <circle className={styles.alertRing} cx={52} cy={13} r={4} fill="var(--vl-loomi-alert-dot)" />
        <circle cx={52} cy={13} r={3.2} fill="var(--vl-loomi-alert-dot)" />
      </g>
    </svg>
  );

  return label ? (
    <span
      className={rootClass}
      data-loomi-species={resolvedSpecies}
      data-loomi-palette={resolvedPalette}
      data-loomi-state={state}
      role="img"
      aria-label={label}
    >
      {svg}
    </span>
  ) : (
    <span
      className={rootClass}
      data-loomi-species={resolvedSpecies}
      data-loomi-palette={resolvedPalette}
      data-loomi-state={state}
      aria-hidden="true"
    >
      {svg}
    </span>
  );
}
