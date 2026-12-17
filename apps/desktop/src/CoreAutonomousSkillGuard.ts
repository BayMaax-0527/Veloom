import { configuredValue } from "./CoreConnectorProcess.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { PluginManifest, SkillInfo } from "@veloom/shared/Types.js";
import { hash, type ModelResponse, type Request } from "../../../packages/context-loom/src/core/Contracts.js";
import type { ConnectorHost } from "./CoreConnectorSession.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

export interface SkillGuideEntry {
  name: string;
  description: string;
  commandPrefix: string;
  excerpt: string;
}

export interface DiscoveredIdentity {
  name: string;
  role?: string;
  email?: string;
  accountId?: string;
  source: string;
}

export type AutonomousCollectorComplete = (request: Request, signal: AbortSignal) => Promise<ModelResponse>;

const MAX_SKILL_EXCERPT_CHARS = 2_400;
const MAX_TOTAL_SKILL_PROMPT_CHARS = 18_000;
const MAX_ARG_LENGTH = 256;
const MAX_ARGC = 24;

export const SECRET_URL_RE =
  /https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token|token|api_key|key)=[^\s<>"\]]*)/gi;

// Strict fail-closed write/mutation/admin/stream verb denylist for autonomous read-only CLI invocation.
const MUTATING_CLI_TOKENS = new Set([
  "create",
  "add",
  "new",
  "make",
  "init",
  "send",
  "post",
  "reply",
  "respond",
  "forward",
  "update",
  "edit",
  "modify",
  "set",
  "put",
  "patch",
  "upsert",
  "append",
  "write",
  "save",
  "delete",
  "del",
  "rm",
  "remove",
  "drop",
  "purge",
  "clear",
  "clean",
  "trash",
  "destroy",
  "cancel",
  "revoke",
  "abort",
  "stop",
  "kill",
  "close",
  "reopen",
  "archive",
  "unarchive",
  "approve",
  "reject",
  "deny",
  "accept",
  "decline",
  "transfer",
  "delegate",
  "assign",
  "reassign",
  "complete",
  "finish",
  "done",
  "undone",
  "mark",
  "submit",
  "publish",
  "unpublish",
  "deploy",
  "release",
  "upload",
  "import",
  "sync",
  "push",
  "pull",
  "merge",
  "move",
  "mv",
  "copy",
  "cp",
  "rename",
  "invite",
  "kick",
  "mute",
  "unmute",
  "ban",
  "unban",
  "join",
  "leave",
  "quit",
  "call",
  "dial",
  "ring",
  "ding",
  "notify",
  "alert",
  "remind",
  "trigger",
  "dispatch",
  "exec",
  "execute",
  "run",
  "eval",
  "shell",
  "install",
  "uninstall",
  "upgrade",
  "downgrade",
  "login",
  "logout",
  "signin",
  "signout",
  "register",
  "unregister",
  "config",
  "configure",
  "reset",
  "grant",
  "share",
  "unshare",
  "enable",
  "disable",
  "lock",
  "unlock",
  "pay",
  "start",
  "pause",
  "resume",
  "schedule",
  "unschedule",
  "reschedule",
  "comment",
  "react",
  "pin",
  "unpin",
  "api",
  "raw",
  "rpc",
  "graphql",
  "webhook",
  "listen",
  "watch",
  "subscribe",
  "unsubscribe",
  "daemon",
  "serve",
]);

const MUTATING_PREFIX_OR_SUFFIX =
  /(?:^|[-_.:+])(?:create|add|send|post|reply|update|edit|set|put|patch|delete|del|rm|remove|cancel|revoke|approve|reject|accept|decline|transfer|complete|finish|done|undone|submit|publish|upload|import|write|append|assign|grant|share|move|rename|archive|close|reopen|invite|kick|mute|call|dial|ding|notify|trigger|exec|run|install|uninstall|login|logout|reset|enable|disable|push|commit|reschedule|api|raw|rpc|listen|watch|subscribe|daemon|serve)(?:$|[-_.:])/i;
const SHELL_META_RE = /[;&|`$<>\\\r\n\0]/;
const UNSAFE_FLAGS = new Set([
  "-c",
  "-e",
  "--eval",
  "-o",
  "--output",
  "--out-file",
  "--outfile",
  "--save-to",
  "--write",
  "--inplace",
  "-i",
  "--force",
  "--yes",
  "-y",
  "--delete",
  "--remove",
  "--data",
  "-d",
  "--body",
  "--payload",
  "--upload-file",
  "-t",
  "--exec",
]);

/**
 * Deterministic read-only argv guard for Skill-guided autonomous CLI collection.
 * Rejects empty args, shell metacharacters, `=` flag bypasses, raw HTTP methods, and any mutating verb/subcommand.
 */
export function isSafeReadOnlyCliArgv(argv: readonly string[], expectedCommandName?: string): boolean {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGC) return false;
  const normalizedCmd = expectedCommandName ? basename(expectedCommandName).toLowerCase() : "";
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== "string") return false;
    const arg = raw.trim();
    if (!arg || arg.length > MAX_ARG_LENGTH) return false;
    if (!configuredValue(arg) || SHELL_META_RE.test(arg)) return false;
    if (i === 0 && normalizedCmd && arg.toLowerCase() === normalizedCmd) return false;

    if (arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      const flagName = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).toLowerCase();
      const eqVal = eqIdx >= 0 ? arg.slice(eqIdx + 1).trim() : undefined;
      if (UNSAFE_FLAGS.has(flagName)) return false;
      if (/^-(?:o|e|c|d|x).+/i.test(arg)) {
        if (/^-x/i.test(arg) && arg.slice(2).trim().toUpperCase() !== "GET") return false;
        if (/^-(?:o|e|c|d)/i.test(arg)) return false;
      }
      if (flagName === "-x" || flagName === "--method" || flagName === "--request") {
        const methodVal = (eqVal ?? argv[i + 1]?.trim() ?? "").toUpperCase();
        if (methodVal !== "GET") return false;
      }
      if (MUTATING_PREFIX_OR_SUFFIX.test(flagName.replace(/^--?/, ""))) return false;
      continue;
    }

    const lower = arg.toLowerCase();
    const prev = i > 0 ? argv[i - 1].trim().toLowerCase() : "";
    if (prev === "-x" || prev === "--method" || prev === "--request") {
      if (lower !== "get") return false;
      continue;
    }
    const isValueForSafeFlag =
      prev === "-q" ||
      prev === "--query" ||
      prev === "--keyword" ||
      prev === "--search" ||
      prev === "--from" ||
      prev === "--to" ||
      prev === "--start" ||
      prev === "--end" ||
      prev === "--since" ||
      prev === "--until" ||
      prev === "--profile" ||
      prev === "--limit" ||
      prev === "--page" ||
      prev === "--size" ||
      prev === "--cursor" ||
      prev === "--format" ||
      prev === "-f" ||
      prev === "--id" ||
      prev === "--type" ||
      prev === "--status" ||
      prev === "--dept" ||
      prev === "--user" ||
      prev === "--chat" ||
      prev === "--days" ||
      prev === "--scope";
    if (isValueForSafeFlag) continue;

    const bare = lower.replace(/^\+/, "");
    if (MUTATING_CLI_TOKENS.has(bare) || MUTATING_PREFIX_OR_SUFFIX.test(bare)) {
      return false;
    }
  }
  return true;
}

const GENERIC_PLUGIN_SEGMENTS = new Set([
  "veloom",
  "connector",
  "plugin",
  "cli",
  "mcp",
  "tool",
  "app",
  "official",
  "builtin",
  "auto",
]);

function deriveSkillPrefixes(
  commandBase: string,
  pluginId: string,
  extraPrefixes?: readonly string[]
): string[] {
  const prefixes = new Set<string>();
  const cmd = commandBase
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  if (cmd.length >= 2) {
    prefixes.add(cmd);
    const stem = cmd.replace(/[-_]cli$/, "");
    if (stem.length >= 2) prefixes.add(stem);
  }
  const segments = pluginId
    .trim()
    .toLowerCase()
    .split(/[.:/]+/)
    .filter(Boolean);
  const lastSeg = segments.at(-1);
  if (lastSeg && lastSeg.length >= 2 && !GENERIC_PLUGIN_SEGMENTS.has(lastSeg)) {
    prefixes.add(lastSeg);
  }
  for (const raw of extraPrefixes ?? []) {
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/[-_]+$/, "");
    if (clean.length >= 2) prefixes.add(clean);
  }
  return [...prefixes];
}

export function skillMatchesCommand(
  skill: SkillInfo,
  commandBase: string,
  pluginId: string,
  extraPrefixes?: readonly string[]
): boolean {
  const cmd = commandBase
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  const skillName = skill.name.trim().toLowerCase();
  const text = `${skillName} ${skill.description.toLowerCase()}`;
  if (
    cmd &&
    (text.includes(`${cmd} `) ||
      text.includes(`\`${cmd}`) ||
      text.includes(`：${cmd}`) ||
      text.includes(`:${cmd}`))
  ) {
    return true;
  }
  const prefixes = deriveSkillPrefixes(commandBase, pluginId, extraPrefixes);
  return prefixes.some(
    (prefix) =>
      skillName === prefix || skillName.startsWith(`${prefix}-`) || skillName.startsWith(`${prefix}_`)
  );
}

