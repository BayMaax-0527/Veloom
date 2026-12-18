export const VELO_SPECIES_IDS = ["miu", "puff", "koko", "pip", "nori", "mori", "bloop", "foxy"] as const;

export type VeloSpeciesId = (typeof VELO_SPECIES_IDS)[number];

export const VELO_PALETTE_IDS = ["sky", "mint", "iris", "peach"] as const;

export type VeloPaletteId = (typeof VELO_PALETTE_IDS)[number];

export const VELO_MOUTH_STYLES = ["smile", "cat", "none"] as const;

export type VeloMouthStyle = (typeof VELO_MOUTH_STYLES)[number];

export const VELO_ICON_STYLES = ["eyes", "smile", "clean"] as const;

export type VeloIconStyle = (typeof VELO_ICON_STYLES)[number];

export type VeloAvatarState = "idle" | "thinking" | "alert";

export const DEFAULT_VELO_NAME = "Loomi";

export const MAX_VELO_NAME_LENGTH = 20;

export interface VeloAppearanceConfig {
  species: VeloSpeciesId;
  palette: VeloPaletteId;
  mouth: VeloMouthStyle;
  iconStyle: VeloIconStyle;
  name?: string;
}

export type VeloAppearancePatch = Partial<VeloAppearanceConfig>;

export const DEFAULT_VELO_APPEARANCE: VeloAppearanceConfig = {
  species: "miu",
  palette: "sky",
  mouth: "smile",
  iconStyle: "eyes",
};

const SPECIES_SET = new Set<string>(VELO_SPECIES_IDS);
const PALETTE_SET = new Set<string>(VELO_PALETTE_IDS);
const MOUTH_SET = new Set<string>(VELO_MOUTH_STYLES);
const ICON_STYLE_SET = new Set<string>(VELO_ICON_STYLES);

export function isVeloSpeciesId(value: unknown): value is VeloSpeciesId {
  return typeof value === "string" && SPECIES_SET.has(value);
}

export function isVeloPaletteId(value: unknown): value is VeloPaletteId {
  return typeof value === "string" && PALETTE_SET.has(value);
}

export function isVeloMouthStyle(value: unknown): value is VeloMouthStyle {
  return typeof value === "string" && MOUTH_SET.has(value);
}

export function isVeloIconStyle(value: unknown): value is VeloIconStyle {
  return typeof value === "string" && ICON_STYLE_SET.has(value);
}

export function normalizeVeloName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const clamped = Array.from(cleaned).slice(0, MAX_VELO_NAME_LENGTH).join("").trim();
  if (!clamped || clamped === DEFAULT_VELO_NAME) return undefined;
  return clamped;
}

export function getVeloDisplayName(appearance?: Partial<VeloAppearanceConfig> | null): string {
  return normalizeVeloName(appearance?.name) ?? DEFAULT_VELO_NAME;
}

export function normalizeVeloAppearance(
  raw: Partial<VeloAppearanceConfig> | null | undefined,
  fallback: VeloAppearanceConfig = DEFAULT_VELO_APPEARANCE
): VeloAppearanceConfig {
  const hasRawName = Boolean(raw && Object.prototype.hasOwnProperty.call(raw, "name"));
  const resolvedName = hasRawName ? normalizeVeloName(raw?.name) : normalizeVeloName(fallback.name);
  const base: VeloAppearanceConfig = {
    species: isVeloSpeciesId(raw?.species) ? raw.species : fallback.species,
    palette: isVeloPaletteId(raw?.palette) ? raw.palette : fallback.palette,
    mouth: isVeloMouthStyle(raw?.mouth) ? raw.mouth : fallback.mouth,
    iconStyle: isVeloIconStyle(raw?.iconStyle) ? raw.iconStyle : fallback.iconStyle,
  };
  return resolvedName ? { ...base, name: resolvedName } : base;
}
