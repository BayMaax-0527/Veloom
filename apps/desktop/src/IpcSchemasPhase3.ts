import { z } from "zod";

const boundedId = z.string().trim().min(1).max(256);
const emptyTuple = z.tuple([]);

export const mailOAuthLoginInputSchema = z.strictObject({
  accountId: z.string().trim().min(1).max(256).optional(),
  preset: z.enum(["gmail", "outlook"]),
  emailHint: z.string().trim().max(320).optional(),
  name: z.string().trim().max(256).optional(),
  clientId: z.string().trim().max(512).optional(),
  domainScope: z.enum(["work", "personal"]).optional(),
  includeSmtp: z.boolean().optional(),
});

export const pluginSettingOptionProbeRequestSchema = z.strictObject({
  pluginId: boundedId,
  settingKey: boundedId,
  profile: z.string().trim().max(256).optional(),
  query: z.string().max(160).optional(),
  cursor: z.string().max(512).optional(),
});

export const calendarIcsExportInputSchema = z.strictObject({
  uidSeed: z.string().max(256).optional(),
  title: z.string().trim().min(1).max(512),
  startIso: z.string().trim().min(4).max(64),
  endIso: z.string().trim().max(64).optional(),
  allDay: z.boolean().optional(),
  endIsExclusive: z.boolean().optional(),
  timezone: z.string().trim().max(64).optional(),
  location: z.string().max(1024).optional(),
  description: z.string().max(16_384).optional(),
  attendeeEmails: z.array(z.string().trim().max(320)).max(50).optional(),
  createdAtIso: z.string().max(64).optional(),
  sequence: z.number().int().nonnegative().max(10_000).optional(),
});

export const PHASE3_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:ext:startMailOAuthLogin": z.tuple([mailOAuthLoginInputSchema]),
  "veloom:ext:revokeMailOAuth": z.tuple([boundedId]),
  "veloom:ext:probePluginSettingOptions": z.tuple([pluginSettingOptionProbeRequestSchema]),
  "veloom:ext:listMacCalendars": emptyTuple,
  "veloom:ext:exportCalendarIcs": z.tuple([calendarIcsExportInputSchema]),
};
