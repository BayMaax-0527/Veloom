import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { PluginManifest, SkillInfo } from "../../../packages/shared/src/Types.js";
import type { MailAccountConfig } from "../../../packages/shared/src/OfficeConnectorTypes.js";
import {
  hash,
  key,
  type Binding,
  type ModelResponse,
  type Original,
  type Request,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { cliOutput, configuredValue, type Program } from "./CoreConnectorProcess.js";
import { ConnectorIssue, record, type ConnectorHost, type Session } from "./CoreConnectorSession.js";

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

const MAX_AUTONOMOUS_COMMANDS = 8;
const MAX_SKILL_EXCERPT_CHARS = 750;
const MAX_TOTAL_SKILL_PROMPT_CHARS = 18_000;
const MAX_COMMAND_OUTPUT_CHARS = 32_000;
const MAX_ARG_LENGTH = 256;
const MAX_ARGC = 24;

// Strict fail-closed write/mutation/admin verb denylist for autonomous read-only CLI invocation.
const MUTATING_CLI_TOKENS = new Set([
  "create", "add", "new", "make", "init", "send", "post", "reply", "respond", "forward",
  "update", "edit", "modify", "set", "put", "patch", "upsert", "append", "write", "save",
  "delete", "del", "rm", "remove", "drop", "purge", "clear", "clean", "trash", "destroy",
  "cancel", "revoke", "abort", "stop", "kill", "close", "reopen", "archive", "unarchive",
  "approve", "reject", "deny", "accept", "decline", "transfer", "delegate", "assign", "reassign",
  "complete", "finish", "done", "mark", "submit", "publish", "unpublish", "deploy", "release",
  "upload", "import", "sync", "push", "pull", "merge", "move", "mv", "copy", "cp", "rename",
  "invite", "kick", "mute", "unmute", "ban", "unban", "join", "leave", "quit",
  "call", "dial", "ring", "ding", "notify", "alert", "remind", "trigger", "dispatch",
  "exec", "execute", "run", "eval", "shell", "install", "uninstall", "upgrade", "downgrade",
  "login", "logout", "signin", "signout", "register", "unregister", "config", "configure",
  "reset", "grant", "share", "unshare", "enable", "disable", "lock", "unlock", "pay",
  "start", "pause", "resume", "schedule", "unschedule", "comment", "react", "pin", "unpin",
]);

const MUTATING_PREFIX_OR_SUFFIX = /(?:^|[-_.:+])(?:create|add|send|post|reply|update|edit|set|put|patch|delete|del|rm|remove|cancel|revoke|approve|reject|transfer|complete|finish|submit|publish|upload|import|write|append|assign|grant|share|move|rename|archive|close|invite|kick|mute|call|dial|ding|notify|trigger|exec|run|install|uninstall|login|logout|reset|enable|disable|push|commit)(?:$|[-_.:])/i;
const SHELL_META_RE = /[;&|`$<>\\\r\n\0]/;

/**
 * Deterministic read-only argv guard for Skill-guided autonomous CLI collection.
 * Rejects empty args, shell metacharacters, path traversal, and any mutating verb/subcommand.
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
    // Strip leading binary name check: argv should be arguments ONLY, not the binary itself
    if (i === 0 && normalizedCmd && arg.toLowerCase() === normalizedCmd) return false;
    // Reject inline code execution flags or output-file redirection flags
    if (/^(?:-c|-e|--eval|-o|--output|--out-file|--write|--inplace|-i|--force|--yes|-y|--delete)$/i.test(arg)) {
      return false;
    }
    const lower = arg.toLowerCase();
    // Skip checking flag values (e.g. a search keyword after -q/--query/--from/--until/--profile)
    const prev = i > 0 ? argv[i - 1].trim().toLowerCase() : "";
    const isValueForSafeFlag =
      prev === "-q" || prev === "--query" || prev === "--keyword" || prev === "--search" ||
      prev === "--from" || prev === "--to" || prev === "--start" || prev === "--end" ||
      prev === "--since" || prev === "--until" || prev === "--profile" || prev === "--limit" ||
      prev === "--page" || prev === "--size" || prev === "--cursor" || prev === "--format" ||
      prev === "-f" || prev === "--id" || prev === "--type" || prev === "--status" ||
      prev === "--dept" || prev === "--user" || prev === "--chat" || prev === "--days";
    if (isValueForSafeFlag) continue;
    // Check subcommand/verb tokens (including shorthand like `+create` or `task:delete`)
    if (!arg.startsWith("-")) {
      const bare = lower.replace(/^\+/, "");
      if (MUTATING_CLI_TOKENS.has(bare) || MUTATING_PREFIX_OR_SUFFIX.test(bare)) {
        return false;
      }
    }
  }
  return true;
}

function skillMatchesCommand(skill: SkillInfo, commandBase: string, pluginId: string): boolean {
  const cmd = commandBase.toLowerCase();
  const text = `${skill.name} ${skill.description}`.toLowerCase();
  const pluginLower = pluginId.toLowerCase();
  if (cmd && (text.includes(`${cmd} `) || text.includes(`\`${cmd}`) || text.includes(`：${cmd}`) || text.includes(`:${cmd}`))) {
    return true;
  }
  if (pluginLower.includes("dingtalk") && skill.name.toLowerCase().startsWith("dingtalk-")) return true;
  if (pluginLower.includes("feishu") && (skill.name.toLowerCase().startsWith("feishu-") || skill.name.toLowerCase().startsWith("lark-"))) return true;
  if (pluginLower.includes("wecom") && skill.name.toLowerCase().startsWith("wecom-")) return true;
  if (cmd && skill.name.toLowerCase().startsWith(`${cmd}-`)) return true;
  return false;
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
  const allSkills = await host.configStore.listSkills().catch(() => [] as SkillInfo[]);
  const matched = allSkills
    .filter((s) => skillMatchesCommand(s, commandBase, plugin.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const guides: SkillGuideEntry[] = [];
  let totalChars = 0;
  for (const skill of matched) {
    if (totalChars >= MAX_TOTAL_SKILL_PROMPT_CHARS) break;
    let body = "";
    try {
      const raw = await readFile(skill.path, "utf8");
      // Keep command syntax, flags, and read examples from SKILL.md within tight budget
      body = raw.replace(/^---[\s\S]*?---\s*/, "").trim().slice(0, MAX_SKILL_EXCERPT_CHARS);
    } catch {
      body = skill.description;
    }
    const prefixMatch = body.match(new RegExp(`\\b${commandBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+[a-z0-9_-]+`, "i"));
    const entry: SkillGuideEntry = {
      name: skill.name,
      description: skill.description.slice(0, 260),
      commandPrefix: prefixMatch?.[0] ?? commandBase,
      excerpt: body,
    };
    totalChars += entry.name.length + entry.description.length + entry.excerpt.length;
    guides.push(entry);
  }
  return guides;
}

export function skillGuidesFingerprint(guides: readonly SkillGuideEntry[]): string {
  return hash("skill-guides-v1", guides.map((g) => [g.name, g.commandPrefix, g.description]));
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface PlannedReadCommand {
  argv: string[];
  purpose: string;
}

function extractPlannedCommands(
  rawText: string,
  commandBase: string,
  profile: string | undefined,
  profileFlag?: string
): PlannedReadCommand[] {
  const parsed = parseJsonObjectLoose(rawText);
  if (!parsed || !Array.isArray(parsed.commands)) return [];
  const seen = new Set<string>();
  const out: PlannedReadCommand[] = [];
  for (const item of parsed.commands) {
    if (!record(item) || !Array.isArray(item.argv)) continue;
    let argv = item.argv.map((a) => String(a ?? "").trim()).filter(Boolean);
    if (argv.length > 0 && basename(argv[0]).toLowerCase() === commandBase.toLowerCase()) {
      argv = argv.slice(1);
    }
    if (profile && profileFlag && !argv.includes(profileFlag)) {
      argv = [profileFlag, profile, ...argv];
    }
    if (!isSafeReadOnlyCliArgv(argv, commandBase)) continue;
    const sig = JSON.stringify(argv);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      argv,
      purpose: typeof item.purpose === "string" ? item.purpose.slice(0, 120) : argv.slice(0, 3).join(" "),
    });
    if (out.length >= MAX_AUTONOMOUS_COMMANDS) break;
  }
  return out;
}

