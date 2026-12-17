export type SettingsSection =
  "general" | "providers" | "chat" | "speech" | "security" | "notifications" | "network" | "data" | "usage";

export function normalizeSettingsSection(raw?: string | null): SettingsSection {
  if (raw === "loom" || raw === "engines" || raw === "providers") return "providers";
  if (raw === "agent" || raw === "chat") return "chat";
  if (
    raw === "general" ||
    raw === "speech" ||
    raw === "security" ||
    raw === "notifications" ||
    raw === "network" ||
    raw === "data" ||
    raw === "usage"
  ) {
    return raw;
  }
  return "general";
}
