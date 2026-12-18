import type { CoreOptions } from "./LoomCoreTypes.js";

export const MAX_SCHEDULED_CALENDARS = 20;

export function validCalendarSources(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCHEDULED_CALENDARS &&
    Array.from(value).every(
      (source) => typeof source === "string" && /^calendar:[0-9a-f]{32}$/.test(source)
    ) &&
    new Set(value).size === value.length
  );
}

/** Only active detail bindings can be attached. A source key changes with its location, domain or mode. */
export function scheduledCalendarOptions(options: CoreOptions, projectId: string) {
  const { selection, sources = [] } = options;
  if (!options.enabled || selection.personalProjectIds?.includes(projectId)) return [];
  // Missing projects can be filtered out of personalProjectIds during a failed scope refresh.
  if (!selection.projectIds.includes(projectId) && options.scopeIssue) return [];
  return sources.filter(
    (item) =>
      item.category === "calendar" &&
      item.domain === "work" &&
      item.localOnly === false &&
      !item.paused &&
      !item.unavailable &&
      !selection.paused?.includes(item.source) &&
      selection.calendarIds?.includes(item.account) &&
      !selection.busyCalendarIds?.includes(item.account)
  );
}
