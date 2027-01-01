export interface ParsedSubagentCompletedNotice {
  id: string;
  name: string;
  role: string;
  status: string;
  summary: string;
}

export interface ParsedGoalRoundNotice {
  round: string;
  maxRounds: string;
  objective: string;
}

export interface ParsedInternalProtocolMessage {
  subagents: ParsedSubagentCompletedNotice[];
  goalRound: ParsedGoalRoundNotice | null;
}

const SUBAGENT_BLOCK_RE = /<subagent_completed\s+([^>]*)>([\s\S]*?)<\/subagent_completed>/gi;
const GOAL_ROUND_BLOCK_RE = /<goal_round\s+([^>]*)>([\s\S]*?)<\/goal_round>/i;
const COMPLETE_PROTOCOL_TAG_RE =
  /<(?:veloom_[a-z0-9_]+|subagent_completed|goal_round|system_reminder)(?:\s+[^>]*)?>[\s\S]*?<\/(?:veloom_[a-z0-9_]+|subagent_completed|goal_round|system_reminder)>/gi;
const STRAY_PROTOCOL_TAG_RE =
  /<\/?(?:veloom_[a-z0-9_]*|subagent_completed|goal_round|system_reminder)(?:\s+[^>]*)?>/gi;

function readAttr(header: string, name: string): string {
  const re = new RegExp(`\\b${name}="([^"]*)"`, "i");
  return re.exec(header)?.[1]?.trim() ?? "";
}

function truncateLine(text: string, maxLen = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

/**
 * Parses system-generated user turns containing standalone `<subagent_completed>`,
 * standalone `<goal_round>`, or folded `<subagent_completed>` + `<goal_round>` notices.
 * Returns null if the message contains any non-protocol user text.
 */
export function parseInternalProtocolMessage(content: string): ParsedInternalProtocolMessage | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("<subagent_completed ") && !trimmed.startsWith("<goal_round ")) {
    return null;
  }
  const subagents: ParsedSubagentCompletedNotice[] = [];
  let residual = trimmed.replace(SUBAGENT_BLOCK_RE, (_full, attrs: string, body: string) => {
    subagents.push({
      id: readAttr(attrs, "id"),
      name: readAttr(attrs, "name") || readAttr(attrs, "role") || "subagent",
      role: readAttr(attrs, "role"),
      status: readAttr(attrs, "status") || "completed",
      summary: truncateLine(body, 220),
    });
    return "";
  });

  let goalRound: ParsedGoalRoundNotice | null = null;
  const goalMatch = GOAL_ROUND_BLOCK_RE.exec(residual);
  if (goalMatch) {
    const attrs = goalMatch[1] ?? "";
    const round = readAttr(attrs, "round");
    const maxRounds = readAttr(attrs, "max_rounds");
    const body = (goalMatch[2] ?? "").trim();
    if (round && maxRounds) {
      const objLine =
        body
          .split(/\r?\n/)
          .find((line) => line.startsWith("Objective:"))
          ?.slice("Objective:".length)
          .trim() ?? "";
      goalRound = {
        round,
        maxRounds,
        objective: truncateLine(objLine, 160),
      };
      residual = residual.replace(goalMatch[0], "");
    }
  }

  if (residual.trim().length > 0) return null;
  if (subagents.length === 0 && !goalRound) return null;
  return { subagents, goalRound };
}

export function stripInternalProtocolTags(raw: string): string {
  const parsed = parseInternalProtocolMessage(raw);
  if (parsed) {
    if (parsed.goalRound) {
      return parsed.goalRound.objective || `Round ${parsed.goalRound.round}/${parsed.goalRound.maxRounds}`;
    }
    if (parsed.subagents.length > 0) {
      return parsed.subagents
        .map((s) => (s.summary ? `${s.name}: ${s.summary}` : `${s.name} (${s.status})`))
        .join(" · ");
    }
  }
  return raw.replace(COMPLETE_PROTOCOL_TAG_RE, " ").replace(STRAY_PROTOCOL_TAG_RE, " ").trim();
}