/**
 * Intelligent section-aware read-only CLI command extractor from SKILL.md.
 * Skips chat-only distill/summary skills with zero concrete CLI syntax (`P1-9`),
 * skips generic safety boilerplate headers (`P0-6`), and extracts read-only command sections.
 */
export function extractReadOnlySkillExcerpt(
  raw: string,
  commandBase: string,
  maxChars = MAX_SKILL_EXCERPT_CHARS
): string | null {
  const body = raw.replace(/^---[\s\S]*?---\s*/, "").trim();
  if (!body || body.includes("脉络默认不采集")) return null;
  const escapedCmd = commandBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const invocationRe = new RegExp(`(?:^|[\\s\`|])${escapedCmd}\\s+[+a-z0-9][a-z0-9_+:-]*`, "im");
  if (!invocationRe.test(body)) return null;

  const sections = body.split(/\n(?=##?\s+)/);
  const scored: Array<{ priority: number; index: number; text: string }> = [];
  sections.forEach((sec, index) => {
    const trimmed = sec.trim();
    if (!trimmed) return;
    const heading = trimmed.split("\n", 1)[0] ?? "";
    if (
      includesAnyTerm(heading, ["执行契约", "危险操作", "写操作确认", "安装说明", "环境准备", "前置条件"]) &&
      !includesAnyTerm(heading, ["命令速查", "常用命令", "查询", "读取"])
    ) {
      return;
    }
    const filteredLines = trimmed.split("\n").filter((line) => {
      if (/\+listen\b|--yes\b|\s-y\b/i.test(line) && new RegExp(`\\b${escapedCmd}\\b`, "i").test(line)) {
        return false;
      }
      return true;
    });
    const cleaned = filteredLines.join("\n").trim();
    if (!cleaned) return;
    const hasCmd = invocationRe.test(cleaned);
    const isReadSection = includesAnyTerm(heading.toLowerCase(), [
      "命令",
      "速查",
      "查询",
      "搜索",
      "列表",
      "读取",
      "command",
      "usage",
      "list",
      "get",
      "search",
      "query",
    ]);
    const priority = hasCmd && isReadSection ? 3 : hasCmd ? 2 : index === 0 ? 1 : 0;
    if (priority > 0) scored.push({ priority, index, text: cleaned });
  });

  if (!scored.length) return null;
  scored.sort((a, b) => b.priority - a.priority || a.index - b.index);

  const chosen: Array<{ index: number; text: string }> = [];
  let len = 0;
  for (const item of scored) {
    if (len >= maxChars) break;
    const remaining = maxChars - len;
    const slice = item.text.length <= remaining ? item.text : item.text.slice(0, remaining);
    chosen.push({ index: item.index, text: slice });
    len += slice.length + 2;
  }
  chosen.sort((a, b) => a.index - b.index);
  const result = chosen
    .map((c) => c.text)
    .join("\n\n")
    .trim();
  return invocationRe.test(result) ? result : null;
}

/**
 * Load compact read-only skill guides matching an enabled CLI plugin.
 */
export async function loadSkillGuidesForCli(
  host: ConnectorHost,
  plugin: Pick<PluginManifest, "id" | "cli">
): Promise<SkillGuideEntry[]> {
  if (!plugin.cli?.command || typeof host.configStore.listSkills !== "function") return [];
  const commandBase = basename(plugin.cli.command);
  const projectPaths =
    host.db
      ?.listProjects?.()
      ?.map((p) => p.path)
      .filter(Boolean) ?? [];
  const skillLists = await Promise.all([
    host.configStore.listSkills().catch(() => [] as SkillInfo[]),
    ...projectPaths.slice(0, 8).map((p) => host.configStore.listSkills!(p).catch(() => [] as SkillInfo[])),
  ]);
  const deduped = new Map<string, SkillInfo>();
  for (const list of skillLists) {
    for (const s of list) {
      if (!deduped.has(s.name)) deduped.set(s.name, s);
    }
  }
  const matched = [...deduped.values()]
    .filter((s) => skillMatchesCommand(s, commandBase, plugin.id, plugin.cli?.skillPrefixes))
    .sort((a, b) => a.name.localeCompare(b.name));
  const guides: SkillGuideEntry[] = [];
  let totalChars = 0;
  const escapedCmd = commandBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const skill of matched) {
    if (totalChars >= MAX_TOTAL_SKILL_PROMPT_CHARS) break;
    let excerpt: string | null = null;
    try {
      const raw = await readFile(skill.path, "utf8");
      excerpt = extractReadOnlySkillExcerpt(raw, commandBase, MAX_SKILL_EXCERPT_CHARS);
    } catch {
      excerpt = null;
    }
    if (!excerpt) continue;
    const prefixMatch = excerpt.match(new RegExp(`\\b${escapedCmd}\\s+[+a-z0-9_-]+`, "i"));
    const entry: SkillGuideEntry = {
      name: skill.name,
      description: skill.description.slice(0, 260),
      commandPrefix: prefixMatch?.[0] ?? commandBase,
      excerpt,
    };
    totalChars += entry.name.length + entry.description.length + entry.excerpt.length;
    guides.push(entry);
  }
  return guides;
}

export function skillGuidesFingerprint(guides: readonly SkillGuideEntry[]): string {
  return hash(
    "skill-guides-v2",
    guides.map((g) => [g.name, g.commandPrefix, g.description, g.excerpt])
  );
}

export interface AutonomousPlanCacheEntry {
  fingerprint: string;
  expiresAt: number;
  commands: Array<{ argvTemplate: string[]; purpose: string }>;
}

const VALUE_FLAGS = new Set([
  "--profile",
  "-p",
  "-f",
  "--format",
  "--output",
  "-o",
  "--limit",
  "--max",
  "--size",
  "--page",
  "--page-size",
  "--page-token",
  "--cursor",
  "--from",
  "--to",
  "--start",
  "--end",
  "--since",
  "--until",
  "--start-time",
  "--end-time",
  "--days",
  "--status",
  "--type",
  "--query",
  "-q",
  "--keyword",
]);

const META_INSPECTION_SUBCOMMANDS = new Set(["help", "schema", "version", "man"]);
const START_TIME_FLAGS = new Set(["--from", "--start", "--since", "--start-time"]);
const END_TIME_FLAGS = new Set(["--to", "--end", "--until", "--end-time"]);
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function stableCommandCategory(argv: readonly string[], profileFlag?: string): string {
  const tokens: string[] = [];
  const pFlag = profileFlag?.toLowerCase();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const lower = arg.toLowerCase();
    if (arg.startsWith("-")) {
      const eqIdx = lower.indexOf("=");
      if (eqIdx < 0 && (VALUE_FLAGS.has(lower) || (pFlag && lower === pFlag))) {
        i += 1;
      }
      continue;
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(arg)) {
      continue;
    }
    tokens.push(lower);
    if (tokens.length >= 3) break;
  }
  return tokens.join(":");
}

