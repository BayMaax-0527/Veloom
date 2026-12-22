import type { ZH_CN_MESSAGES } from "./ZhCn.js";
import { EN_COMMON } from "./en/Common.js";
import { EN_ONBOARDING } from "./en/Onboarding.js";
import { EN_CHAT } from "./en/Chat.js";
import { EN_SETTINGS } from "./en/Settings.js";
import { EN_LOOMI } from "./en/Loomi.js";
import { EN_SPACE } from "./en/Space.js";
import { EN_SCHEDULES } from "./en/Schedules.js";
import { EN_PLUGINS } from "./en/Plugins.js";

type ExtractPlaceholders<S extends string> = S extends `${string}{${infer Param}}${infer Rest}`
  ? Param | ExtractPlaceholders<Rest>
  : never;

type AssertPlaceholderParity<
  Base extends Record<string, string>,
  Target extends Record<keyof Base, string>,
> = {
  [K in keyof Base]: [ExtractPlaceholders<Base[K]>] extends [ExtractPlaceholders<Target[K]>]
    ? [ExtractPlaceholders<Target[K]>] extends [ExtractPlaceholders<Base[K]>]
      ? Target[K]
      : { error: "Extra placeholder in en-US"; key: K }
    : { error: "Missing placeholder in en-US"; key: K };
};

export const EN_US_MESSAGES = {
  ...EN_COMMON,
  ...EN_ONBOARDING,
  ...EN_CHAT,
  ...EN_SETTINGS,
  ...EN_LOOMI,
  ...EN_SPACE,
  ...EN_SCHEDULES,
  ...EN_PLUGINS,
} as const;

type VerifyNoExtraEnUsKeys =
  Exclude<keyof typeof EN_US_MESSAGES, keyof typeof ZH_CN_MESSAGES> extends never ? true : never;
const _verifyEnUsParity: AssertPlaceholderParity<typeof ZH_CN_MESSAGES, typeof EN_US_MESSAGES> =
  EN_US_MESSAGES;
const _verifyNoExtraEnUsKeys: VerifyNoExtraEnUsKeys = true;
void _verifyEnUsParity;
void _verifyNoExtraEnUsKeys;