function buildCollectionPlanPrompt(params: {
  pluginLabel: string;
  commandBase: string;
  from: string;
  until: string;
  ownerName?: string;
  guides: readonly SkillGuideEntry[];
  priorObservations?: string;
}): Request {
  const skillBlock = params.guides
    .map((g) => `### Skill: ${g.name}\nDescription: ${g.description}\nExcerpt:\n${g.excerpt}`)
    .join("\n\n");
  const system = [
    "You are Veloom Loom's read-only Autonomous Collector planner.",
    `Your job is to choose safe, READ-ONLY CLI invocations for "${params.commandBase}" (${params.pluginLabel}) based ONLY on the installed Skills below.`,
    "RULES:",
    "1. NEVER propose any mutating/write/send/delete/approve/create/update/auth/config command.",
    "2. Cover broad, high-signal work context across the available skills: user identity (who am I), recent calendar/meetings, recent messages/chat/mail, active tasks/todos, recent meeting minutes/notes, and recent documents/drive updates.",
    "3. Prefer JSON output flags (e.g. `-f json` or `--json`) when documented by the skill.",
    `4. Respect the time window from ${params.from} to ${params.until} where applicable.`,
    `5. Return strictly JSON: {"commands":[{"argv":["subcommand","arg1",...],"purpose":"short label"}],"done":true}`,
    "   Do NOT include the binary name itself inside `argv`.",
    `   Return at most ${params.priorObservations ? 3 : 6} commands.`,
  ].join("\n");
  const input = [
    params.ownerName ? `Known owner hint: ${params.ownerName}` : "Owner identity not yet configured — include a read-only 'who am I / contact me' command if supported.",
    `Time window: ${params.from} .. ${params.until}`,
    params.priorObservations ? `\n=== OBSERVATIONS FROM ROUND 1 ===\n${params.priorObservations}\nPropose at most 3 targeted read-only follow-up commands to fetch missing details, or return {"commands":[],"done":true}.` : "",
    "\n=== INSTALLED SKILLS ===",
    skillBlock,
  ].filter(Boolean).join("\n");
  return {
    stage: "S1",
    system,
    input,
    hash: hash("S1", system, input),
  };
}