export function isMetaInspectionCommand(argv: readonly string[], profileFlag?: string): boolean {
  if (argv.some((a) => /^(?:--help|-h|--version)$/i.test(a))) return true;
  const first = stableCommandCategory(argv, profileFlag).split(":")[0];
  return Boolean(first && META_INSPECTION_SUBCOMMANDS.has(first));
}

export function templateizeArgv(argv: readonly string[], from: string, until: string): string[] {
  const fromDate = from.slice(0, 10);
  const untilDate = until.slice(0, 10);
  const out: string[] = [];
  let pendingRole: "from" | "until" | null = null;
  for (const arg of argv) {
    const lower = arg.toLowerCase();
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flag = lower.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (START_TIME_FLAGS.has(flag) && (ISO_TS_RE.test(val) || DATE_ONLY_RE.test(val))) {
        out.push(`${arg.slice(0, eqIdx + 1)}${DATE_ONLY_RE.test(val) ? "{{fromDate}}" : "{{fromIso}}"}`);
        pendingRole = null;
        continue;
      }
      if (END_TIME_FLAGS.has(flag) && (ISO_TS_RE.test(val) || DATE_ONLY_RE.test(val))) {
        out.push(`${arg.slice(0, eqIdx + 1)}${DATE_ONLY_RE.test(val) ? "{{untilDate}}" : "{{untilIso}}"}`);
        pendingRole = null;
        continue;
      }
    }
    if (pendingRole && (ISO_TS_RE.test(arg) || DATE_ONLY_RE.test(arg))) {
      out.push(
        pendingRole === "from"
          ? DATE_ONLY_RE.test(arg)
            ? "{{fromDate}}"
            : "{{fromIso}}"
          : DATE_ONLY_RE.test(arg)
            ? "{{untilDate}}"
            : "{{untilIso}}"
      );
      pendingRole = null;
      continue;
    }
    pendingRole = START_TIME_FLAGS.has(lower) ? "from" : END_TIME_FLAGS.has(lower) ? "until" : null;
    if (arg === from) out.push("{{fromIso}}");
    else if (arg === until) out.push("{{untilIso}}");
    else if (arg === fromDate) out.push("{{fromDate}}");
    else if (arg === untilDate) out.push("{{untilDate}}");
    else out.push(arg);
  }
  return out;
}

export function materializeArgv(argvTemplate: readonly string[], from: string, until: string): string[] {
  const fromDate = from.slice(0, 10);
  const untilDate = until.slice(0, 10);
  return argvTemplate.map((arg) =>
    arg
      .replaceAll("{{fromIso}}", from)
      .replaceAll("{{untilIso}}", until)
      .replaceAll("{{fromDate}}", fromDate)
      .replaceAll("{{untilDate}}", untilDate)
  );
}

const VOLATILE_ENVELOPE_KEYS = new Set([
  "requestId",
  "request_id",
  "traceId",
  "trace_id",
  "serverTime",
  "server_time",
  "now",
  "nextToken",
  "next_token",
  "cursor",
  "expireTime",
  "expiresAt",
  "signedUrl",
  "downloadUrl",
]);

export function stripVolatileFields(value: unknown, depth = 0): unknown {
  if (depth > 2 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripVolatileFields(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (VOLATILE_ENVELOPE_KEYS.has(k)) continue;
    out[k] = stripVolatileFields(v, depth + 1);
  }
  return out;
}
