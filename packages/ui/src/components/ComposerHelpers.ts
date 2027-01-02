import type {
  AvailableCommandItem,
  FileEntry,
  LoomDocSummaryCard,
  PromptAttachment,
  PromptAttachmentDocScope,
  ProviderMentionContext,
  SessionRecord,
  SessionReferenceCandidate,
  SkillInfo,
} from "@veloom/shared";
import { type I18nKey, t } from "@veloom/shared/I18n.js";
import { accessibleLibrary, libraryAttachment, librarySensitive } from "@veloom/shared/LibraryAccess.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import {
  KNOWN_BUILTIN_SLASH_COMMANDS,
  normalizePromptTemplateTrigger,
  type PromptTemplateItem,
  parseLeadingSlashCommand,
} from "@veloom/shared/PromptTemplates.js";
import { matchReplaySkill, type ReplayItem } from "@veloom/shared/Replication.js";
import { buildDocScopeKey } from "@veloom/shared/ScopedAttachmentHelpers.js";
import type { QuickSourceItem } from "../app/AppTypes.js";
import { type ReplaySearch, replayChoices } from "./ReplayMenu.js";

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

/** A bare matter ID is context only. Clearing its instructions must disable send and queue. */
export function hasChatPayload(
  text: string,
  attachments: readonly PromptAttachment[],
  sources: readonly QuickSourceItem[] = []
) {
  if (text.trim()) return true;
  if (attachments.some((item) => item.kind === "loom_note") || sources.some((item) => item.kind === "loom"))
    return false;
  return attachments.length > 0 || sources.length > 0;
}

export interface MentionOption {
  library?: PromptAttachment["library"];
  id: string;
  kind: "file" | "loom_note" | "rule" | "conversation" | "plugin" | "session_ref";
  name: string;
  subtitle: string;
  path?: string;
  relativePath?: string;
  sessionId?: string;
  pluginId?: string;
  sourceLabel?: string;
  previewText?: string;
  isDirectory?: boolean;
}

export interface MentionCandidateGroups {
  loom: MentionOption[];
  rules: MentionOption[];
  plugins: MentionOption[];
  sessionRefs?: MentionOption[];
  conversations: MentionOption[];
  files: MentionOption[];
}

const SESSION_REF_TOKEN_RE = /@\[([^\]\r\n]{1,64})\]\(veloom-session:([A-Za-z0-9._:-]+)\)/g;

export type SessionRefTextSegment =
  { type: "text"; text: string } | { type: "session_ref"; title: string; sessionId: string; raw: string };

export function parseSessionReferenceSegments(input: string): SessionRefTextSegment[] {
  if (!input) return [];
  const out: SessionRefTextSegment[] = [];
  let cursor = 0;
  SESSION_REF_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SESSION_REF_TOKEN_RE.exec(input)) !== null) {
    if (match.index > cursor) {
      out.push({ type: "text", text: input.slice(cursor, match.index) });
    }
    out.push({
      type: "session_ref",
      title: match[1]!,
      sessionId: match[2]!,
      raw: match[0],
    });
    cursor = match.index + match[0].length;
  }
  if (cursor < input.length) {
    out.push({ type: "text", text: input.slice(cursor) });
  }
  return out;
}

export function formatSessionReferenceText(input: string): string {
  if (!input || !input.includes("veloom-session:")) return input;
  return input.replace(SESSION_REF_TOKEN_RE, (_raw, title: string) => `@${title}`);
}

export type ControlSlashCommand =
  | { kind: "plan_set"; enabled: boolean }
  | { kind: "goal_status" }
  | { kind: "goal_pause" }
  | { kind: "goal_resume" }
  | { kind: "goal_clear" }
  | { kind: "goal_create"; objective: string };

/**
 * Parses bare /plan and /goal control slash commands so both idle and busy
 * submission paths can invoke typed IPC without creating phantom chat bubbles.
 */
