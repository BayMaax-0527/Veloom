import { calendarBinding } from "../apps/desktop/src/CoreCalendar.js";
import type { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { CoreOptions } from "../packages/shared/src/LoomCoreTypes.js";
import type { CalendarFeedConfig } from "../packages/shared/src/OfficeConnectorTypes.js";

export function scheduledCalendarFixture(db: VeloomDatabase, projectId: string, feed: CalendarFeedConfig) {
  const binding = calendarBinding(feed, "details");
  const options: CoreOptions = {
    enabled: true,
    provider: "api:fixture",
    model: "model",
    projects: [],
    mail: [],
    sources: [binding],
    revision: 1,
    selection: {
      projectIds: [projectId],
      calendarIds: [feed.id],
      name: "",
      role: "",
      mailIds: [],
      captures: false,
      rules: "",
    },
  };
  const host = {
    db,
    configStore: {
      loomSwitches: async () => ({ calendarEnabled: true }),
      listCalendarFeeds: async () => [feed],
    },
    loomCore: { overview: async () => ({ options }) },
  };
  return { host, options, permissions: { calendarSources: [binding.source] } };
}
