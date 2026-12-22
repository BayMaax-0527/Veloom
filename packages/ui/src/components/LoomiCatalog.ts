import type { LoomiIconStyle, LoomiMouthStyle, LoomiPaletteId, LoomiSpeciesId } from "@veloom/shared";
import { type I18nKey, t, type VeloomLocale } from "@veloom/shared/I18n.js";

export interface LoomiSpeciesMeta {
  id: LoomiSpeciesId;
  name: string;
  enName: string;
  tag: string;
  description: string;
  eyeY: number;
  mouthY: number;
  eyeSpread: number;
  eyeCx?: number;
  iconEyeY: number;
  iconEyeCx?: number;
  isBird?: boolean;
}

export interface LoomiPaletteMeta {
  id: LoomiPaletteId;
  label: string;
  enLabel: string;
}

export interface LoomiMouthMeta {
  id: LoomiMouthStyle;
  label: string;
  enLabel: string;
}

export interface LoomiIconStyleMeta {
  id: LoomiIconStyle;
  label: string;
  enLabel: string;
}

const SPECIES_NAME_KEYS: Record<LoomiSpeciesId, I18nKey> = {
  miu: "lc.species.miu.name",
  puff: "lc.species.puff.name",
  koko: "lc.species.koko.name",
  pip: "lc.species.pip.name",
  nori: "lc.species.nori.name",
  mori: "lc.species.mori.name",
  bloop: "lc.species.bloop.name",
  foxy: "lc.species.foxy.name",
};

const PALETTE_LABEL_KEYS: Record<LoomiPaletteId, I18nKey> = {
  sky: "lc.palette.sky",
  mint: "lc.palette.mint",
  iris: "lc.palette.iris",
  peach: "lc.palette.peach",
};

const MOUTH_LABEL_KEYS: Record<LoomiMouthStyle, I18nKey> = {
  smile: "lc.mouth.smile",
  cat: "lc.mouth.cat",
  none: "lc.mouth.none",
};

export const LOOMI_SPECIES_CATALOG: ReadonlyArray<LoomiSpeciesMeta> = [
  {
    id: "miu",
    get name() {
      return t("lc.species.miu.name");
    },
    enName: "Miu",
    get tag() {
      return t("lc.species.miu.tag");
    },
    get description() {
      return t("lc.species.miu.desc");
    },
    eyeY: 31.5,
    mouthY: 35.6,
    eyeSpread: 7.2,
    iconEyeY: 13.4,
  },
  {
    id: "puff",
    get name() {
      return t("lc.species.puff.name");
    },
    enName: "Puff",
    get tag() {
      return t("lc.species.puff.tag");
    },
    get description() {
      return t("lc.species.puff.desc");
    },
    eyeY: 35,
    mouthY: 39,
    eyeSpread: 6.8,
    iconEyeY: 14.5,
  },
  {
    id: "koko",
    get name() {
      return t("lc.species.koko.name");
    },
    enName: "Koko",
    get tag() {
      return t("lc.species.koko.tag");
    },
    get description() {
      return t("lc.species.koko.desc");
    },
    eyeY: 32,
    mouthY: 36.2,
    eyeSpread: 7,
    iconEyeY: 13.8,
  },
  {
    id: "pip",
    get name() {
      return t("lc.species.pip.name");
    },
    enName: "Pip",
    get tag() {
      return t("lc.species.pip.tag");
    },
    get description() {
      return t("lc.species.pip.desc");
    },
    eyeY: 31.5,
    mouthY: 34.4,
    eyeSpread: 7.5,
    iconEyeY: 13.6,
    isBird: true,
  },
  {
    id: "nori",
    get name() {
      return t("lc.species.nori.name");
    },
    enName: "Nori",
    get tag() {
      return t("lc.species.nori.tag");
    },
    get description() {
      return t("lc.species.nori.desc");
    },
    eyeY: 33.8,
    mouthY: 37.8,
    eyeSpread: 6.4,
    eyeCx: 29.5,
    iconEyeY: 14.2,
    iconEyeCx: 10.6,
  },
  {
    id: "mori",
    get name() {
      return t("lc.species.mori.name");
    },
    enName: "Mori",
    get tag() {
      return t("lc.species.mori.tag");
    },
    get description() {
      return t("lc.species.mori.desc");
    },
    eyeY: 34.5,
    mouthY: 38.6,
    eyeSpread: 6.8,
    iconEyeY: 14.6,
  },
  {
    id: "bloop",
    get name() {
      return t("lc.species.bloop.name");
    },
    enName: "Bloop",
    get tag() {
      return t("lc.species.bloop.tag");
    },
    get description() {
      return t("lc.species.bloop.desc");
    },
    eyeY: 28.5,
    mouthY: 32.6,
    eyeSpread: 6.6,
    iconEyeY: 11.4,
  },
  {
    id: "foxy",
    get name() {
      return t("lc.species.foxy.name");
    },
    enName: "Foxy",
    get tag() {
      return t("lc.species.foxy.tag");
    },
    get description() {
      return t("lc.species.foxy.desc");
    },
    eyeY: 31.5,
    mouthY: 35.6,
    eyeSpread: 7,
    iconEyeY: 13.5,
  },
];

