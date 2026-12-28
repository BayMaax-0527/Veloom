import type { I18nKey } from "@veloom/shared/I18n.js";

export const SCHEDULE_PERMISSIONS = [
  {
    key: "projectWrites",
    labelKey: "sk.permProjectWritesLabel",
    descKey: "sk.permProjectWritesDesc",
    summaryKey: "sk.permProjectWritesSummary",
  },
  {
    key: "commands",
    labelKey: "sk.permCommandsLabel",
    descKey: "sk.permCommandsDesc",
    summaryKey: "sk.permCommandsSummary",
  },
  {
    key: "externalMcp",
    labelKey: "sk.permExternalMcpLabel",
    descKey: "sk.permExternalMcpDesc",
    summaryKey: "sk.permExternalMcpSummary",
  },
  {
    key: "webSearch",
    labelKey: "sk.permWebSearchLabel",
    descKey: "sk.permWebSearchDesc",
    summaryKey: "sk.permWebSearchSummary",
  },
] as const;

export const SCHEDULE_TEMPLATES: Array<{
  id: string;
  labelKey: I18nKey;
  nameKey: I18nKey;
  cron: string;
  promptKey: I18nKey;
  projectWrites?: boolean;
}> = [
  {
    id: "morning_brief",
    labelKey: "sk.tplMorningLabel",
    nameKey: "sk.tplMorningName",
    cron: "50 8 * * 1-5",
    promptKey: "sk.tplMorningPrompt",
  },
  {
    id: "pre_meeting",
    labelKey: "sk.tplPreMeetingLabel",
    nameKey: "sk.tplPreMeetingName",
    cron: "30 9 * * 1-5",
    promptKey: "sk.tplPreMeetingPrompt",
  },
  {
    id: "evening_recap",
    labelKey: "sk.tplEveningLabel",
    nameKey: "sk.tplEveningName",
    cron: "0 18 * * 1-5",
    promptKey: "sk.tplEveningPrompt",
  },
  {
    id: "weekly_report_docx",
    labelKey: "sk.tplWeeklyLabel",
    nameKey: "sk.tplWeeklyName",
    cron: "0 16 * * 5",
    promptKey: "sk.tplWeeklyPrompt",
    projectWrites: true,
  },
  {
    id: "mindmap",
    labelKey: "sk.tplMindmapLabel",
    nameKey: "sk.tplMindmapName",
    cron: "0 9 * * 1-5",
    promptKey: "sk.tplMindmapPrompt",
  },
];