export function parseControlSlashCommand(rawText: string): ControlSlashCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) return null;

  if (/^\/plan(?:\s+on)?$/i.test(trimmed)) {
    return { kind: "plan_set", enabled: true };
  }
  if (/^\/plan\s+off$/i.test(trimmed)) {
    return { kind: "plan_set", enabled: false };
  }

  const goalMatch = /^\/goal(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (goalMatch) {
    const arg = (goalMatch[1] ?? "").trim();
    if (!arg || /^status$/i.test(arg)) return { kind: "goal_status" };
    if (/^pause$/i.test(arg)) return { kind: "goal_pause" };
    if (/^resume$/i.test(arg)) return { kind: "goal_resume" };
    if (/^(?:clear|off|stop)$/i.test(arg)) return { kind: "goal_clear" };
    return { kind: "goal_create", objective: arg };
  }

  return null;
}

/**
 * Parses `/plan <prompt>` (non-control form, excluding bare `/plan`, `/plan on`, `/plan off`)
 * so busy steer/queue submission can enable Plan Mode before delivering `<prompt>`.
 */
export function parsePlanPromptSlashCommand(rawText: string): { prompt: string } | null {
  const trimmed = rawText.trim();
  if (!/^\/plan\s+/i.test(trimmed)) return null;
  if (parseControlSlashCommand(trimmed)) return null;
  const prompt = trimmed.replace(/^\/plan\s+/i, "").trim();
  return prompt ? { prompt } : null;
}

export function sanitizeSessionReferenceTitle(rawTitle: string, fallbackId: string): string {
  const cleaned = rawTitle
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[[\]()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 64) || fallbackId;
}

export function formatSessionReferenceToken(title: string, sessionId: string): string {
  const safeTitle = sanitizeSessionReferenceTitle(title, sessionId);
  return `@[${safeTitle}](veloom-session:${sessionId})`;
}

export function buildSessionReferenceCandidates(
  candidates: readonly SessionReferenceCandidate[],
  translateFn: typeof t = t
): MentionOption[] {
  return candidates.map((item) => {
    const countLabel = translateFn(
      item.messageCount === 1 ? "ac.sessionRef.messagesCountOne" : "ac.sessionRef.messagesCount",
      { count: item.messageCount }
    );
    return {
      id: `session_ref:${item.sessionId}`,
      kind: "session_ref" as const,
      name: item.title || translateFn("cc.composer.unnamedChat"),
      subtitle: item.projectName ? `${item.projectName} · ${countLabel}` : countLabel,
      sessionId: item.sessionId,
      sourceLabel: item.projectName || undefined,
    };
  });
}

export interface SlashOption {
  /** Raw invocation token inserted after `/` (e.g. `plan`, `$impeccable`, `weekly`) */
  name: string;
  /** Clean display title without redundant `$` or duplicate `foo:foo` namespace */
  displayName: string;
  description: string;
  hint?: string;
  category: "command" | "skill" | "template";
  source: "acp" | "skill" | "template";
  sourceLabel?: string;
  template?: PromptTemplateItem;
  hasConflict?: boolean;
  replay?: import("@veloom/shared/Replication.js").ReplaySelection;
  replayEnd?: number;
  targetFormat?: ReplayItem["targetFormat"];
}

export interface TemplateUndoSnapshot {
  scopeKey: string;
  expandedText: string;
  previousText: string;
  previousCaret: number;
}

const LOOM_ROLE_LABEL_KEYS: Record<string, I18nKey> = {
  entity: "cc.composer.role.entity",
  matter: "cc.composer.role.matter",
  domain: "cc.composer.role.domain",
  case: "cc.composer.role.case",
  method: "cc.composer.role.method",
  playbook: "cc.composer.role.playbook",
};

const SKILL_DESCRIPTION_HINT_RE =
  /(\buse when\b|\buse to\b|\buse for\b|\buse this skill\b|\buse skill when\b|\bcomprehensive guide\b|\bguides debugging\b|\buses chrome devtools\b|\bactivate this skill\b|\btrigger this skill\b|\bdo not use for\b)/i;

export function formatLoomRoleLabel(role: string, translateFn: typeof t = t): string {
  const key = LOOM_ROLE_LABEL_KEYS[role];
  return key ? translateFn(key) : role;
}

