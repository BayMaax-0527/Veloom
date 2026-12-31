import { t, type VeloomLocale } from "./I18nRuntime.js";

export type BuiltInPromptTemplateId = "weekly" | "polish_email" | "contract_review";

export interface PromptTemplateItem {
  id: string;
  /** Lowercase slash trigger without leading `/`, e.g. `weekly`, `polish-email`. */
  trigger: string;
  title: string;
  description: string;
  body: string;
  builtInId?: BuiltInPromptTemplateId;
  updatedAt: string;
}

export type PromptTemplateConflictSourceKind =
  "builtin" | "engine_command" | "skill_project" | "skill_plugin" | "skill_local" | "template";

export interface PromptTemplateConflict {
  kind: "builtin" | "engine_command" | "skill" | "template";
  sourceKind: PromptTemplateConflictSourceKind;
  name: string;
  templateTitle?: string;
  sourceLabel: string;
}

export interface PromptTemplateSlotSpan {
  key: "project" | "selection" | "slot";
  start: number;
  end: number;
}

export interface ExpandedPromptTemplate {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  unfilledSlots: PromptTemplateSlotSpan[];
}

export const KNOWN_BUILTIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "plan",
  "compact",
  "goal",
  "replicate",
  "replay",
  "schedule",
  "browser",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "btw",
  "side",
  "review",
  "review-branch",
  "review-commit",
  "mcp",
  "skills",
  "status",
  "rename",
  "logout",
  "login",
  "help",
  "clear",
  "init",
  "diff",
  "rewind",
  "context",
  "agents",
  "permissions",
  "theme",
  "cost",
  "usage",
  "doctor",
  "memory",
  "config",
  "model",
  "fast",
  "fork",
]);

const DEFAULT_UPDATED_AT = "2026-01-01T00:00:00.000Z";

export const DEFAULT_PROMPT_TEMPLATES: ReadonlyArray<PromptTemplateItem> = [
  {
    id: "builtin-weekly",
    builtInId: "weekly",
    trigger: "weekly",
    title: "周报整理",
    description: "汇总本周进展、阻塞风险与下周计划",
    body: [
      "请整理截至 {{date}}、项目「{{project}}」的周报：",
      "1. 本周核心进展与已完成交付",
      "2. 当前阻塞风险与需要协调事项",
      "3. 下周优先计划与时间节点",
      "",
      "补充材料：",
      "{{selection}}",
    ].join("\n"),
    updatedAt: DEFAULT_UPDATED_AT,
  },
  {
    id: "builtin-polish-email",
    builtInId: "polish_email",
    trigger: "polish-email",
    title: "邮件润色",
    description: "保留关键事实并润色为清晰得体的商务邮件",
    body: [
      "请帮我润色以下邮件草稿（日期 {{date}}），保持事实准确、重点清晰、语气专业得体，并给出一版简洁邮件主题：",
      "",
      "收件人与沟通目的：【收件人与目的】",
      "待润色原文：",
      "{{selection}}",
    ].join("\n"),
    updatedAt: DEFAULT_UPDATED_AT,
  },
  {
    id: "builtin-contract-review",
    builtInId: "contract_review",
    trigger: "contract-review",
    title: "合同审阅",
    description: "按关键条款、风险点与修改建议审阅协议",
    body: [
      "请结合项目「{{project}}」（{{date}}）审阅以下合同或协议条款，按「关键条款摘要 / 潜在风险点 / 建议修改措辞」三部分输出：",
      "",
      "待审阅条款：",
      "{{selection}}",
    ].join("\n"),
    updatedAt: DEFAULT_UPDATED_AT,
  },
];

export const MAX_PROMPT_TEMPLATES = 100;
export const MAX_PROMPT_TEMPLATE_BODY_CHARS = 8000;

const VALID_TRIGGER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PLACEHOLDER_RE = /\{\{(date|project|selection)\}\}/g;

export function cloneDefaultPromptTemplates(): PromptTemplateItem[] {
  return DEFAULT_PROMPT_TEMPLATES.map((item) => ({ ...item }));
}

export function normalizePromptTemplateTrigger(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^[/$]+/, "")
    .trim()
    .toLowerCase();
  if (!cleaned || !VALID_TRIGGER_RE.test(cleaned)) return "";
  return cleaned;
}

export function normalizeCommandKey(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^[/$]+/, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return "";
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx > 0) {
    const left = cleaned.slice(0, colonIdx);
    const right = cleaned.slice(colonIdx + 1);
    if (left === right) return left;
  }
  return cleaned;
}

export function formatPromptTemplateConflictSource(
  conflict: Pick<PromptTemplateConflict, "sourceKind" | "templateTitle">,
  locale?: VeloomLocale
): string {
  switch (conflict.sourceKind) {
    case "builtin":
      return t("template.conflictSource.builtin", undefined, locale);
    case "engine_command":
      return t("template.conflictSource.engineCommand", undefined, locale);
    case "skill_project":
      return t("template.conflictSource.skillProject", undefined, locale);
    case "skill_plugin":
      return t("template.conflictSource.skillPlugin", undefined, locale);
    case "skill_local":
      return t("template.conflictSource.skillLocal", undefined, locale);
    case "template":
      return t("template.conflictSource.template", { title: conflict.templateTitle ?? "" }, locale);
  }
}

