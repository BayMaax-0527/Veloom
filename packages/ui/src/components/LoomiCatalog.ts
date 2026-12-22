import type { LoomiIconStyle, LoomiMouthStyle, LoomiPaletteId, LoomiSpeciesId } from "@veloom/shared";
import type { VeloomLocale } from "@veloom/shared/I18n.js";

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

export const LOOMI_SPECIES_CATALOG: ReadonlyArray<LoomiSpeciesMeta> = [
  {
    id: "miu",
    name: "云猫",
    enName: "Miu",
    tag: "经典默认",
    description: "圆润双耳的轻盈海玻璃云灵，沉静亲和、百搭耐看",
    eyeY: 31.5,
    mouthY: 35.6,
    eyeSpread: 7.2,
    iconEyeY: 13.4,
  },
  {
    id: "puff",
    name: "垂耳兔",
    enName: "Puff",
    tag: "软萌灵动",
    description: "一耳微歪的长耳云灵，思考时右耳轻晃，活泼有好奇心",
    eyeY: 35,
    mouthY: 39,
    eyeSpread: 6.8,
    iconEyeY: 14.5,
  },
  {
    id: "koko",
    name: "糯米熊",
    enName: "Koko",
    tag: "沉稳治愈",
    description: "小圆耳软糯轮廓，可靠踏实的日常守护感",
    eyeY: 32,
    mouthY: 36.2,
    eyeSpread: 7,
    iconEyeY: 13.8,
  },
  {
    id: "pip",
    name: "雪团雀",
    enName: "Pip",
    tag: "银喉山雀",
    description: "蓬松小羽冠与迷你喙点，活跃时侧翼轻轻扑扇",
    eyeY: 31.5,
    mouthY: 34.4,
    eyeSpread: 7.5,
    iconEyeY: 13.6,
    isBird: true,
  },
  {
    id: "nori",
    name: "露珠鲸",
    enName: "Nori",
    tag: "海洋微光",
    description: "翘尾小云鲸，头顶伴生一颗失重悬停小露珠",
    eyeY: 33.8,
    mouthY: 37.8,
    eyeSpread: 6.4,
    eyeCx: 29.5,
    iconEyeY: 14.2,
    iconEyeCx: 10.6,
  },
  {
    id: "mori",
    name: "嫩芽灵",
    enName: "Mori",
    tag: "吉卜力感",
    description: "头顶半透新芽随呼吸轻摆，自带森系生机感",
    eyeY: 34.5,
    mouthY: 38.6,
    eyeSpread: 6.8,
    iconEyeY: 14.6,
  },
  {
    id: "bloop",
    name: "晴空水母",
    enName: "Bloop",
    tag: "漂浮轻盈",
    description: "半透圆伞配三缕柔和光带随波轻摆，极致失重",
    eyeY: 28.5,
    mouthY: 32.6,
    eyeSpread: 6.6,
    iconEyeY: 11.4,
  },
  {
    id: "foxy",
    name: "云尾狐",
    enName: "Foxy",
    tag: "机敏干练",
    description: "微尖灵耳配一角柔光云尾，敏锐利落",
    eyeY: 31.5,
    mouthY: 35.6,
    eyeSpread: 7,
    iconEyeY: 13.5,
  },
];

export const LOOMI_PALETTE_CATALOG: ReadonlyArray<LoomiPaletteMeta> = [
  { id: "sky", label: "晴空蓝", enLabel: "Sky Blue" },
  { id: "mint", label: "薄荷露", enLabel: "Mint Dew" },
  { id: "iris", label: "星云紫", enLabel: "Nebula Iris" },
  { id: "peach", label: "暖云桃", enLabel: "Warm Peach" },
];

export const LOOMI_MOUTH_CATALOG: ReadonlyArray<LoomiMouthMeta> = [
  { id: "smile", label: "轻盈浅笑", enLabel: "Smile" },
  { id: "cat", label: "精致小嘴", enLabel: "Cat" },
  { id: "none", label: "极简无嘴", enLabel: "Minimal" },
];

export const LOOMI_ICON_STYLE_CATALOG: ReadonlyArray<LoomiIconStyleMeta> = [
  { id: "eyes", label: "极简双眸", enLabel: "Eyes" },
  { id: "smile", label: "浅弧微弯", enLabel: "Smile" },
  { id: "clean", label: "纯净剪影", enLabel: "Clean" },
];

export function getLoomiSpeciesLabel(meta: LoomiSpeciesMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enName : meta.name;
}

export function getLoomiPaletteLabel(meta: LoomiPaletteMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enLabel : meta.label;
}

export function getLoomiMouthLabel(meta: LoomiMouthMeta, locale: VeloomLocale): string {
  return locale === "en-US" ? meta.enLabel : meta.label;
}

const SPECIES_BY_ID = new Map<LoomiSpeciesId, LoomiSpeciesMeta>(
  LOOMI_SPECIES_CATALOG.map((item) => [item.id, item])
);

export function getLoomiSpeciesMeta(id: LoomiSpeciesId): LoomiSpeciesMeta {
  return SPECIES_BY_ID.get(id) ?? LOOMI_SPECIES_CATALOG[0]!;
}