export function normalizeSlashCommandKey(rawName: string): string {
  const clean = rawName
    .trim()
    .replace(/^[/$]+/, "")
    .trim()
    .toLowerCase();
  if (!clean) return "";
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) {
    const left = clean.slice(0, colonIdx);
    const right = clean.slice(colonIdx + 1);
    if (left === right) return left;
  }
  return clean;
}

export function formatSlashDisplayName(rawName: string): string {
  const clean = rawName
    .trim()
    .replace(/^[/$]+/, "")
    .trim();
  const colonIdx = clean.indexOf(":");
  if (colonIdx > 0) {
    const left = clean.slice(0, colonIdx);
    const right = clean.slice(colonIdx + 1);
    if (left.toLowerCase() === right.toLowerCase()) return left;
  }
  return clean;
}

export function readFileAsImageAttachment(file: File): Promise<PromptAttachment | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      const dataBase64 = comma >= 0 ? result.slice(comma + 1) : "";
      if (!dataBase64) {
        resolve(null);
        return;
      }
      resolve({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: "image",
        name: file.name || t("cc.composer.pastedImageName"),
        mimeType: file.type || "image/png",
        dataBase64,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function detectAtTrigger(text: string, caretPos: number): { start: number; query: string } | null {
  const before = text.slice(0, caretPos);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caretPos - query.length - 1;
  return { start, query };
}

export function detectSlashTrigger(
  text: string,
  caretPos: number,
  skills: readonly ReplayItem[] = []
): { query: string } | null {
  const before = text.slice(0, caretPos);
  if (/^\/replay[ \t][^\n]*$/i.test(before)) {
    const args = before.slice(8).trimStart();
    const selected = matchReplaySkill(args, skills);
    if (selected && args.length > selected.name.length) return null;
    return { query: before.slice(1) };
  }
  const match = /^\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  return { query: match[1] ?? "" };
}

function normalizePathKey(raw?: string): string {
  if (!raw) return "";
  return raw.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function matchesMentionQuery(item: MentionOption, q: string): boolean {
  if (!q) return true;
  return (
    item.name.toLowerCase().includes(q) ||
    item.subtitle.toLowerCase().includes(q) ||
    (item.relativePath ? item.relativePath.toLowerCase().includes(q) : false) ||
    (item.sourceLabel ? item.sourceLabel.toLowerCase().includes(q) : false)
  );
}

export function buildLoomMentionCandidates(
  loomDocs: LoomDocSummaryCard[],
  _loomSpaceDir: string | null,
  loomEnabled: boolean,
  state?: CoreState | null,
  translateFn: typeof t = t
): MentionOption[] {
  if (!loomEnabled || state?.options.enabled === false) return [];
  const library: MentionOption[] = state
    ? accessibleLibrary(state).map((doc) => {
        const attachment = libraryAttachment(doc);
        const roleLabel = formatLoomRoleLabel(doc.role, translateFn);
        return {
          ...attachment,
          kind: "loom_note",
          subtitle: librarySensitive(doc)
            ? translateFn("cc.composer.loomDocSensitiveSubtitle", { role: roleLabel })
            : translateFn("cc.composer.loomDocSubtitle", { role: roleLabel }),
        };
      })
    : [];
  // Previously selected IDs still resolve from their own authorized projection, while new
  // choices favor the saved document. Do not make a hidden judgment a second path to it.
  if (state?.library !== undefined) return library;
  return loomDocs
    .filter((doc) => !/^(doc|track):/.test(doc.docId))
    .map((doc) => ({
      id: "loom2:" + doc.docId,
      kind: "loom_note" as const,
      name: doc.title,
      subtitle: formatLoomRoleLabel(doc.role, translateFn),
    }));
}

export function buildFileMentionCandidates(
  projectFiles: FileEntry[],
  projectRoot: string | null
): MentionOption[] {
  const dirMap = new Map<string, MentionOption>();
  const files: MentionOption[] = [];
  const rootTrimmed = projectRoot ? projectRoot.replace(/[\\/]+$/, "") : "";
  for (const f of projectFiles) {
    if (f.isDirectory) {
      const rel = f.relativePath.replaceAll("\\", "/");
      if (!dirMap.has(rel)) {
        dirMap.set(rel, {
          id: `dir:${f.path}`,
          kind: "file" as const,
          name: f.name,
          subtitle: rel,
          path: f.path,
          relativePath: rel,
          isDirectory: true,
        });
      }
      continue;
    }
    const normalizedRel = f.relativePath.replaceAll("\\", "/");
    if (rootTrimmed && normalizedRel.includes("/")) {
      const parts = normalizedRel.split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        if (!dirMap.has(acc)) {
          const absDir = `${rootTrimmed}/${acc}`;
          dirMap.set(acc, {
            id: `dir:${absDir}`,
            kind: "file" as const,
            name: parts[i],
            subtitle: acc,
            path: absDir,
            relativePath: acc,
            isDirectory: true,
          });
        }
      }
    }
    files.push({
      id: `file:${f.path}`,
      kind: "file" as const,
      name: f.name,
      subtitle: normalizedRel,
      path: f.path,
      relativePath: normalizedRel,
      isDirectory: false,
    });
  }
  return [...Array.from(dirMap.values()), ...files];
}

export function buildProviderMentionCandidates(
  mentionContext: ProviderMentionContext | null,
  sessions: SessionRecord[],
  activeSessionId: string | null,
  translateFn: typeof t = t
): {
  rules: MentionOption[];
  plugins: MentionOption[];
  conversations: MentionOption[];
  pluginSkillNames: string[];
} {
  const rules: MentionOption[] = (mentionContext?.rules ?? []).map((rule) => ({
    id: rule.id,
    kind: "rule" as const,
    name: rule.name,
    subtitle: rule.relativePath,
    path: rule.path,
    relativePath: rule.relativePath,
    sourceLabel: rule.sourceLabel,
  }));
  const plugins: MentionOption[] = (mentionContext?.plugins ?? []).map((plugin) => ({
    id: plugin.id,
    kind: "plugin" as const,
    name: plugin.displayName,
    subtitle: plugin.description,
    pluginId: plugin.targetId || plugin.id,
    sourceLabel: plugin.sourceLabel,
    previewText: plugin.description,
  }));
  const conversations: MentionOption[] = sessions
    .filter((s) => !s.archived && s.id !== activeSessionId)
    .slice(0, 16)
    .map((s) => ({
      id: `conversation:${s.id}`,
      kind: "conversation" as const,
      name: s.title || translateFn("cc.composer.unnamedChat"),
      subtitle: translateFn("cc.composer.pastChatSubtitle", { date: s.updatedAt.slice(0, 10) }),
      sessionId: s.id,
      sourceLabel: translateFn("cc.composer.pastChatLabel"),
    }));
  const pluginSkillNames = (mentionContext?.plugins ?? []).flatMap((p) => p.skillNames ?? []);
  return { rules, plugins, conversations, pluginSkillNames };
}

export function buildMentionOptions(rawQuery: string, groups: MentionCandidateGroups): MentionOption[] {
  const q = rawQuery.trim().toLowerCase();
  const isSearching = Boolean(q);
  const seenIds = new Set<string>();
  const seenRulePaths = new Set<string>();

  const pickFrom = (list: MentionOption[], limit: number, skipPaths?: Set<string>): MentionOption[] => {
    const out: MentionOption[] = [];
    for (const item of list) {
      if (seenIds.has(item.id)) continue;
      const pathKey = normalizePathKey(item.path);
      if (skipPaths && pathKey && skipPaths.has(pathKey)) continue;
      if (!matchesMentionQuery(item, q)) continue;
      seenIds.add(item.id);
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  };

  for (const rule of groups.rules) {
    const key = normalizePathKey(rule.path);
    if (key) seenRulePaths.add(key);
  }

  const sessionRefLimit = isSearching ? 8 : 5;
  const sessionRefOut: MentionOption[] = [];
  const referencedSessionIds = new Set<string>();
  for (const item of groups.sessionRefs ?? []) {
    if (seenIds.has(item.id)) continue;
    if (!matchesMentionQuery(item, q)) continue;
    seenIds.add(item.id);
    if (item.sessionId) referencedSessionIds.add(item.sessionId);
    sessionRefOut.push(item);
    if (sessionRefOut.length >= sessionRefLimit) break;
  }

  const dedupedConversations =
    referencedSessionIds.size > 0
      ? groups.conversations.filter((c) => !c.sessionId || !referencedSessionIds.has(c.sessionId))
      : groups.conversations;

  const loomOut = pickFrom(groups.loom, isSearching ? 10 : 5);
  const ruleOut = pickFrom(groups.rules, isSearching ? 10 : 5);
  const pluginOut = pickFrom(groups.plugins, isSearching ? 12 : 6);
  const convLimit =
    referencedSessionIds.size > 0 ? Math.max(0, sessionRefLimit - sessionRefOut.length) : isSearching ? 8 : 4;
  const convOut = convLimit > 0 ? pickFrom(dedupedConversations, convLimit) : [];
  const fileOut = pickFrom(groups.files, isSearching ? 18 : 10, seenRulePaths);

  return [...loomOut, ...ruleOut, ...pluginOut, ...sessionRefOut, ...convOut, ...fileOut].slice(
    0,
    isSearching ? 44 : 30
  );
}

export function buildSlashOptions(
  rawQuery: string,
  availableCommands: AvailableCommandItem[],
  skills: SkillInfo[],
  providerPluginSkillNames: string[] = [],
  promptTemplates: readonly PromptTemplateItem[] = [],
  search?: ReplaySearch
): SlashOption[] {
  const choices = replayChoices(rawQuery, skills, search);
  if (choices)
    return choices.map((skill) => ({
      ...skill,
      name: "replay " + skill.name,
      displayName: skill.name,
      category: "skill",
      source: "skill",
    }));
  const q = rawQuery.trim().toLowerCase();
  const qNorm = q.replace(/^[/$]+/, "");

  const knownSkillKeys = new Set<string>();
  for (const sk of skills) {
    if (sk.kind === "replication") continue;
    const key = normalizeSlashCommandKey(sk.name);
    if (key) knownSkillKeys.add(key);
  }
  for (const name of providerPluginSkillNames) {
    const key = normalizeSlashCommandKey(name);
    if (key) knownSkillKeys.add(key);
  }

  const dedup = new Map<string, SlashOption>();

  for (const cmd of availableCommands) {
    const rawClean = cmd.name.trim().replace(/^\/+/, "");
    const key = normalizeSlashCommandKey(rawClean);
    if (!rawClean || !key || dedup.has(key)) continue;

    const displayName = formatSlashDisplayName(rawClean);
    const hasDollarPrefix = rawClean.startsWith("$");
    const hasNamespace = rawClean.includes(":");
    const isKnownBuiltin = KNOWN_BUILTIN_SLASH_COMMANDS.has(key);
    const isSkill =
      hasDollarPrefix ||
      hasNamespace ||
      (!isKnownBuiltin && (knownSkillKeys.has(key) || SKILL_DESCRIPTION_HINT_RE.test(cmd.description || "")));

    dedup.set(key, {
      name: rawClean,
      displayName,
      description:
        (cmd.description || "").replace(/\s+/g, " ").trim() ||
        (isSkill ? t("cc.composer.cliSkillDesc") : t("cc.composer.builtinCmdDesc")),
      hint: cmd.hint?.trim() || undefined,
      category: isSkill ? "skill" : "command",
      source: isSkill ? "skill" : "acp",
      sourceLabel: isSkill ? t("cc.composer.engineSkillBadge") : t("cc.composer.builtinBadge"),
    });
  }

  if (!dedup.has("plan")) {
    dedup.set("plan", {
      name: "plan",
      displayName: "plan",
      description: t("aw.plan.slashDesc"),
      hint: t("aw.plan.slashHint"),
      category: "command",
      source: "acp",
      sourceLabel: t("cc.composer.builtinBadge"),
    });
  }

  if (!dedup.has("compact")) {
    dedup.set("compact", {
      name: "compact",
      displayName: "compact",
      description: t("cc.composer.compactDesc"),
      category: "command",
      source: "acp",
      sourceLabel: t("cc.composer.builtinBadge"),
    });
  }

  if (!dedup.has("side")) {
    dedup.set("side", {
      name: "side",
      displayName: "side",
      description: t("apt.sidechat.slashDesc"),
      category: "command",
      source: "acp",
      sourceLabel: t("cc.composer.builtinBadge"),
    });
  }

  if (!dedup.has("goal")) {
    dedup.set("goal", {
      name: "goal",
      displayName: "goal",
      description: t("ac.goal.slashDesc"),
      hint: t("ac.goal.slashHint"),
      category: "command",
      source: "acp",
      sourceLabel: t("cc.composer.builtinBadge"),
    });
  }

  for (const name of ["replicate", "replay"] as const) {
    dedup.set(name, {
      name,
      displayName: name,
      description: name === "replicate" ? t("ac.replicate.description") : t("ac.replay.description"),
      category: "command",
      source: "acp",
      sourceLabel: t("cc.composer.builtinBadge"),
    });
  }

  for (const sk of skills) {
    if (sk.kind === "replication") continue;
    const key = normalizeSlashCommandKey(sk.name);
    if (!key || dedup.has(key)) continue;
    const displayName = formatSlashDisplayName(sk.name);
    dedup.set(key, {
      name: sk.name.replace(/^\/+/, ""),
      displayName,
      description: (sk.description || "").replace(/\s+/g, " ").trim() || `Agent Skill (${sk.scope})`,
      category: "skill",
      source: "skill",
      sourceLabel:
        sk.scope === "project"
          ? t("cc.composer.scopeProject")
          : sk.scope === "plugin"
            ? t("cc.composer.scopePlugin")
            : t("cc.composer.scopeLocal"),
    });
  }

  const conflictLabel = t("template.conflictBadge");
  const templateOptions: SlashOption[] = [];
  for (const tpl of promptTemplates) {
    const key = normalizePromptTemplateTrigger(tpl.trigger);
    if (!key) continue;
    const colliding = dedup.get(key);
    const hasConflict = Boolean(colliding) || KNOWN_BUILTIN_SLASH_COMMANDS.has(key);
    if (colliding && !colliding.hasConflict) {
      colliding.hasConflict = true;
      colliding.sourceLabel = colliding.sourceLabel
        ? `${colliding.sourceLabel} · ${conflictLabel}`
        : conflictLabel;
    }
    const matchesQuery =
      !qNorm ||
      key.includes(qNorm) ||
      tpl.title.toLowerCase().includes(qNorm) ||
      tpl.description.toLowerCase().includes(qNorm);
    if (!matchesQuery) continue;
    templateOptions.push({
      name: key,
      displayName: `${key} · ${tpl.title}`,
      description: tpl.description || tpl.title,
      category: "template",
      source: "template",
      sourceLabel: hasConflict ? t("template.sourceConflict") : t("template.sourcePersonal"),
      template: tpl,
      hasConflict,
    });
  }

  const matched = Array.from(dedup.values()).filter((item) => {
    if (!qNorm) return true;
    return (
      item.displayName.toLowerCase().includes(qNorm) ||
      item.name.toLowerCase().includes(qNorm) ||
      item.description.toLowerCase().includes(qNorm)
    );
  });

  const commands = matched.filter((item) => item.category === "command");
  const skillItems = matched.filter((item) => item.category === "skill");
  return [...commands, ...skillItems, ...templateOptions].slice(0, 60);
}

export function extractExplicitSelectionFromAttachments(
  attachments: ReadonlyArray<{ kind: string; quote?: { text?: string } }>
): string {
  return attachments
    .filter((att) => att.kind === "quote" && typeof att.quote?.text === "string" && att.quote.text.trim())
    .map((att) => att.quote!.text!.trim())
    .join("\n\n");
}

export function resolveDirectTemplateEnter(
  input: string,
  promptTemplates: readonly PromptTemplateItem[],
  conflictingKeys: ReadonlySet<string>
):
  | { kind: "none" }
  | { kind: "conflict"; tokenEnd: number }
  | { kind: "expand"; template: PromptTemplateItem; trailing: string } {
  const parsed = parseLeadingSlashCommand(input);
  if (!parsed) return { kind: "none" };
  const matched = promptTemplates.find(
    (tpl) => normalizePromptTemplateTrigger(tpl.trigger) === parsed.trigger
  );
  if (!matched) return { kind: "none" };
  if (conflictingKeys.has(parsed.trigger) || KNOWN_BUILTIN_SLASH_COMMANDS.has(parsed.trigger)) {
    return { kind: "conflict", tokenEnd: parsed.tokenEnd };
  }
  return { kind: "expand", template: matched, trailing: parsed.trailing };
}

export function attachmentDedupKey(
  att: Pick<PromptAttachment, "id" | "path" | "sessionId" | "pluginId"> & {
    kind: string;
    docScope?: PromptAttachmentDocScope;
    nodeIds?: readonly string[];
  }
): string {
  if (att.kind === "conversation" && att.sessionId) return `conversation:${att.sessionId}`;
  if (att.kind === "plugin" && att.pluginId) return `plugin:${att.pluginId}`;
  if (att.path) {
    if (att.docScope) {
      return `${att.kind}:${att.path}::scope:${buildDocScopeKey(att.docScope)}`;
    }
    if (att.nodeIds && att.nodeIds.length > 0) {
      const sortedNodes = [...new Set(att.nodeIds.filter(Boolean))].sort();
      if (sortedNodes.length > 0) {
        return `${att.kind}:${att.path}::nodes:${sortedNodes.join(",")}`;
      }
    }
    return `${att.kind}:${att.path}`;
  }
  return `${att.kind}:${att.id}`;
}

export function mergePromptAttachments(
  current: PromptAttachment[],
  incoming: PromptAttachment[],
  warnings: string[] = []
): { added: PromptAttachment[]; nextAttachments: PromptAttachment[]; warning: string | null } {
  const existingKeys = new Set(current.filter((a) => a.kind !== "image").map((a) => attachmentDedupKey(a)));

  const added: PromptAttachment[] = [];
  for (const att of incoming) {
    if (att.kind !== "image") {
      const key = attachmentDedupKey(att);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
    }
    added.push(att);
  }

  if (
    incoming.length === 1 &&
    added.length === 1 &&
    added[0].kind === "file" &&
    !added[0].isDirectory &&
    current.some((item) => item.kind === "file" && item.path)
  ) {
    added[0] = { ...added[0], replicationSingle: true };
  }
  return {
    added,
    nextAttachments: added.length > 0 ? [...current, ...added] : current,
    warning: warnings[0] ?? null,
  };
}

export interface QuickBarExpandInput {
  currentlyExpanded: boolean;
  value: string;
  scrollHeight: number;
  singleLineHeightThreshold?: number;
  measuredTextWidth?: number | null;
  collapsedInnerWidth?: number;
  collapseHysteresisPx?: number;
}

/**
 * Decides whether the floating Quick Input Bar should switch between its sleek
 * single-row pill layout and its upward-expanding full-width multi-line composer
 * layout (with bottom-docked `+` and right-side engine/action controls).
 * Uses measured-width hysteresis when already expanded to prevent oscillation.
 */
export function computeNextQuickBarExpanded(input: QuickBarExpandInput): boolean {
  const {
    currentlyExpanded,
    value,
    scrollHeight,
    singleLineHeightThreshold = 34,
    measuredTextWidth = null,
    collapsedInnerWidth = 0,
    collapseHysteresisPx = 28,
  } = input;

  if (!value) return false;
  if (value.includes("\n")) return true;
  if (!currentlyExpanded) {
    return scrollHeight > singleLineHeightThreshold;
  }
  if (
    measuredTextWidth !== null &&
    collapsedInnerWidth > collapseHysteresisPx &&
    measuredTextWidth <= collapsedInnerWidth - collapseHysteresisPx
  ) {
    return false;
  }
  return true;
}

export function getVisionIncompatibleNotice(
  providerId: string,
  modelId: string | null,
  items: readonly PromptAttachment[]
): string | null {
  if (
    providerId.startsWith("api:") &&
    modelId &&
    modelSupportsVision(modelId) === false &&
    items.some((item) => item.kind === "image")
  ) {
    return t("cc.composer.visionUnsupported", { model: modelId });
  }
  return null;
}
