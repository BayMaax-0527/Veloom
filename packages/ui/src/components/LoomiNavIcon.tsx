import {
  DEFAULT_LOOMI_APPEARANCE,
  type LoomiAppearanceConfig,
  type LoomiIconStyle,
  type LoomiSpeciesId,
} from "@veloom/shared";
import { getLoomiSpeciesMeta } from "./LoomiCatalog.js";

export interface LoomiNavIconProps {
  species?: LoomiSpeciesId;
  iconStyle?: LoomiIconStyle;
  /** Convenience shorthand that supplies defaults for species/iconStyle when individual props are omitted. */
  appearance?: Partial<LoomiAppearanceConfig>;
  size?: number;
  strokeWidth?: number;
  className?: string;
}

function renderSilhouette(species: LoomiSpeciesId) {
  switch (species) {
    case "miu":
      return (
        <path d="M6.8 5 C8.5 4.8, 9.8 7, 12 7 C14.2 7, 15.5 4.8, 17.2 5 C19 5.6, 20 9.8, 20 13.8 C20 18.2, 16.5 20.5, 12 20.5 C7.5 20.5, 4 18.2, 4 13.8 C4 9.8, 5 5.6, 6.8 5 Z" />
      );
    case "puff":
      return (
        <>
          <path d="M8.6 8.8 C7.4 5.2, 8 3, 9.7 3.2 C11 3.4, 11.4 5.8, 11 8.2" />
          <path d="M13.5 8.3 C14.5 5.2, 16.6 3.2, 18.1 4.1 C19.4 4.9, 18 7.5, 16.1 9.3" />
          <path d="M5 14.5 C5 10.6, 8 8.2, 12 8.2 C16 8.2, 19 10.6, 19 14.5 C19 18.4, 16 20.5, 12 20.5 C8 20.5, 5 18.4, 5 14.5 Z" />
        </>
      );
    case "koko":
      return (
        <>
          <path d="M6.1 9.5 A2.6 2.6 0 1 1 9.6 7.1" />
          <path d="M14.4 7.1 A2.6 2.6 0 1 1 17.9 9.5" />
          <path d="M5 13.8 C5 9.6, 8.2 6.8, 12 6.8 C15.8 6.8, 19 9.6, 19 13.8 C19 18.2, 15.8 20.5, 12 20.5 C8.2 20.5, 5 18.2, 5 13.8 Z" />
        </>
      );
    case "pip":
      return (
        <>
          <path d="M11.4 6.5 C11.4 4.5, 12.8 3.6, 14 4.2" />
          <path d="M5 13.5 C5 9.4, 8 6.6, 12 6.6 C16 6.6, 19 9.4, 19 13.5 C19 17.8, 16 20.4, 12 20.4 C8 20.4, 5 17.8, 5 13.5 Z" />
          <path d="M5 12.2 C3.4 13.2, 3.4 15.4, 5.2 16.2" />
          <path d="M19 12.2 C20.6 13.2, 20.6 15.4, 18.8 16.2" />
        </>
      );
    case "nori":
      return (
        <>
          <circle cx={11} cy={4.4} r={1.15} fill="currentColor" stroke="none" />
          <path d="M4 14.2 C4 10, 7.2 7.8, 11.4 8 C14.8 8.2, 17 10.6, 17.2 14.2 C17.3 15.8, 18.8 15.6, 20.2 13.6 C20.8 15.6, 19.6 18.2, 17.2 19 C15.4 20.4, 13 21, 10.2 21 C6.4 21, 4 18.4, 4 14.2 Z" />
        </>
      );
    case "mori":
      return (
        <>
          <path d="M12 8.2 C12 5.6, 13.4 4, 16.2 4.2 C16 6.6, 14.4 7.8, 12 8.2 Z" />
          <path d="M5.5 14.4 C5.5 10.6, 8.4 8.2, 12 8.2 C15.6 8.2, 18.5 10.6, 18.5 14.4 C18.5 18.4, 15.6 20.6, 12 20.6 C8.4 20.6, 5.5 18.4, 5.5 14.4 Z" />
        </>
      );
    case "bloop":
      return (
        <>
          <path d="M5 14.2 C5 8.5, 8 4.8, 12 4.8 C16 4.8, 19 8.5, 19 14.2 C19 15.5, 17.5 16.2, 16.2 15.6 C14.8 15, 13.4 16.2, 12 16.2 C10.6 16.2, 9.2 15, 7.8 15.6 C6.5 16.2, 5 15.5, 5 14.2 Z" />
          <path d="M8.5 18.2 L8.2 20.4" />
          <path d="M12 18.4 L12 20.8" />
          <path d="M15.5 18.2 L15.8 20.4" />
        </>
      );
    case "foxy":
      return (
        <>
          <path d="M5.4 4.5 C7.5 4.4, 9.4 6.8, 12 7 C14.6 6.8, 16.5 4.4, 18.6 4.5 C19.8 6, 19.6 10.2, 19.2 13.8 C18.6 18, 15.8 20.4, 12 20.4 C8.2 20.4, 5.4 18, 4.8 13.8 C4.4 10.2, 4.2 6, 5.4 4.5 Z" />
          <path d="M18.4 17.6 C20.4 17, 21.4 14.8, 20.5 12.8" />
        </>
      );
  }
}