export function detectPromptTemplateConflicts(
  rawTrigger: string,
  context: {
    builtinCommands?: Iterable<string>;
    engineCommands?: ReadonlyArray<{ name: string }>;
    skills?: ReadonlyArray<{ name: string; scope?: string }>;
    templates?: ReadonlyArray<PromptTemplateItem>;
    excludeTemplateId?: string;
    locale?: VeloomLocale;
  }
): PromptTemplateConflict[] {
  const key = normalizePromptTemplateTrigger(rawTrigger);
  if (!key) return [];
  const conflicts: PromptTemplateConflict[] = [];
  const seen = new Set<string>();
  const push = (item: Omit<PromptTemplateConflict, "sourceLabel">) => {
    const dedup = `${item.kind}:${item.sourceKind}:${item.name}:${item.templateTitle ?? ""}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    conflicts.push({
      ...item,
      sourceLabel: formatPromptTemplateConflictSource(item, context.locale),
    });
  };

  const builtins = context.builtinCommands ? new Set(context.builtinCommands) : KNOWN_BUILTIN_SLASH_COMMANDS;
  if (builtins.has(key)) {
    push({ kind: "builtin", sourceKind: "builtin", name: `/${key}` });
  }

  for (const cmd of context.engineCommands ?? []) {
    if (normalizeCommandKey(cmd.name) === key && !builtins.has(key)) {
      push({
        kind: "engine_command",
        sourceKind: "engine_command",
        name: `/${cmd.name.replace(/^\/+/, "")}`,
      });
    }
  }

  for (const sk of context.skills ?? []) {
    if (normalizeCommandKey(sk.name) === key) {
      const sourceKind: PromptTemplateConflictSourceKind =
        sk.scope === "project" ? "skill_project" : sk.scope === "plugin" ? "skill_plugin" : "skill_local";
      push({ kind: "skill", sourceKind, name: `/${sk.name.replace(/^\/+/, "")}` });
    }
  }

  for (const tpl of context.templates ?? []) {
    if (context.excludeTemplateId && tpl.id === context.excludeTemplateId) continue;
    if (normalizePromptTemplateTrigger(tpl.trigger) === key) {
      push({
        kind: "template",
        sourceKind: "template",
        name: `/${tpl.trigger}`,
        templateTitle: tpl.title,
      });
    }
  }

  return conflicts;
}

export function formatLocalIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function scanBracketSlots(
  text: string,
  occupied: readonly PromptTemplateSlotSpan[]
): PromptTemplateSlotSpan[] {
  const slots: PromptTemplateSlotSpan[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("【", cursor);
    if (open < 0) break;
    const close = text.indexOf("】", open + 1);
    if (close < 0) break;
    const end = close + 1;
    const overlaps = occupied.some((span) => !(end <= span.start || open >= span.end));
    if (!overlaps && close > open + 1 && close - open <= 24 && !text.slice(open, end).includes("\n")) {
      slots.push({ key: "slot", start: open, end });
    }
    cursor = end;
  }
  return slots;
}

/**
 * Pure template expansion: never mutates the template definition and never reads the clipboard.
 * `explicitSelection` must come strictly from user-selected/staged quotes or explicit selection.
 */
export function expandPromptTemplate(
  template: Pick<PromptTemplateItem, "body">,
  options: {
    trailingText?: string;
    projectName?: string | null;
    explicitSelection?: string | null;
    now?: Date;
  } = {}
): ExpandedPromptTemplate {
  const dateText = formatLocalIsoDate(options.now);
  const projectText = options.projectName?.trim() ?? "";
  const selectionText = options.explicitSelection?.trim() ?? "";

  const unfilledSlots: PromptTemplateSlotSpan[] = [];
  let out = "";
  let lastIndex = 0;
  PLACEHOLDER_RE.lastIndex = 0;

  let match = PLACEHOLDER_RE.exec(template.body);
  while (match !== null) {
    out += template.body.slice(lastIndex, match.index);
    const kind = match[1] as "date" | "project" | "selection";
    if (kind === "date") {
      out += dateText;
    } else if (kind === "project") {
      if (projectText) {
        out += projectText;
      } else {
        const placeholder = "【项目名称】";
        const start = out.length;
        out += placeholder;
        unfilledSlots.push({ key: "project", start, end: out.length });
      }
    } else if (kind === "selection") {
      if (selectionText) {
        out += selectionText;
      } else {
        const placeholder = "【待补充内容】";
        const start = out.length;
        out += placeholder;
        unfilledSlots.push({ key: "selection", start, end: out.length });
      }
    }
    lastIndex = match.index + match[0].length;
    match = PLACEHOLDER_RE.exec(template.body);
  }
  out += template.body.slice(lastIndex);

  const manualSlots = scanBracketSlots(out, unfilledSlots);
  const allSlots = [...unfilledSlots, ...manualSlots].sort((a, b) => a.start - b.start);

  const trailing = (options.trailingText ?? "").trim();
  if (trailing) {
    out = out.endsWith("\n") ? `${out}\n${trailing}` : `${out}\n\n${trailing}`;
  }

  const firstSlot = allSlots[0];
  return {
    text: out,
    selectionStart: firstSlot ? firstSlot.start : out.length,
    selectionEnd: firstSlot ? firstSlot.end : out.length,
    unfilledSlots: allSlots,
  };
}

/**
 * Extracts a leading `/trigger` + optional trailing text from a draft input.
 * Returns null if the draft does not start with a valid slash trigger token.
 */
export function parseLeadingSlashCommand(
  input: string
): { trigger: string; tokenEnd: number; trailing: string } | null {
  if (!input.startsWith("/")) return null;
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!match) return null;
  const trigger = normalizePromptTemplateTrigger(match[1] ?? "");
  if (!trigger) return null;
  return {
    trigger,
    tokenEnd: 1 + (match[1]?.length ?? 0),
    trailing: (match[2] ?? "").trim(),
  };
}
