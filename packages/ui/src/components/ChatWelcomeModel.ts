import {
  formatLocaleDateTime,
  type I18nKey,
  t as translate,
  type VeloomLocale,
} from "@veloom/shared/I18n.js";
import type { PromptTemplateItem } from "@veloom/shared/PromptTemplates.js";
import type { PromptAttachment, SkillInfo } from "@veloom/shared/Types.js";
import type { WelcomeProjectRun } from "./ChatWelcomeLaunchpadModel.js";

export type WelcomeQuickPill =
  | {
      id: string;
      kind: "schedule_run";
      tone: "danger" | "accent";
      label: string;
      tooltip: string;
      prompt: string;
      runReference: PromptAttachment;
    }
  | {
      id: string;
      kind: "loomi_pending";
      tone: "accent";
      label: string;
      tooltip: string;
    }
  | {
      id: string;
      kind: "skill";
      tone: "neutral";
      label: string;
      tooltip: string;
      skillName: string;
    }
  | {
      id: string;
      kind: "template";
      tone: "neutral";
      label: string;
      tooltip: string;
      template: PromptTemplateItem;
    };

function truncateLabel(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length <= maxChars ? clean : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function sanitizeOwnerName(raw: string | null | undefined): string {
  const clean = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!clean) return "";
  return truncateLabel(clean, 18);
}

/**
 * Calm, locale-unified local welcome greeting for New Chat.
 * Zero LLM calls, zero cross-domain private title leaks, and zero false
 * claims about inbox/todo emptiness.
 */