// Center each silhouette in the same optical footprint as the adjacent Lucide icons.
// The SVG still occupies a 16px column. Compensate stroke weight for the tighter viewBox.
const opticalBounds: Record<LoomiSpeciesId, [cx: number, cy: number, side: number]> = {
  miu: [12, 12.7, 19.2],
  puff: [12, 11.8, 21],
  koko: [12, 12.5, 19.2],
  pip: [12, 12.2, 19.6],
  nori: [12.1, 12.6, 20.4],
  mori: [12, 12.4, 19.6],
  bloop: [12, 12.8, 19.2],
  foxy: [12.7, 12.5, 19.6],
};

export function LoomiNavIcon({
  species,
  iconStyle,
  appearance,
  size = 16,
  strokeWidth = 1.75,
  className,
}: LoomiNavIconProps) {
  const resolvedSpecies = species ?? appearance?.species ?? DEFAULT_LOOMI_APPEARANCE.species;
  const resolvedIconStyle = iconStyle ?? appearance?.iconStyle ?? DEFAULT_LOOMI_APPEARANCE.iconStyle;
  const meta = getLoomiSpeciesMeta(resolvedSpecies);
  const [x, y, side] = opticalBounds[meta.id];
  const cx = meta.iconEyeCx ?? 12;
  const ey = meta.iconEyeY;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox={`${x - side / 2} ${y - side / 2} ${side} ${side}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={(strokeWidth * side) / 24}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-loomi-species={resolvedSpecies}
      data-loomi-icon-style={resolvedIconStyle}
      aria-hidden="true"
    >
      {renderSilhouette(resolvedSpecies)}

      {resolvedIconStyle === "eyes" &&
        (meta.isBird ? (
          <>
            <circle cx={cx - 2.6} cy={ey - 0.2} r={1.05} fill="currentColor" stroke="none" />
            <circle cx={cx + 2.6} cy={ey - 0.2} r={1.05} fill="currentColor" stroke="none" />
            <path
              d={`M${cx - 0.9} ${ey + 1.5} L${cx} ${ey + 2.4} L${cx + 0.9} ${ey + 1.5}`}
              strokeWidth={1.4}
            />
          </>
        ) : (
          <>
            <circle cx={cx - 2.5} cy={ey} r={1.1} fill="currentColor" stroke="none" />
            <circle cx={cx + 2.5} cy={ey} r={1.1} fill="currentColor" stroke="none" />
          </>
        ))}

      {resolvedIconStyle === "smile" && (
        <path d={`M${cx - 2.2} ${ey + 0.6} Q${cx} ${ey + 1.9} ${cx + 2.2} ${ey + 0.6}`} strokeWidth={1.45} />
      )}
    </svg>
  );
}