export const LOOMI_PALETTE_CATALOG: ReadonlyArray<LoomiPaletteMeta> = [
  {
    id: "sky",
    get label() {
      return t("lc.palette.sky");
    },
    enLabel: "Sky Blue",
  },
  {
    id: "mint",
    get label() {
      return t("lc.palette.mint");
    },
    enLabel: "Mint Dew",
  },
  {
    id: "iris",
    get label() {
      return t("lc.palette.iris");
    },
    enLabel: "Nebula Iris",
  },
  {
    id: "peach",
    get label() {
      return t("lc.palette.peach");
    },
    enLabel: "Warm Peach",
  },
];

export const LOOMI_MOUTH_CATALOG: ReadonlyArray<LoomiMouthMeta> = [
  {
    id: "smile",
    get label() {
      return t("lc.mouth.smile");
    },
    enLabel: "Smile",
  },
  {
    id: "cat",
    get label() {
      return t("lc.mouth.cat");
    },
    enLabel: "Cat",
  },
  {
    id: "none",
    get label() {
      return t("lc.mouth.none");
    },
    enLabel: "Minimal",
  },
];

export const LOOMI_ICON_STYLE_CATALOG: ReadonlyArray<LoomiIconStyleMeta> = [
  {
    id: "eyes",
    get label() {
      return t("lc.iconStyle.eyes");
    },
    enLabel: "Eyes",
  },
  {
    id: "smile",
    get label() {
      return t("lc.iconStyle.smile");
    },
    enLabel: "Smile",
  },
  {
    id: "clean",
    get label() {
      return t("lc.iconStyle.clean");
    },
    enLabel: "Clean",
  },
];

export function getLoomiSpeciesLabel(meta: LoomiSpeciesMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enName : t(SPECIES_NAME_KEYS[meta.id], undefined, locale);
}

export function getLoomiPaletteLabel(meta: LoomiPaletteMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enLabel : t(PALETTE_LABEL_KEYS[meta.id], undefined, locale);
}

export function getLoomiMouthLabel(meta: LoomiMouthMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enLabel : t(MOUTH_LABEL_KEYS[meta.id], undefined, locale);
}

const SPECIES_BY_ID = new Map<LoomiSpeciesId, LoomiSpeciesMeta>(
  LOOMI_SPECIES_CATALOG.map((item) => [item.id, item])
);

export function getLoomiSpeciesMeta(id: LoomiSpeciesId): LoomiSpeciesMeta {
  return SPECIES_BY_ID.get(id) ?? LOOMI_SPECIES_CATALOG[0]!;
}
