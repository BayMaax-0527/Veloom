import type { PromptAttachment, SkillInfo } from "./Types.js";

export function parseReplicationCommand(text: string) {
  const match = /^\s*\/(replicate|replay)(?:\s+([\s\S]*))?$/i.exec(text);
  return match
    ? { mode: match[1].toLowerCase() as "replicate" | "replay", args: match[2]?.trim() ?? "" }
    : null;
}

export type ReplayItem = Pick<
  SkillInfo,
  | "name"
  | "description"
  | "kind"
  | "managedPersonalId"
  | "targetFormat"
  | "enabled"
  | "externallyModified"
  | "pendingRestoreApproval"
>;
export function canReplay(skill: ReplayItem) {
  return (
    skill.kind === "replication" &&
    Boolean(skill.managedPersonalId) &&
    skill.enabled !== false &&
    !skill.externallyModified &&
    !skill.pendingRestoreApproval
  );
}

export function matchReplaySkill<T extends ReplayItem>(args: string, skills: readonly T[]) {
  const query = args.toLowerCase();
  return skills
    .filter(canReplay)
    .sort((a, b) => b.name.length - a.name.length)
    .find((skill) => {
      const name = skill.name.toLowerCase();
      return query.startsWith(name) && (query.length === name.length || /\s/u.test(query[name.length]));
    });
}

function reportFamily(name: string) {
  switch (name.split(".").at(-1)?.toLowerCase()) {
    case "xlsx":
    case "xlsm":
    case "xls":
    case "xlsb":
      return "spreadsheet";
    case "pptx":
    case "pptm":
    case "ppt":
      return "presentation";
    case "docx":
    case "docm":
    case "doc":
      return "document";
    default:
      return undefined;
  }
}

export function needsReplicationStructure(item: PromptAttachment) {
  return (
    item.kind === "file" &&
    Boolean(item.path) &&
    !item.isDirectory &&
    item.replicationStructure === undefined &&
    /\.(?:xlsx|xlsm|pptx|pptm|docx|docm)$/i.test(item.name)
  );
}

function suggestedTarget(files: readonly PromptAttachment[]) {
  if (files.some((item) => item.replicationRole === "target")) return;
  const groups = new Map<string, PromptAttachment[]>();
  for (const item of files) {
    const family = reportFamily(item.name);
    if (!family) continue;
    const group = groups.get(family) ?? [];
    group.push(item);
    groups.set(family, group);
  }
  const unique = [...groups.values()].filter((group) => group.length === 1);
  if (unique.length === 1 && files.length > 1) return unique[0][0];
  if (groups.size === 1) {
    const single = files.findLast((item) => item.replicationSingle && reportFamily(item.name));
    if (single) return single;
  }
  // Compare facts, not filenames or the OS traversal order. An unresolved tie is
  // left for the model to disambiguate with the user's explanation and content.
  let candidates = files.filter((item) => !item.replicationRole && item.replicationStructure);
  for (const trait of ["linkedSheets", "reportObjects", "multipleSheets"] as const) {
    const matching = candidates.filter((item) => item.replicationStructure?.[trait]);
    if (matching.length === 1) return matching[0];
    if (matching.length > 1) candidates = matching;
  }
}

export function replicationRoles(items: readonly PromptAttachment[]) {
  const inputs = items.filter((item) => item.kind === "file" && !item.isDirectory && item.path);
  const roles = new Map<string, "source" | "target">();
  const target = suggestedTarget(inputs);
  for (const item of inputs)
    roles.set(item.id, item.replicationRole ?? (item === target ? "target" : "source"));
  return roles;
}
