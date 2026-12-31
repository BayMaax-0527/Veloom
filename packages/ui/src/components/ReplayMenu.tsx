import { t, type VeloomLocale } from "@veloom/shared/I18n.js";
import { canReplay, type ReplayItem } from "@veloom/shared/Replication.js";
import { FileSpreadsheet, FileText, Presentation, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

type Pinyin = typeof import("pinyin-pro").pinyin;
export type ReplaySearch = ReadonlyMap<string, string>;

const compact = (value: string) => value.toLowerCase().replace(/\s+/gu, "");

// Keep the romanization dictionary out of normal conversations and the initial bundle.
export function useReplaySearch(query: string | undefined, skills: readonly ReplayItem[]) {
  const open = Boolean(query && /^replay(?:\s|$)/i.test(query));
  const [pinyin, setPinyin] = useState<Pinyin>();
  useEffect(() => {
    if (!open || pinyin) return;
    void import("pinyin-pro").then(({ pinyin }) => setPinyin(() => pinyin));
  }, [open, pinyin]);
  return useMemo(() => {
    if (!open || !pinyin) return;
    const result = new Map<string, string>();
    for (const skill of skills) {
      if (!canReplay(skill)) continue;
      const text = skill.name + "\n" + skill.description;
      const all = pinyin(text, { toneType: "none", separator: "" });
      const initials = pinyin(text, { pattern: "first", separator: "" });
      result.set(skill.managedPersonalId!, compact(all) + "\n" + compact(initials));
    }
    return result;
  }, [open, pinyin, skills]);
}

export function replayChoices(
  query: string,
  skills: readonly ReplayItem[],
  search?: ReplaySearch,
  locale?: VeloomLocale
) {
  if (!/^replay[ \t]/i.test(query)) return null;
  const eligible = skills.filter(canReplay);
  // The user's instructions can already follow a partially typed skill name.
  // Replace only the longest matching prefix, not everything before the caret.
  const args = query.slice(7).trimStart();
  let filter = "";
  let found = eligible;
  for (const token of args.matchAll(/\S+/gu)) {
    const prefix = args.slice(0, token.index + token[0].length);
    const key = compact(prefix);
    const matches = found.filter(
      (s) =>
        compact(s.name).includes(key) ||
        compact(s.description).includes(key) ||
        search?.get(s.managedPersonalId!)?.includes(key)
    );
    if (!matches.length && filter) break;
    found = matches;
    filter = prefix;
    if (!found.length) break;
  }
  return found.map((skill) => {
    const count = skill.shardCount ?? skill.shards?.length ?? 0;
    return {
      name: skill.name,
      description: skill.description,
      targetFormat: skill.targetFormat,
      sourceLabel: [
        skill.targetFormat?.toUpperCase(),
        t(count === 1 ? "ac.replay.shardOne" : "ac.replay.shards", { count }, locale),
      ]
        .filter(Boolean)
        .join(" · "),
      replay: { selectedSkillId: skill.managedPersonalId!, name: skill.name },
      replayEnd: 1 + query.length - args.length + filter.length,
    };
  });
}

export function ReplayIcon({ format }: { format: ReplayItem["targetFormat"] }) {
  const Icon =
    format === "pptx"
      ? Presentation
      : format === "docx"
        ? FileText
        : format === "xlsx" || format === "xlsm"
          ? FileSpreadsheet
          : Sparkles;
  return <Icon size={14} />;
}