export function selectCalmWelcomeGreeting(params: {
  ownerName?: string | null;
  projectName?: string | null;
  now?: Date;
  rotationSeed: number;
  locale?: VeloomLocale;
}): { text: string; candidates: string[] } {
  const t = (key: I18nKey, vars?: Record<string, string | number>) => translate(key, vars, params.locale);
  const now = params.now ?? new Date();
  const hour = now.getHours();
  const day = now.getDay(); // 0=Sun, 1=Mon, ..., 5=Fri
  const name = sanitizeOwnerName(params.ownerName);
  const project = (params.projectName ?? "").replace(/\s+/g, " ").trim();

  const candidates: string[] = [];
  const push = (line: string) => {
    const clean = line.trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  if (day === 1 && hour >= 6 && hour < 12) {
    push(name ? t("cc.hero.mondayMorningNamed", { name }) : t("cc.hero.mondayMorning"));
  } else if (day === 5 && hour >= 14 && hour < 19) {
    push(name ? t("cc.hero.fridayAfternoonNamed", { name }) : t("cc.hero.fridayAfternoon"));
  }

  if (hour >= 5 && hour < 9) {
    push(name ? t("cc.hero.morningNamed", { name }) : t("cc.hero.morning"));
  } else if (hour >= 9 && hour < 12) {
    push(name ? t("cc.hero.forenoonNamed", { name }) : t("cc.hero.forenoon"));
  } else if (hour >= 12 && hour < 14) {
    push(name ? t("cc.hero.noonNamed", { name }) : t("cc.hero.noon"));
  } else if (hour >= 14 && hour < 18) {
    push(name ? t("cc.hero.afternoonNamed", { name }) : t("cc.hero.afternoon"));
  } else if (hour >= 18 && hour < 22) {
    push(name ? t("cc.hero.eveningNamed", { name }) : t("cc.hero.evening"));
  } else {
    push(name ? t("cc.hero.lateNightNamed", { name }) : t("cc.hero.lateNight"));
  }

  if (project) {
    push(t("cc.hero.projectPrompt", { project: truncateLabel(project, 20) }));
  }

  if (candidates.length === 0) {
    push(t("cc.hero.generic"));
  }

  const idx = Math.abs(params.rotationSeed) % candidates.length;
  return {
    text: candidates[idx] ?? candidates[0]!,
    candidates,
  };
}

/**
 * Single-row quick-start pills below the New Chat composer (Plan A):
 * - At most 1 actionable dynamic status pill (recent failed/fresh scheduled run,
 *   or privacy-safe redacted Loomi pending count when Loomi is enabled);
 * - Up to 3 user quick-start pills (managed personal skills -> custom prompt
 *   templates -> project-local skills);
 * - Returns an empty list (clean whitespace) when none apply.
 */
export function buildWelcomeQuickPills(params: {
  skills: readonly SkillInfo[];
  promptTemplates: readonly PromptTemplateItem[];
  recentRuns: readonly WelcomeProjectRun[];
  loomEnabled: boolean;
  pendingLoomiCount: number;
  loomiDisplayName: string;
  now?: Date;
  locale?: VeloomLocale;
}): WelcomeQuickPill[] {
  const t = (key: I18nKey, vars?: Record<string, string | number>) => translate(key, vars, params.locale);
  const nowMs = (params.now ?? new Date()).getTime();
  const pills: WelcomeQuickPill[] = [];

  // 1. At most one genuinely actionable dynamic status pill
  const sortedRuns = params.recentRuns
    .filter((r) => r.status === "failed" || r.status === "succeeded" || r.status === "partial")
    .slice()
    .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt));

  const recentFailedRun = sortedRuns.find((r) => {
    if (r.status !== "failed") return false;
    const ts = Date.parse(r.finishedAt ?? r.startedAt);
    return Number.isFinite(ts) && nowMs - ts <= 7 * 24 * 60 * 60 * 1000;
  });

  const recentFreshRun = !recentFailedRun
    ? sortedRuns.find((r) => {
        if (r.status !== "succeeded" && r.status !== "partial") return false;
        const ts = Date.parse(r.finishedAt ?? r.startedAt);
        return Number.isFinite(ts) && nowMs - ts <= 24 * 60 * 60 * 1000;
      })
    : undefined;

  const activeRun = recentFailedRun ?? recentFreshRun;
  if (activeRun) {
    const taskName = activeRun.taskName.trim() || t("cc.launchpad.defaultScheduleName");
    const shortName = truncateLabel(taskName, 14);
    const failed = activeRun.status === "failed";
    const stamp = formatLocaleDateTime(
      new Date(activeRun.finishedAt ?? activeRun.startedAt),
      {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      },
      params.locale
    );
    pills.push({
      id: `run:${activeRun.id}`,
      kind: "schedule_run",
      tone: failed ? "danger" : "accent",
      label: failed
        ? t("cc.hero.pillRunFailed", { name: shortName })
        : t("cc.hero.pillRunReady", { name: shortName }),
      tooltip: taskName,
      prompt: failed ? t("cc.launchpad.promptRunFailed") : t("cc.launchpad.promptRunSuccess"),
      runReference: {
        id: activeRun.id,
        kind: "schedule_run",
        name: taskName,
        sourceLabel: `${t(failed ? "cc.launchpad.sourceRunFailed" : "cc.launchpad.sourceRunSuccess")} · ${stamp}`,
      },
    });
  } else if (params.loomEnabled && params.pendingLoomiCount > 0) {
    pills.push({
      id: "loomi:pending",
      kind: "loomi_pending",
      tone: "accent",
      label: t("cc.hero.pillLoomiPending", {
        name: params.loomiDisplayName,
        count: params.pendingLoomiCount,
      }),
      tooltip: t("cc.hero.pillLoomiPendingTooltip", { name: params.loomiDisplayName }),
    });
  }

  // 2. Up to 3 user quick-start pills (managed personal skills -> custom prompt templates -> project skills)
  const MAX_STARTERS = 3;
  let startersAdded = 0;
  const seenLabels = new Set<string>();

  const pushStarter = (pill: WelcomeQuickPill, dedupeKey: string): boolean => {
    if (startersAdded >= MAX_STARTERS || pills.length >= 4) return false;
    const norm = dedupeKey.trim().toLowerCase();
    if (!norm || seenLabels.has(norm)) return false;
    seenLabels.add(norm);
    pills.push(pill);
    startersAdded += 1;
    return true;
  };

  // 2a. Veloom-managed personal skills (saved explicitly by the user)
  const managedPersonal = params.skills
    .filter((s) => s.kind !== "replication" && Boolean(s.managedPersonalId))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const skill of managedPersonal) {
    if (startersAdded >= MAX_STARTERS) break;
    pushStarter(
      {
        id: `skill:${skill.managedPersonalId ?? skill.path}`,
        kind: "skill",
        tone: "neutral",
        label: truncateLabel(skill.name, 16),
        tooltip: skill.description?.trim() || t("cc.hero.pillSkillTooltip", { name: skill.name }),
        skillName: skill.name,
      },
      skill.name
    );
  }

  // 2b. User-created custom prompt templates (skip generic untouched built-in templates)
  const customTemplates = params.promptTemplates
    .filter((tpl) => !tpl.builtInId && tpl.title.trim() && tpl.body.trim())
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const tpl of customTemplates) {
    if (startersAdded >= MAX_STARTERS) break;
    pushStarter(
      {
        id: `tpl:${tpl.id}`,
        kind: "template",
        tone: "neutral",
        label: truncateLabel(tpl.title.trim(), 16),
        tooltip: tpl.description?.trim() || t("cc.hero.pillTemplateTooltip", { title: tpl.title.trim() }),
        template: tpl,
      },
      tpl.trigger || tpl.title
    );
  }

  // 2c. Project-local skills (.agents/skills in the active workspace)
  if (startersAdded < MAX_STARTERS) {
    const projectSkills = params.skills
      .filter((s) => s.scope === "project" && !s.managedPersonalId)
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const skill of projectSkills) {
      if (startersAdded >= MAX_STARTERS) break;
      pushStarter(
        {
          id: `proj-skill:${skill.path}`,
          kind: "skill",
          tone: "neutral",
          label: truncateLabel(skill.name, 16),
          tooltip: skill.description?.trim() || t("cc.hero.pillSkillTooltip", { name: skill.name }),
          skillName: skill.name,
        },
        skill.name
      );
    }
  }

  return pills;
}
