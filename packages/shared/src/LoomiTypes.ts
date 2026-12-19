export const LOOMI_SPECIES_IDS = ["miu", "puff", "koko", "pip", "nori", "mori", "bloop", "foxy"] as const;

export type LoomiSpeciesId = (typeof LOOMI_SPECIES_IDS)[number];

export const LOOMI_PALETTE_IDS = ["sky", "mint", "iris", "peach"] as const;

export type LoomiPaletteId = (typeof LOOMI_PALETTE_IDS)[number];

export const LOOMI_MOUTH_STYLES = ["smile", "cat", "none"] as const;

export type LoomiMouthStyle = (typeof LOOMI_MOUTH_STYLES)[number];

export const LOOMI_ICON_STYLES = ["eyes", "smile", "clean"] as const;

export type LoomiIconStyle = (typeof LOOMI_ICON_STYLES)[number];

export type LoomiAvatarState = "idle" | "thinking" | "alert";

export const DEFAULT_LOOMI_NAME = "Loomi";

export const MAX_LOOMI_NAME_LENGTH = 20;

export interface LoomiAppearanceConfig {
  species: LoomiSpeciesId;
  palette: LoomiPaletteId;
  mouth: LoomiMouthStyle;
  iconStyle: LoomiIconStyle;
  name?: string;
}

export type LoomiAppearancePatch = Partial<LoomiAppearanceConfig>;

export const DEFAULT_LOOMI_APPEARANCE: LoomiAppearanceConfig = {
  species: "miu",
  palette: "sky",
  mouth: "smile",
  iconStyle: "eyes",
};

const SPECIES_SET = new Set<string>(LOOMI_SPECIES_IDS);
const PALETTE_SET = new Set<string>(LOOMI_PALETTE_IDS);
const MOUTH_SET = new Set<string>(LOOMI_MOUTH_STYLES);
const ICON_STYLE_SET = new Set<string>(LOOMI_ICON_STYLES);

export function isLoomiSpeciesId(value: unknown): value is LoomiSpeciesId {
  return typeof value === "string" && SPECIES_SET.has(value);
}

export function isLoomiPaletteId(value: unknown): value is LoomiPaletteId {
  return typeof value === "string" && PALETTE_SET.has(value);
}

export function isLoomiMouthStyle(value: unknown): value is LoomiMouthStyle {
  return typeof value === "string" && MOUTH_SET.has(value);
}

export function isLoomiIconStyle(value: unknown): value is LoomiIconStyle {
  return typeof value === "string" && ICON_STYLE_SET.has(value);
}

export function normalizeLoomiName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const clamped = Array.from(cleaned).slice(0, MAX_LOOMI_NAME_LENGTH).join("").trim();
  if (!clamped || clamped === DEFAULT_LOOMI_NAME) return undefined;
  return clamped;
}

export function getLoomiDisplayName(appearance?: Partial<LoomiAppearanceConfig> | null): string {
  return normalizeLoomiName(appearance?.name) ?? DEFAULT_LOOMI_NAME;
}

export function normalizeLoomiAppearance(
  raw: Partial<LoomiAppearanceConfig> | null | undefined,
  fallback: LoomiAppearanceConfig = DEFAULT_LOOMI_APPEARANCE
): LoomiAppearanceConfig {
  const hasRawName = Boolean(raw && Object.prototype.hasOwnProperty.call(raw, "name"));
  const resolvedName = hasRawName ? normalizeLoomiName(raw?.name) : normalizeLoomiName(fallback.name);
  const base: LoomiAppearanceConfig = {
    species: isLoomiSpeciesId(raw?.species) ? raw.species : fallback.species,
    palette: isLoomiPaletteId(raw?.palette) ? raw.palette : fallback.palette,
    mouth: isLoomiMouthStyle(raw?.mouth) ? raw.mouth : fallback.mouth,
    iconStyle: isLoomiIconStyle(raw?.iconStyle) ? raw.iconStyle : fallback.iconStyle,
  };
  return resolvedName ? { ...base, name: resolvedName } : base;
}
