const COMPLETE_PROTOCOL_TAG_RE =
  /<(?:veloom_[a-z0-9_]+|subagent_completed|goal_round|system_reminder)(?:\s+[^>]*)?>[\s\S]*?<\/(?:veloom_[a-z0-9_]+|subagent_completed|goal_round|system_reminder)>/gi;
const TRAILING_PROTOCOL_OPEN_RE =
  /<(?:veloom_[a-z0-9_]*|subagent_completed|goal_round|system_reminder)(?:\s+[^>]*)?>?[\s\S]*$/i;
const STRAY_PROTOCOL_CLOSE_RE = /<\/(?:veloom_[a-z0-9_]*|subagent_completed|goal_round|system_reminder)>?/gi;

export function stripInternalProtocolTags(raw: string): string {
  return raw
    .replace(COMPLETE_PROTOCOL_TAG_RE, " ")
    .replace(TRAILING_PROTOCOL_OPEN_RE, "")
    .replace(STRAY_PROTOCOL_CLOSE_RE, " ");
}
