import { t as translate, type VeloomLocale } from "@veloom/shared/I18n.js";
import {
  KNOWN_BUILTIN_SLASH_COMMANDS,
  normalizePromptTemplateTrigger,
  type PromptTemplateItem,
} from "@veloom/shared/PromptTemplates.js";
import type { ReplayItem } from "@veloom/shared/Replication.js";
import { toPosixSlashes } from "@veloom/shared/WorkspacePath.js";
import { FileText, Sparkles } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { normalizeSlashCommandKey } from "./ComposerHelpers.js";
import styles from "./LoomiComposerMenu.module.css";
import { ReplayIcon, type ReplaySearch, replayChoices } from "./ReplayMenu.js";

export interface LoomiComposerMenuItem {
  id: string;
  kind: "file" | "skill" | "template";
  label: string;
  subtitle?: string;
  insertText: string;
  sourceLabel?: string;
  hasConflict?: boolean;
  replay?: import("@veloom/shared/Replication.js").ReplaySelection;
  replayEnd?: number;
  targetFormat?: ReplayItem["targetFormat"];
  template?: PromptTemplateItem;
}

export function buildLoomiComposerMenuItems(params: {
  atTrigger: { start: number; query: string } | null;
  slashTrigger: { query: string } | null;
  projectFiles: ReadonlyArray<{ name: string; relativePath: string }>;
  compatibleSkills: readonly ReplayItem[];
  promptTemplates: readonly PromptTemplateItem[];
  conflictKeys: ReadonlySet<string>;
  locale?: VeloomLocale;
  search?: ReplaySearch;
}): LoomiComposerMenuItem[] {
  const { atTrigger, slashTrigger, projectFiles, compatibleSkills, promptTemplates, conflictKeys, locale } =
    params;
  if (atTrigger) {
    const q = atTrigger.query.trim().toLowerCase();
    return projectFiles
      .filter((f) => {
        const rel = toPosixSlashes(f.relativePath);
        return !q || f.name.toLowerCase().includes(q) || rel.toLowerCase().includes(q);
      })
      .slice(0, 8)
      .map((f) => {
        const rel = toPosixSlashes(f.relativePath);
        return {
          id: `file:${rel}`,
          kind: "file",
          label: f.name,
          subtitle: rel,
          insertText: `@${rel} `,
        };
      });
  }
  if (!slashTrigger) return [];
  const q = slashTrigger.query.trim().toLowerCase();
  const choices = replayChoices(slashTrigger.query, compatibleSkills, params.search, locale);
  if (choices)
    return choices.map((skill) => ({
      ...skill,
      id: "replay:" + skill.replay.selectedSkillId,
      kind: "skill",
      label: skill.name,
      subtitle: skill.description,
      insertText: "/replay " + skill.name + " ",
    }));
  const commands: LoomiComposerMenuItem[] = ["replicate", "replay"]
    .filter((name) => name.startsWith(q))
    .map((name) => ({
      id: "command:" + name,
      kind: "skill",
      label: "/" + name,
      insertText: "/" + name + " ",
      subtitle: translate(
        name === "replicate" ? "ac.replicate.description" : "ac.replay.description",
        undefined,
        locale
      ),
    }));
  const conflictBadge = translate("template.conflictBadge", undefined, locale);
  const skillTag = translate("loomi.menu.tagSkill", undefined, locale);
  const templateTriggers = new Set(
    promptTemplates.map((tpl) => normalizePromptTemplateTrigger(tpl.trigger)).filter(Boolean)
  );
  const skillEntries: LoomiComposerMenuItem[] = compatibleSkills
    .filter((s) => s.kind !== "replication")
    .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
    .slice(0, 8)
    .map((s) => {
      const skKey = normalizeSlashCommandKey(s.name);
      const hasConflict = Boolean(skKey && templateTriggers.has(skKey));
      return {
        id: `skill:${s.name}`,
        kind: "skill",
        label: `/${s.name}`,
        subtitle: s.description,
        insertText: `/${s.name} `,
        sourceLabel: hasConflict ? `${skillTag} · ${conflictBadge}` : skillTag,
        hasConflict,
      };
    });
  const templateEntries: LoomiComposerMenuItem[] = promptTemplates
    .filter((tpl) => {
      const trigger = normalizePromptTemplateTrigger(tpl.trigger);
      if (!trigger) return false;
      if (!q) return true;
      return (
        trigger.includes(q) ||
        tpl.title.toLowerCase().includes(q) ||
        tpl.description.toLowerCase().includes(q)
      );
    })
    .slice(0, 8)
    .map((tpl) => {
      const trigger = normalizePromptTemplateTrigger(tpl.trigger);
      const hasConflict = conflictKeys.has(trigger) || KNOWN_BUILTIN_SLASH_COMMANDS.has(trigger);
      return {
        id: `template:${tpl.id}`,
        kind: "template",
        label: `/${trigger} · ${tpl.title}`,
        subtitle: tpl.description || tpl.title,
        insertText: `/${trigger} `,
        sourceLabel: hasConflict
          ? translate("template.sourceConflict", undefined, locale)
          : translate("template.sourcePersonal", undefined, locale),
        hasConflict,
        template: tpl,
      };
    });
  return [
    ...commands,
    ...skillEntries.filter((item) => item.label !== "/replay" && item.label !== "/replicate"),
    ...templateEntries,
  ].slice(0, 12);
}

export interface LoomiComposerMenuProps {
  kind: "file" | "skill";
  items: LoomiComposerMenuItem[];
  activeIndex: number;
  onSelect: (item: LoomiComposerMenuItem) => void;
  onHover: (index: number) => void;
}

export function LoomiComposerMenu({ kind, items, activeIndex, onSelect, onHover }: LoomiComposerMenuProps) {
  const { t } = useT();
  if (items.length === 0) return null;
  const hasTemplates = items.some((item) => item.kind === "template");
  const hasSkills = items.some((item) => item.kind === "skill");
  const headerText = items[0].replay
    ? t("pc.references.category")
    : kind === "file"
      ? t("loomi.menu.headerFiles")
      : hasTemplates && hasSkills
        ? t("loomi.menu.headerSkillsAndTemplates")
        : hasTemplates
          ? t("loomi.menu.headerTemplates")
          : t("loomi.menu.headerSkills");
  return (
    <div
      className={styles.popover}
      role="listbox"
      aria-label={kind === "file" ? t("loomi.menu.ariaFiles") : t("loomi.menu.ariaSkills")}
    >
      <div className={styles.header}>{headerText}</div>
      <div className={styles.list}>
        {items.map((item, idx) => {
          const active = idx === activeIndex;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={active}
              className={`${styles.item}${active ? ` ${styles.itemActive}` : ""}`}
              onMouseEnter={() => onHover(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
            >
              <span className={styles.itemIcon}>
                {item.replay ? (
                  <ReplayIcon format={item.targetFormat} />
                ) : item.kind === "skill" ? (
                  <Sparkles size={14} />
                ) : (
                  <FileText size={14} />
                )}
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemLabel}>{item.label}</span>
                {item.subtitle && <span className={styles.itemSub}>{item.subtitle}</span>}
              </span>
              {item.sourceLabel && (
                <span className={`${styles.sourceTag}${item.hasConflict ? ` ${styles.conflictTag}` : ""}`}>
                  {item.sourceLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