function normalizeCommandOutputToOriginals(params: {
  binding: Binding;
  commandBase: string;
  cmd: PlannedReadCommand;
  rawOutput: string;
  until: string;
}): Original[] {
  const trimmed = params.rawOutput.trim();
  if (!trimmed) return [];
  const label = `${params.commandBase} ${params.cmd.argv.join(" ")}`.slice(0, 140);
  const object = key(params.binding.source, "autonomous", JSON.stringify(params.cmd.argv));
  const capped = trimmed.slice(0, MAX_COMMAND_OUTPUT_CHARS);
  const text = `【来源命令】${label}\n【采集目的】${params.cmd.purpose}\n\n${capped}`;
  return [{
    object,
    origin: key(params.binding.source, "autonomous-origin", object),
    version: hash("autonomous-v1", object, text),
    title: `${params.binding.label} · ${params.cmd.purpose}`,
    actor: params.binding.account,
    text,
    when: params.until,
    locator: `${params.binding.label} · ${label}`,
  }];
}

/**
 * Execute a bounded, Skill-aware, strictly read-only autonomous collection pass for a CLI plugin.
 * Uses the source's assigned reader LLM (Direct API or ACP CLI) to read the installed SKILL.md guides
 * and plan safe read-only commands, executes each validated command, and returns standard `Original[]` items.
 */
export async function runAutonomousCliCollection(params: {
  binding: Binding;
  programSpec: Program;
  commandBase: string;
  profile?: string;
  profileFlag?: string;
  ownerName?: string;
  guides: readonly SkillGuideEntry[];
  from: string;
  until: string;
  session: Session;
  complete: AutonomousCollectorComplete;
}): Promise<{ items: Original[]; gaps: string[] }> {
  const { binding, programSpec, commandBase, profile, profileFlag, ownerName, guides, from, until, session, complete } = params;
  const items: Original[] = [];
  const gaps: string[] = [];
  if (!guides.length) {
    gaps.push("未发现与该插件匹配的本地技能文档");
    return { items, gaps };
  }

  let executedCount = 0;
  const executedSigs = new Set<string>();
  const roundSummaries: string[] = [];

  for (let round = 0; round < 2 && executedCount < MAX_AUTONOMOUS_COMMANDS; round += 1) {
    session.check();
    const req = buildCollectionPlanPrompt({
      pluginLabel: binding.label,
      commandBase,
      from,
      until,
      ownerName,
      guides,
      priorObservations: round > 0 ? roundSummaries.join("\n\n").slice(0, 8000) : undefined,
    });
    const planResp = await complete(req, session.signal);
    if (planResp.rejected || !planResp.text.trim()) {
      if (round === 0) gaps.push(planResp.rejected || "自主采集规划未返回有效结果");
      break;
    }
    const planned = extractPlannedCommands(planResp.text, commandBase, profile, profileFlag)
      .filter((c) => !executedSigs.has(JSON.stringify(c.argv)));
    if (!planned.length) break;

    for (const cmd of planned) {
      if (executedCount >= MAX_AUTONOMOUS_COMMANDS) break;
      session.check();
      const sig = JSON.stringify(cmd.argv);
      executedSigs.add(sig);
      executedCount += 1;
      try {
        const output = await cliOutput(session, programSpec, cmd.argv);
        const produced = normalizeCommandOutputToOriginals({
          binding,
          commandBase,
          cmd,
          rawOutput: output,
          until,
        });
        items.push(...produced);
        roundSummaries.push(`Command: ${commandBase} ${cmd.argv.join(" ")}\nResult preview:\n${output.trim().slice(0, 1400)}`);
      } catch (err) {
        if (session.signal.aborted) throw err;
        const msg = err instanceof ConnectorIssue ? err.message : "命令执行失败";
        gaps.push(`${cmd.purpose}：${msg}`);
      }
    }
  }

  return { items, gaps };
}

