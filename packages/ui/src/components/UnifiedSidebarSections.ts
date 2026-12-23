import type { ConversationGroup, ConversationOrganization, SessionRecord } from "@veloom/shared/Types.js";

export interface SidebarSessionSection {
  id: string;
  name: string;
  isCustomGroup?: boolean;
  group?: ConversationGroup;
  rows: SessionRecord[];
}

export function buildSidebarSections(
  sessions: SessionRecord[],
  org: ConversationOrganization,
  labels: { pinned: string; ungrouped: string }
): SidebarSessionSection[] {
  let rows = sessions.filter((s) =>
    org.archive === "show" ? true : org.archive === "only" ? s.archived : !s.archived
  );
  if (org.order === "updated") {
    rows = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } else {
    rows = [...rows].sort((a, b) => a.sortOrder - b.sortOrder || b.updatedAt.localeCompare(a.updatedAt));
  }

  const pinned = rows.filter((s) => s.pinned && !s.archived);
  const rest = rows.filter((s) => !(s.pinned && !s.archived));

  const sections: SidebarSessionSection[] = [];
  if (pinned.length > 0) sections.push({ id: "pinned", name: labels.pinned, rows: pinned });
  if (!org.grouped) {
    sections.push({ id: "all", name: "", rows: rest });
    return sections;
  }
  const groupIds = new Set(org.groups.map((g) => g.id));
  for (const g of org.groups) {
    sections.push({
      id: g.id,
      name: g.name,
      isCustomGroup: true,
      group: g,
      rows: rest.filter((s) => s.groupId === g.id),
    });
  }
  sections.push({
    id: "ungrouped",
    name: org.groups.length > 0 ? labels.ungrouped : "",
    rows: rest.filter((s) => !s.groupId || !groupIds.has(s.groupId)),
  });
  return sections;
}