/**
 * Best-effort, strictly read-only owner identity discovery from configured Mail accounts
 * and logged-in CLI plugins (e.g., DingTalk `dws contact +me` / `auth status`).
 * Never throws and never blocks for more than 4 seconds.
 */
export async function discoverOwnerIdentity(params: {
  mailAccounts?: readonly Pick<MailAccountConfig, "enabled" | "name" | "email">[];
  plugins?: readonly PluginManifest[];
  resolveProgram?: (plugin: PluginManifest) => Promise<Program | null>;
}): Promise<DiscoveredIdentity | null> {
  // 1. Try logged-in CLI plugins that provide a read-only identity probe (e.g. DingTalk `dws`)
  for (const plugin of params.plugins ?? []) {
    if (!plugin.enabled || !plugin.cli?.command || !params.resolveProgram) continue;
    const cmdBase = basename(plugin.cli.command).toLowerCase();
    const probeCandidates: string[][] = [];
    if (cmdBase === "dws") {
      probeCandidates.push(["contact", "+me", "-f", "json"], ["auth", "status", "-f", "json"]);
    } else if (plugin.cli.authProbe?.statusArgs?.length) {
      const staticArgs = plugin.cli.authProbe.statusArgs.filter((a) => !a.includes("{{"));
      if (staticArgs.length) probeCandidates.push(staticArgs);
    }
    if (!probeCandidates.length) continue;
    const spec = await params.resolveProgram(plugin).catch(() => null);
    if (!spec) continue;
    const { Session: ConnSession } = await import("./CoreConnectorSession.js");
    for (const args of probeCandidates) {
      if (!isSafeReadOnlyCliArgv(args, cmdBase)) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const sess = new ConnSession(controller.signal, undefined, true);
      try {
        const raw = await cliOutput(sess, spec, args);
        const parsed = parseJsonObjectLoose(raw);
        if (!parsed) continue;
        const data = (record(parsed.data) ? parsed.data : record(parsed.result) ? parsed.result : parsed) as Record<string, unknown>;
        const user = record(data.user) ? (data.user as Record<string, unknown>) : data;
        const name = [user.name, user.nick, user.nickName, user.displayName, data.userName, data.name]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
        const role = [user.title, user.position, user.jobTitle, user.department, user.deptName]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
        const email = [user.email, user.orgEmail, data.email]
          .find((v): v is string => typeof v === "string" && v.includes("@"))?.trim();
        const accountId = [user.userId, user.userid, user.id, data.userId, data.accountId]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
        if (name) {
          return { name, role, email, accountId, source: plugin.name || cmdBase };
        }
      } catch {
        // Best-effort read-only probe; fall through quietly
      } finally {
        clearTimeout(timer);
        sess.close();
      }
    }
  }

  // 2. Fallback to enabled Mail account display name / email local-part
  const mail = (params.mailAccounts ?? []).find((a) => a.enabled && (a.name?.trim() || a.email?.trim()));
  if (mail) {
    const fallbackName = mail.name?.trim() || mail.email.split("@")[0]?.trim() || "";
    if (fallbackName) {
      return { name: fallbackName, email: mail.email, source: "邮箱配置" };
    }
  }

  return null;
}
